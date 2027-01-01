import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseMirrorCa } from '../src/mirrors';

const chart = fileURLToPath(new URL('../../../deploy/helm/devailoop-worker/', import.meta.url));
const read = (file: string) => readFileSync(`${chart}${file}`, 'utf8');
const runner = read('templates/runner.yaml');
const buildkit = read('templates/buildkit.yaml');
const helpers = read('templates/_helpers.tpl');

/** The template without what it renders only with an authority set: what an install that sets neither value gets. */
function withoutCa(template: string) {
  let depth = 0;
  return template
    .split('\n')
    .filter((line) => {
      if (depth === 0 && !/\{\{- if \$(mirrorCa|trustedCa) \}\}/.test(line)) return true;
      // Blocks nest; one that opens and ends on its own line changes nothing.
      depth += (line.match(/\{\{-? (if|with|range) /g)?.length ?? 0) - (line.match(/\{\{-? end /g)?.length ?? 0);
      return false;
    })
    .join('\n');
}

/** The certificate a values file of the helm workflow gives under `key`. */
function certificateOf(file: string, key: RegExp) {
  const block = key.exec(read(file))![1]!;
  return block.replace(/^ +/gm, '');
}

// The Helm template cannot be rendered here (no helm): these pin it, and the helm workflow (run by hand) renders
// ci/runner-mirror-ca-values.yaml and ci/runner-registry-ca-values.yaml.
describe("the chart's runner.mirrorCa", () => {
  it('is empty unless set', () => {
    expect(read('values.yaml')).toContain('\n  mirrorCa: ""\n');
  });

  it('goes into a ConfigMap, from which the runner gets it as DEVAILOOP_MIRROR_CA', () => {
    expect(runner).toContain('mirrors.pem: {{ . | quote }}');
    expect(runner).toMatch(
      /- name: DEVAILOOP_MIRROR_CA\n\s+valueFrom:\n\s+configMapKeyRef:\n\s+name: .*-ca\n\s+key: mirrors\.pem/,
    );
  });

  it('is mounted in the BuildKit pod, which reads it through SSL_CERT_DIR', () => {
    expect(buildkit).toMatch(/- name: SSL_CERT_DIR\n\s+value: \/trusted-ca\n/);
    expect(buildkit).toMatch(/- name: trusted-ca\n\s+mountPath: \/trusted-ca\n\s+readOnly: true/);
    expect(buildkit).toMatch(/- name: trusted-ca\n\s+configMap:\n\s+name: .*-ca\n/);
  });

  it('restarts the runner and BuildKit when it changes', () => {
    expect(runner).toContain('checksum/ca: {{ list $registryCa $mirrorCa | toJson | sha256sum }}');
    expect(buildkit).toContain('checksum/ca: {{ $trustedCa | sha256sum }}');
  });

  it('adds nothing to either Deployment when unset', () => {
    for (const template of [runner, buildkit])
      expect(withoutCa(template)).not.toMatch(
        /trusted-ca|name: (SSL_CERT_DIR|NODE_EXTRA_CA_CERTS)|configMapKeyRef|kind: ConfigMap|checksum\/ca/,
      );
  });

  it('is refused in runner.extraEnv as DEVAILOOP_MIRROR_CA', () => {
    expect(runner).toMatch(
      /range \$r\.extraEnv \}\}\n\{\{- if eq \.name "DEVAILOOP_MIRROR_CA" \}\}\{\{ fail ".*runner\.mirrorCa/,
    );
  });

  it('has a values file for the helm workflow whose certificate the runner reads', () => {
    const pem = certificateOf('ci/runner-mirror-ca-values.yaml', /\n  mirrorCa: \|\n((?: {4}.*\n)+)/);
    expect(parseMirrorCa(pem)).toMatchObject({ certificates: [{ authority: true }] });
  });
});

describe("the chart's authority for the registry (runner.registry.ca, and runner.mirrorCa)", () => {
  it('is empty unless set', () => {
    expect(read('values.yaml')).toContain('\n    ca: ""\n');
  });

  it('is what both values hold, one after the other', () => {
    expect(helpers).toContain(
      'compact (list (trim ($r.registry.ca | default "")) (trim ($r.mirrorCa | default ""))) | join "\\n"',
    );
    for (const template of [runner, buildkit])
      expect(template).toContain('{{- $trustedCa := include "devailoop-worker.trustedCa" . }}');
    expect(runner).toContain('trusted.pem: {{ $trustedCa | quote }}');
  });

  it("is trusted by the runner's registry client and by buildctl", () => {
    expect(runner).toMatch(/- name: NODE_EXTRA_CA_CERTS\n\s+value: \/trusted-ca\/trusted\.pem\n/);
    expect(runner).toMatch(/- name: SSL_CERT_DIR\n\s+value: \/trusted-ca\n/);
    expect(runner).toMatch(/- name: trusted-ca\n\s+mountPath: \/trusted-ca\n\s+readOnly: true/);
  });

  it('mounts no more than the trusted certificates, in either pod', () => {
    for (const template of [runner, buildkit])
      expect(template).toMatch(
        /- name: trusted-ca\n\s+configMap:\n\s+name: .*-ca\n\s+items:\n\s+- key: trusted\.pem\n\s+path: trusted\.pem/,
      );
  });

  it("leaves the registry's own authority out of what devailoop-agent-base is built with", () => {
    expect(runner).toMatch(/\{\{- with \$mirrorCa \}\}\n.*\n\s+mirrors\.pem:/);
  });

  it('is refused as anything but certificates, and beside the same variables in runner.extraEnv', () => {
    expect(runner).toContain('dict "runner.mirrorCa" $mirrorCa "runner.registry.ca" $registryCa');
    expect(runner).toMatch(/contains "PRIVATE KEY-----" \$pem\) \}\}\{\{ fail /);
    expect(runner).toMatch(/not \(contains "-----BEGIN CERTIFICATE-----" \$pem\)\) \}\}\{\{ fail /);
    expect(runner).toMatch(
      /and \$trustedCa \(has \.name \(list "NODE_EXTRA_CA_CERTS" "SSL_CERT_DIR"\)\) \}\}\{\{ fail /,
    );
  });

  it('has a values file for the helm workflow with a certificate authority', () => {
    const pem = certificateOf('ci/runner-registry-ca-values.yaml', /\n    ca: \|\n((?: {6}.*\n)+)/);
    expect(parseMirrorCa(pem)).toMatchObject({ certificates: [{ authority: true }] });
  });
});
