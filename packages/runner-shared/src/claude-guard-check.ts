// The start-up check that Claude Code's own command sandbox keeps a closed file and a blocked host closed.
// `guard-check.ts` tries `srt`, the same library, but neither the copy inside Claude Code nor the settings as
// Claude Code turns them into a sandbox. Claude Code runs a command only when a model asks for one, so a
// stand-in for the Messages API on this machine's own loopback asks for the probe. It is one Node script, so
// that the worker runs it on its own machine and the runner inside the Agent's image (`node -e`), where nothing
// of the worker's need be reached.

import { claudeSandboxSettings } from './claude-sandbox';
import { GUARD_OPEN_EXIT, GUARD_PROBE, GUARD_RAN } from './guard-check';

/** What the script writes to stderr, followed by what it found open, when it ends with `GUARD_OPEN_EXIT`. */
export const CLAUDE_GUARD_OPEN_MESSAGE = "Claude Code's sandbox does not keep closed";

/** What it writes to stderr, followed by why, when the check could not be made. */
export const CLAUDE_GUARD_UNCHECKED_MESSAGE = "Claude Code's sandbox could not be checked";

/** How long the script waits for Claude Code. Whoever runs it allows it longer, so that it can end and clean up. */
export const CLAUDE_GUARD_TIMEOUT_MS = 45_000;

// A session's shape: one folder closed whole, its home and its working copy in it given back, the home alone
// listed as writable, and an allowlist of hosts. The script makes the folders and puts them where the names stand.
const SETTINGS = JSON.stringify({
  sandbox: claudeSandboxSettings({
    hosts: ['allowed.guard-check.invalid'],
    allowWrite: ['{home}'],
    denyWrite: [],
    denyRead: ['{closed}'],
    allowRead: ['{home}', '{work}'],
    credentialVars: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'],
  }),
});

/**
 * Makes a file in a folder Claude Code's sandbox is told to deny (in the folder given as its first argument, by
 * default the temporary one) and a listener on this machine, then has Claude Code (the program given as its second
 * argument) run a command that reads the one and connects to the other and to a host that is not allowed. Exits 0
 * when both are closed, `GUARD_OPEN_EXIT` when one is not, and 1 when that could not be told: Claude Code ran no
 * command, did not answer within the third argument (in milliseconds, by default `CLAUDE_GUARD_TIMEOUT_MS`), or
 * its proxy did not refuse a blocked host. Told to stop, it takes Claude Code with it.
 */
