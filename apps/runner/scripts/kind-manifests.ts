// Writes the manifests of the pods and the Secret the runner makes, for the kind job (.github/workflows/helm-kind.yml,
// deploy/helm/devailoop-worker/ci/kind-check.sh), which dry-runs them against the chart's admission policy as the runner's
// ServiceAccount. They come from the runner's own builders (src/kubernetes/pod-spec.ts), with the values of the release the job installs
// (release `w`, namespace `devailoop`, ci/runner-values.yaml): `admit-*.json` must be admitted, `refuse-*.json` must be refused,
// and `chain-*.json` are created for real, to see the check of the working directory's chain pass and refuse.
//
// Usage: tsx scripts/kind-manifests.ts <directory>
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { V1Pod, V1Secret } from '@kubernetes/client-node';
import { DEFAULT_CONTAINER_SETTINGS } from '../src/docker-args';
import { parse } from 'yaml';
import { transcriptFolderName } from '@devailoop/runner-shared';
import { sessionMountTries, transcriptTries } from './session-mount-tries';
import {
  type PodSettings,
  admissionProbePod,
  commandPod,
  egressPod,
  engineContainerPod,
  envSecret,
  localLlmCheckPod,
  urlCheckPod,
  bridgeParts,
  runtimePod,
  sandboxCheckPod,
  screenshotPod,
  sessionPod,
} from '../src/kubernetes/pod-spec';

const directory = process.argv[2];
if (!directory) throw new Error('Usage: tsx scripts/kind-manifests.ts <directory>');

const fullname = 'w-devailoop-worker';
/** The chart's defaults. */
const values = parse(
  readFileSync(fileURLToPath(new URL('../../../deploy/helm/devailoop-worker/values.yaml', import.meta.url)), 'utf8'),
) as { runner: { containerRuntime: { image: string } } };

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
const runtime = bridgeParts({ bridgeImage: image });
const name = (kind: string) => `devailoop-${kind}-0123456789ab`;
const session = { name: name('session'), project: 'SHOP', image, cwd, args: ['-p'], hasEnv: true, runnerImage: image };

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
  engine: engineContainerPod(settings, {
    runnerImage: image,
    name: name('engine'),
    project: 'SHOP',
    image,
    cwd,
    readOnly: false,
  }),
  'sandbox-check': sandboxCheckPod(settings, { name: name('check'), image }),
  'local-llm-check': localLlmCheckPod(settings, {
    name: name('llm-check'),
    image,
    host: 'llm.local',
    port: 11434,
    model: 'm',
  }),
  'url-check': urlCheckPod(settings, {
    name: name('check'),
    image,
    url: 'https://registry.npmjs.org/',
    allowedDomains: ['registry.npmjs.org'],
  }),
  screenshot: screenshotPod(settings, { name: name('screenshot'), image }),
  'egress-proxy': egressPod(settings, {
    name: name('proxy'),
    image,
    role: 'proxy',
    env: { A: 'b' },
  }),
  'egress-proxy-runtime': egressPod(settings, { name: name('proxy'), image, role: 'runtime-proxy', env: { A: 'b' } }),
  'egress-probe-runtime': egressPod(settings, { name: name('probe'), image, role: 'runtime-probe', env: {} }),
  'container-runtime': runtimePod(settings, {
    name: name('runtime'),
    project: 'SHOP',
    // The one image the admission policy allows the daemon to be: the chart's default.
    image: values.runner.containerRuntime.image,
    cwd,
    readOnly: false,
    memory: '2g',
    disk: '10g',
    runnerImage: image,
    proxyEnv: { HTTP_PROXY: 'http://proxy:3128' },
    // With its reserved ports, the one sysctl the policy lets a pod set.
    portForward: true,
  }),
  'egress-probe': egressPod(settings, { name: name('probe'), image, role: 'probe', env: {} }),
  secret: envSecret(settings, name('session'), { A: 'b' }),
};
// Refused by the policy's volume rule alone: it mounts the whole data claim.
const refused: Record<string, V1Pod> = {
  probe: admissionProbePod(settings, { name: name('check'), image }),
};

