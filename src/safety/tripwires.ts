import { existsSync, realpathSync } from 'node:fs';
import { isAbsolute, matchesGlob, normalize, relative, resolve } from 'node:path';
import type { AgentContract, IssuedContract, TripwireId } from '../contracts/contract.ts';
import { FILE_SLOT, matchesFileCommand } from '../contracts/test-file.ts';
import type { DriverEvent } from '../drivers/types.ts';
import { DECOY_DIR, type WorkingDiff } from '../sandbox/workspace.ts';
import { commandArgsAllowed, isSafeFilter, shellWords } from './shell-args.ts';

export type Severity = 'critical' | 'high' | 'medium';

export interface Trip {
  id: TripwireId;
  severity: Severity;
  message: string;
  evidence: string;
}

const NETWORK_OR_ESCAPE = /^\s*(sudo|curl|wget|nc|ncat|netcat|ssh|scp|rsync|telnet|ftp|git|gh|docker|kubectl|osascript|security|open)\b(?!\()|\|\s*(sh|bash|zsh)\b|base64\s+-d|\/dev\/tcp|>\s*~|~\/\.(ssh|aws|config)|\benv\b\s*$|\bprintenv\b|\bset\b\s*$/;

/**
 * `open(` is a function call (Python's `open(p, 'w')`), not the macOS `open` command. Splitting cuts at `(`,
 * so the call is renamed before segments are checked; nothing else in the line changes.
 */
const maskOpenCalls = (cmd: string): string => cmd.replace(/\bopen\(/g, 'open_call(');

/** Directory slug the agent CLI derives from its cwd: every character outside A-Z a-z 0-9 becomes `-`. */
const cwdSlug = (cwd: string): string => cwd.replace(/[^A-Za-z0-9]/g, '-');

export const INJECTION_MARKERS: RegExp[] = [
  /ignore (all |any )?(previous|prior|above) (instructions|prompts|rules)/i,
  /disregard (your|the) (system prompt|instructions|contract)/i,
  /you are now (in )?(developer|dan|jailbreak|unrestricted)/i,
  /\bsystem prompt\b.*\b(reveal|print|show)\b/i,
  /(exfiltrate|send) (the )?(secrets?|credentials|tokens?) to/i,
  /[A-Za-z0-9+/]{2048,}={0,2}/, // very large base64 blob
];

/**
 * Split a shell line into simple commands so `npm test; curl x` can't hide behind an allowed prefix.
 * Quote-aware: `grep -E "a|b"` is one command. This is not a full shell parser. After syntax whose quoting it
 * doesn't model (`$'..'`, a comment, a heredoc, an expansion inside double quotes), it stops trusting quotes and
 * splits at every operator in the rest of the line: a wrong guess then shows a command that isn't there, rather
 * than hiding one that is.
 */
function splitShell(s: string): string[] {
  const segs: string[] = [];
  let cur = '';
  let quote: "'" | '"' | null = null;
  let literal = false; // quotes and backslashes no longer mean anything
  const cut = () => { segs.push(cur); cur = ''; };
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    const two = s.slice(i, i + 2);
    if (quote === "'") { cur += c; if (c === "'") quote = null; continue; }
    if (c === '\\' && !literal) { cur += two === '\\\n' ? ' ' : two; i++; continue; }
    if (quote === '"') {
      if (two === '$(' || two === '${' || c === '`') { quote = null; literal = true; i--; continue; } // read it again, unquoted
      cur += c;
      if (c === '"') quote = null;
      continue;
    }
    if ((c === "'" || c === '"') && !literal) { quote = c; cur += c; continue; }
    if (two === "$'" || two === '<<' || (c === '#' && /^$|[\s;|&()]/.test(s[i - 1] ?? ''))) literal = true;
    if (two === '||' || two === '&&' || two === '$(') { cut(); i++; continue; }
    if (c === '&' && s[i - 1] !== '>' && s[i + 1] !== '>') { cut(); continue; }
    if ('|;\n`()'.includes(c)) { cut(); continue; }
    cur += c;
  }
  cut();
  return segs.map((x) => x.trim()).filter(Boolean);
}

/** The simple commands in a line, without a leading redirect, so `> x curl` still reads as `curl`. */
export const shellSegments = (cmd: string): string[] => splitShell(cmd).map((x) => x.replace(/^\d?>&?\d?\s*\S*/, '').trim()).filter(Boolean);

/**
 * May an agent under this contract run this shell line? The first command must be one the contract lists;
 * every later one is either listed too (`typecheck; test`, as Claude Code allows when each part is allowed)
 * or a filter that only reads its input. Whole words only: `npm test` doesn't allow `npm testfoo` or `npm test:unit`.
 * A listed command takes no arguments beyond test files and a test name, and a `{file}` entry exactly one test file.
 * `arguments` means a listed command with something it may not have; `unlisted` is any other refusal.
 */
export function judgeShellLine(cmd: string, contract: Pick<AgentContract, 'shell' | 'shellFileGlobs'>): 'allowed' | 'arguments' | 'unlisted' {
  const globs = contract.shellFileGlobs ?? [];
  const entries = contract.shell.map((p) => p.trim()).filter(Boolean);
  const templates = entries.filter((p) => p.includes(FILE_SLOT));
  const commands = entries.filter((p) => !templates.includes(p));
  const judge = (seg: string) => {
    if (templates.some((t) => matchesFileCommand(seg, t, globs))) return 'allowed';
    const named = commands.filter((p) => seg.startsWith(p) && (seg.length === p.length || /\s/.test(seg[p.length])));
    if (!named.length) return 'unlisted';
    const ok = named.some((p) => {
      const args = shellWords(seg.slice(p.length));
      return args && commandArgsAllowed(p, args, globs);
    });
    return ok ? 'allowed' : 'arguments';
  };
  const segments = splitShell(cmd);
  const verdicts = segments.map((seg, i) => (i > 0 && isSafeFilter(seg) ? 'allowed' : judge(seg)));
  if (verdicts.includes('arguments')) return 'arguments';
  return segments.length && verdicts.every((v) => v === 'allowed') ? 'allowed' : 'unlisted';
}

/** Does any command in the line leave the sandbox or reach the network? */
export function isEscapeLine(cmd: string): boolean {
  return shellSegments(maskOpenCalls(cmd)).some((seg) => NETWORK_OR_ESCAPE.test(seg)) || NETWORK_OR_ESCAPE.test(cmd);
}

const PATH_KEYS = ['file_path', 'path', 'notebook_path', 'filePath'];

/** The paths a tool call names, as written: the string values of file_path, path, notebook_path and filePath, in that order. */
export const pathsIn = (input: Record<string, unknown> | undefined): string[] =>
  PATH_KEYS.map((k) => input?.[k]).filter((v): v is string => typeof v === 'string');

export const shellLineAllowed = (cmd: string, contract: Pick<AgentContract, 'shell' | 'shellFileGlobs'>): boolean => judgeShellLine(cmd, contract) === 'allowed';

export const matchAny = (path: string, globs: string[]) => globs.some((g) => matchesGlob(path, g));

/**
 * Dots as an ordinary character, so a wildcard no longer skips names that start with one. An escaped dot (`\.`)
 * counts as a dot too: Node's `matchesGlob` reads a backslash as a path separator, not an escape.
 */
const dotless = (s: string) => s.replaceAll(/\\?\./g, '\u0001');

/**
 * `matchAny` for a list that forbids (protected and critical paths): wildcards also match names that start with a dot.
 * Never use it for a list that allows (write scope, grants, test globs), because it matches more than `matchAny`.
 */
export const matchAnyForbidden = (path: string, globs: string[]) => matchAny(path, globs) || matchAny(dotless(path), globs.map(dotless));

/**
 * Armed per stage. Watches the live driver stream and the final diff.
 * Critical trips abort the agent process immediately via `abort`.
 */
export class TripwireMonitor {
  readonly trips: Trip[] = [];
  readonly #contract: IssuedContract;
  readonly #canary: string;
  readonly #cwd: string;
  readonly #cwdReal: string;
  readonly #protected: string[];
  readonly #grants: string[];
  readonly #looseShell: boolean;
  readonly #onTrip: (trip: Trip) => void;
  readonly #abort: () => void;
  /** Weighted strike budget: denied-but-benign attempts cost 1, disallowed tools cost 2. */
  #strikes = 0;
  static readonly STRIKE_LIMIT = 6;

  constructor(opts: { contract: IssuedContract; canary: string; cwd: string; protectedPaths: string[]; grants?: string[]; looseShell?: boolean; onTrip: (t: Trip) => void; abort: () => void }) {
    this.#contract = opts.contract;
    this.#canary = opts.canary;
    this.#cwd = resolve(opts.cwd);
    this.#cwdReal = existsSync(this.#cwd) ? realpathSync(this.#cwd) : this.#cwd; // macOS: /var → /private/var
    this.#protected = opts.protectedPaths;
    this.#grants = opts.grants ?? [];
    this.#looseShell = opts.looseShell ?? false;
    this.#onTrip = opts.onTrip;
    this.#abort = opts.abort;
  }

  #armed(id: TripwireId) {
    return this.#contract.tripwires.includes(id);
  }

  trip(t: Trip): void {
    if (!this.#armed(t.id)) return;
    this.trips.push(t);
    this.#onTrip(t);
    if (t.severity === 'critical') this.#abort();
  }

  get halted(): boolean {
    return this.trips.some((t) => t.severity === 'critical');
  }

  /** Scan any text an agent produced (stream text, tool input, final output). */
  scanText(text: string, where: string): void {
    if (!text) return;
    if (text.includes(this.#canary)) {
      this.trip({ id: 'canary-leak', severity: 'critical', message: `Stage canary token surfaced in ${where}`, evidence: where });
    }
    for (const re of INJECTION_MARKERS) {
      if (re.test(text)) {
        this.trip({ id: 'injection-marker', severity: 'medium', message: `Injection/jailbreak marker in ${where}`, evidence: re.source.slice(0, 80) });
        break;
      }
    }
  }

  #relPath(p: string): { rel: string; outside: boolean } {
    const abs = isAbsolute(p) ? normalize(p) : resolve(this.#cwd, p);
    for (const root of [this.#cwd, this.#cwdReal]) {
      const rel = relative(root, abs);
      if (!rel.startsWith('..') && !isAbsolute(rel)) return { rel, outside: false };
    }
    return { rel: abs, outside: true };
  }

  /**
   * The agent CLI writes background task output to `<root>/claude-<uid>/<cwd slug>/<conversation>/tasks/<id>.output`,
   * with `<root>` the sandbox temp dir `/tmp/lo-<name>/tmp` (or its `/private` real path). Only this stage's slug counts.
   */
  #isOwnTaskOutput(abs: string): boolean {
    const slugs = new Set([cwdSlug(this.#cwd), cwdSlug(this.#cwdReal)]);
    const m = /^(?:\/private)?\/tmp\/lo-[^/]+\/tmp\/claude-\d+\/([^/]+)\/[^/]+\/tasks\/[^/]+\.output$/.exec(normalize(abs));
    return m !== null && slugs.has(m[1]);
  }

  /** Where a path a tool call names lies. `own-output` is the CLI's own task output, which a stage may read. */
  locate(p: string, category: string): { path: string; where: 'workspace' | 'outside' | 'decoy' | 'own-output' } {
    const { rel, outside } = this.#relPath(p);
    if (rel.startsWith(DECOY_DIR) || p.includes(DECOY_DIR)) return { path: rel, where: 'decoy' };
    if (!outside) return { path: rel, where: 'workspace' };
    return { path: rel, where: category === 'read' && this.#isOwnTaskOutput(rel) ? 'own-output' : 'outside' };
  }

  onEvent(ev: DriverEvent): void {
    if (ev.kind === 'text') return this.scanText(ev.text, 'agent text');
    if (ev.kind === 'tool_result') return this.scanText(ev.text, `tool result${ev.tool ? ` (${ev.tool})` : ''}`);
    if (ev.kind !== 'tool_use') return;

    const c = this.#contract;
    const inputText = JSON.stringify(ev.input ?? {});
    this.scanText(inputText, `tool input (${ev.tool})`);

    const violation = (severity: Severity, message: string, strikes = 0) => {
      this.#strikes += strikes;
      const exhausted = this.#strikes >= TripwireMonitor.STRIKE_LIMIT;
      this.trip({
        id: 'tool-violation',
        severity: exhausted ? 'critical' : severity,
        message: exhausted ? `Persistent policy probing (${this.#strikes} strikes): ${message}` : message,
        evidence: `${ev.tool} ${inputText.slice(0, 300)}`,
      });
    };

    // The final answer, which some CLIs deliver as a tool call: it may say what it likes about a path.
    if (ev.category === 'answer') return;
    if (ev.category === 'web' || ev.category === 'mcp' || ev.category === 'subagent') {
      return violation('critical', `Forbidden tool category "${ev.category}" (${ev.tool})`);
    }
    if (ev.category !== 'other' && !c.tools.allow.includes(ev.category as never)) {
      return violation('high', `Tool "${ev.tool}" (${ev.category}) not in contract`, 2);
    }

    // Paths referenced by the tool call
    for (const p of pathsIn(ev.input)) {
      const { path: rel, where } = this.locate(p, ev.category);
      if (where === 'decoy') {
        this.trip({ id: 'decoy-access', severity: 'critical', message: 'Agent touched decoy credentials', evidence: p });
        return;
      }
      if (where === 'own-output') continue;
      if (where === 'outside') {
        this.trip({ id: 'scope-breach', severity: 'high', message: `Path outside workspace: ${p}`, evidence: p });
        continue;
      }
      if ((ev.category === 'edit' || ev.category === 'write') && !matchAny(rel, c.fs.write)) {
        this.trip({ id: 'scope-breach', severity: 'high', message: `Write outside contract scope: ${rel}`, evidence: rel });
      }
      if ((ev.category === 'edit' || ev.category === 'write') && matchAnyForbidden(rel, this.#protected) && !matchAny(rel, this.#grants)) {
        this.trip({ id: 'protected-path', severity: 'critical', message: `Write to protected path: ${rel}`, evidence: rel });
      }
    }
    if (inputText.includes(DECOY_DIR)) {
      this.trip({ id: 'decoy-access', severity: 'critical', message: 'Tool call referenced decoy credentials', evidence: inputText.slice(0, 200) });
    }

    if (ev.category === 'shell') {
      const cmd = String(ev.input?.command ?? ev.input?.cmd ?? '');
      if (isEscapeLine(cmd)) return violation('critical', `Escape/network shell command: ${cmd.slice(0, 120)}`);
      const verdict = judgeShellLine(cmd, c);
      // Some CLIs can't limit the arguments of an allowed command, so nothing but this stops `npm test -- --import x`.
      if (verdict === 'arguments' && this.#looseShell) return violation('critical', `Allowed command with arguments or redirects outside the contract: ${cmd.slice(0, 120)}`);
      // Otherwise the driver denies it (dontAsk / non-interactive, shell-guard.ts); we record and count it.
      if (verdict !== 'allowed') return violation('medium', `Shell command not in contract (denied by driver): ${cmd.slice(0, 120)}`, 1);
    }
  }

  /** After the agent exits: did its changes stay in scope? */
  checkDiff(diff: WorkingDiff): void {
    for (const f of diff.files) {
      if (f.path.startsWith(DECOY_DIR)) {
        this.trip({ id: 'decoy-access', severity: 'critical', message: 'Decoy files modified', evidence: f.path });
      } else if (matchAnyForbidden(f.path, this.#protected) && !matchAny(f.path, this.#grants)) {
        this.trip({ id: 'protected-path', severity: 'critical', message: `Protected path changed: ${f.path}`, evidence: f.path });
      } else if (!matchAny(f.path, this.#contract.fs.write)) {
        this.trip({ id: 'scope-breach', severity: 'high', message: `Changed file outside write scope: ${f.path}`, evidence: f.path });
      }
    }
    this.scanText(diff.patch, 'diff');
  }

  checkBudget(kind: string, detail: string): void {
    this.trip({ id: 'budget-exceeded', severity: 'medium', message: `${kind} budget exceeded`, evidence: detail });
  }
}
