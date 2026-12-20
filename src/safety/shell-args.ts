import { isTestFileArg } from '../contracts/test-file.ts';

/** Redirects that write nothing: `2>&1` and anything into /dev/null. */
const HARMLESS_REDIRECT = /(?:2>&1|[12&]?>\s*\/dev\/null)(?=\s|$)/y;
const WORD = /(?:[^\s'"\\$`<>|&;(){}*?[\]~#!]|\\.|'[^']*'|"(?:[^"\\]|\\.)*")+/ys;
const QUOTED = /\\(.)|'([^']*)'|"((?:[^"\\]|\\.)*)"/gs;

/**
 * The words of one simple command, unquoted and without harmless redirects. Undefined when it holds anything else
 * the shell would act on: another redirect, an unquoted variable or wildcard, a comment, an unclosed quote.
 */
export function shellWords(segment: string): string[] | undefined {
  const words: string[] = [];
  for (let at = 0; ;) {
    while (/\s/.test(segment[at] ?? '')) at++;
    if (at >= segment.length) return words;
    HARMLESS_REDIRECT.lastIndex = WORD.lastIndex = at;
    if (HARMLESS_REDIRECT.test(segment)) { at = HARMLESS_REDIRECT.lastIndex; continue; }
    const word = WORD.exec(segment)?.[0];
    if (!word) return undefined;
    at += word.length;
    // `a>b` and `a"b` must not pass as the word `a`.
    if (at < segment.length && !/\s/.test(segment[at])) return undefined;
    words.push(word.replace(QUOTED, (_, escaped, single, double) => escaped ?? single ?? double));
  }
}

const NAME_FILTER = /^(?:--test-name-pattern|--testNamePattern|--grep|-t|-g|-k|-run)(?:=(.*))?$/s;
/** Plain words, none starting with `-`: some runners split or re-evaluate an argument when they pass it on. */
const NAME = /^\^?\w[\w.:,/@+=-]*( \w[\w.:,/@+=-]*)*$/;

/**
 * May these arguments follow a listed command? Only ones that narrow which tests run: test files and a test name.
 * Anything else could load code (`--import`), point the command elsewhere (`--prefix`) or name another target.
 */
export function commandArgsAllowed(command: string, args: string[], testGlobs: string[]): boolean {
  const bareName = /^cargo test\b/.test(command);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--' || arg === '--watch=false' || arg === '--nocapture') continue;
    const filter = NAME_FILTER.exec(arg);
    if (filter) {
      if (!NAME.test(filter[1] ?? args[++i] ?? '')) return false;
    } else if (!(bareName && /^\w[\w:]*$/.test(arg)) && (arg.startsWith('@') || !isTestFileArg(arg, testGlobs))) return false;
  }
  return true;
}

/** Flags of the output filters that read only their input. Any other word could be a file to read or write. */
const FILTER_ARG: Record<string, RegExp> = {
  head: /^(-[nc]?[+-]?\d+|-[nc]|\+?\d+)$/,
  tail: /^(-[nc]?[+-]?\d+|-[nc]|\+?\d+)$/,
  sort: /^(-[bdfghinrRuVs]+|-k[\d.,]+)$/,
  uniq: /^-[cdiu]+$/,
  wc: /^-[clmwL]+$/,
  cat: /^-[AbeEnstTuv]+$/,
};

/** One pattern and no files, file lists or recursion. */
function grepAllowed(args: string[]): boolean {
  let bare = 0;
  let flagged = 0;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith('-')) { bare++; continue; }
    if (/^-\d+$/.test(arg) || /^--(colou?r(=\w+)?|line-buffered|(after-|before-)?context=\d+|max-count=\d+)$/.test(arg)) continue;
    const m = /^-([abcEFGhHiLlnoPqsUvwxz]*)([ABCme]?)(.*)$/s.exec(arg);
    if (!m || (!m[2] && m[3])) return false;
    if (!m[2]) continue;
    const value = m[3] || args[++i];
    if (value === undefined || (m[2] !== 'e' && !/^\d+$/.test(value))) return false;
    if (m[2] === 'e') flagged++;
  }
  return bare + Math.min(flagged, 1) === 1;
}

/** Is this command a filter that can only read what is piped into it? */
export function isSafeFilter(segment: string): boolean {
  const [name, ...args] = shellWords(segment) ?? [];
  if (name === 'grep' || name === 'egrep') return grepAllowed(args);
  if (name === 'true') return !args.length;
  if (name === 'tee') return args.length === 1 && args[0] === '/dev/null';
  return !!name && Object.hasOwn(FILTER_ARG, name) && args.every((a) => FILTER_ARG[name].test(a));
}
