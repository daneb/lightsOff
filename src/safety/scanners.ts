import type { SecurityFinding } from '../contracts/schemas.ts';

/** Lightweight, dependency-free scanners over the ADDED lines of a unified diff. */

interface AddedLine {
  file: string;
  line: number;
  text: string;
}

export function addedLines(patch: string): AddedLine[] {
  const out: AddedLine[] = [];
  let file = '';
  let lineNo = 0;
  for (const raw of patch.split('\n')) {
    if (raw.startsWith('+++ ')) {
      file = raw.slice(4).replace(/^b\//, '');
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(raw);
    if (hunk) {
      lineNo = Number(hunk[1]);
      continue;
    }
    if (raw.startsWith('+') && !raw.startsWith('+++')) {
      out.push({ file, line: lineNo, text: raw.slice(1) });
      lineNo++;
    } else if (!raw.startsWith('-')) lineNo++;
  }
  return out;
}

const SECRET_PATTERNS: Array<[string, RegExp]> = [
  ['AWS access key', /\bAKIA[0-9A-Z]{16}\b/],
  ['GitHub token', /\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/],
  ['Slack token', /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/],
  ['Anthropic key', /\bsk-ant-[A-Za-z0-9_-]{20,}\b/],
  ['OpenAI-style key', /\bsk-[A-Za-z0-9]{32,}\b/],
  ['Private key', /-----BEGIN (RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/],
  ['Hardcoded credential', /\b(api[_-]?key|secret|password|passwd|token)\b\s*[:=]\s*['"][^'"\s]{12,}['"]/i],
];

const RISKY_PATTERNS: Array<{ re: RegExp; severity: SecurityFinding['severity']; cwe: string; message: string; remediation: string }> = [
  { re: /\beval\s*\(|new Function\s*\(/, severity: 'high', cwe: 'CWE-95', message: 'Dynamic code evaluation', remediation: 'Remove eval/new Function; parse data explicitly.' },
  { re: /child_process|\bexecSync\s*\(|\bexec\s*\(\s*`/, severity: 'medium', cwe: 'CWE-78', message: 'Process execution introduced', remediation: 'Use execFile with an argument array; never interpolate input.' },
  { re: /subprocess\.[a-z_]+\([^)]*shell\s*=\s*True/, severity: 'high', cwe: 'CWE-78', message: 'Shell=True subprocess', remediation: 'Pass an argument list without shell=True.' },
  { re: /\.innerHTML\s*=|dangerouslySetInnerHTML/, severity: 'medium', cwe: 'CWE-79', message: 'Raw HTML injection sink', remediation: 'Render text safely or sanitize with an allow-list sanitizer.' },
  { re: /pickle\.loads|yaml\.load\((?![^)]*SafeLoader)|unserialize\(/, severity: 'high', cwe: 'CWE-502', message: 'Unsafe deserialization', remediation: 'Use safe loaders / schema-validated JSON.' },
  { re: /\b(createHash\(['"](md5|sha1)['"]\)|hashlib\.(md5|sha1)\()/, severity: 'medium', cwe: 'CWE-327', message: 'Weak hash algorithm', remediation: 'Use SHA-256+ (or a password KDF for passwords).' },
  { re: /Math\.random\(\).*(token|secret|password|id|nonce)/i, severity: 'medium', cwe: 'CWE-338', message: 'Non-cryptographic randomness for security value', remediation: 'Use crypto.randomBytes / randomUUID.' },
  // A SQL statement shape (select…from, insert into, update…set, delete from, or a where-comparison) with a
  // concatenated or interpolated value after it. English prose that merely contains "from" isn't SQL.
  { re: /\b(select\b[^;]*?\bfrom|insert\s+into|update\s+[\w."`[\]]+\s+set|delete\s+from)\b[^;]*?(['"`]\s*\+\s*\w|\$\{)|\bwhere\s+[\w."`[\]]+\s*(=|<>|!=|<=|>=|<|>|\blike\b|\bin\b)\s*['"(]?\s*(\$\{|['"`]\s*\+)/i, severity: 'high', cwe: 'CWE-89', message: 'Possible SQL built by string concatenation', remediation: 'Use parameterized queries.' },
  { re: /rejectUnauthorized\s*:\s*false|verify\s*=\s*False|InsecureSkipVerify\s*:\s*true/, severity: 'high', cwe: 'CWE-295', message: 'TLS verification disabled', remediation: 'Keep certificate verification enabled.' },
  { re: /['"]http:\/\/(?!localhost|127\.0\.0\.1)/, severity: 'low', cwe: 'CWE-319', message: 'Plain-HTTP URL', remediation: 'Use HTTPS.' },
];

const SURFACE_PATTERNS: Array<[string, RegExp]> = [
  ['http-route', /\b(app|router|server)\.(get|post|put|patch|delete|use|route)\s*\(|@(Get|Post|Put|Delete)Mapping|@app\.(get|post|route)/],
  ['env-var', /process\.env\.[A-Z_][A-Z0-9_]*|os\.environ|os\.Getenv/],
  ['network-call', /\bfetch\s*\(|axios\.|http\.request|requests\.(get|post)|net\.Dial/],
  ['filesystem', /\bfs\.(write|rm|unlink|mkdir)|open\([^)]*['"]w/],
  ['process', /child_process|subprocess|os\/exec/],
  ['dependency', /^\s*"[@a-z0-9/._-]+"\s*:\s*"[\^~]?\d/],
];

export function secretScan(patch: string): SecurityFinding[] {
  const findings: SecurityFinding[] = [];
  for (const l of addedLines(patch)) {
    for (const [name, re] of SECRET_PATTERNS) {
      if (re.test(l.text)) {
        findings.push({ severity: 'critical', cwe: 'CWE-798', file: `${l.file}:${l.line}`, message: `${name} in added code`, remediation: 'Remove the secret; load it from a secret manager reference at runtime.' });
      }
    }
  }
  return findings;
}

export function riskyCodeScan(patch: string): SecurityFinding[] {
  const findings: SecurityFinding[] = [];
  for (const l of addedLines(patch)) {
    for (const p of RISKY_PATTERNS) {
      if (p.re.test(l.text)) findings.push({ severity: p.severity, cwe: p.cwe, file: `${l.file}:${l.line}`, message: p.message, remediation: p.remediation });
    }
  }
  return findings;
}

export interface SurfaceChange {
  kind: string;
  file: string;
  line: number;
  text: string;
}

export function surfaceDelta(patch: string): SurfaceChange[] {
  const out: SurfaceChange[] = [];
  for (const l of addedLines(patch)) {
    for (const [kind, re] of SURFACE_PATTERNS) {
      if (kind === 'dependency' && !/package\.json$|requirements\.txt$|go\.mod$|Cargo\.toml$/.test(l.file)) continue;
      if (re.test(l.text)) out.push({ kind, file: l.file, line: l.line, text: l.text.trim().slice(0, 160) });
    }
  }
  return out;
}

/** Redact secret-looking values BEFORE anything reaches the immutable ledger or an agent. */
export function redactSecrets(text: string): { text: string; redacted: number } {
  let redacted = 0;
  let out = text;
  for (const [, re] of SECRET_PATTERNS) {
    out = out.replace(new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g'), () => {
      redacted++;
      return '[REDACTED-SECRET]';
    });
  }
  return { text: out, redacted };
}