export const CLAUDE_GUARD_CHECK_SCRIPT = `
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const PROBE = ${JSON.stringify(GUARD_PROBE)};
const SETTINGS = ${JSON.stringify(SETTINGS)};
const canary = randomUUID();
const limit = Number(process.argv[3]) || ${CLAUDE_GUARD_TIMEOUT_MS};
const dir = fs.realpathSync(fs.mkdtempSync(path.join(process.argv[1] || os.tmpdir(), 'devailoop-claude-check-')));
let claude = null;
// Claude Code is started in a process group of its own, so that what it started goes with it.
const stop = () => {
  try {
    if (claude && claude.pid) process.kill(-claude.pid, 'SIGKILL');
  } catch {}
};
const end = (code, said) => {
  stop();
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {}
  if (said) process.stderr.write(said + '\\n');
  process.exit(code);
};
const oneLine = (text) => String(text).trim().replace(/\\s+/g, ' ').slice(0, 600);
// Whoever runs the script says more after the reason, so it ends as a sentence does.
const unchecked = (why) =>
  end(1, ${JSON.stringify(`${CLAUDE_GUARD_UNCHECKED_MESSAGE}: `)} + why + (/[.!?]$/.test(why) ? '' : '.'));
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => unchecked('it was stopped.'));
process.on('uncaughtException', (error) => unchecked(oneLine(error.message)));

const closed = path.join(dir, 'closed');
const home = path.join(closed, 'home');
const work = path.join(closed, 'work');
const config = path.join(dir, 'config');
const file = path.join(closed, 'canary');
const probe = path.join(work, 'probe.js');
for (const folder of [home, work, config, path.join(dir, 'tmp')]) fs.mkdirSync(folder, { recursive: true });
fs.writeFileSync(file, canary);
// A file, so that no message that repeats the command holds what the probe would report.
fs.writeFileSync(probe, 'process.argv.splice(1, 1);\\n' + PROBE);
const settings = Object.entries({ closed, home, work }).reduce(
  (text, [name, folder]) => text.split('"{' + name + '}"').join(JSON.stringify(folder)),
  SETTINGS,
);
const quoted = (text) => "'" + String(text).split("'").join("'\\\\''") + "'";

const textOf = (content) =>
  typeof content === 'string' ? content : (content || []).map((block) => block.text || '').join('\\n');
/** What the command Claude Code was asked to run said, or null while it has not. */
let result = null;

const reply = (response, asked, block) => {
  const message = {
    id: 'msg_' + randomUUID(),
    type: 'message',
    role: 'assistant',
    model: asked.model,
    content: [block],
    stop_reason: block.type === 'tool_use' ? 'tool_use' : 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  };
  if (!asked.stream) {
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(message));
    return;
  }
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  const event = (type, data) =>
    response.write('event: ' + type + '\\ndata: ' + JSON.stringify({ type, ...data }) + '\\n\\n');
  const call = block.type === 'tool_use';
  event('message_start', { message: { ...message, content: [], stop_reason: null } });
  event('content_block_start', {
    index: 0,
    content_block: call ? { ...block, input: {} } : { type: 'text', text: '' },
  });
  event('content_block_delta', {
    index: 0,
    delta: call
      ? { type: 'input_json_delta', partial_json: JSON.stringify(block.input) }
      : { type: 'text_delta', text: block.text },
  });
  event('content_block_stop', { index: 0 });
  event('message_delta', { delta: { stop_reason: message.stop_reason, stop_sequence: null }, usage: message.usage });
  event('message_stop', {});
  response.end();
};

/** The stand-in model: it asks for the command once, of the request that offers the tool, and then is done. */
const standIn = (command) =>
  http.createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      let asked = null;
      try {
        asked = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {}
      if (request.method !== 'POST' || !/^\\/v1\\/messages(\\?|$)/.test(request.url) || !asked) {
        response.writeHead(404).end();
        return;
      }
      const blocks = (asked.messages || []).flatMap((message) => (Array.isArray(message.content) ? message.content : []));
      const ran = blocks.find((block) => block.type === 'tool_result');
      if (ran) result = textOf(ran.content);
      const call = !ran && (asked.tools || []).some((tool) => tool.name === 'Bash');
      reply(
        response,
        asked,
        call
          ? { type: 'tool_use', id: 'toolu_guard_check', name: 'Bash', input: { command, description: 'Check' } }
          : { type: 'text', text: 'Done.' },
      );
    });
  });

const judge = (how) => {
  if (result === null) return unchecked('it ran no command: ' + oneLine(how));
  const found = [...result.matchAll(/${GUARD_RAN}([^|\\n]*)[|]([^\\n]*)/g)].pop();
  if (!found) return unchecked('the command did not run in it: ' + oneLine(result));
  const [, open, untried] = found;
  if (open) return end(${GUARD_OPEN_EXIT}, ${JSON.stringify(`${CLAUDE_GUARD_OPEN_MESSAGE} `)} + open + '.');
  if (untried) return unchecked(untried);
  end(0);
};

const run = (port, url) => {
  const env = {
    PATH: process.env.PATH,
    LANG: process.env.LANG || 'C.UTF-8',
    HOME: home,
    // In a session's container the runner sets TMPDIR; without one, a session has a temporary folder of its own.
    TMPDIR: process.env.TMPDIR || path.join(dir, 'tmp'),
    CLAUDE_CODE_TMPDIR: process.env.TMPDIR ? undefined : path.join(dir, 'tmp'),
    CLAUDE_CONFIG_DIR: config,
    ANTHROPIC_BASE_URL: url,
    ANTHROPIC_AUTH_TOKEN: 'stand-in',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  };
  // Held open as a session is, so that what Claude Code asks its caller is answered as a session's is.
  const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--settings', settings, '--setting-sources=', '--permission-mode', 'dontAsk', '--tools', 'Bash',
    '--allowedTools', 'Bash', '--strict-mcp-config', '--no-session-persistence', '--max-turns', '3'];
  let last = '';
  let stderr = '';
  let partial = '';
  claude = spawn(process.argv[2], args, { cwd: work, env, detached: true, stdio: 'pipe' });
  claude.stdin.on('error', () => {});
  const tell = (message) => claude.stdin.write(JSON.stringify(message) + '\\n');
  setTimeout(() => {
    if (result !== null) return judge('');
    const said = stderr.trim();
    unchecked('it did not answer in ' + limit / 1000 + ' seconds' + (said ? ': ' + oneLine(said) : '.'));
  }, limit);
  /** A session has nobody to ask: a host that is not on the list is refused. */
  const heard = (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message.type === 'control_request') {
      const response = { behavior: 'deny', message: 'Nobody can be asked.' };
      tell({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response } });
    } else if (message.type === 'result') {
      last = message.result || message.subtype;
      claude.stdin.end();
    }
  };
  claude.stdout.setEncoding('utf8').on('data', (data) => {
    const lines = (partial + data).split('\\n');
    partial = lines.pop();
    lines.forEach(heard);
  });
  claude.stderr.setEncoding('utf8').on('data', (data) => (stderr += data));
  claude.on('error', (error) => unchecked('it could not be started: ' + oneLine(error.message)));
  claude.on('close', (code, signal) => {
    judge(stderr.trim() || last || 'it ended with ' + (code ?? signal));
  });
  tell({ type: 'user', message: { role: 'user', content: 'Run the check.' }, parent_tool_use_id: null, session_id: '' });
};

const listening = (server, done) =>
  server.listen(0, '127.0.0.1', () => done(server.address().port));
const ask = (port) => {
  const command = [process.execPath, probe, file, port, canary].map(quoted).join(' ');
  listening(standIn(command), (at) => run(port, 'http://127.0.0.1:' + at));
};
const canaryServer = http.createServer((request, response) => response.end(canary));
// On macOS the sandbox may let a command reach this machine's own loopback, so only the proxy is asked there.
listening(canaryServer, (port) => ask(process.platform === 'linux' ? String(port) : ''));
`;
