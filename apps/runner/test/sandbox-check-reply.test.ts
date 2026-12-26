import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { sandboxCheckReply } from '../src/check-replies';
import { DEFAULT_CONTAINER_SETTINGS, SANDBOX_CHECK_SCRIPT } from '../src/docker-args';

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
