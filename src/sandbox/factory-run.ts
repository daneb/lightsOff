/**
 * What an agent runs instead of the repo's own commands: `factory-run test`. It asks the factory to run the command in
 * the repo sandbox, which has no network and can't see the agent's login, and passes on the output and exit code.
 *   node factory-run.ts <port> <token> [test|test-file|lint] [args...]
 */
import { Agent, request } from 'node:http';

const [port, token, ...argv] = process.argv.slice(2);
const fail = (message: string) => { console.error(`factory-run: ${message}`); process.exit(2); };
// Its own agent: the default one would go through the sandbox's proxy, which the environment names.
const req = request({ agent: new Agent(), host: '127.0.0.1', port: Number(port), method: 'POST', path: '/run', headers: { authorization: `Bearer ${token}` } }, (res) => {
  if (res.statusCode !== 200) {
    let body = '';
    res.on('data', (d) => { body += d; }).on('end', () => fail(body || `refused (${res.statusCode})`));
    return;
  }
  let code: number | undefined;
  let rest = '';
  const take = (line: string) => {
    if (!line) return;
    const m = JSON.parse(line);
    if (typeof m.out === 'string') process.stdout.write(m.out + '\n');
    if (typeof m.err === 'string') process.stderr.write(m.err + '\n');
    if (typeof m.code === 'number') code = m.code;
  };
  res.setEncoding('utf8');
  res.on('data', (d: string) => {
    const lines = (rest + d).split('\n');
    rest = lines.pop() ?? '';
    lines.forEach(take);
  });
  res.on('end', () => { process.exitCode = code ?? 1; });
  res.on('error', () => fail('the factory stopped this command'));
});
req.on('error', (err) => fail(`can't reach the factory (${err.message})`));
req.end(JSON.stringify(argv));
