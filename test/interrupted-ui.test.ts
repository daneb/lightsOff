import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const T = { timeout: 10_000 };
const runTsx = readFileSync(new URL('../web/src/views/Run.tsx', import.meta.url), 'utf8');
const pipelineTsx = readFileSync(new URL('../web/src/components/Pipeline.tsx', import.meta.url), 'utf8');
const stylesCss = readFileSync(new URL('../web/src/styles.css', import.meta.url), 'utf8');

const interruptedAt = runTsx.indexOf('Interrupted: driver usage limit');
const interruptedBlock = runTsx.slice(Math.max(0, interruptedAt - 400), interruptedAt + 600);

test('AC6: Run view has an "Interrupted: driver usage limit" banner', T, () => {
  assert.notEqual(interruptedAt, -1, 'Run.tsx should contain the text "Interrupted: driver usage limit"');
});

test('AC6: the interrupted banner is amber, not red', T, () => {
  assert.match(interruptedBlock, /banner amber[^]*Interrupted: driver usage limit/);
  assert.doesNotMatch(interruptedBlock, /banner red[^"`]*"?>\s*<strong>Interrupted/);
});

test('AC6: the interrupted banner is shown for runs with status interrupted', T, () => {
  assert.match(runTsx, /r\.status === 'interrupted'/);
});

test('AC6: the interrupted banner shows the usage-limit reset time', T, () => {
  assert.match(interruptedBlock, /r\.usageLimit\??\.resetAt/);
});

test('AC6: the interrupted banner links to the superseding run only when superseded', T, () => {
  assert.match(interruptedBlock, /r\.supersededBy\s*(&&|\?)/);
  assert.match(interruptedBlock, /runs\/\$\{r\.supersededBy\}/);
});

test('AC6/AC8: a run that failed for another reason still shows the red "Run failed" banner', T, () => {
  assert.match(runTsx, /r\.status === 'failed' && r\.haltReason \? <div className="banner red"><strong>Run failed\.<\/strong>/);
});

test('AC7: Pipeline maps an interrupted stage to the interrupted status', T, () => {
  assert.match(pipelineTsx, /s\.status === 'interrupted'/);
  assert.match(pipelineTsx, /return 'interrupted'/);
});

test('AC7: Pipeline checks interrupted before falling back to failed', T, () => {
  const interruptedIdx = pipelineTsx.indexOf("s.status === 'interrupted'");
  const failedIdx = pipelineTsx.indexOf("s.status === 'failed'");
  assert.ok(interruptedIdx !== -1 && interruptedIdx < failedIdx, 'interrupted check should come before the failed check');
});

test('AC7: an interrupted stage is styled distinctly from failed (amber)', T, () => {
  const styledInPipeline = /interrupted[^\n]*amber|amber[^\n]*interrupted/.test(pipelineTsx);
  const styledInCss = /\.pipe-node\.interrupted\s*\{/.test(stylesCss);
  assert.ok(styledInPipeline || styledInCss, 'interrupted pipe-node needs its own (amber) styling');
});

test('AC7/AC8: a stage that failed for another reason is still shown as failed', T, () => {
  assert.match(pipelineTsx, /s\.status === 'failed'[^\n]*return 'failed'/);
});
