import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG, type FactoryConfig } from '../src/core/config.ts';
import { createDeps } from '../src/agents/deps.ts';
import { Factory } from '../src/agents/orchestrator.ts';
import { currentDraft, emptyDraft } from '../src/agents/analyst.ts';
import { MockDriver } from '../src/drivers/mock.ts';
import type { DriverRequest, DriverResult } from '../src/drivers/types.ts';

const T = { timeout: 60_000 };

/** Mock driver whose analyst can be told to report extra facts, as a real model might. */
class StubDriver extends MockDriver {
  extra: Record<string, unknown> = {};
  override async run(req: DriverRequest): Promise<DriverResult> {
    const r = await super.run(req);
    if (req.contract.role === 'analyst') Object.assign(r.output as object, this.extra);
    return r;
  }
}

function setup() {
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-drv-'));
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(base, '.factory') });
  const driver = new StubDriver(0);
  const factory = new Factory(createDeps(config, { mock: driver }));
  factory.boot();
  factory.startSetup();
  return { base, driver, factory, draft: () => currentDraft(factory.deps).draft };
}

const lastMessage = (f: Factory) => String(f.deps.ledger.stream('env').filter((e) => e.type === 'env.message').at(-1)!.payload.text);
const messages = (f: Factory) => f.deps.ledger.stream('env').filter((e) => e.type === 'env.message').map((e) => String(e.payload.text)).join('\n');

test('setup: the driver question accepts each driver by name', T, async () => {
  for (const [text, name] of [['mock', 'mock'], ['Claude Code, already signed in', 'claude-code'], ['claude', 'claude-code'], ['claude-code please', 'claude-code'], ['GitHub Copilot', 'copilot']]) {
    const { factory, draft } = setup();
    await factory.setupAnswer(text);
    assert.deepEqual([draft().driver.name, currentDraft(factory.deps).step], [name, 1], text);
  }
});

test('setup: a repo path that contains a driver or permission word changes neither', T, async () => {
  for (const name of ['claude-501/push/draft', 'copilot-tools', 'x/claude']) {
    const { base, factory, draft } = setup();
    await factory.setupAnswer('mock');
    const { permissions } = draft();
    await factory.setupAnswer(join(base, name));
    assert.equal(draft().repos.length, 1, name);
    assert.equal(draft().driver.name, 'mock', name);
    assert.deepEqual(draft().permissions, permissions, name);
  }
});

test('setup: only the driver question picks the driver, whatever a later extraction says', T, async () => {
  const { base, driver, factory, draft } = setup();
  await factory.setupAnswer('mock');
  driver.extra = { driver: 'claude-code' };
  await factory.setupAnswer(join(base, 'textkit'));
  assert.equal(draft().driver.name, 'mock');
  assert.match(messages(factory), /kept \*\*mock\*\* as the driver/);
});

test('after setup: the driver changes only when the message names it, and the change is announced', T, async () => {
  const { base, driver, factory, draft } = setup();
  const start = emptyDraft(factory.deps);
  factory.editDraft({ ...start, permissions: { ...start.permissions, push: false, openPr: 'none' } });
  factory.deps.ledger.append({ stream: 'env', type: 'env.step', actor: 'factory', payload: { step: 4 } });

  driver.extra = { driver: 'copilot' };
  await factory.setupAnswer(`add ${join(base, 'copilot-tools')}`);
  assert.equal(draft().driver.name, 'mock', 'a path does not name a driver');

  driver.extra = {};
  await factory.setupAnswer('switch to copilot');
  assert.equal(draft().driver.name, 'copilot');
  assert.match(messages(factory), /driver changed from \*\*mock\*\* to \*\*copilot\*\*/i);
  assert.ok(lastMessage(factory));
});

test('setup: "local-only" means no push and no PR, unless a PR is asked for', T, async () => {
  for (const [text, push, openPr] of [['local-only', false, 'none'], ['local only, no push', false, 'none'], ['push and open draft PRs', true, 'draft']] as const) {
    const { factory, base, draft } = setup();
    await factory.setupAnswer('mock');
    await factory.setupAnswer(join(base, 'textkit'));
    await factory.setupAnswer(text);
    assert.deepEqual([draft().permissions.push, draft().permissions.openPr], [push, openPr], text);
  }
});
