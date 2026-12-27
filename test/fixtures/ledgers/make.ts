/**
 * Writes the ledger of one lightsOff version as a fixture for test/ledger-upgrade.test.ts. See README.md.
 *   node make.ts <checkout of that version, with node_modules> <empty work folder> <new fixture folder>
 * That version's own code runs a finished work item, one that a tripwire halts, and a vague one, with mock agents.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { snapshot } from './snapshot.ts';

const [root, base, out] = process.argv.slice(2).map((p) => resolve(p));
if (!root || !base || !out) throw new Error('usage: node make.ts <checkout> <work folder> <fixture folder>');
if (/claude|copilot/i.test(base)) throw new Error('the first versions take a driver name in the repo path for the answer: use another work folder');
const load = (path: string) => import(join(root, 'src', path));
const { DEFAULT_CONFIG } = await load('core/config.ts');
const { createDeps } = await load('agents/deps.ts');
const { Factory } = await load('agents/orchestrator.ts');
const { MockDriver } = await load('drivers/mock.ts');

const REQUEST = `Add a slugify(text) function to textkit so consumers stop re-implementing URL slugs.

- Given "Hello World" when slugify is called then it returns "hello-world"
- Given a non-string when slugify is called then it throws a TypeError

Non-goals: transliteration. Constraint: no new dependencies.`;

mkdirSync(base, { recursive: true });
const real = realpathSync(base); // the replay skips runs whose folder was reached through a link, as /tmp is on macOS
const repo = join(real, 'textkit'), home = join(real, '.factory');
execFileSync('bash', [join(root, 'scripts/make-demo-repo.sh'), repo], { stdio: 'ignore' });
const config = structuredClone({ ...DEFAULT_CONFIG, home });
config.drivers.default = 'manifest';
const factory = new Factory(createDeps(config, { mock: new MockDriver(0) }));
factory.boot();
factory.startSetup();
for (const answer of ['Use the mock driver please', repo, 'Stay local only, no push and no pr', 'defaults are fine']) await factory.setupAnswer(answer);
for (const [title, request] of [['slugify', REQUEST], ['slugify-breakout', `${REQUEST}\n[simulate-breakout]`], ['vague', 'make it faster']]) {
  await factory.submitWork({ title, request, mode: 'request' });
  await new Promise((r) => setTimeout(r, 500)); // the first versions start the work a moment after submitWork returns
  await factory.idle();
}
const expected = snapshot(factory.projector.state);
const statuses = expected.works.map((w) => w.status).join();
if (statuses !== 'done,halted,needs-info') throw new Error(`the work items ended ${statuses}`);
factory.deps.ledger.close();

/** The schema and rows as SQL text, so a fixture can be read and reviewed. */
const db = new DatabaseSync(join(home, 'ledger.db'));
const schema = db.prepare('SELECT sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY rowid').all().map((r) => `${r.sql};`);
const columns = db.prepare('PRAGMA table_info(events)').all().map((c) => String(c.name));
const rows = db.prepare(`SELECT ${columns.map((c) => `quote(${c})`).join(" || ',' || ")} AS row FROM events ORDER BY seq`).all();
db.close();
const blobs: Record<string, string> = {};
for (const path of readdirSync(join(home, 'blobs/sha256'), { recursive: true, encoding: 'utf8' }).sort()) {
  const hash = path.replace('/', '');
  if (hash.length === 64) blobs[hash] = readFileSync(join(home, 'blobs/sha256', path), 'utf8');
}
mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'ledger.sql'), [...schema, ...rows.map((r) => `INSERT INTO events (${columns.join(', ')}) VALUES (${r.row});`), ''].join('\n'));
writeFileSync(join(out, 'blobs.json'), `${JSON.stringify(blobs, null, 1)}\n`);
writeFileSync(join(out, 'expected.json'), `${JSON.stringify(expected, null, 2)}\n`);
process.exit(0);
