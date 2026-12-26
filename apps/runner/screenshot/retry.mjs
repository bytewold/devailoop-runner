// Runs a command and runs it again when it fails, with growing waits: `node retry.mjs <command> [args...]`.
// The screenshot image's Chromium download goes through it (screenshot/Dockerfile): playwright-core retries a
// failed download 5 times but without any wait, so a connection reset that lasts a few seconds uses them all up.
// It is bind-mounted into that build step and is not in the image. No shell is involved, and nothing but the attempt,
// the exit code and the wait is logged.
import { spawn } from 'node:child_process';
import { constants } from 'node:os';

const ATTEMPTS = 5;
// Seconds to wait after the 1st, 2nd, ... failed run; RETRY_DELAYS ("0,0,0,0") replaces them (the test does).
const delays = (process.env.RETRY_DELAYS ?? '10,30,60,120').split(',').map(Number);

const [command, ...args] = process.argv.slice(2);
if (!command) {
  console.error('Usage: node retry.mjs <command> [args...]');
  process.exit(2);
}

// A command killed by a signal is a failure: 128 + the signal's number, as a shell reports it.
function run() {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: 'inherit' });
    child.on('error', (error) => {
      console.error(`retry: could not run ${command}: ${error.message}`);
      resolve(127);
    });
    child.on('close', (code, signal) => resolve(code ?? 128 + (signal ? (constants.signals[signal] ?? 1) : 1)));
  });
}

let code = 0;
for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
  code = await run();
  if (code === 0) process.exit(0);
  if (attempt === ATTEMPTS) break;
  const wait = delays[Math.min(attempt - 1, delays.length - 1)] ?? 0;
  console.error(`retry: attempt ${attempt} of ${ATTEMPTS} failed (exit code ${code}); waiting ${wait} s`);
  await new Promise((resolve) => setTimeout(resolve, wait * 1000));
}
console.error(`retry: attempt ${ATTEMPTS} of ${ATTEMPTS} failed (exit code ${code}); giving up with exit code ${code}`);
process.exit(code);
