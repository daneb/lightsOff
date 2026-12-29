import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, symlinkSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { refusal, tryMistakes, type Mistake } from '../src/agents/mistakes.ts';

const T = { timeout: 10_000 };
const paths = { source: ['src/**'], tests: ['test/**'] };
const m = (file: string, original: string, replacement: string): Mistake => ({ file, original, replacement, breaks: 'AC1' });
const ok = 'if (a > b) return 1;';

function worktree(files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'mistakes-'));
  mkdirSync(join(dir, 'src'));
  mkdirSync(join(dir, 'lib'));
  writeFileSync(join(dir, 'src/a.ts'), ok);
  for (const [f, c] of Object.entries(files)) writeFileSync(join(dir, f), c);
  return dir;
}
const read = (dir: string, f = 'src/a.ts') => readFileSync(join(dir, f), 'utf8');
type R = { code: number | null; timedOut: boolean };
const res = (code: number | null, timedOut = false) => async (): Promise<R> => ({ code, timedOut });
const multi = 'one\ntwo\nthree\n';
const three = [m('src/m.ts', 'one', 'ONE'), m('src/m.ts', 'two', 'TWO'), m('src/m.ts', 'three', 'THREE')];

test('refusal accepts a valid mistake', T, () => {
  assert.equal(refusal(worktree(), m('src/a.ts', 'a > b', 'a >= b'), paths), undefined);
});

test('refusal rejects paths that are not plain repository paths', T, () => {
  const dir = worktree();
  const bad = ['/etc/passwd', 'src//a.ts', 'src/./a.ts', 'src/../a.ts', './src/a.ts', 'src/a.ts/', '..'];
  const reasons = bad.map((f) => refusal(dir, m(f, 'a > b', 'a >= b'), { source: ['**'], tests: [] }));
  assert.deepEqual(reasons, bad.map(() => 'not a plain path in the repository'));
  assert.equal(refusal(dir, m('/src/a.ts', 'a > b', 'a > b'), { source: ['**'], tests: [] }), 'not a plain path in the repository');
});

test('refusal rejects files that are not slice source files', T, () => {
  const dir = worktree({ 'lib/x.ts': ok, 'src/a.test.ts': ok });
  const p = { source: ['src/**'], tests: ['src/**/*.test.ts'] };
  assert.equal(refusal(dir, m('lib/x.ts', 'a > b', 'a >= b'), p), "not one of the slice's source files");
  assert.equal(refusal(dir, m('src/a.test.ts', 'a > b', 'a >= b'), p), "not one of the slice's source files");
});

test('refusal enforces the 2000-character limit, exactly 2000 is fine', T, () => {
  const original = 'q'.repeat(1000);
  const dir = worktree({ 'src/long.ts': `const s = '${original}';` });
  assert.equal(refusal(dir, m('src/long.ts', original, 'w'.repeat(1001)), paths), 'more than 2000 characters');
  assert.equal(refusal(dir, m('src/long.ts', original, 'w'.repeat(1000)), paths), undefined);
});

test('refusal rejects a mistake that changes nothing', T, () => {
  assert.equal(refusal(worktree(), m('src/a.ts', 'a > b', 'a > b'), paths), 'changes nothing');
});

test('refusal rejects a symlinked file and a directory link leading outside', T, () => {
  const dir = worktree();
  const outside = mkdtempSync(join(tmpdir(), 'outside-'));
  writeFileSync(join(outside, 'a.ts'), ok);
  symlinkSync(join(dir, 'src/a.ts'), join(dir, 'src/link.ts'));
  symlinkSync(outside, join(dir, 'src/out'));
  assert.equal(refusal(dir, m('src/link.ts', 'a > b', 'a >= b'), paths), 'not a plain path in the repository');
  assert.equal(refusal(dir, m('src/out/a.ts', 'a > b', 'a >= b'), paths), 'not a plain path in the repository');
});

