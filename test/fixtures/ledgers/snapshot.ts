/** The history a person sees for one ledger. `any`, because it is also used on the state of other lightsOff versions. */
export function snapshot(state: any) {
  const values = (o: object): any[] => Object.values(o);
  return {
    head: state.head,
    setup: state.setup.status,
    works: values(state.works).map((w) => ({ id: w.id, title: w.title, status: w.status, runIds: w.runIds, messages: w.messages.length })),
    runs: values(state.runs).map((r) => ({
      id: r.id, workId: r.workId, status: r.status, startedAt: r.startedAt, endedAt: r.endedAt, haltReason: r.haltReason ?? null, costUsd: r.costUsd, audited: Boolean(r.audit),
      slices: r.slices.map((s: any) => ({ id: s.id, status: s.status, changedLines: s.changedLines ?? null, files: s.files ?? null })),
      stages: r.stages.map((s: any) => ({ role: s.role, sliceId: s.sliceId, status: s.status, contractHash: s.contractHash, tools: s.tools, tokens: s.tokens, gates: s.gates.map((g: any) => `${g.gate}: ${g.passed ? 'passed' : 'failed'}`) })),
      trips: r.trips.map((t: any) => ({ id: t.id, severity: t.severity, message: t.message })),
    })),
  };
}
