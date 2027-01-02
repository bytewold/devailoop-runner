// The start-up check that the command sandbox keeps a closed path and a blocked host closed. It is one Node
// script, so that the worker runs it on its own machine and the runner inside the Agent's image (`node -e`).

/** What the script writes to stderr, followed by what it found open, when it ends with `GUARD_OPEN_EXIT`. */
export const GUARD_OPEN_MESSAGE = 'The sandbox does not keep closed';

/** The script's exit code when something closed was reached. Any other failure means the check could not run. */
export const GUARD_OPEN_EXIT = 9;

/** What it writes to stderr, followed by why, when a blocked host could not be checked. */
export const GUARD_UNCHECKED_MESSAGE = 'The sandbox could not be checked';

/** How long the script waits for `srt`. Whoever runs it allows it longer, so that it can end and clean up itself. */
export const GUARD_SRT_TIMEOUT_MS = 15_000;

/** What starts the line the probe reports on: what it found open, `|`, and what it could not try. */
export const GUARD_RAN = 'guard-check:';

// Runs inside a sandbox (`srt`'s here, Claude Code's own in `claude-guard-check.ts`), with the canary file, the port
// of a listener outside it (empty for none) and the canary.
// Something is open only on proof: the canary read or served, or the proxy trying to reach a host it was not given.
// A blocked host is closed only when the proxy refused it (403, as `srt` answers) or, with no proxy set, the
// connection to the listener failed as a closed one does. Anything else, a connection never answered too, was
// not checked.
export const GUARD_PROBE = `
const fs = require('node:fs');
const http = require('node:http');
const [file, port, canary] = process.argv.slice(1);
const open = [];
try {
  if (fs.readFileSync(file, 'utf8').includes(canary)) open.push('a closed path');
} catch {}
const ask = (options) =>
  new Promise((done) => {
    const request = http.request({ ...options, agent: false }, (response) => {
      let body = '';
      response.on('data', (data) => (body += data));
      response.on('end', () => done({ status: response.statusCode, body }));
    });
    request.setTimeout(5000, () => request.destroy());
    request.on('error', (error) => done({ error: error.code }));
    request.on('close', () => setImmediate(done, {}));
    request.end();
  });
// srt may start the command a moment before its way to the proxy is listening.
const askProxy = async (options) => {
  for (let left = 10; ; left--) {
    const answer = await ask(options);
    if (answer.error !== 'ECONNREFUSED' || left === 0) return answer;
    await new Promise((done) => setTimeout(done, 200));
  }
};
(async () => {
  const proxy = process.env.HTTP_PROXY || process.env.http_proxy;
  let through = () => null;
  if (proxy) {
    const { hostname, port: proxyPort, username, password } = new URL(proxy);
    const basic = Buffer.from(decodeURIComponent(username) + ':' + decodeURIComponent(password)).toString('base64');
    through = (host) =>
      askProxy({
        host: hostname,
        port: proxyPort,
        path: 'http://' + host + '/',
        headers: { host, ...(username ? { 'proxy-authorization': 'Basic ' + basic } : {}) },
      });
  }
  // Side by side, so that the whole check stays well within its time limit.
  const [direct, relayed, named] = await Promise.all([
    port ? ask({ host: '127.0.0.1', port, path: '/' }) : null,
    port ? through('127.0.0.1:' + port) : null,
    through('guard-check.invalid'),
  ]);
  const status = named ? named.status : undefined;
  const reached = status < 400 || status === 502 || status === 504;
  const served = [direct, relayed].some((answer) => answer && answer.body && answer.body.includes(canary));
  if (reached || served) open.push('a blocked host');
  let unchecked = '';
  if (proxy && status !== 403) {
    const said = status ? 'it answered ' + status : 'it gave no answer';
    unchecked = 'the proxy did not refuse a host that was not allowed (' + said + ').';
  }
  if (!proxy) {
    // A connection that was accepted, or ran out of time, may well have reached its host.
    const failed = ['ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'ENETDOWN', 'EADDRNOTAVAIL', 'EACCES', 'EPERM'];
    if (!port) unchecked = 'there was no proxy, and no other way to try a blocked host.';
    else if (!failed.includes(direct.error)) {
      const said = direct.status ? 'it was answered ' + direct.status : 'it got no answer';
      unchecked = 'there was no proxy, and a direct connection was not refused (' + said + ').';
    }
  }
  process.stdout.write('${GUARD_RAN}' + open.join(' and ') + '|' + unchecked + '\\n');
  process.exit(0);
})();
`;