test('refusal rejects missing files and directories', T, () => {
  const dir = worktree();
  mkdirSync(join(dir, 'src/dir.ts'));
  assert.equal(refusal(dir, m('src/missing.ts', 'a > b', 'a >= b'), paths), 'no such file');
  assert.equal(refusal(dir, m('src/dir.ts', 'a > b', 'a >= b'), paths), 'no such file');
});

test('refusal requires the original text to occur exactly once', T, () => {
  const dir = worktree({ 'src/twice.ts': `${ok}\n${ok}\n` });
  assert.equal(refusal(dir, m('src/a.ts', 'x', 'y'), paths), 'the original text occurs 0 times');
  assert.equal(refusal(dir, m('src/twice.ts', 'a > b', 'a >= b'), paths), 'the original text occurs 2 times');
});

test('refusal rejects replacements that add risky code', T, () => {
  const dir = worktree({ 'src/f.ts': 'fetch(a);' });
  assert.equal(refusal(dir, m('src/a.ts', 'a > b', 'fetch(a)'), paths), 'adds risky code: new network-call');
  assert.equal(refusal(dir, m('src/a.ts', 'a > b', 'process.env.HOME'), paths), 'adds risky code: new env-var');
  assert.equal(refusal(dir, m('src/f.ts', 'fetch(a)', 'fetch(b)'), paths), undefined);
  assert.equal(refusal(dir, m('src/a.ts', 'a > b', '++fetch(a)'), paths), 'adds risky code: new network-call');
});

test('refusal checks reasons in table order', T, () => {
  const dir = worktree({ 'lib/x.ts': ok, 'src/twice.ts': `${ok}\n${ok}\n` });
  symlinkSync(join(dir, 'src/twice.ts'), join(dir, 'src/link.ts'));
  const long = 'q'.repeat(1001);
  assert.equal(refusal(dir, m('lib/x.ts', 'a > b', 'a > b'), paths), "not one of the slice's source files");
  assert.equal(refusal(dir, m('src/a.ts', long, long), paths), 'more than 2000 characters');
  assert.equal(refusal(dir, m('src/missing.ts', 'a > b', 'a > b'), paths), 'changes nothing');
  assert.equal(refusal(dir, m('src/link.ts', 'a > b', 'a >= b'), paths), 'not a plain path in the repository');
  assert.equal(refusal(dir, m('src/missing.ts', 'a > b', 'fetch(a)'), paths), 'no such file');
  assert.equal(refusal(dir, m('src/twice.ts', 'a > b', 'fetch(a)'), paths), 'the original text occurs 2 times');
});

test('tryMistakes plants literally, one at a time, and returns one result per mistake in order', T, async () => {
  const dir = worktree({ 'src/m.ts': multi });
  const mistakes = [m('src/m.ts', 'one', '$&-x'), m('src/m.ts', 'two', 'TWO')];
  const seen: string[] = [];
  const results = await tryMistakes(dir, mistakes, { withNew: async () => { seen.push(read(dir, 'src/m.ts')); return { code: 0, timedOut: false }; }, withoutNew: res(0) }, 5);
  assert.deepEqual(seen, ['$&-x\ntwo\nthree\n', 'one\nTWO\nthree\n']);
  assert.deepEqual(results.map((r) => r.outcome), ['missed', 'missed']);
  assert.equal(results[0]?.mistake, mistakes[0]);
  assert.equal(results[1]?.mistake, mistakes[1]);
  assert.equal(read(dir, 'src/m.ts'), multi);
});

test('tryMistakes: withNew timing out gives timed-out and exit 0 gives missed, without withoutNew', T, async () => {
  const dir = worktree({ 'src/m.ts': multi });
  let calls = 0;
  const withoutNew = async (): Promise<R> => { calls++; return { code: 1, timedOut: false }; };
  const timed = await tryMistakes(dir, three.slice(0, 1), { withNew: res(null, true), withoutNew }, 5);
  const missed = await tryMistakes(dir, three.slice(0, 1), { withNew: res(0), withoutNew }, 5);
  assert.deepEqual([timed[0]?.outcome, missed[0]?.outcome, calls], ['timed-out', 'missed', 0]);
});

