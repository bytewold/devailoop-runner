// Reads one JSON document on stdin, { variants: [{ html, width? }], timeoutMs }, and writes one JSON line on stdout for
// each variant: { index, png } (base64) or { index, error }. Runs in a container with no network, so the page
// can fetch nothing, and with JavaScript off, so the HTML is only laid out, never run.
import { chromium } from 'playwright-core';

const VIEWPORT = { width: 1280, height: 800 };
// A variant may ask for a narrower or wider page (a phone is about 390); anything else is the default.
const MIN_WIDTH = 320;
const widthOf = (variant) =>
  Number.isInteger(variant.width) ? Math.min(Math.max(variant.width, MIN_WIDTH), VIEWPORT.width) : VIEWPORT.width;
// One very tall page must not fill the output or the time of the others.
const MAX_HEIGHT = 4000;

async function readInput() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

/** Runs `work` and rejects after `ms`, so a variant that hangs costs its time and no more. */
function within(ms, work) {
  let timer;
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`took longer than ${ms / 1000} seconds`)), ms);
  });
  return Promise.race([work(), limit]).finally(() => clearTimeout(timer));
}

const { variants, timeoutMs } = await readInput();
// Chromium's own sandbox stays on inside the container's isolation. It needs user namespaces, which the runner's
// system-call profile allows and the container runtime's default one refuses. Without `chromiumSandbox`, Playwright adds
// --no-sandbox itself. There is no second try without the sandbox: the variants are then judged from their HTML.
const browser = await chromium.launch({ chromiumSandbox: true, args: ['--disable-dev-shm-usage'] }).catch((error) => {
  // The runner passes on the first line only, so the cause has to be in it.
  const message = String(error?.message ?? error);
  console.error(
    /sandboxing failed|No usable sandbox/i.test(message)
      ? "Chromium's sandbox could not start: the host must allow unprivileged user namespaces, and the container must run with the runner's seccomp profile"
      : `Chromium could not start: ${message.split('\n')[0]}`,
  );
  process.exit(1);
});
try {
  for (const [index, variant] of variants.entries()) {
    const width = widthOf(variant);
    const context = await browser.newContext({
      viewport: { width, height: VIEWPORT.height },
      javaScriptEnabled: false,
      offline: true,
    });
    try {
      const png = await within(timeoutMs, async () => {
        const page = await context.newPage();
        await page.route('**/*', (route) => route.abort());
        await page.setContent(variant.html, { waitUntil: 'load', timeout: timeoutMs });
        const box = await page
          .locator('html')
          .boundingBox({ timeout: 2000 })
          .catch(() => null);
        const height = Math.min(Math.max(Math.ceil(box?.height ?? VIEWPORT.height), VIEWPORT.height), MAX_HEIGHT);
        const clip = { x: 0, y: 0, width, height };
        return (await page.screenshot({ type: 'png', fullPage: true, clip, timeout: timeoutMs })).toString('base64');
      });
      process.stdout.write(`${JSON.stringify({ index, png })}\n`);
    } catch (error) {
      process.stdout.write(`${JSON.stringify({ index, error: String(error?.message ?? error).split('\n')[0] })}\n`);
    } finally {
      await context.close().catch(() => {});
    }
  }
} finally {
  await browser.close().catch(() => {});
}
