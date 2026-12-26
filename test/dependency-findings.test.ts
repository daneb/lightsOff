import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dependencyFindings } from '../src/deps/findings.ts';
import { POPULAR } from '../src/deps/popular.ts';
import type { DependencyChange } from '../src/deps/changes.ts';
import type { PackageFacts } from '../src/deps/registry.ts';
import type { SecurityFinding } from '../src/contracts/schemas.ts';

const T = { timeout: 10_000 };
const NOW = new Date('2026-01-15T12:00:00.000Z');
const DAY = 86_400_000;
const ago = (days: number): string => new Date(NOW.getTime() - days * DAY).toISOString();
const OLD: PackageFacts = { exists: true, publishedAt: ago(30), installScripts: false };

function run(change: DependencyChange, facts?: PackageFacts): SecurityFinding[] {
  const map = new Map<string, PackageFacts>();
  if (facts) map.set(`${change.name}@${change.version}`, facts);
  return dependencyFindings([change], map, NOW);
}

const direct = (name: string): DependencyChange => ({ name, version: '1.0.0', direct: true });
const messages = (fs: { message: string }[]) => fs.map((f) => f.message);

test('AC1: a clean package produces no findings', T, () => {
  assert.deepEqual(run(direct('left'), OLD), []);
});

test('AC1: install scripts produce one medium finding', T, () => {
  const fs = run(direct('left'), { ...OLD, installScripts: true });
  assert.equal(fs.length, 1);
  assert.equal(fs[0].severity, 'medium');
  assert.ok(fs[0].message.startsWith('left@1.0.0: '), fs[0].message);
  assert.match(fs[0].message, /runs a script/);
  assert.equal(fs[0].cwe, 'CWE-1357');
  assert.ok(fs[0].remediation.trim().length > 0);
  assert.equal('file' in fs[0], false);
});

function one(fs: SecurityFinding[], re: RegExp): string {
  assert.equal(fs.length, 1, messages(fs).join('|'));
  assert.equal(fs[0].severity, 'high');
  assert.match(fs[0].message, re);
  return fs[0].message;
}

test('AC2: a non-registry source without facts gives one high finding', T, () => {
  one(run({ ...direct('left'), resolved: 'github:o/r' }), /github:o\/r/);
});

test('AC2: a non-registry source short-circuits rules 3-6', T, () => {
  one(run({ ...direct('expres'), resolved: 'github:o/r' }, { exists: false, installScripts: true }), /github:o\/r/);
});

test('AC3: missing facts give one could-not-be-checked finding', T, () => {
  one(run(direct('expres')), /could not be checked/);
});

test('AC3: facts with an error give one finding naming the error', T, () => {
  const m = one(run(direct('expres'), { exists: false, error: 'offline', installScripts: true }), /could not be checked/);
  assert.match(m, /offline/);
  assert.doesNotMatch(m, /not in the npm registry/);
});

test('AC4: a package not in the registry is flagged', T, () => {
  const fs = run(direct('left'), { exists: false });
  assert.ok(fs.some((f) => f.severity === 'high' && /not in the npm registry/.test(f.message)), messages(fs).join('|'));
});

test('AC5: publishedAt 6 days ago is flagged', T, () => {
  one(run(direct('left'), { exists: true, publishedAt: ago(6) }), /less than 7 days ago/);
});

test('AC5: publishedAt exactly 7 days ago is not flagged', T, () => {
  assert.deepEqual(run(direct('left'), { exists: true, publishedAt: ago(7) }), []);
});

test('AC5: createdAt 6 days ago is used when publishedAt is missing', T, () => {
  one(run(direct('left'), { exists: true, createdAt: ago(6) }), /less than 7 days ago/);
});

test('AC5: createdAt exactly 7 days ago is not flagged', T, () => {
  assert.deepEqual(run(direct('left'), { exists: true, createdAt: ago(7) }), []);
});

test('AC5: publishedAt wins over createdAt', T, () => {
  assert.deepEqual(run(direct('left'), { exists: true, publishedAt: ago(30), createdAt: ago(1) }), []);
});

test('AC6: no date at all means the package could not be checked', T, () => {
  assert.doesNotMatch(one(run(direct('left'), { exists: true }), /could not be checked/), /less than 7 days ago/);
});

test('AC6: an unparseable date means the package could not be checked', T, () => {
  one(run(direct('left'), { exists: true, publishedAt: 'not-a-date' }), /could not be checked/);
});

const assertLookalike = (name: string, popular: string) => one(run(direct(name), OLD), new RegExp(popular));

test('AC7: deletion look-alikes name express', T, () => {
  assertLookalike('expres', 'express');
  assertLookalike('expess', 'express');
});

test('AC7: transposition look-alikes name lodash and axios', T, () => {
  assertLookalike('lodahs', 'lodash');
  assertLookalike('axois', 'axios');
});

test('AC7: insertion look-alikes name react and mysql', T, () => {
  assertLookalike('reactt', 'react');
  assertLookalike('reeact', 'react');
  assertLookalike('mysql3', 'mysql');
});

test('AC7: substitution look-alike names react', T, () => {
  assertLookalike('reakt', 'react');
});

test('AC7: popular names, distant names and short popular names are not flagged', T, () => {
  assert.deepEqual(run(direct('react'), OLD), []);
  assert.deepEqual(run(direct('preact'), OLD), []);
  assert.deepEqual(run(direct('lodash-es'), OLD), []);
  assert.deepEqual(run(direct('vit'), OLD), []);
});

test('AC8: transitive packages are not checked for look-alikes', T, () => {
  assert.deepEqual(run({ name: 'expres', version: '1.0.0', direct: false }, OLD), []);
});

