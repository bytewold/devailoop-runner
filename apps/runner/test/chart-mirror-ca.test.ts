import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseMirrorCa } from '../src/mirrors';

const chart = fileURLToPath(new URL('../../../deploy/helm/devailoop-worker/', import.meta.url));
const read = (file: string) => readFileSync(`${chart}${file}`, 'utf8');
const runner = read('templates/runner.yaml');
const buildkit = read('templates/buildkit.yaml');
/** The template without what it renders only for runner.mirrorCa: what an install that leaves it unset gets. */
const withoutCa = (template: string) => template.replace(/\{\{- if \$mirrorCa \}\}[\s\S]*?\{\{- end \}\}/g, '');

// The Helm template cannot be rendered here (no helm): these pin it, and the helm workflow (run by hand) renders
// ci/runner-mirror-ca-values.yaml.
describe("the chart's runner.mirrorCa", () => {
  it('is empty unless set', () => {
    expect(read('values.yaml')).toContain('\n  mirrorCa: ""\n');
  });

  it('goes into a ConfigMap, from which the runner gets it as DEVAILOOP_MIRROR_CA', () => {
    expect(runner).toContain('data:\n  ca.pem: {{ $mirrorCa | quote }}');
    expect(runner).toMatch(
      /- name: DEVAILOOP_MIRROR_CA\n\s+valueFrom:\n\s+configMapKeyRef:\n\s+name: .*-mirror-ca\n\s+key: ca\.pem/,
    );
  });

  it('is mounted in the BuildKit pod, which reads it through SSL_CERT_DIR', () => {
    expect(buildkit).toMatch(/- name: SSL_CERT_DIR\n\s+value: \/mirror-ca\n/);
    expect(buildkit).toMatch(/- name: mirror-ca\n\s+mountPath: \/mirror-ca\n\s+readOnly: true/);
    expect(buildkit).toMatch(/- name: mirror-ca\n\s+configMap:\n\s+name: .*-mirror-ca\n/);
  });

  it('restarts the runner and BuildKit when it changes', () => {
    for (const template of [runner, buildkit])
      expect(template).toContain('checksum/mirror-ca: {{ $mirrorCa | sha256sum }}');
  });

  it('adds nothing to either Deployment when unset', () => {
    for (const template of [runner, buildkit])
      expect(withoutCa(template)).not.toMatch(/mirror-ca|SSL_CERT_DIR|configMapKeyRef|kind: ConfigMap/);
  });

  it('is refused as anything but certificates, and DEVAILOOP_MIRROR_CA in runner.extraEnv is refused', () => {
    expect(runner).toMatch(/contains "PRIVATE KEY-----" \$mirrorCa\) \}\}\{\{ fail /);
    expect(runner).toMatch(/not \(contains "-----BEGIN CERTIFICATE-----" \$mirrorCa\)\) \}\}\{\{ fail /);
    expect(runner).toMatch(
      /range \$r\.extraEnv \}\}\n\{\{- if eq \.name "DEVAILOOP_MIRROR_CA" \}\}\{\{ fail ".*runner\.mirrorCa/,
    );
  });

  it('has a values file for the helm workflow whose certificate the runner reads', () => {
    const values = read('ci/runner-mirror-ca-values.yaml');
    const pem = /  mirrorCa: \|\n((?: {4}.*\n)+)/.exec(values)![1]!.replace(/^ {4}/gm, '');
    expect(parseMirrorCa(pem)).toMatchObject({ certificates: [{ authority: true }] });
  });
});
