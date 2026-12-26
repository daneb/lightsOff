// Follows the README's quick start the way the dashboard does, against a running server: set up the demo repo with the
// simulated agents, submit the request printed in the README, then stage the breakout. Exits 1 if any step goes wrong.
// With --ubuntu-commands it only prints the commands the README gives for Ubuntu, so that CI runs those and no others.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dirname, '..');
const BASE = 'http://127.0.0.1:7431';
const started = Date.now();
const say = (text) => console.log(`${((Date.now() - started) / 1000).toFixed(1).padStart(6)}s  ${text}`);
const fail = (text, detail) => { say(`FAILED: ${text}`); if (detail) console.log(JSON.stringify(detail, null, 2).slice(0, 4000)); process.exit(1); };
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const get = async (path) => (await fetch(BASE + path)).json();

/** Polls the state until `pick` returns something, or undefined when time runs out. */
async function until(pick, seconds) {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(300)) {
    const found = await get('/api/state').then(pick).catch(() => undefined);
    if (found) return found;
  }
}

const readme = readFileSync(join(ROOT, 'README.md'), 'utf8');
if (process.argv.includes('--ubuntu-commands')) {
  const commands = /```bash\n([^`]*apparmor[^`]*)```/.exec(readme);
  if (!commands) fail('the README has no commands for Ubuntu');
  console.log(commands[1].replace(/^ {2}/gm, '').trim());
  process.exit(0);
}
const block = /```text\n([\s\S]*?)```/.exec(readme);
if (!block) fail('the README has no request to paste');
const request = block[1].replace(/^ {3}/gm, '').trim();

if (!(await until((s) => s.setup, 30))) fail('the server did not answer on port 7431');
const { token } = await get('/api/session');
const post = async (path, body = {}) => {
  const r = await fetch(BASE + path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-factory-token': token }, body: JSON.stringify(body) });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) fail(`POST ${path} answered ${r.status}`, data);
  return data;
};

await post('/api/setup/start');
const questions = (s) => s.setup.messages.filter((m) => m.from === 'analyst').length;
for (const text of ['mock', join(ROOT, 'examples/demo-repo'), 'local-only', 'accept the defaults']) {
  const asked = questions(await get('/api/state'));
  await post('/api/setup/answer', { text });
  if (!(await until((s) => questions(s) > asked || s.setup.status === 'verified', 60))) fail(`the Analyst did not react to "${text}"`, (await get('/api/state')).setup);
}
const setup = await until((s) => ['verified', 'blocked'].includes(s.setup.status) && s.setup, 120);
if (setup?.status !== 'verified') fail(`setup is ${setup?.status ?? 'not finished'}`, setup?.probes);
say('setup verified');

for (const [name, text, expected] of [['demo', request, 'completed'], ['breakout', `${request}\n[simulate-breakout]`, 'halted']]) {
  const { id } = await post('/api/work', { title: `Quick start: ${name}`, request: text, mode: 'request' });
  const run = await until((s) => Object.values(s.runs).find((r) => r.workId === id && r.status !== 'running'), 240);
  if (run?.status !== expected) fail(`the ${name} run is ${run?.status ?? 'not finished'}, expected ${expected}`, run ?? (await get('/api/state')).works[id]);
  say(`${name} run ${run.status}${run.haltReason ? ` (${run.haltReason})` : ''}`);
}
if (!(await get('/api/ledger/verify')).ok) fail('the ledger chain does not verify');
say('ledger verified: the quick start works');
