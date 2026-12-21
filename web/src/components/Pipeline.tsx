import { ROLE_META } from './ui';

/** Inline styling for an interrupted (usage-limit) stage: amber, distinct from failed red. */
const interruptedStyle = { color: 'var(--amber)', borderColor: 'var(--amber)' };

/** The run's stage chain: planned stages with live status, slices fanned out. */
export function Pipeline({ run, compact = false }: { run: any; compact?: boolean }) {
  const planned: string[] = run.plannedStages ?? [];
  const statusFor = (role: string) => {
    if (role === 'integrator') {
      if (run.integration) return 'passed';
      if (run.status === 'awaiting-approval') return 'waiting';
      return run.stages.some((s: any) => s.role === 'security' && s.status === 'passed') && run.status === 'running' ? 'running' : run.status === 'completed' ? 'passed' : 'pending';
    }
    if (role === 'auditor') return run.audit ? 'passed' : run.status === 'interrupted' ? 'skipped' : run.endedAt ? 'failed' : 'pending';
    const st = run.stages.filter((s: any) => s.role === role);
    if (!st.length) return run.endedAt ? 'skipped' : 'pending';
    if (st.some((s: any) => s.status === 'halted')) return 'halted';
    if (st.some((s: any) => s.status === 'running')) return 'running';
    if (st.some((s: any) => s.status === 'interrupted') && !st.some((s: any) => s.status === 'passed')) return 'interrupted';
    if (st.some((s: any) => s.status === 'failed') && !st.some((s: any) => s.status === 'passed')) return 'failed';
    return st.at(-1).status;
  };
  return (
    <div className={`pipeline ${compact ? 'compact' : ''}`}>
      {planned.map((role, i) => {
        const s = statusFor(role);
        const meta = ROLE_META[role] ?? { label: role, glyph: '•', color: 'var(--muted)' };
        const loops = run.stages.filter((x: any) => x.role === role).length;
        return (
          <div key={role} className="pipe-step">
            {i > 0 && <div className={`pipe-link ${s !== 'pending' && s !== 'skipped' ? 'lit' : ''}`} />}
            <div className={`pipe-node ${s}`} style={s === 'interrupted' ? interruptedStyle : { ['--c' as any]: meta.color }} title={`${meta.label}: ${s}`}>
              <span className="glyph">{meta.glyph}</span>
              {loops > 1 && <span className="loops">×{loops}</span>}
            </div>
            {!compact && <div className="pipe-label">{meta.label}</div>}
          </div>
        );
      })}
    </div>
  );
}