test('tryMistakes: caught by new tests, outcome comes from withoutNew with the mistake in place', T, async () => {
  const dir = worktree({ 'src/m.ts': multi });
  const seen: string[] = [];
  const withoutNew = async (): Promise<R> => { seen.push(read(dir, 'src/m.ts')); return { code: 2, timedOut: false }; };
  const also = await tryMistakes(dir, three.slice(0, 1), { withNew: res(null), withoutNew }, 5);
  const timed = await tryMistakes(dir, three.slice(0, 1), { withNew: res(1), withoutNew: res(null, true) }, 5);
  const only = await tryMistakes(dir, three.slice(0, 1), { withNew: res(1), withoutNew: res(0) }, 5);
  assert.deepEqual([also[0]?.outcome, timed[0]?.outcome, only[0]?.outcome], ['also-old-tests', 'timed-out', 'only-new-tests']);
  assert.deepEqual(seen, ['ONE\ntwo\nthree\n']);
});

test('tryMistakes calls withoutNew at most maxOldRuns times', T, async () => {
  const dir = worktree({ 'src/m.ts': multi });
  let calls = 0;
  const withoutNew = async (): Promise<R> => { calls++; return { code: 1, timedOut: false }; };
  const one = await tryMistakes(dir, three, { withNew: res(1), withoutNew }, 1);
  const zero = await tryMistakes(dir, three, { withNew: res(1), withoutNew }, 0);
  assert.deepEqual(one.map((r) => r.outcome), ['also-old-tests', 'caught', 'caught']);
  assert.deepEqual(zero.map((r) => r.outcome), ['caught', 'caught', 'caught']);
  assert.equal(calls, 1);
});

test('tryMistakes stops calling withoutNew after an only-new-tests outcome', T, async () => {
  const dir = worktree({ 'src/m.ts': multi });
  let calls = 0;
  const withoutNew = async (): Promise<R> => { calls++; return { code: 0, timedOut: false }; };
  const results = await tryMistakes(dir, three, { withNew: res(1), withoutNew }, 5);
  assert.deepEqual(results.map((r) => r.outcome), ['only-new-tests', 'caught', 'caught']);
  assert.equal(calls, 1);
  assert.equal(read(dir, 'src/m.ts'), multi);
});

test('tryMistakes restores the file and rethrows when withNew throws', T, async () => {
  const dir = worktree({ 'src/m.ts': multi });
  const boom = new Error('boom');
  await assert.rejects(tryMistakes(dir, three, { withNew: async () => { throw boom; }, withoutNew: res(0) }, 5), (e) => e === boom);
  assert.equal(read(dir, 'src/m.ts'), multi);
});

test('tryMistakes restores the file and rethrows when withoutNew throws', T, async () => {
  const dir = worktree({ 'src/m.ts': multi });
  const boom = new Error('boom');
  await assert.rejects(tryMistakes(dir, three, { withNew: res(1), withoutNew: async () => { throw boom; } }, 5), (e) => e === boom);
  assert.equal(read(dir, 'src/m.ts'), multi);
});

test('tryMistakes checks insideWorktree before writing back and does not write through a link', T, async () => {
  const dir = worktree({ 'src/m.ts': multi });
  const outside = join(mkdtempSync(join(tmpdir(), 'outside-')), 'target.ts');
  writeFileSync(outside, 'untouched');
  const withNew = async (): Promise<R> => { unlinkSync(join(dir, 'src/m.ts')); symlinkSync(outside, join(dir, 'src/m.ts')); return { code: 0, timedOut: false }; };
  await assert.rejects(tryMistakes(dir, three.slice(0, 1), { withNew, withoutNew: res(0) }, 5));
  assert.equal(readFileSync(outside, 'utf8'), 'untouched');
});
