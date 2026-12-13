// License policy for lightsOff. Run with `pnpm check:licenses`; exits non-zero on a violation.
//
// 1. Every direct dependency (runtime, UI and tooling we chose) is MIT or Apache-2.0.
// 2. Everything that ships (runtime dependencies, and what the UI bundle contains) is MIT or Apache-2.0.
// 3. Transitive build-only tooling may also use a short list of other permissive licenses.
//    Those packages never run in the factory and are never bundled into the UI.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dirname, '..');
const SHIPPED_OK = new Set(['MIT', 'Apache-2.0']);
const BUILD_ONLY_OK = new Set([...SHIPPED_OK, 'ISC', 'BSD-2-Clause', 'BSD-3-Clause', '0BSD', 'MPL-2.0']);
// Packages compiled into web/dist (React and its scheduler). They are devDependencies only because
// the UI is bundled at build time.
const BUNDLED = new Set(['react', 'react-dom', 'scheduler']);

type Entry = { name: string; versions: string[] };
const list = (prod: boolean): Record<string, Entry[]> =>
  JSON.parse(execFileSync('pnpm', ['licenses', 'list', '--json', ...(prod ? ['--prod'] : [])], { cwd: ROOT, encoding: 'utf8' }));

const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const direct = new Set([...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.devDependencies ?? {})]);
const prod = new Set(Object.values(list(true)).flat().map((e) => e.name));

const problems: string[] = [];
const rows: string[] = [];
for (const [license, entries] of Object.entries(list(false))) {
  for (const { name, versions } of entries) {
    const shipped = prod.has(name) || BUNDLED.has(name);
    const kind = shipped ? 'shipped' : direct.has(name) ? 'direct' : 'build-only';
    const ok = kind === 'build-only' ? BUILD_ONLY_OK.has(license) : SHIPPED_OK.has(license);
    if (!ok) problems.push(`${name}@${versions.join(',')} is ${license} (${kind}): allowed here are ${[...(kind === 'build-only' ? BUILD_ONLY_OK : SHIPPED_OK)].join(', ')}`);
    if (kind !== 'build-only' || !SHIPPED_OK.has(license)) rows.push(`  ${kind.padEnd(10)} ${license.padEnd(12)} ${name}`);
  }
}

console.log('lightsOff license policy: shipped and direct dependencies are MIT or Apache-2.0.\n');
console.log(rows.sort().join('\n'));
if (problems.length) {
  console.error(`\n✖ ${problems.length} license violation(s):\n  ${problems.join('\n  ')}`);
  process.exit(1);
}
console.log('\n✔ license policy holds');
