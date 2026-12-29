import { hostname } from 'node:os';
import { fileURLToPath } from 'node:url';
import { AGENT_BASE_IMAGE, createLogger } from '@devailoop/runner-shared';
import { retiredAgentImageWarning } from './agent-image';
import { findDataVolume } from './data-volume';
import { nodeImage } from './agent-base';
import { agentContainerSettings, dockerVersionProblem } from './docker-args';
import { LISTEN_EVERYWHERE_WARNING, listenAddress, listenOn } from './listen';
import { DEFAULT_NPM_REGISTRY, mirrorCaNotes } from './mirrors';
import { createKubernetesRunner } from './kubernetes/start';
import { realCosign, signingRepositoryOf } from './self-update';
import { baseBuilderName, createDockerBackend, createRunner, realDocker } from './docker-backend';

const log = createLogger('runner');

/** Says in one line why the runner will not start, and stops. */
function refuse(why: string): never {
  log.error(`not starting. ${why}`);
  process.exit(1);
}

const port = Number(process.env.DEVAILOOP_RUNNER_PORT || 7070);
if (!Number.isInteger(port) || port <= 0)
  refuse(`DEVAILOOP_RUNNER_PORT is "${process.env.DEVAILOOP_RUNNER_PORT}". It must be a port number.`);
const listening = await listenAddress(process.env.DEVAILOOP_RUNNER_LISTEN);
if ('problem' in listening) refuse(listening.problem);
const container = agentContainerSettings(process.env);
if ('problem' in container) refuse(container.problem);
const limits = container.settings;
if (limits.npmRegistry !== DEFAULT_NPM_REGISTRY)
  log.info(`${AGENT_BASE_IMAGE} is built with npm packages from ${limits.npmRegistry}`);
// The whole reference: the mirror must hold that exact image.
if (limits.nodeImageMirror) log.info(`${AGENT_BASE_IMAGE} is built on the node image ${nodeImage(limits)}`);
if (limits.debianMirror)
  log.info(
    `${AGENT_BASE_IMAGE} is built with Debian packages from ${limits.debianMirror.main} and security updates from ${limits.debianMirror.security}`,
  );
for (const note of limits.mirrorCa ? mirrorCaNotes(limits.mirrorCa) : []) {
  if (note.warn) log.warn(note.text);
  else log.info(note.text);
}
const image = AGENT_BASE_IMAGE;
const retired = retiredAgentImageWarning(process.env.DEVAILOOP_AGENT_IMAGE);
if (retired) log.warn(retired);
const signer = signingRepositoryOf(process.env);
if ('problem' in signer) log.warn(`${signer.problem}. Self-updates and screenshots are refused until it is fixed`);

if (process.env.DEVAILOOP_RUNNER_BACKEND?.trim().toLowerCase() === 'kubernetes') {
  const kubernetes = await createKubernetesRunner(process.env, limits);
  if ('problem' in kubernetes) refuse(kubernetes.problem);
  if (kubernetes.removed.containers > 0)
    log.info(`removed ${kubernetes.removed.containers} pod(s) left over from earlier sessions`);
  const failed = await listenOn(kubernetes.server, port, listening.address, () =>
    log.info(`listening on ${listening.address ?? 'every interface'}:${port}, ${kubernetes.summary}`),
  );
  if (failed) refuse(failed.problem);
  // Only now does the runner's own port answer, which the check tries from a pod with a session's labels.
  const networkProblem = await kubernetes.verifyNetwork();
  if (networkProblem) refuse(networkProblem);
  const stop = () => {
    kubernetes.server.close();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
} else {
  const version = await realDocker.exec(['version', '--format', '{{.Server.Version}}']);
  if (version.code !== 0) refuse(`Docker cannot be reached: ${version.stderr.trim().split('\n')[0]}`);
  const tooOld = dockerVersionProblem(version.stdout);
  if (tooOld) refuse(tooOld);

  // In a container, its host name is its id, which is how the runner finds its own Compose project.
  const found = await findDataVolume(realDocker, { given: process.env.DEVAILOOP_DATA_VOLUME, self: hostname() });
  if ('problem' in found) refuse(found.problem);
  const dataVolume = found.volume;

  const backend = createDockerBackend({ docker: realDocker, image, dataVolume, limits });
  const removed = await backend.removeLeftovers();
  if (removed.containers > 0) log.info(`removed ${removed.containers} container(s) left over from earlier sessions`);
  if (removed.images > 0) log.info(`removed ${removed.images} image(s) left over from builds that were cut off`);
  if (removed.baseImages > 0)
    log.info(
      `removed ${removed.baseImages} ${AGENT_BASE_IMAGE} candidate(s) left over from base builds that were cut off`,
    );

  const server = createRunner({
    docker: realDocker,
    image,
    dataVolume,
    limits,
    selfUpdate: {
      env: process.env,
      self: hostname(),
      cosign: realCosign,
      trustedRoot: fileURLToPath(new URL('../sigstore/trusted_root.json', import.meta.url)),
    },
  });
  if (listening.address === undefined) log.warn(LISTEN_EVERYWHERE_WARNING);
  const failed = await listenOn(server, port, listening.address, () =>
    log.info(
      `listening on ${listening.address ?? 'every interface'}:${port}, sessions run in ${image} (or their Project's Environment image) with parts of ${dataVolume} under /data (Docker ${version.stdout.trim()}); each container may take ${limits.memory} of memory and ${limits.pids} processes${limits.cpus ? ` and ${limits.cpus} CPUs` : ''}, builds run in a builder of their own for each Project (and ${baseBuilderName(dataVolume)} for the agent base) with the same limits (${limits.buildkitImage}), system calls filtered by ${limits.seccomp === 'unconfined' ? 'nothing (DEVAILOOP_AGENT_SECCOMP=unconfined)' : "the runner's profile"}, AppArmor profile ${limits.apparmor}`,
    ),
  );
  if (failed) refuse(failed.problem);

  function shutdown() {
    server.close();
    process.exit(0);
  }
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
