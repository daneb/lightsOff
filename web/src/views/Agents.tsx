import { useEffect, useState } from 'react';
import { get } from '../api';
import { Badge, Panel, ROLE_META } from '../components/ui';

export function Agents({ state }: { state: any }) {
  const [roles, setRoles] = useState<any[]>([]);
  useEffect(() => { get('/api/roles').then(setRoles); }, []);
  const cfg = state.config;
  return (
    <div className="stack">
      <Panel title="Factory configuration" right={<span className="xs dim">factory.config.json overrides these defaults</span>}>
        <div className="chips">
          <Badge tone="cyan">driver: {cfg?.drivers.default === 'manifest' ? `manifest (${state.setup.manifest?.driver?.name ?? 'unverified'})` : cfg?.drivers.default}</Badge>
          <Badge tone="green">PR ≤ {cfg?.budgets.maxChangedLines} lines / {cfg?.budgets.maxFiles} files</Badge>
          <Badge tone="violet">{cfg?.pipeline.maxParallelSlices} parallel slices</Badge>
          <Badge tone="sky">{cfg?.pipeline.maxReviewLoops} review loops</Badge>
          <Badge tone="amber">plan approval ≥ {cfg?.pipeline.planApprovalFrom}</Badge>
          <Badge tone="amber">PR approval {cfg?.pipeline.prApproval ? 'on' : 'off'}</Badge>
          <Badge tone={cfg?.sandbox.mode === 'none' ? 'red' : 'green'}>sandbox {cfg?.sandbox.mode === 'none' ? 'OFF: code runs as you' : 'on'}</Badge>
        </div>
        <div className="xs dim">Protected paths: {cfg?.protectedPaths.map((p: string) => <code key={p}>{p}</code>)}</div>
      </Panel>
      <div className="role-grid">
        {roles.map(({ role, contract, playbook }) => {
          const meta = ROLE_META[role];
          return (
            <Panel key={role} className="role" title={<><span className="agent-glyph sm" style={{ ['--c' as any]: meta?.color }}>{meta?.glyph}</span> {meta?.label ?? role} <span className="xs dim mono">v{contract.version}</span></>}>
              <p className="xs">{contract.purpose}</p>
              <div className="kv xs"><span>sees</span><span>{contract.inputs.join(', ')}</span></div>
              <div className="kv xs"><span>returns</span><span className="mono">{contract.output}</span></div>
              <div className="kv xs"><span>tools</span><span>{contract.tools.allow.join(', ') || 'none'}</span></div>
              <div className="kv xs"><span>writes</span><span className="mono">{contract.fs.write.join(' ') || 'nothing'}</span></div>
              <div className="kv xs"><span>budget</span><span>{contract.budgets.maxTurns} turns · ${contract.budgets.maxUsd}</span></div>
              <div className="chips">{contract.gates.map((g: string) => <Badge key={g} tone="sky">{g}</Badge>)}</div>
              <div className="chips">{contract.tripwires.map((t: string) => <Badge key={t} tone="red">{t}</Badge>)}</div>
              <details><summary className="xs">Playbook (industry best practice)</summary><pre className="playbook">{playbook}</pre></details>
            </Panel>
          );
        })}
      </div>
    </div>
  );
}
