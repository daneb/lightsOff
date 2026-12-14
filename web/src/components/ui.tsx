import { Fragment, type ReactNode } from 'react';

export const ROLE_META: Record<string, { label: string; glyph: string; color: string }> = {
  analyst: { label: 'Analyst', glyph: '◎', color: 'var(--violet)' },
  supervisor: { label: 'Supervisor', glyph: '◈', color: 'var(--cyan)' },
  'spec-writer': { label: 'Spec', glyph: '✎', color: 'var(--sky)' },
  architect: { label: 'Architect', glyph: '⌬', color: 'var(--violet)' },
  'test-engineer': { label: 'Tests', glyph: '◇', color: 'var(--amber)' },
  developer: { label: 'Developer', glyph: '⟨⟩', color: 'var(--cyan)' },
  reviewer: { label: 'Review', glyph: '◉', color: 'var(--sky)' },
  security: { label: 'Security', glyph: '⛨', color: 'var(--red)' },
  integrator: { label: 'Integrate', glyph: '⇪', color: 'var(--green)' },
  auditor: { label: 'Audit', glyph: '☰', color: 'var(--violet)' },
};

/** "45s", "12m 05s", "1h 02m 05s". Rounds to whole seconds first, so it never prints "60s". */
export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000)) || 0;
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  if (h) return `${h}h ${pad(m)}m ${pad(s)}s`;
  return m ? `${m}m ${pad(s)}s` : `${s}s`;
}

export const formatUsd = (usd: number, digits = 2) => `$${usd.toFixed(digits)}`;

export function Panel({ title, right, children, className = '' }: { title?: ReactNode; right?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={`panel ${className}`}>
      {(title || right) && (
        <header className="panel-h">
          <h3>{title}</h3>
          <div>{right}</div>
        </header>
      )}
      {children}
    </section>
  );
}

export function Badge({ tone = 'muted', children }: { tone?: string; children: ReactNode }) {
  return <span className={`badge ${tone}`}>{children}</span>;
}

export const statusTone = (s?: string) =>
  ({ running: 'cyan', passed: 'green', completed: 'green', done: 'green', verified: 'green', failed: 'red', halted: 'red', blocked: 'red', rejected: 'red', 'awaiting-approval': 'amber', 'needs-info': 'amber', 'spec-review': 'amber', queued: 'sky', scoping: 'sky', probing: 'cyan', interviewing: 'violet' } as Record<string, string>)[s ?? ''] ?? 'muted';

export function Stat({ label, value, sub, tone }: { label: string; value: ReactNode; sub?: ReactNode; tone?: string }) {
  return (
    <div className={`stat ${tone ?? ''}`}>
      <div className="stat-l">{label}</div>
      <div className="stat-v">{value}</div>
      {sub && <div className="stat-s">{sub}</div>}
    </div>
  );
}

export function Meter({ value, max = 100, tone = 'cyan' }: { value: number; max?: number; tone?: string }) {
  return (
    <div className="meter">
      <div className={`meter-f ${tone}`} style={{ width: `${Math.min(100, (value / max) * 100)}%` }} />
    </div>
  );
}

/** Minimal, safe markdown → React (no innerHTML): headings, lists, **bold**, `code`, ``` fenced blocks. */
export function Md({ text }: { text: string }) {
  const inline = (s: string) =>
    s.split(/(\*\*[^*]+\*\*|`[^`]+`)/g).map((part, i) =>
      part.startsWith('**') && part.endsWith('**') ? <strong key={i}>{part.slice(2, -2)}</strong> : part.startsWith('`') && part.endsWith('`') ? <code key={i}>{part.slice(1, -1)}</code> : <Fragment key={i}>{part}</Fragment>,
    );
  const blocks: ReactNode[] = [];
  let list: { ordered: boolean; items: string[] } | null = null;
  const flush = () => {
    if (!list) return;
    const items = list.items.map((it, i) => <li key={i}>{inline(it)}</li>);
    blocks.push(list.ordered ? <ol key={blocks.length}>{items}</ol> : <ul key={blocks.length}>{items}</ul>);
    list = null;
  };
  let fence: string[] | null = null;
  for (const line of text.split('\n')) {
    if (/^\s*```/.test(line)) {
      if (fence) { blocks.push(<pre key={blocks.length} className="md-pre">{fence.join('\n')}</pre>); fence = null; }
      else { flush(); fence = []; }
      continue;
    }
    if (fence) { fence.push(line); continue; }
    const ul = /^\s*[-*]\s+(.*)/.exec(line);
    const ol = /^\s*\d+\.\s+(.*)/.exec(line);
    if (ul || ol) {
      const ordered = !!ol;
      if (!list || list.ordered !== ordered) { flush(); list = { ordered, items: [] }; }
      list.items.push((ul ?? ol)![1]);
      continue;
    }
    flush();
    const h = /^(#{1,3})\s+(.*)/.exec(line);
    if (h) blocks.push(<div key={blocks.length} className={`md-h${h[1].length}`}>{inline(h[2])}</div>);
    else if (line.trim()) blocks.push(<p key={blocks.length}>{inline(line)}</p>);
  }
  if (fence) blocks.push(<pre key={blocks.length} className="md-pre">{fence.join('\n')}</pre>);
  flush();
  return <div className="md">{blocks}</div>;
}

export function Json({ value }: { value: unknown }) {
  return <pre className="json">{JSON.stringify(value, null, 2)}</pre>;
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="empty">{children}</div>;
}
