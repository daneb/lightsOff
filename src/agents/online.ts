import { connect } from 'node:net';

/** True when at least one host accepts a TCP connection on port 443. */
export function anyReachable(hosts: string[] = ['api.anthropic.com', 'github.com'], opts: { port?: number; timeoutMs?: number } = {}): Promise<boolean> {
  const { port = 443, timeoutMs = 5_000 } = opts;
  if (!hosts.length) return Promise.resolve(false);
  return new Promise((resolve) => {
    let pending = hosts.length;
    let done = false;
    const sockets = hosts.map((host) => {
      const socket = connect({ host, port });
      socket.setTimeout(timeoutMs);
      socket.once('connect', () => finish(true));
      let failed = false;
      const fail = () => {
        socket.destroy();
        if (failed) return;
        failed = true;
        if (--pending === 0) finish(false);
      };
      socket.on('error', fail);
      socket.once('timeout', fail);
      return socket;
    });
    function finish(reachable: boolean) {
      if (done) return;
      done = true;
      for (const s of sockets) s.destroy();
      resolve(reachable);
    }
  });
}
