import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { NODE_BASE_IMAGE } from '../src/agent-base';

const root = join(__dirname, '../../..');
const read = (path: string) => readFileSync(join(root, path), 'utf8');

const runnerDockerfile = read('apps/runner/Dockerfile');
const screenshotDockerfile = read('apps/runner/screenshot/Dockerfile');
const values = read('deploy/helm/devailoop-worker/values.yaml');
// The manifest is not in the runner's public source export, where the tests that need it are skipped.
const manifestPath = 'deploy/kubernetes/buildkitd.yaml';
const hasManifest = existsSync(join(root, manifestPath));
const manifest = hasManifest ? read(manifestPath) : '';

const nodeFroms = (text: string) => [...text.matchAll(/^FROM (node:\S+)/gm)].map((m) => m[1] as string);

describe('the runner images are pinned by digest (DAIL-2549)', () => {
  it('builds the runner, the screenshot image and the agent base on one node image, by digest', () => {
    const runnerFroms = nodeFroms(runnerDockerfile);
    expect(runnerFroms).toHaveLength(2);
    expect(runnerFroms[0]).toMatch(/^node:24-bookworm-slim@sha256:[0-9a-f]{64}$/);
    expect(new Set(runnerFroms).size).toBe(1);
    // Dependabot bumps the Dockerfiles; the constant is not visible to it, so this fails until it follows.
    expect(nodeFroms(screenshotDockerfile)).toEqual(runnerFroms.slice(0, 1));
    expect(NODE_BASE_IMAGE).toBe(runnerFroms[0]);
  });

  it.skipIf(!hasManifest)(
    "names BuildKit's rootless image by digest, the same in the chart and in the manifest, at the buildctl version",
    () => {
      const version = /^ARG BUILDKIT_VERSION=(\S+)/m.exec(runnerDockerfile)?.[1];
      const fromChart = /^ {4}image: (moby\/buildkit:\S+)$/m.exec(values)?.[1];
      const fromManifest = /image: (moby\/buildkit:\S+)/.exec(manifest)?.[1];
      expect(fromChart).toMatch(new RegExp(`^moby/buildkit:${version}-rootless@sha256:[0-9a-f]{64}$`));
      expect(fromManifest).toBe(fromChart);
    },
  );

  it.skipIf(!hasManifest)(
    "limits BuildKit's state in the manifest, prunes it at 75% and gives the pod no token",
    () => {
      const limit = Number(/emptyDir: \{ sizeLimit: (\d+)Gi \}/.exec(manifest)?.[1]);
      expect(limit).toBeGreaterThan(0);
      expect(Number(/state:\n\s+sizeLimitGi: (\d+)/.exec(values)?.[1])).toBe(limit);
      expect(manifest).toContain(`"--oci-worker-gc-keepstorage", "2000,0,${limit * 768}"`);
      expect(manifest).toContain(`ephemeral-storage: ${limit}Gi`);
      expect(manifest).toContain('automountServiceAccountToken: false');
    },
  );
});
