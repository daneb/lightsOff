import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG, type FactoryConfig } from '../src/core/config.ts';
import { createDeps } from '../src/agents/deps.ts';
import { Factory } from '../src/agents/orchestrator.ts';
import * as supervisor from '../src/agents/supervisor.ts';
import { MockDriver } from '../src/drivers/mock.ts';
import type { DriverRequest, DriverResult } from '../src/drivers/types.ts';
import type { ScopeAssessment } from '../src/contracts/schemas.ts';
import { setUp, type TaskRepo } from '../src/benchmark/drive.ts';

const T = { timeout: 60_000 };
const OLD = 'Assess whether this work request meets';
const EXPECTED = [
  'Decide whether work on this request can start. You can\'t see the code. The spec writer who comes next reads the whole repository, settles the details and writes down what it assumed.',
  'Ready means: it is clear what should change and why, and one can tell from the outside whether it works.',
  'Ask at most 5 precise questions, and only about what the requester alone can decide and a wrong guess would get wrong: a missing amount, limit or period, who it is for, which of two contradicting statements holds, what may be lost for good.',
  'Don\'t ask what the code answers (names, types, fields, formats, what exists, how it behaves today), nor about details with a usual answer (empty or invalid input, order, wording, status codes, where a test goes). List those under `missing`; they don\'t make a request less ready.',
  'Set `ready` to false exactly when you ask a question.',
].join('\n');
const REQUEST = 'Add a slugify(text) function to textkit so consumers stop re-implementing URL slugs.\n\n- Given "Hello World" when slugify is called then it returns "hello-world"\n\nOut of scope: transliteration.\n\nConstraint: no new dependencies.';
const QUESTION = 'How many days of history should be kept?';
const MISSING = ['exact field name for the total', 'error message wording'];

class ScriptedSupervisor extends MockDriver {
  prompts: string[] = [];
  readonly #answer: ScopeAssessment;
  constructor(answer: ScopeAssessment) { super(0); this.#answer = answer; }
  override async run(req: DriverRequest): Promise<DriverResult> {
    if (req.contract.role !== 'supervisor') return super.run(req);
    this.prompts.push(req.prompt);
    return { ok: true, output: this.#answer, rawText: JSON.stringify(this.#answer), usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, turns: 1 } };
  }
}

async function assessWith(answer: ScopeAssessment) {
  const driver = new ScriptedSupervisor(answer);
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-svtask-'));
  const location = join(base, 'textkit');
  execFileSync('bash', [join(import.meta.dirname, '..', 'scripts/make-demo-repo.sh'), location], { stdio: 'ignore' });
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(base, '.factory') });
  config.drivers.default = 'manifest';
  const factory = new Factory(createDeps(config, { mock: driver }));
  factory.boot();
  const repo: TaskRepo = { name: 'textkit', location, testCommand: 'npm test' };
  await setUp(factory, repo, 'mock');
  const workId = supervisor.createWork(factory.deps, { title: 'slugify', request: REQUEST, repoId: repo.name, mode: 'request' });
  const work = await supervisor.assess(factory.deps, workId, factory.manifest());
  const events = [...factory.deps.ledger.stream(supervisor.workStream(workId))];
  const scope = events.find((e) => e.type === 'work.scope.assessed')?.payload as { assessment: ScopeAssessment } | undefined;
  return { driver, work, events, scope };
}

function srcFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true }).filter((d) => d.isFile()).map((d) => join(d.parentPath, d.name));
}

const READY_ANSWER: ScopeAssessment = { ready: true, score: 100, questions: [], vagueTerms: [], missing: MISSING };
const ASKING_ANSWER: ScopeAssessment = { ready: false, score: 100, questions: [QUESTION], vagueTerms: [], missing: [] };

test('AC1: SUPERVISOR_TASK is exported with exactly the five lines and no trailing newline', T, () => {
  const task = (supervisor as Record<string, unknown>).SUPERVISOR_TASK;
  assert.equal(task, EXPECTED);
  assert.ok(!String(task).endsWith('\n'));
});

test('AC1: the supervisor prompt contains SUPERVISOR_TASK whole and not the old text', T, async () => {
  const { driver } = await assessWith(READY_ANSWER);
  assert.equal(driver.prompts.length, 1);
  assert.ok(driver.prompts[0].includes(EXPECTED), 'prompt contains SUPERVISOR_TASK');
  assert.ok(!driver.prompts[0].includes(OLD), 'prompt has no old task text');
});

test('AC1: the old task text appears nowhere in src/', T, () => {
  const root = join(import.meta.dirname, '..', 'src');
  const hits = srcFiles(root).filter((f) => readFileSync(f, 'utf8').includes(OLD));
  assert.deepEqual(hits, []);
});

test('AC2: a ready answer with missing entries and no questions is planned', T, async () => {
  const { work, events, scope } = await assessWith(READY_ANSWER);
  assert.notEqual(work.status, 'needs-info');
  assert.ok(events.some((e) => e.type === 'work.plan.proposed'), 'plan proposed');
  assert.ok(['queued', 'awaiting-approval'].includes(work.status), work.status);
  assert.ok(MISSING.every((m) => scope?.assessment.missing.includes(m)), JSON.stringify(scope?.assessment.missing));
});

test('AC3: a not-ready answer with one question still asks it', T, async () => {
  const { work, events, scope } = await assessWith(ASKING_ANSWER);
  assert.equal(work.status, 'needs-info');
  assert.ok(!events.some((e) => e.type === 'work.plan.proposed'), 'no plan proposed');
  assert.equal(scope?.assessment.ready, false);
  assert.ok(scope?.assessment.questions.includes(QUESTION));
  const asked = events.find((e) => e.type === 'work.message' && (e.payload as { kind?: string }).kind === 'questions');
  assert.ok(String((asked?.payload as { text?: string })?.text).includes(QUESTION));
});
