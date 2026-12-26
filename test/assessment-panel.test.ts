import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createElement, type FunctionComponent } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer, type ViteDevServer } from 'vite';
import { Projector } from '../src/core/projections.ts';
import type { LedgerEvent } from '../src/core/ledger.ts';
import { factsLine, type AssessmentView } from '../web/src/assessment.ts';

const T = { timeout: 15_000 };
const TS = '2026-01-01T00:00:00.000Z';
const runTsx = readFileSync(new URL('../web/src/views/Run.tsx', import.meta.url), 'utf8');

let v: ViteDevServer;
let cacheDir: string;
let AssessmentPanel: FunctionComponent<{ run: Record<string, unknown> }>;
let Run: FunctionComponent<{ state: unknown; id: string; go: (p: string) => void }>;

before(async () => {
  cacheDir = mkdtempSync(join(tmpdir(), 'assessment-panel-'));
  v = await createServer({ root: 'web', configFile: false, cacheDir, server: { middlewareMode: true, hmr: false, ws: false }, appType: 'custom', logLevel: 'error', optimizeDeps: { noDiscovery: true, include: [] } });
  // Load failures surface in the tests that use the component, not in the hook.
  const none: Record<string, any> = {};
  AssessmentPanel = (await v.ssrLoadModule('/src/components/AssessmentPanel.tsx').catch(() => none)).AssessmentPanel;
  Run = (await v.ssrLoadModule('/src/views/Run.tsx').catch(() => none)).Run;
}, T);

after(async () => {
  await v?.close();
  if (cacheDir) rmSync(cacheDir, { recursive: true, force: true });
}, T);

const facts = { costUsd: 2.82, durationMs: 250000, changedLines: 135, gatesPassed: 26, gatesFailed: 1, tripwires: 0, reruns: {} };
const full: AssessmentView = {
  facts,
  wentWell: [{ text: 'Gates passed first time', evidence: ['gate tests ok', 'gate lint ok'] }],
  wentWrong: [{ text: 'Developer reran twice', evidence: [] }],
  actions: [{ text: 'Split the slice smaller' }],
};
const sparse: AssessmentView = { facts, wentWell: [{ text: 'Small diff', evidence: ['135 lines changed'] }], wentWrong: [], actions: [] };
const panel = (run: Record<string, unknown>) => renderToStaticMarkup(createElement(AssessmentPanel, { run }));
const countNone = (html: string) => html.split('None').length - 1;

test('AC1: none state renders nothing', T, () => {
  assert.equal(panel({ id: 'r1', status: 'completed' }), '');
});

test('AC1: pending state renders the Assessment panel with the waiting note', T, () => {
  const html = panel({ id: 'r1', status: 'running' });
  assert.ok(html.includes('Assessment'), html);
  assert.ok(html.includes('Assessed when the run ends.'), html);
});

test('AC1: failed state renders the error and a Retry assessment button', T, () => {
  const html = panel({ id: 'r1', status: 'completed', assessmentError: 'auditor crashed hard' });
  assert.ok(html.includes('auditor crashed hard'), html);
  assert.ok(html.includes('Retry assessment'), html);
});

test('AC2: ready state renders the facts line, headings, texts and evidence', T, () => {
  const html = panel({ id: 'r1', status: 'completed', assessment: full });
  assert.ok(html.includes(factsLine(facts)), html);
  assert.ok(html.includes('Went well'), html);
  assert.ok(html.includes('Went wrong'), html);
  assert.ok(html.includes('Actions'), html);
  assert.ok(html.includes('Gates passed first time'), html);
  assert.ok(html.includes('Developer reran twice'), html);
  assert.ok(html.includes('Split the slice smaller'), html);
  assert.ok(html.includes('gate tests ok'), html);
  assert.ok(html.includes('gate lint ok'), html);
});

test('AC2: ready state with every list filled shows no None', T, () => {
  assert.equal(countNone(panel({ id: 'r1', status: 'completed', assessment: full })), 0);
});

test('AC2: ready state shows None once per empty list', T, () => {
  const html = panel({ id: 'r1', status: 'completed', assessment: sparse });
  assert.equal(countNone(html), 2, html);
  assert.ok(html.includes('Small diff'), html);
  assert.ok(html.includes('135 lines changed'), html);
});

let seq = 0;
const ev = (stream: string, type: string, payload: Record<string, unknown> = {}): LedgerEvent => {
  seq++;
  return { seq, id: `e${seq}`, ts: TS, stream, type, actor: 'factory', payload, payloadHash: '', prevHash: '', hash: `h${seq}` };
};

test('AC3: the Run view shows the assessment above the Audit panel', T, () => {
  const { state } = new Projector().applyAll([
    ev('run:ra', 'run.started', { workId: 'w1', repoId: 'repo', track: 'B', traceId: 'trace-ra', stages: [] }),
    ev('run:ra', 'run.completed', { status: 'completed' }),
    ev('run:ra', 'run.assessed', { ...full }),
  ]);
  const html = renderToStaticMarkup(createElement(Run, { state, id: 'ra', go: () => {} }));
  const well = html.indexOf('Went well');
  const audit = html.indexOf('The Auditor reviews the run when it ends.');
  assert.ok(well >= 0, html);
  assert.ok(audit >= 0, html);
  assert.ok(well < audit, html);
});

test('AC4: Run.tsx renders AssessmentPanel keyed by run id', T, () => {
  assert.ok(runTsx.includes('<AssessmentPanel key={r.id} run={r} />'));
});