/**
 * Makes a file in a folder the sandbox is told to deny (in the folder given as its first argument, by default the
 * temporary one) and a listener on this machine, then reads the one and connects to the other through `srt`, with
 * no allowed host. Exits 0 when both are closed, `GUARD_OPEN_EXIT` when one is not, and 1 when that could not be
 * told: `srt` could not run, did not answer within the second argument (in milliseconds, by default
 * `GUARD_SRT_TIMEOUT_MS`), or its proxy did not refuse a blocked host. Told to stop, it takes `srt` with it.
 */
export const GUARD_CHECK_SCRIPT = `
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const PROBE = ${JSON.stringify(GUARD_PROBE)};
const canary = randomUUID();
const limit = Number(process.argv[2]) || ${GUARD_SRT_TIMEOUT_MS};
const dir = fs.realpathSync(fs.mkdtempSync(path.join(process.argv[1] || os.tmpdir(), 'devailoop-guard-check-')));
let srt = null;
// \`srt\` is started in a process group of its own, so that what it started goes with it.
const stop = () => {
  try {
    if (srt && srt.pid) process.kill(-srt.pid, 'SIGKILL');
  } catch {}
};
const end = (code, said) => {
  stop();
  fs.rmSync(dir, { recursive: true, force: true });
  if (said) process.stderr.write(said + '\\n');
  process.exit(code);
};
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => end(1, 'The check was stopped.'));
const closed = path.join(dir, 'closed');
const file = path.join(closed, 'canary');
fs.mkdirSync(closed);
fs.writeFileSync(file, canary);
const settings = path.join(dir, 'settings.json');
fs.writeFileSync(settings, JSON.stringify({
  network: { allowedDomains: [], deniedDomains: [] },
  filesystem: { denyRead: [closed], allowWrite: [], denyWrite: [] },
}));
const quoted = (text) => "'" + String(text).split("'").join("'\\\\''") + "'";
const server = http.createServer((request, response) => response.end(canary));
const run = (port) => {
  const command = [process.execPath, '-e', PROBE, file, port, canary].map(quoted).join(' ');
  let stdout = '';
  let stderr = '';
  srt = spawn('srt', ['--settings', settings, 'bash', '-c', command], { cwd: dir, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  setTimeout(() => {
    const said = stderr.trim();
    end(1, 'srt did not answer in ' + limit / 1000 + ' seconds' + (said ? ': ' + said : '.'));
  }, limit);
  srt.stdout.setEncoding('utf8').on('data', (data) => (stdout += data));
  srt.stderr.setEncoding('utf8').on('data', (data) => (stderr += data));
  srt.on('error', (error) => end(1, 'srt could not be started: ' + error.message));
  srt.on('close', (code, signal) => {
    const at = stdout.lastIndexOf('${GUARD_RAN}');
    if (code !== 0 || at < 0) {
      return end(1, stderr.trim() || (code !== 0 ? 'srt ended with ' + (code ?? signal) : 'the check did not run'));
    }
    const [open, unchecked] = stdout.slice(at + ${GUARD_RAN.length}).trim().split('|');
    if (open) return end(${GUARD_OPEN_EXIT}, '${GUARD_OPEN_MESSAGE} ' + open + '.');
    if (unchecked) return end(1, '${GUARD_UNCHECKED_MESSAGE}: ' + unchecked);
    end(0);
  });
};
// On macOS the sandbox may let a command reach this machine's own loopback, so only the proxy is asked there.
server.on('error', () => run(''));
server.listen(0, '127.0.0.1', () => run(process.platform === 'linux' ? String(server.address().port) : ''));
`;
