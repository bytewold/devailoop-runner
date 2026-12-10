// Writes the manifests of the pods and the Secret the runner makes, for the kind job (.github/workflows/helm-kind.yml,
// deploy/helm/devailoop-worker/ci/kind-check.sh), which dry-runs them against the chart's admission policy as the runner's
// ServiceAccount. They come from the runner's own builders (src/kubernetes/pod-spec.ts), with the values of the release the job installs
// (release `w`, namespace `devailoop`, ci/runner-values.yaml): `admit-*.json` must be admitted, `refuse-*.json` must be refused.
//
// Usage: tsx scripts/kind-manifests.ts <directory>
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { V1Pod, V1Secret } from '@kubernetes/client-node';
import { DEFAULT_CONTAINER_SETTINGS } from '../src/docker-args';
import {
  type PodSettings,
  admissionProbePod,
  commandPod,
  egressPod,
  engineContainerPod,
  envSecret,
  localLlmCheckPod,
  runtimePodParts,
  sandboxCheckPod,
  screenshotPod,
  sessionPod,
} from '../src/kubernetes/pod-spec';

const directory = process.argv[2];
if (!directory) throw new Error('Usage: tsx scripts/kind-manifests.ts <directory>');

const fullname = 'w-devailoop-worker';
const settings: PodSettings = {
  namespace: 'devailoop',
  dataClaim: `data-${fullname}-0`,
  owner: `data-${fullname}-0`,
  pullSecret: 'registry-pull',
  sessionAccount: `${fullname}-runner-session`,
  ownerPod: { name: `${fullname}-runner-0123456789-abcde`, uid: '00000000-0000-0000-0000-000000000000' },
  seccompProfile: 'devailoop/agent.json',
  limits: DEFAULT_CONTAINER_SETTINGS,
};

const image = 'registry.k8s.io/pause:3.10';
const cwd = '/data/projects/SHOP/working-copies/SHOP-1';
const runtime = runtimePodParts({
  image: 'docker:dind-rootless',
  agentImage: image,
  cwd,
  readOnly: false,
  memory: '2g',
  disk: '10g',
  bridgeImage: image,
  proxyEnv: { HTTP_PROXY: 'http://proxy:3128' },
});
const name = (kind: string) => `devailoop-${kind}-0123456789ab`;
const session = { name: name('session'), project: 'SHOP', image, cwd, args: ['-p'], hasEnv: true };

const admitted: Record<string, V1Pod | V1Secret> = {
  session: sessionPod(settings, { ...session, instance: 'inst' }),
  'session-page-reading-runtime': sessionPod(settings, { ...session, pageReading: true, runtime }),
  'session-read-only': sessionPod(settings, { ...session, hasEnv: false, readOnly: true }),
  'session-chat': sessionPod(settings, { ...session, cwd: '/data/chat-without-working-copy', args: [] }),
  'session-relevance-check': sessionPod(settings, {
    ...session,
    cwd: '/data/relevance-checks/SHOP/abc',
    args: [],
    readOnly: true,
  }),
  command: commandPod(settings, {
    name: name('command'),
    project: 'SHOP',
    image,
    cwd,
    script: 'true',
    allowedDomains: [],
    denyRead: [],
  }),
  engine: engineContainerPod(settings, { name: name('engine'), project: 'SHOP', image, cwd, readOnly: false }),
  'sandbox-check': sandboxCheckPod(settings, { name: name('check'), image }),
  'local-llm-check': localLlmCheckPod(settings, {
    name: name('llm-check'),
    image,
    host: 'llm.local',
    port: 11434,
    model: 'm',
  }),
  screenshot: screenshotPod(settings, { name: name('screenshot'), image }),
  'egress-proxy': egressPod(settings, {
    name: name('proxy'),
    image,
    role: 'proxy',
    env: { A: 'b' },
    containerRuntime: true,
  }),
  'egress-probe': egressPod(settings, { name: name('probe'), image, role: 'probe', env: {} }),
  secret: envSecret(settings, name('session'), { A: 'b' }),
};
// Refused by the policy's volume rule alone: it mounts the whole data claim.
const refused: Record<string, V1Pod> = {
  probe: admissionProbePod(settings, { name: name('check'), image }),
};

mkdirSync(directory, { recursive: true });
for (const [what, manifest] of Object.entries(admitted))
  writeFileSync(join(directory, `admit-${what}.json`), JSON.stringify(manifest, null, 2));
for (const [what, manifest] of Object.entries(refused))
  writeFileSync(join(directory, `refuse-${what}.json`), JSON.stringify(manifest, null, 2));
