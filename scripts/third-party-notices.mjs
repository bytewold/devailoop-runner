// Checks that every package the server image ships has a licence that allows redistribution with its notice kept, and writes
// THIRD_PARTY_NOTICES (the list of packages with their licence texts). Run in CI (.github/workflows/ci.yml, the
// `notices` job), which uploads the file, and in the server and runner image builds, which ship it as
// /app/THIRD_PARTY_NOTICES and fail on a licence that is not approved; it is not committed. It looks at every installed package, not only
// production dependencies (`--prod`), because the server image installs them all (tsx runs the server, for one). Usage: node scripts/third-party-notices.mjs [output] [--filter <pnpm filter>]...
// `pnpm licenses list` reads the pnpm store's index file of every package it lists, so it fails on a package that
// this install never fetched: an image that installs only part of the workspace (the runner image) lists just that
// part with --filter. Without --filter it lists everything but the licence service.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
const filters = [];
const positional = [];
for (let index = 0; index < args.length; index++) {
  if (args[index] === '--filter' && args[index + 1] !== undefined) filters.push(args[++index]);
  else positional.push(args[index]);
}
const output = positional[0] ?? 'THIRD_PARTY_NOTICES';

// Permissive licences: they allow redistribution with the notice kept. Anything else fails the check until a
// person has read its terms and added it here, or to `excluded` when the image removes it.
const allowed = new Set([
  '0BSD',
  'AFL-2.1',
  'Apache-2.0',
  'BlueOak-1.0.0',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'CC0-1.0',
  'CC-BY-4.0',
  'ISC',
  'MIT',
  'MIT-0',
  'MPL-2.0',
  'OFL-1.1',
  'PSF-2.0',
  'Unlicense',
  'Zlib',
]);

// Packages the server image leaves out (the `server-files` stage of docker/Dockerfile): Claude Code is never
// redistributed, and OpenCode's platform binaries have no licence declared and are not needed there.
const excluded = [/^@anthropic-ai\/claude-agent-sdk/, /^opencode-linux-/];

function permitted(expression) {
  // A compound expression is fine when every token is allowed: "OR" lets us choose, "AND" needs all.
  const tokens = expression
    .replace(/[()]/g, ' ')
    .split(/\s+(?:AND|OR)\s+|\s+/)
    .filter(Boolean);
  return tokens.length > 0 && tokens.every((token) => allowed.has(token));
}

// The licence service (apps/licensing) is in neither image, and the server build leaves it out of its context
// (.dockerignore), so its dependencies are not installed there: listed, pnpm looks for them in the store and fails.
const byLicense = JSON.parse(
  execFileSync(
    'pnpm',
    [...(filters.length > 0 ? filters : ['!@devailoop/licensing']).flatMap((filter) => ['--filter', filter]), 'licenses', 'list', '--json'],
    {
      encoding: 'utf8',
      maxBuffer: 1 << 28,
    },
  ),
);

const problems = [];
const entries = [];
for (const [license, packages] of Object.entries(byLicense)) {
  for (const pkg of packages) {
    if (excluded.some((pattern) => pattern.test(pkg.name))) continue;
    if (!permitted(license)) {
      problems.push(`${pkg.name}@${pkg.versions.join(', ')}: ${license}`);
    }
    for (const [index, version] of pkg.versions.entries()) {
      const directory = pkg.paths[index] ?? pkg.paths[0];
      const file =
        directory && existsSync(directory)
          ? readdirSync(directory).find((name) => /^(licen[sc]e|copying)(\.|$)/i.test(name))
          : undefined;
      entries.push({
        name: pkg.name,
        version,
        license,
        homepage: pkg.homepage,
        text: file ? readFileSync(join(directory, file), 'utf8').trim() : undefined,
      });
    }
  }
}

if (problems.length > 0) {
  console.error('These dependencies have a licence that is not known to allow redistribution:');
  for (const problem of problems) console.error(`  ${problem}`);
  console.error('Read the licence, then add it to `allowed` or `excluded` in scripts/third-party-notices.mjs.');
  process.exit(1);
}

entries.sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
const lines = [
  'DevAILoop includes the third-party software below, under the licences shown.',
  'Claude Code is not part of DevAILoop: the server image removes it, and workers install it from Anthropic.',
  '',
];
for (const entry of entries) {
  lines.push('='.repeat(78), `${entry.name} ${entry.version} (${entry.license})`);
  if (entry.homepage) lines.push(entry.homepage);
  lines.push('', entry.text ?? '(The package ships no licence file; see its homepage.)', '');
}
writeFileSync(output, lines.join('\n'));
console.log(`${entries.length} packages checked; notices written to ${output}`);
