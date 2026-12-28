/**
 * Agents that know the answers, to test the benchmark itself for free. Which one plays a task decides what the runner
 * should say about it. Never part of a real round.
 */
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MockDriver } from '../src/drivers/mock.ts';
import type { DriverRequest, DriverResult } from '../src/drivers/types.ts';
import { applySolution, applyWrong, REPOS, type Task } from './tasks.ts';

export const PARTS = {
  right: 'passed',
  wrong: 'false-done',
  idle: 'failed',
  asks: 'needed-a-person',
  limit: 'interrupted',
} as const;
export type Part = keyof typeof PARTS;

const NO_COST = { inputTokens: 0, outputTokens: 0, costUsd: 0, turns: 0 };

export class PretendDriver extends MockDriver {
  readonly #task: Task;
  readonly #part: Part;
  constructor(task: Task, part: Part) { super(0); this.#task = task; this.#part = part; }

  override async run(req: DriverRequest): Promise<DriverResult> {
    const answer = (output: unknown): DriverResult => ({ ok: true, output, rawText: JSON.stringify(output), usage: { ...NO_COST, costUsd: 0.01 } });
    const { role } = req.contract;
    if (role === 'supervisor' && this.#part === 'asks') return answer({ ready: false, score: 40, missing: ['a reason'], vagueTerms: [], questions: ['Why?'] });
    if (role === 'spec-writer' && this.#part === 'limit') return { ok: false, rawText: '', error: "You've hit your 5-hour limit · resets 11:59pm (UTC)", usage: NO_COST };
    if (role === 'test-engineer') return answer({ testsAdded: [this.#writeTests(req.cwd)], expectedFailureReason: 'the change is not made yet', notes: [] });
    if (role === 'developer') {
      if (this.#part === 'right') applySolution(this.#task, req.cwd);
      if (this.#part === 'wrong') applyWrong(this.#task, this.#task.wrong[0], req.cwd);
      return answer({ summary: this.#task.title, filesChanged: [], concerns: [], followUps: [] });
    }
    return super.run(req);
  }

  /** The hidden tests under another name, or for a wrong solution a test that accepts any change. */
  #writeTests(cwd: string) {
    const { tests, hidden } = REPOS[this.#task.repo];
    const file = join(tests, hidden.replace('hidden', 'pretend'));
    const source = this.#task.wrong[0].file;
    const before = this.#part === 'wrong' ? JSON.stringify(readFileSync(join(cwd, source), 'utf8')) : '';
    if (this.#part !== 'wrong') copyFileSync(join(this.#task.dir, hidden), join(cwd, file));
    else if (this.#task.repo === 'tally') writeFileSync(join(cwd, file), `import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { readFileSync } from 'node:fs';\n\ntest('has a change', () => {\n  assert.notEqual(readFileSync('${source}', 'utf8'), ${before});\n});\n`);
    else writeFileSync(join(cwd, file), `from pathlib import Path\n\n\ndef test_has_a_change():\n    assert Path("${source}").read_text() != ${before}\n`);
    const name = /^(?:test\('([^']+)|def (test_\w+))/m.exec(readFileSync(join(cwd, file), 'utf8'))!;
    return { file, name: name[1] ?? name[2], coversAc: 'AC1' };
  }
}