test('AC9: a change without a version uses the name@ key and a name: prefix', T, () => {
  const fs = run({ name: 'left', version: '', direct: true }, { exists: false, installScripts: true });
  assert.equal(fs.length, 2, messages(fs).join('|'));
  assert.ok(fs.every((f) => f.message.startsWith('left: ')), messages(fs).join('|'));
});

test('AC9: a change with a version uses a name@version: prefix', T, () => {
  const fs = run(direct('expres'), { exists: false, installScripts: true });
  assert.ok(fs.every((f) => f.message.startsWith('expres@1.0.0: ')), messages(fs).join('|'));
});

test('AC10: a missing look-alike with scripts gives three findings in rule order', T, () => {
  const fs = run(direct('expres'), { exists: false, installScripts: true });
  assert.deepEqual(fs.map((f) => f.severity), ['high', 'high', 'medium']);
  assert.match(fs[0].message, /not in the npm registry/);
  assert.match(fs[1].message, /express/);
  assert.match(fs[2].message, /runs a script/);
});

test('AC10: a new look-alike with scripts gives three findings in rule order', T, () => {
  const fs = run(direct('expres'), { exists: true, publishedAt: ago(1), installScripts: true });
  assert.deepEqual(fs.map((f) => f.severity), ['high', 'high', 'medium']);
  assert.match(fs[0].message, /less than 7 days ago/);
  assert.match(fs[1].message, /express/);
  assert.match(fs[2].message, /runs a script/);
});

const ORDERED: DependencyChange[] = [
  { name: 'zed', version: '1.0.0', direct: true },
  { name: 'abc', version: '2.0.0', direct: true, resolved: 'github:o/r' },
  { name: 'mid', version: '3.0.0', direct: true },
];
const ORDERED_FACTS = new Map<string, PackageFacts>([
  ['zed@1.0.0', { ...OLD, installScripts: true }],
  ['mid@3.0.0', { exists: false }],
]);

test('AC11: findings follow the order of changes', T, () => {
  const fs: SecurityFinding[] = dependencyFindings(ORDERED, ORDERED_FACTS, NOW);
  assert.deepEqual(
    fs.map((f) => f.message.split(':')[0]),
    ['zed@1.0.0', 'abc@2.0.0', 'mid@3.0.0'],
  );
});

test('AC12: every finding has the required shape and the function is pure', T, () => {
  const changes = structuredClone(ORDERED);
  const facts = new Map(structuredClone([...ORDERED_FACTS]));
  const now = new Date(NOW.getTime());
  const first: SecurityFinding[] = dependencyFindings(changes, facts, now);
  const second = dependencyFindings(changes, facts, now);
  assert.ok(first.length > 0);
  assert.ok(first.every((f) => f.cwe === 'CWE-1357' && f.remediation.trim().length > 0 && !('file' in f)));
  assert.deepEqual(second, first);
  assert.deepEqual(changes, ORDERED);
  assert.deepEqual([...facts], [...ORDERED_FACTS]);
  assert.equal(now.getTime(), NOW.getTime());
});

const POPULAR_TEXT =
  'react react-dom preact vue svelte angular next nuxt gatsby remix astro solid-js redux react-redux zustand mobx jotai recoil immer express fastify koa hapi connect body-parser cors helmet morgan multer passport cookie-parser express-session socket.io ws axios node-fetch undici got superagent request cross-fetch isomorphic-fetch form-data qs lodash underscore ramda rxjs async bluebird moment dayjs date-fns luxon uuid nanoid classnames clsx typescript webpack rollup esbuild vite vitest parcel babel eslint prettier jest mocha chai sinon cypress playwright puppeteer ts-node ts-jest nodemon concurrently cross-env rimraf husky lint-staged turbo lerna chalk commander yargs inquirer ora debug dotenv minimist glob minimatch semver picocolors colors execa shelljs chokidar fs-extra mkdirp mongoose mongodb mysql mysql2 postgres redis ioredis sequelize typeorm prisma knex sqlite3 better-sqlite3 graphql jsonwebtoken bcrypt bcryptjs crypto-js validator joi yup zod ajv tailwindcss postcss autoprefixer sass styled-components bootstrap jquery three chart.js marked cheerio jsdom handlebars mustache winston pino bunyan nodemailer stripe firebase openai langchain sharp canvas electron tslib core-js';

test('AC13: POPULAR is exactly the listed 153 names in order', T, () => {
  assert.equal(POPULAR.length, 153);
  assert.deepEqual([...POPULAR], POPULAR_TEXT.split(' '));
});

test('a login or token in a source URL stays out of the finding, and the rest of the URL stays in', T, () => {
  const secret = ['not', 'a', 'real', 'one'].join('-'); // built here, so no scanner takes it for a credential
  for (const [resolved, shown] of [
    [`git+https://user:${secret}@git.example/o/r.git#main`, 'git+https://git.example/o/r.git#main'],
    [`https://${secret}@files.example/a.tgz`, 'https://files.example/a.tgz'],
    [`https://files.example/a.tgz?token=${secret}#x`, 'https://files.example/a.tgz#x'],
    ['git@git.example:o/r.git', 'git@git.example:o/r.git'],
    ['https://files.example/@scope/a.tgz', 'https://files.example/@scope/a.tgz'],
  ]) {
    const [f] = dependencyFindings([{ name: 'a', version: '', direct: true, resolved }], new Map(), NOW);
    assert.ok(f.message.includes(shown), f.message);
    assert.ok(!f.message.includes(secret), f.message);
  }
});
