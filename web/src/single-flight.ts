/** Returns a runner that calls a task only when no earlier task is still pending; extra calls are dropped. */
export function singleFlight(): (task: () => Promise<void>) => Promise<void> {
  let pending = false;
  return async (task) => {
    if (pending) return;
    pending = true;
    try { await task(); }
    finally { pending = false; }
  };
}
