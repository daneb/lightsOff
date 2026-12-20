import { createServer, request, type IncomingMessage, type ServerResponse } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { timingSafeEqual } from 'node:crypto';

/** `example.com`, `*.example.com` or `localhost:4000`. Without a port, HTTPS only. */
export function hostAllowed(host: string, port: number, allow: string[]): boolean {
  const name = host.toLowerCase();
  return allow.some((rule) => {
    const [, want, wantPort] = /^(.*?)(?::(\d+))?$/.exec(rule.toLowerCase())!;
    if (port !== Number(wantPort ?? 443)) return false;
    return want.startsWith('*.') ? name.endsWith(want.slice(1)) : name === want;
  });
}

export interface GatewayOptions {
  /** Hosts the sandbox may reach. Empty: none. */
  hosts: string[];
  /** Handles `factory-run`: streams output and ends the response. Absent: no commands. */
  run?: { token: string; handle: (argv: string[], res: ServerResponse, gone: AbortSignal) => Promise<void> };
  onDenied?: (target: string) => void;
  /** Listen on a socket file (Linux, where the sandbox's network is private) instead of a local port. */
  socket?: string;
  env?: NodeJS.ProcessEnv;
}

export interface Gateway { port: number; close: () => void }

const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/**
 * A sandboxed run's only way out: an HTTP(S) proxy that connects to listed hosts and refuses the rest, plus the
 * endpoint behind `factory-run`. It never reads HTTPS traffic. One per run, closed with it.
 */
export async function openGateway(opts: GatewayOptions): Promise<Gateway> {
  const env = opts.env ?? process.env;
  const upstreamUrl = env.HTTPS_PROXY ?? env.https_proxy;
  const upstream = upstreamUrl ? new URL(upstreamUrl) : undefined;
  const sockets = new Set<Socket>();
  const deny = (target: string) => opts.onDenied?.(target);

  const server = createServer((req, res) => {
    void (async () => {
      if (req.url === '/run' && req.method === 'POST') return runCommand(req, res);
      // Plain-HTTP proxying, for a driver pointed at a local model gateway.
      let url: URL;
      try { url = new URL(req.url ?? ''); } catch { res.writeHead(404).end(); return; }
      const port = Number(url.port || 80);
      if (url.protocol !== 'http:' || !hostAllowed(url.hostname, port, opts.hosts)) { deny(`${url.hostname}:${port}`); res.writeHead(403).end('blocked by the factory sandbox\n'); return; }
      const up = request(url, { method: req.method, headers: req.headers }, (r) => { res.writeHead(r.statusCode ?? 502, r.headers); r.pipe(res); });
      up.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
      req.pipe(up);
    })().catch(() => res.destroy());
  });

  async function runCommand(req: IncomingMessage, res: ServerResponse) {
    const given = (req.headers.authorization ?? '').replace(/^Bearer /, '');
    if (!opts.run || !same(given, opts.run.token)) { res.writeHead(403).end('not allowed'); return; }
    let body = '';
    for await (const chunk of req) { body += chunk; if (body.length > 64_000) { res.writeHead(413).end('too long'); return; } }
    let argv: unknown;
    try { argv = JSON.parse(body); } catch { /* refused below */ }
    if (!Array.isArray(argv) || !argv.every((a) => typeof a === 'string')) { res.writeHead(400).end('bad request'); return; }
    const gone = new AbortController();
    res.on('close', () => gone.abort());
    await opts.run.handle(argv, res, gone.signal);
  }

  server.on('connect', (req: IncomingMessage, client: Socket, head: Buffer) => {
    client.on('error', () => client.destroy());
    const m = /^([\w.-]+):(\d+)$/.exec(req.url ?? '');
    if (!m || !hostAllowed(m[1], Number(m[2]), opts.hosts)) {
      deny(req.url ?? '?');
      client.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    const up = upstream ? connect(Number(upstream.port || 80), upstream.hostname) : connect(Number(m[2]), m[1]);
    sockets.add(up);
    up.on('close', () => { sockets.delete(up); client.destroy(); });
    client.on('close', () => up.destroy());
    up.on('error', () => client.destroy());
    up.on('connect', () => {
      if (upstream) {
        const auth = upstream.username ? `Proxy-Authorization: Basic ${Buffer.from(`${decodeURIComponent(upstream.username)}:${decodeURIComponent(upstream.password)}`).toString('base64')}\r\n` : '';
        up.write(`CONNECT ${req.url} HTTP/1.1\r\nHost: ${req.url}\r\n${auth}\r\n`); // its answer goes straight to the client
      } else client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) up.write(head);
      up.pipe(client);
      client.pipe(up);
    });
  });
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });

  await new Promise<void>((done, fail) => {
    server.on('error', fail);
    if (opts.socket) server.listen(opts.socket, done);
    else server.listen(0, '127.0.0.1', done);
  });
  return {
    port: opts.socket ? 0 : (server.address() as AddressInfo).port,
    close: () => { server.close(); for (const s of sockets) s.destroy(); },
  };
}