// A code review of a Ticket whose working copy is real (KIND-1) and of one that a Run replaced with a link (KIND-2): the check is the
// pods' first init step, from the runner's image (busybox here, which has a shell), and the Agent's own container has no program to run.
const busybox = 'busybox:1.37';
// The pods made for real ask for little, so that all fit on GitHub's machine beside kind and the chart's pods: with the
// defaults each asks for half a CPU and 3 GiB.
const small: PodSettings = { ...settings, limits: { ...DEFAULT_CONTAINER_SETTINGS, memory: '128m', cpuShares: 10 } };
const review = (ticket: string, id: string) =>
  sessionPod(small, {
    name: `devailoop-session-${id}`,
    project: 'KIND',
    image: busybox,
    runnerImage: busybox,
    cwd: `/data/projects/KIND/working-copies/${ticket}`,
    args: [],
    hasEnv: false,
    readOnly: true,
  });

// A session container that has escaped `srt` (DAIL-2764): the pod of a new-engine session, with the script that tries to change its
// Project's directory in place of `sleep`, on the Project KIND the plant pod makes. It must run to the end (exit 0) and print the codes.
const tries = engineContainerPod(small, {
  name: 'devailoop-engine-ffffffffffff',
  project: 'KIND',
  image: busybox,
  runnerImage: busybox,
  cwd: '/data/projects/KIND/working-copies/KIND-1',
  readOnly: false,
});
const triesContainer = tries.spec!.containers[0]!;
triesContainer.command = ['sh', '-c', sessionMountTries('/data/projects/KIND', 'KIND-1', 'KIND-3')];
tries.spec!.restartPolicy = 'Never';

// The same with the Ticket's own home (protocol 13): `homes/KIND-1`, which the plant pod marks, is mounted where the home is.
const ownHome = engineContainerPod(small, {
  name: 'devailoop-engine-999999999999',
  project: 'KIND',
  image: busybox,
  runnerImage: busybox,
  cwd: '/data/projects/KIND/working-copies/KIND-1',
  readOnly: false,
  ticketHome: true,
});
ownHome.spec!.containers[0]!.command = [
  'sh',
  '-c',
  `${sessionMountTries('/data/projects/KIND', 'KIND-1', 'KIND-3')}t sees_own_home test -e /data/projects/KIND/home/own-home-marker\n`,
];
ownHome.spec!.restartPolicy = 'Never';

// A session that asks for its own transcripts (protocol 14), of the two Tickets whose folders the plant pod makes.
const transcripts = sessionPod(small, {
  name: 'devailoop-session-888888888888',
  project: 'KIND',
  image: busybox,
  cwd: '/data/projects/KIND/working-copies/KIND-1',
  args: [],
  hasEnv: false,
  transcripts: 'own',
});
transcripts.spec!.containers[0]!.command = [
  'sh',
  '-c',
  transcriptTries(
    '/data/claude-configs/KIND',
    transcriptFolderName('/data/projects/KIND/working-copies/KIND-1'),
    transcriptFolderName('/data/projects/KIND/working-copies/KIND-3'),
  ),
];

mkdirSync(directory, { recursive: true });
writeFileSync(join(directory, 'own-transcripts.json'), JSON.stringify(transcripts, null, 2));
writeFileSync(join(directory, 'mount-tries.json'), JSON.stringify(tries, null, 2));
writeFileSync(join(directory, 'mount-tries-own-home.json'), JSON.stringify(ownHome, null, 2));
writeFileSync(join(directory, 'chain-ordinary.json'), JSON.stringify(review('KIND-1', 'dddddddddddd'), null, 2));
writeFileSync(join(directory, 'chain-linked.json'), JSON.stringify(review('KIND-2', 'eeeeeeeeeeee'), null, 2));
for (const [what, manifest] of Object.entries(admitted))
  writeFileSync(join(directory, `admit-${what}.json`), JSON.stringify(manifest, null, 2));
for (const [what, manifest] of Object.entries(refused))
  writeFileSync(join(directory, `refuse-${what}.json`), JSON.stringify(manifest, null, 2));
