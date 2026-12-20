import { matchesGlob } from 'node:path';

/** The placeholder in a repo's `testFileCommand`, e.g. `node --test {file}`. */
export const FILE_SLOT = '{file}';

/** The argument rules in safety/shell-args.ts, in words for the agent. */
export function shellRules(shell: string[], testGlobs: string[] = []): string {
  const globs = testGlobs.join(', ');
  return (shell.some((c) => c.includes(FILE_SLOT)) ? `{file} is exactly one repo-relative test file (${globs}), unquoted, with no other arguments. ` : '') +
    `Other commands take only test files (${globs}) or a plain test name (--test-name-pattern=slug) as arguments. ` +
    'Output may be piped into grep, head, tail, sort, uniq, wc or cat, without file names; the only redirects are 2>&1 and /dev/null.';
}

const words = (s: string) => s.trim().split(/[ \t]+/);

/**
 * A usable single-file command is plain words (no quotes, variables or shell operators) with `{file}`
 * as exactly one of them, after the program name.
 */
export function isFileCommand(command: string): boolean {
  const w = words(command);
  return w.indexOf(FILE_SLOT) > 0 && w.filter((x) => x === FILE_SLOT).length === 1 && w.every((x) => x === FILE_SLOT || /^[\w@./:=+,-]+$/.test(x));
}

/** One repo-relative file that matches the test globs: no `..`, absolute path, flag, quote, wildcard or other shell syntax. */
export function isTestFileArg(file: string, globs: string[]): boolean {
  return /^[\w@.][\w@.+/-]*\.\w+$/.test(file) && !file.split('/').some((part) => part === '..' || part === '.' || part === '') && globs.some((g) => matchesGlob(file, g));
}

/** Is this simple command exactly `template` with one allowed test file (and at most a trailing `2>&1`)? */
export function matchesFileCommand(segment: string, template: string, globs: string[]): boolean {
  const want = words(template);
  const got = words(segment);
  if (got.length === want.length + 1 && got.at(-1) === '2>&1') got.pop();
  return got.length === want.length && want.every((w, i) => (w === FILE_SLOT ? isTestFileArg(got[i], globs) : got[i] === w));
}

/** `node` flags that take no value, and ones whose value is the next word. Any other flag makes detection give up. */
const NODE_SWITCHES = new Set(['--test', '--test-only', '--test-force-exit', '--experimental-strip-types', '--experimental-transform-types', '--experimental-test-module-mocks', '--enable-source-maps', '--no-warnings']);
const NODE_VALUE_FLAGS = new Set(['--import', '--require', '-r', '--test-concurrency', '--test-timeout', '--test-reporter']);

/**
 * The single-file form of a `node --test ...` script: the same flags, with the paths replaced by `{file}`.
 * Undefined for anything that isn't plainly that, such as a script with env vars, operators or unknown flags.
 */
export function fileCommandFromNodeScript(script: string): string | undefined {
  const [program, ...rest] = words(script);
  if (program !== 'node' || !rest.includes('--test')) return undefined;
  const flags: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const w = rest[i];
    if (NODE_SWITCHES.has(w)) flags.push(w);
    else if (NODE_VALUE_FLAGS.has(w)) {
      const value = rest[++i];
      if (!value || value.startsWith('-')) return undefined;
      flags.push(w, value);
    }
    else if (w.startsWith('-')) {
      const name = w.split('=')[0];
      if (name === w || !NODE_VALUE_FLAGS.has(name)) return undefined;
      flags.push(w);
    } else if (!/^(['"]?)[\w@./*?{}[\],!-]+\1$/.test(w)) return undefined; // not a plain path or glob
  }
  const command = ['node', ...flags, FILE_SLOT].join(' ');
  return isFileCommand(command) ? command : undefined;
}
