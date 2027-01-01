import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { CONTAINER_RUNTIME_KIND, CONTAINER_RUNTIME_PROXY_KIND, PAGE_READING_KIND } from '../src/kubernetes/pod-spec';
import { RUNTIME_GATE_PORT } from '@devailoop/runner-shared/egress';

const chart = fileURLToPath(new URL('../../../deploy/helm/devailoop-worker/', import.meta.url));
const template = readFileSync(`${chart}templates/networkpolicy.yaml`, 'utf8');
/** The policies of the template, by the label of the pods each selects. */
const policies = template.split(/^---$/m);
const selecting = (kind: string) =>
  policies.filter((text) =>
    new RegExp(`podSelector:\\n\\s+matchLabels:\\n\\s+devailoop.session: ${kind}\\n`).test(text),
  );

// A list in the values replaces the chart's default, so no policy may leave this to privateCidrs (DAIL-3482).
describe("the chart's NetworkPolicy rules that open the internet", () => {
  it('each except the link-local range (the cloud metadata service) whatever the values hold', () => {
    const opening = template.match(/cidr: 0\.0\.0\.0\/0\n/g)!;
    const excepting = template.match(/cidr: 0\.0\.0\.0\/0\n +except:\n +- 169\.254\.0\.0\/16\n/g);
    expect(excepting).toHaveLength(opening.length);
  });
});

// The Helm template cannot be rendered here (no helm); these pin what the runner's pods rely on (DAIL-2649).
describe("the chart's NetworkPolicies of the container runtime's pods", () => {
  const runtime = selecting(CONTAINER_RUNTIME_KIND).find((text) => /-container-runtimes\n/.test(text))!;
  const proxies = selecting(CONTAINER_RUNTIME_PROXY_KIND).find((text) => /-container-runtime-proxies\n/.test(text))!;
  const section = (text: string, name: 'ingress' | 'egress') =>
    text.slice(text.indexOf(`  ${name}:`)).split(/\n  (?=[a-z])/)[0]!;

  it('lets the runtime pod take connections from page-reading session pods on the gate port only', () => {
    expect(section(runtime, 'ingress')).toContain(`devailoop.session: ${PAGE_READING_KIND}`);
    expect(section(runtime, 'ingress')).toContain(`port: ${RUNTIME_GATE_PORT}`);
    expect(section(runtime, 'ingress').match(/port: /g)).toHaveLength(1);
  });

  it('lets the runtime pod reach its own proxy pods by address and the cluster’s DNS, and nothing else', () => {
    const egress = section(runtime, 'egress');
    expect(egress).toContain(`devailoop.session: ${CONTAINER_RUNTIME_PROXY_KIND}`);
    expect(egress).toContain('port: 3128');
    expect(egress).toContain('devailoop-worker.dnsPeer');
    expect(egress).not.toContain('ipBlock');
    expect(egress.match(/- to:/g)).toHaveLength(2);
    expect(egress.match(/port: \d+/g)).toEqual(['port: 3128', 'port: 53', 'port: 53']);
  });

  it('takes connections to the proxy pods from runtime pods only, and gives them no more than the page-reading proxies', () => {
    expect(section(proxies, 'ingress')).toContain(`devailoop.session: ${CONTAINER_RUNTIME_KIND}`);
    expect(section(proxies, 'ingress')).not.toContain(PAGE_READING_KIND);
    expect(section(proxies, 'egress')).toContain('privateCidrs');
  });

  it('adds the gate to what a page-reading session pod may reach, beside its proxy', () => {
    const session = selecting(PAGE_READING_KIND).find((text) => /-page-reading\n/.test(text))!;
    expect(section(session, 'egress')).toContain(`devailoop.session: ${CONTAINER_RUNTIME_KIND}`);
    expect(section(session, 'egress')).toContain(`port: ${RUNTIME_GATE_PORT}`);
  });

  it('does not select the runtime pods in the policy of ordinary sessions, which opens the internet', () => {
    const ordinary = policies.find((text) => /-sessions\n/.test(text))!;
    expect(ordinary).toContain('devailoop.session: "1"');
    expect(ordinary).not.toContain(CONTAINER_RUNTIME_KIND);
  });
});
