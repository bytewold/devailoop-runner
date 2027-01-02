import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { sandboxCheckReply } from '../src/check-replies';
import {
  CLAUDE_UNCHECKED_EXIT,
  DEFAULT_CONTAINER_SETTINGS,
  SANDBOX_CHECK_SCRIPT,
  SANDBOX_TMPDIR,
} from '../src/docker-args';

describe('the sandbox check reports the user and /proc/sys checks as what they are', () => {
  it.each([
    [7, 'docker', 'the Agent does not run as uid 1001'],
    [7, 'kubernetes', 'the Agent does not run as uid 1001'],
    [8, 'docker', '/proc/sys/kernel/core_pattern is writable'],
    [8, 'kubernetes', '/proc/sys/kernel/core_pattern is writable'],
  ] as const)('exit %i on %s', (code, platform, stderr) => {
    const reply = sandboxCheckReply(code, stderr, DEFAULT_CONTAINER_SETTINGS, () => {}, platform);
    expect(reply.available).toBe(false);
    const reason = (reply as { reason: string }).reason;
    expect(reason).not.toContain('DEVAILOOP_AGENT_SECCOMP');
    expect(reason).not.toContain('bubblewrap');
    expect(reason).not.toContain('AppArmor');
  });
});

describe('a sandbox that lets something closed through', () => {
  it.each(['docker', 'kubernetes'] as const)('refuses sessions on %s, saying what was open', (platform) => {
    const said = 'The sandbox does not keep closed a blocked host.';
    const reply = sandboxCheckReply(9, said, DEFAULT_CONTAINER_SETTINGS, () => {}, platform);
    expect(reply).toMatchObject({ available: false });
    const reason = (reply as { reason: string }).reason;
    expect(reason).toContain(said);
    expect(reason).toContain('refuses sessions');
  });
});

describe('a sandbox that could not be checked', () => {
  it.each(['docker', 'kubernetes'] as const)('refuses sessions on %s, saying why', (platform) => {
    const said = 'The sandbox could not be checked: the proxy did not refuse a host that was not allowed.';
    const reply = sandboxCheckReply(6, said, DEFAULT_CONTAINER_SETTINGS, () => {}, platform);
    expect(reply).toMatchObject({ available: false });
    const reason = (reply as { reason: string }).reason;
    expect(reason).toContain(said);
    expect(reason).not.toContain('AppArmor');
    expect(reason).not.toContain('SECCOMP');
  });
});

describe('a Claude Code whose own sandbox could not be checked', () => {
  it.each(['docker', 'kubernetes'] as const)('refuses sessions on %s, saying why and not blaming srt', (platform) => {
    const said = "Claude Code's sandbox could not be checked: it ran no command: sandbox required but unavailable";
    const logged: string[] = [];
    const reply = sandboxCheckReply(
      CLAUDE_UNCHECKED_EXIT,
      `${said}\n`,
      DEFAULT_CONTAINER_SETTINGS,
      (line) => logged.push(line),
      platform,
    );
    expect(reply).toEqual({
      available: false,
      reason: `In the Agent's image: ${said}. The runner refuses sessions in it.`,
    });
    expect(logged.join('')).toContain(said);
  });

  it.each([
    ['', 'the check did not finish.'],
    ['node: bad option\n', 'node: bad option.'],
  ])('says as much where the script wrote %j, no message of its own', (stderr, said) => {
    const reply = sandboxCheckReply(CLAUDE_UNCHECKED_EXIT, stderr, DEFAULT_CONTAINER_SETTINGS, () => {});
    expect(reply).toEqual({
      available: false,
      reason: `In the Agent's image: Claude Code's sandbox could not be checked: ${said} The runner refuses sessions in it.`,
    });
  });
});

// The script as it is, where the image's tools are stand-ins: `node` says how each of the two checks ends.
describe("the sandbox check's two tries of a closed file and a blocked host", () => {
  const run = (srt: string, claude: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'stub-check-'));
    const stub = (name: string, body: string) => {
      writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`);
      chmodSync(join(dir, name), 0o755);
    };
    stub('id', 'echo 1001');
    stub('socat', 'exit 0');
    stub('bwrap', 'exit 0');
    // `node -e <script>` is srt's check; `node -e <script> /tmp claude` is Claude Code's.
    stub(
      'node',
      `if [ $# -eq 4 ] && [ "$2" = claude-check ] && [ "$3 $4" = "/tmp claude" ]; then ${claude}; fi\n${srt}`,
    );
    const script = SANDBOX_CHECK_SCRIPT.split(SANDBOX_TMPDIR).join(dir);
    return spawnSync('sh', ['-c', script, 'sh', 'srt-check', 'claude-check'], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
    });
  };
  const says = (text: string, code: number) => `echo "${text}" >&2; exit ${code}`;

  it('passes where both do', () => {
    expect(run('exit 0', 'exit 0').status).toBe(0);
  });

  it("ends as open where Claude Code's sandbox lets something through that srt does not", () => {
    const result = run('exit 0', says('open: a blocked host', 9));
    expect(result.status).toBe(9);
    expect(result.stderr).toContain('open: a blocked host');
  });

  it("ends as unchecked where Claude Code's could not be tried", () => {
    const result = run('exit 0', says('no command ran', 1));
    expect(result.status).toBe(CLAUDE_UNCHECKED_EXIT);
    expect(result.stderr).toContain('no command ran');
  });

  it("does not try Claude Code where srt's failed", () => {
    const result = run(says('apply-seccomp: no', 1), says('tried', 9));
    expect(result.status).toBe(6);
    expect(result.stderr).not.toContain('tried');
  });
});

describe('SANDBOX_CHECK_SCRIPT', () => {
  const run = (idOutput: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'stub-id-'));
    writeFileSync(join(dir, 'id'), `#!/bin/sh\necho ${idOutput}\n`);
    chmodSync(join(dir, 'id'), 0o755);
    return spawnSync('sh', ['-c', SANDBOX_CHECK_SCRIPT, 'sh', '{}'], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
    });
  };

  it('exits 7 when the user is not 1001, before it looks at anything else', () => {
    const result = run('0');
    expect(result.status).toBe(7);
    expect(result.stderr).toContain('uid 1001');
  });
});
