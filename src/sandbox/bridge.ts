/**
 * Runs inside a Linux sandbox, whose network is private: gives the command a local port that leads to the gateway's
 * socket file, and nowhere else.   node bridge.ts <socket> <port> <command> [args...]
 */
import { spawn } from 'node:child_process';
import { connect, createServer } from 'node:net';

const [socket, port, cmd, ...args] = process.argv.slice(2);
const server = createServer((c) => {
  const up = connect(socket);
  c.pipe(up).pipe(c);
  c.on('error', () => up.destroy());
  up.on('error', () => c.destroy());
});
server.listen(Number(port), '127.0.0.1', () => {
  const child = spawn(cmd, args, { stdio: 'inherit' });
  child.on('error', (err) => { console.error(String(err)); process.exit(127); });
  child.on('exit', (code) => process.exit(code ?? 1));
});
