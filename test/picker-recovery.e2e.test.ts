import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG, type FactoryConfig } from '../src/core/config.ts';
import { createDeps } from '../src/agents/deps.ts';
import { Factory } from '../src/agents/orchestrator.ts';
import { MockDriver } from '../src/drivers/mock.ts';
import type { Ledger } from '../src/core/ledger.ts';

const ROOT = join(import.meta.dirname, '..');
const REQUEST = 'Add a slugify(text) function to textkit so consumers stop re-implementing URL slugs.\n\n- Given "Hello World" when slugify is called then it returns "hello-world"\n- Given a non-string when slugify is called then it throws a TypeError\n\nNon-goals: transliteration. Constraint: no new dependencies.';
const newConfig = (base: string): FactoryConfig =>
  structuredClone({ ...DEFAULT_CONFIG, home: join(base, '.factory'), drivers: { ...DEFAULT_CONFIG.drivers, default: 'manifest' } });
/** Record a work item whose assessment never began, as a stop right after its creation leaves it. */
function created(ledger: Ledger, id: string, picked: boolean, repoId: string | null) {
  ledger.append({ stream: `work:${id}`, type: 'work.created', actor: picked ? 'factory:picker' : 'user', payload: { title: id, request: REQUEST, repoId, mode: 'request', grants: [], redactedSecrets: 0, ...(picked ? { picked: true } : {}) } });
}
const open = (config: FactoryConfig) => new Factory(createDeps(config, { mock: new MockDriver(0) }));
const typesSince = (f: Factory, seq: number, id: string) => f.deps.ledger.stream(`work:${id}`).filter((e) => e.seq > seq).map((e) => e.type);

test('AC8: after a restart, picked work whose assessment was cut off is assessed and run; other work is left as it was', { timeout: 240_000 }, async () => {
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-picked-')), repo = join(base, 'textkit');
  execFileSync('bash', [join(ROOT, 'scripts/make-demo-repo.sh'), repo], { stdio: 'ignore' });
  const config = newConfig(base);
  const first = open(config);
  first.boot();
  first.startSetup();
  for (const a of ['Use the mock driver please, I am already logged in', repo, 'Stay local only, no push and no pr', 'defaults are fine']) await first.setupAnswer(a);
  const repoId = first.manifest()!.repos[0].id, { ledger } = first.deps;
  for (const id of ['wk_cut', 'wk_byhand', 'wk_question', 'wk_halfway']) created(ledger, id, id !== 'wk_byhand', repoId);
  const assessed = (id: string, ready: boolean) => ledger.append({ stream: `work:${id}`, type: 'work.scope.assessed', actor: 'agent:supervisor', payload: { assessment: { ready, score: ready ? 90 : 40, missing: [], vagueTerms: [], questions: ready ? [] : ['Which one?'] }, repoId } });
  assessed('wk_question', false);
  assessed('wk_halfway', true);
  ledger.close();

  const factory = open(config);
  const { seq } = factory.deps.ledger.head;
  try {
    assert.deepEqual(factory.boot(), { chainOk: true });
    await factory.idle();
    const { works } = factory.projector.state;
    for (const id of ['wk_cut', 'wk_halfway']) {
      const types = typesSince(factory, seq, id);
      assert.deepEqual(['work.scope.assessed', 'work.plan.proposed', 'work.dispatched', 'work.finished'].map((t) => types.filter((x) => x === t).length), [1, 1, 1, 1], id);
      assert.equal(works[id].picked, true);
    }
    assert.deepEqual([typesSince(factory, seq, 'wk_byhand'), works.wk_byhand.status], [[], 'scoping']);
    assert.deepEqual([typesSince(factory, seq, 'wk_question'), works.wk_question.status], [[], 'needs-info']);
  } finally { factory.deps.ledger.close(); }
});
test('AC9: with no verified environment, cut-off picked work is left as it was', { timeout: 60_000 }, async () => {
  const config = newConfig(mkdtempSync(join(tmpdir(), 'lightsoff-picked-')));
  const { ledger } = createDeps(config, { mock: new MockDriver(0) });
  created(ledger, 'wk_noenv', true, null);
  ledger.close();
  const factory = open(config);
  const { seq } = factory.deps.ledger.head;
  try {
    factory.boot();
    await factory.idle();
    assert.deepEqual([typesSince(factory, seq, 'wk_noenv'), factory.projector.state.works.wk_noenv.status], [[], 'scoping']);
  } finally { factory.deps.ledger.close(); }
});
