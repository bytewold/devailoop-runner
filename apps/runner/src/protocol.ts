/**
 * What the worker and the runner say to each other over one connection: the worker's request
 * first, then, for a session, the Claude Code process's input, output and end, each a frame of
 * one type byte, a four-byte length and the payload.
 */
import type { RunnerUpdateReason } from '@devailoop/runner-shared';

export const Frame = {
  /** Worker to runner, first and once: the request, as JSON. */
  request: 0x01,
  /** Worker to runner: bytes for the process's stdin. */
  stdin: 0x02,
  /** Worker to runner: the process's stdin is closed. */
  stdinEnd: 0x03,
  /** Worker to runner: stop the process, with the signal's name. */
  kill: 0x04,
  /** Runner to worker: bytes the process wrote to stdout. */
  stdout: 0x10,
  /** Runner to worker: bytes the process wrote to stderr. */
  stderr: 0x11,
  /** Runner to worker, last: how the process ended, as JSON `ExitFrame`. */
  exit: 0x12,
  /** Runner to worker, last: the answer to a request that is not a session, as JSON. */
  reply: 0x13,
  /** Runner to worker, last: why the request was refused, as JSON `{ message }`. */
  error: 0x14,
  /** Runner to worker, during a build: output of the build and of the sandbox check, as text. */
  log: 0x15,
  /** Runner to worker, last, on an engine container's connection: the container ended, as JSON `EngineEndedFrame`. */
  ended: 0x16,
  /** Runner to worker, during a session: something the worker may tell the person, as JSON `NoticeFrame`. Older workers ignore it. */
  notice: 0x17,
} as const;

/** The payload of the `notice` frame. Informational: the session goes on. */
export type NoticeFrame =
  | { kind: 'docker-hub-mirror-unavailable'; reason: string }
  /** Protocol 10: the session has a container runtime but not the bounded port forward; `reason` names what was found. */
  | { kind: 'port-forward-unavailable'; reason: string };

/**
 * Present in the exit frame when the container was killed for passing its memory limit. `limit` is the runner's
 * setting in Docker's size format (`3g`), on either backend. Older runners leave it out.
 */
export interface OutOfMemory {
  limit: string;
  backend: 'docker' | 'kubernetes';
  /** `machine`: the container was far below its own limit, so the worker's machine ran out of memory. Left out when it passed its limit or when that is not known. */
  cause?: 'machine';
}

/** The payload of the `ended` frame: a session container of the new engine ended, killed for memory or not. Older runners never send it. */
export interface EngineEndedFrame {
  outOfMemory?: OutOfMemory;
}

/** The payload of the exit frame. */
export interface ExitFrame {
  code: number | null;
  signal: string | null;
  outOfMemory?: OutOfMemory;
  /** The exec of a session container that ran out of memory with the whole container ended, not only the command. */
  containerEnded?: true;
  /** Protocol 6: the session ended because its egress proxy did (page reading stopped); the worker may start a new chat without it. */
  pageReadingLost?: true;
}

/**
 * Protocol 6: why a session that asked for page reading was refused, in the error frame beside `message`. `busy` is the
 * runner's limit of such sessions at once; `not-configured` is a runner or backend that cannot do it; `check-failed` is a
 * self-test that found the session's network open; `model-unreachable` is a proxy that did not tunnel to the model.
 */
export type PageReadingUnavailableReason = 'busy' | 'not-configured' | 'check-failed' | 'model-unreachable';

/**
 * Protocol 7: the container runtime a session asks for. `docker-api` is a Docker-Engine-API endpoint the runner starts for the
 * session, as a sidecar on the session's internal network; the only kind there is. `minApiVersion` is the oldest API version
 * the client needs (`1.41`); the runner refuses the session when its runtime is older.
 */
export interface ContainerRuntimeRequest {
  kind: 'docker-api';
  minApiVersion?: string;
}

/** Protocol 7: the sidecar's host name on the session's network, as `DOCKER_HOST` has it, whatever the sidecar's container is called. */
export const CONTAINER_RUNTIME_HOST = 'container-runtime';

/**
 * Protocol 9: where the session reaches the sidecar. The runner starts a bridge outside the sandbox (socat, hard-wired to the sidecar)
 * that listens on this socket, in a directory the session has read-only; `DOCKER_HOST` is `unix://` this path. One constant, so the
 * bridge, the mounts, the variable, the pod spec and the sandbox settings cannot disagree.
 */
export const CONTAINER_RUNTIME_SOCKET_DIR = '/run/devailoop-runtime';
export const CONTAINER_RUNTIME_SOCKET = `${CONTAINER_RUNTIME_SOCKET_DIR}/docker.sock`;
/**
 * Protocol 9: the docker client's configuration directory (`DOCKER_CONFIG`), beside the socket and read-only to the session.
 * Its `config.json` names the runtime's egress proxy under `proxies`, for HTTPS only, which the docker client gives every
 * container and build it starts: their only way out, and so only to the Project's allowlist (Dagger's engine, which pulls for
 * itself, included).
 */
export const CONTAINER_RUNTIME_DOCKER_CONFIG = `${CONTAINER_RUNTIME_SOCKET_DIR}/docker`;

/**
 * Protocol 12: where BuildKit's client (`buildx`, which `docker compose` has built in) keeps its state (`BUILDX_CONFIG`). Its
 * default is under `DOCKER_CONFIG`, which is read-only, and it makes the folder before every build. `/dev/shm` is writable in
 * the container and in the command sandbox, whose every command has its own: nothing one command leaves reaches the next.
 */
export const CONTAINER_RUNTIME_BUILDX_CONFIG = '/dev/shm/devailoop-buildx';

/**
 * Protocol 9: the sandbox's network settings of a session or command that has a container runtime. srt on Linux cannot allow one
 * unix socket path (`allowUnixSockets` is macOS only there); the only switch is `allowAllUnixSockets`, which lifts its AF_UNIX
 * block. It is given only where a runtime is, and no other family is opened; the bridge's socket is the only socket the session's
 * container holds outside the sandbox (docs/agent-security.md). `allowUnixSockets` names the path for macOS and as the intent.
 */
export const containerRuntimeSandboxNetwork = () => ({
  allowAllUnixSockets: true,
  allowUnixSockets: [CONTAINER_RUNTIME_SOCKET],
});

/** Protocol 7: why a session that asked for a container runtime was refused, in the error frame beside `message`. */
export interface ContainerRuntimeRefusal {
  code: 'container-runtime-unavailable';
  reason: 'not-enabled' | 'not-supported' | 'busy' | 'failed';
}

/** The error frame's extra fields for a refused page-reading session. */
export interface PageReadingRefusal {
  code: 'page-reading-unavailable';
  reason: PageReadingUnavailableReason;
}

/**
 * The version of what the worker and the runner say to each other, counted from 1. The runner is
 * the one component customers update by hand, so the protocol is additive: a new request adds 1
 * here, and the worker raises the minimum it needs (`MIN_RUNNER_PROTOCOL_VERSION` in the worker's
 * runner-check.ts) only when it starts sending a request that older runners do not know.
 * Version 1 is every request below, `hello` included. Version 5 adds `screenshot`. Version 6 adds `pageReading` to `session`:
 * a runner older than 6 ignores it and would run the session with open egress, so the worker sends it only to a runner that reports 6 or later.
 * Version 7 adds `containerRuntime` to `session`: a runner older than 7 ignores it and starts no sidecar, so the worker sends it
 * only to a runner that reports 7 or later.
 * Version 8 adds `pageReading` and `containerRuntime` to `command` (a Test step's command): a runner older than 8 ignores them and
 * would run the command with the sandbox's own network and no sidecar, so the worker sends them only to a runner that reports 8 or later.
 * Version 9 changes how a session or command reaches its container runtime: a unix socket (`CONTAINER_RUNTIME_SOCKET`) instead of
 * `tcp://container-runtime:2375`, which cannot carry Docker's hijacked streams (`exec`, `attach`) out of the sandbox. A runner older than 9
 * sets the TCP address, so the worker asks for a runtime only from a runner that reports 9 or later.
 * Version 10 adds the bounded port forward on Docker runners: when dockerd's published-port range is 40000-40099 (checked), the session's
 * variables gain `DEVAILOOP_RUNTIME_PORTS`, `TESTCONTAINERS_HOST_OVERRIDE` and `BASH_ENV`, and a `port-forward-unavailable` notice says why when it is not.
 * The worker's minimum is unchanged: it sends nothing new, and an older runner simply has no forward. The Kubernetes runner has had
 * the same forward since DAIL-3527, through its runtime pod's gate, with no new version: nothing on this wire is new.
 * Version 11 adds `check-url`. The worker's minimum is unchanged: it offers the test of a URL only with a runner that reports 11 or later.
 * Version 12 adds `BUILDX_CONFIG` (`CONTAINER_RUNTIME_BUILDX_CONFIG`) to the variables of a session or command with a runtime.
 * The worker's minimum is unchanged: it sends nothing new, and with an older runner image builds by BuildKit fail.
 * Version 13 adds `ticketHome` to `session`, `command` and `engine-container`. The worker's minimum is unchanged: it sends it
 * only to a runner that reports 13 or later, and with an older one the Tickets of a Project share one home.
 * Version 14 adds `transcripts` to `session`, so that a session has only the transcripts of its own working copy. The worker's
 * minimum is unchanged: it sends it always, and an older runner ignores it and mounts the Project's Claude Code directory whole.
 * Protocol 2 had `engine-command`, one container for each command of the new engine; it was removed when the
 * worker began to need protocol 3 (DAIL-1626), and the version was not changed: a worker checks only a minimum.
 */
export const RUNNER_PROTOCOL_VERSION = 14;

/**
 * What the runner's refusal of a request it does not know starts with. The worker's client takes it, as the
 * whole text or as its start, to mean that the runner is older than the worker and needs an update.
 */
export const UNKNOWN_REQUEST = 'the runner does not do that';

export type FrameType = (typeof Frame)[keyof typeof Frame];

/** A request the runner accepts. There is nothing else it will do. */
export type RunnerRequest =
  /** Asked first by the worker: which protocol the runner speaks and which published version of the runner image it is. */
  | { kind: 'hello' }
  /**
   * Run Claude Code for one session of a Project, with these arguments, in the runner's own
   * image or, given `image`, in that Project's Environment image, which the runner must have built.
   * Its home is the Project's own, which the runner chooses.
   */
  | {
      kind: 'session';
      cwd: string;
      args: string[];
      env: Record<string, string>;
      project: string;
      projectId?: number;
      image?: string | null;
      /** The runner's engine profile to run; absent means `claude-code`, which is all an older runner knows. */
      engine?: string;
      /**
       * A code review: the runner mounts the working copy read-only (the home stays writable), under the
       * sandbox's own `denyWrite`. An older runner ignores it, and the sandbox alone holds.
       */
      readOnly?: boolean;
      /**
       * Protocol 13: the home is the own one of the working copy's Ticket, `projects/<code>/homes/<Ticket Number>`, mounted
       * where the Project's home is, so HOME is unchanged. Refused without a Ticket's working copy. An older runner ignores
       * it and mounts the Project's home, so the worker sends it only to a runner that reports 13 or later.
       */
      ticketHome?: boolean;
      /**
       * Protocol 14: what the session is given of its Project's Claude Code directory. `own`: an empty temporary one, with the
       * transcript folder of its working copy (which the worker has made) mounted in it. `none`: the empty one alone. Absent, from
       * an older worker: the Project's directory whole for a session in a working copy, the empty one for any other. `own` is
       * refused without a Ticket's working copy. An older runner ignores it and mounts the directory whole.
       */
      transcripts?: 'own' | 'none';
      /**
       * Protocol 6: the session may open pages. It runs on a network of its own whose only way out is an egress proxy that
       * tunnels HTTPS to these sites (exact names, `*.name`, `*`) and to the model endpoint, only to public addresses. The
       * list is fixed for the session. Refused with `PageReadingRefusal` when the runner cannot make that network safe.
       */
      pageReading?: { sites: string[] };
      /**
       * Protocol 7: a Docker-API sidecar for this session, on the page-reading network behind its egress proxy, so it needs
       * `pageReading` (whose sites are the Project's allowlist). The runner sets DOCKER_HOST (protocol 9: `unix://` CONTAINER_RUNTIME_SOCKET; 7 and 8
       * set `tcp://container-runtime:2375` and TESTCONTAINERS_HOST_OVERRIDE), TESTCONTAINERS_RYUK_DISABLED, DOCKER_CONFIG
       * (CONTAINER_RUNTIME_DOCKER_CONFIG) and, from 12, BUILDX_CONFIG in the session; the worker cannot. Refused with `ContainerRuntimeRefusal`.
       */
      containerRuntime?: ContainerRuntimeRequest;
    }
  /**
   * Run a shell script (a Project's Test command) in a working copy of `project`, in its
   * Environment image, under `srt` with the session's sandbox rules and no credentials. Output
   * comes as stdout and stderr frames, then an exit frame; the runner kills it after `timeoutMs`.
   */
  | {
      kind: 'command';
      cwd: string;
      script: string;
      timeoutMs: number;
      project: string;
      projectId?: number;
      image?: string | null;
      allowedDomains: string[];
      denyRead: string[];
      /** Paths the command may not change, besides the home's protected ones, which the runner always adds. Older runners ignore it. */
      denyWrite?: string[];
      /** Protocol 13: as for `session`. */
      ticketHome?: boolean;
      /** Protocol 8: as for `session`, with no model endpoint: the command's container runs on the internal network behind the egress proxy, which tunnels to these sites only. */
      pageReading?: { sites: string[] };
      /** Protocol 8: as for `session`; needs `pageReading`. */
      containerRuntime?: ContainerRuntimeRequest;
    }
  /**
   * Protocol 3. A container of its own for one session of the new agent engine, which runs every
   * command of that session (`engine-exec`) instead of one container for each. The connection stays
   * open after the reply `{ handle }` and is the container's lease: when it closes, for whatever reason,
   * the runner removes the container. Made as a `command` container is (the same mounts, no
   * variable of the worker's, the image the runner checked), and fixed for its life: its Project, working
   * directory, `readOnly` and image. A read-only container has the working copy mounted read-only.
   */
  | {
      kind: 'engine-container';
      cwd: string;
      project: string;
      projectId?: number;
      image?: string | null;
      readOnly: boolean;
      /** Protocol 13: as for `session`; fixed for the container's life, as its mounts are. */
      ticketHome?: boolean;
    }
  /**
   * Protocol 3. One command in the container `handle` names, on a connection of its own, with the
   * frames of `command`, with the rules of the new engine (`denyWrite`, `readOnly`), worked out afresh for this command. Refused when the
   * handle is not of a container whose connection is still open, or when `cwd`, `project` or `readOnly`
   * are not the container's own. There is no image: the container has its own. Kill, time-out or a
   * dropped connection end only this command's process group; the container stays.
   */
  | {
      kind: 'engine-exec';
      handle: string;
      cwd: string;
      script: string;
      timeoutMs: number;
      project: string;
      allowedDomains: string[];
      denyRead: string[];
      denyWrite: string[];
      readOnly: boolean;
    }
  /** Whether the Agent's sandbox can work in the Agent's image. */
  | { kind: 'check-sandbox' }
  /**
   * Build a Project's Environment image from this Dockerfile, with no build context, and check
   * the sandbox in it. The runner chooses the tag and every option; its output comes as log frames.
   */
  | { kind: 'build-image'; projectId: number; dockerfile: string }
  /**
   * Remove the Environment images the runner built that are not listed here, by Project: all of
   * a Project not listed (the keys are Project ids). Never one a session uses, and never a build's candidate.
   */
  | { kind: 'prune-images'; keep: Record<string, string[]> }
  /** The id of devailoop-agent-base, which every Environment builds on. */
  | { kind: 'base-image' }
  /**
   * Make sure devailoop-agent-base is built from the runner's own recipe, with Claude Code at this
   * version, installed from npm and checked against the integrity of each platform's package
   * (`linux-x64`, `linux-arm64`). Does nothing when the base already comes from that recipe; its
   * output comes as log frames.
   */
  | { kind: 'ensure-base-image'; sdkVersion: string; integrity: Record<string, string> }
  /**
   * Tells the runner which DevAILoop instance its worker belongs to. The runner then labels what it
   * makes with it, and refuses when another instance's containers or images are on this Docker host.
   */
  | { kind: 'bind-instance'; instance: string }
  /**
   * Whether a Local LLM answers a Messages API request from a container started as a session's is
   * (same network path), given as the session would reach it: loopback is already host.docker.internal.
   */
  | { kind: 'check-local-llm'; host: string; port: number; model: string }
  /**
   * Protocol 11. Request one URL under `srt` with these allowed domains, in the Agent's image as a command of a session
   * runs, but with no mount, no credential and no Project. The reply is a `UrlCheckOutcome` of `@devailoop/runner-shared`.
   */
  | { kind: 'check-url'; url: string; allowedDomains: string[] }
  /**
   * Protocol 4. Update the runner to the image `<its own repository>@<digest>`, whose version is `version`:
   * checks the image's signature, pulls it by digest and has a helper container replace the runner. The
   * runner takes no new work from the moment it accepts, and answers `swapping` when the helper has started.
   */
  | { kind: 'self-update'; version: string; digest: string }
  /**
   * Protocol 5. Take a screenshot of each of these standalone HTML pages (design variants a model wrote, so
   * untrusted) in a headless browser, in the devailoop-screenshot image, which the runner pulls the first time
   * (a log frame tells the worker it has begun, and the pull goes on if the worker stops waiting). The container
   * has no network and no capability; each page gets 15 seconds. Nothing is stored: the reply carries the PNGs.
   */
  | { kind: 'screenshot'; variants: { html: string }[] };

/** How a `self-update` ended. `busy` marks a `refused` whose only reason is a container or build still running. */
export interface SelfUpdateReply {
  outcome: 'current' | 'swapping' | 'updates-off' | 'signature-failed' | 'refused' | 'failed';
  detail: string;
  busy?: boolean;
}

/** What the swap helper reported once, as the next `hello` tells it: the runner is now this version, or the swap failed. */
export interface LastUpdate {
  outcome: 'updated' | 'failed' | 'refused';
  detail: string;
  /** Why a `refused` update was refused (a Compose install's update helper). */
  reason?: RunnerUpdateReason;
  /** When the helper finished (ISO time); only the Compose update helper tells it. */
  at?: string;
  /** The release the result is for (the digest of the image the helper started from); absent from older helpers. */
  digest?: string;
  version?: string;
}

/** The runner's answer to `engine-container`: the handle `engine-exec` names the container by. */
export interface EngineContainerReply {
  handle: string;
}

/** How a Local LLM answered the check: it did, or it could not be reached, or it refused with an HTTP status. */
export type LocalLlmCheckReply =
  | { ok: true; ms: number; contextLength?: number }
  | { ok: false; kind: 'unreachable'; detail: string }
  | { ok: false; kind: 'http'; status: number; body: string };

/** The line the Local LLM check prints between the Messages API's answer and Ollama's `/api/ps`. */
export const OLLAMA_PS_MARKER = '---api-ps---';

/**
 * The context window Ollama's `/api/ps` reports for a model, or undefined when the body is not
 * JSON, does not list the model (by `name` or `model`, `:latest` implied) or has no usable number.
 */
export function contextLengthFromPs(body: string, model: string): number | undefined {
  let models: unknown;
  try {
    models = (JSON.parse(body) as { models?: unknown }).models;
  } catch {
    return undefined;
  }
  if (!Array.isArray(models)) return undefined;
  const tagged = (name: string) => (name.includes(':') ? name : `${name}:latest`);
  const wanted = tagged(model);
  for (const entry of models as Record<string, unknown>[]) {
    if (!entry || typeof entry !== 'object') continue;
    const names = [entry.name, entry.model].filter((n): n is string => typeof n === 'string');
    const length = entry.context_length;
    if (names.some((n) => tagged(n) === wanted) && typeof length === 'number' && Number.isFinite(length) && length > 0)
      return length;
  }
  return undefined;
}

export type SandboxCheckReply = { available: true } | { available: false; reason: string };

/** How a build ended: the new image's tag and the id of the base it was built on, or why there is none. */
export type BuildImageReply =
  { built: true; image: string; baseImageId: string | null } | { built: false; reason: string };

/** The runner's answer to `hello`: `runnerVersion` is the image's published version (`DEVAILOOP_VERSION`), `dev` when built from source. */
export interface HelloReply {
  protocolVersion: number;
  runnerVersion: string;
  /** Protocol 4: whether the runner may update itself (`DEVAILOOP_RUNNER_UPDATES` is not `off`). Absent from an older runner. */
  updates?: 'on' | 'off';
  /** Which platform the runner runs sessions on (`docker`, `kubernetes`). Absent from a runner that has only Docker. The worker need not act on it, so the protocol version stays. */
  backend?: 'docker' | 'kubernetes';
  /** How the runner's container runtime runs (`DEVAILOOP_CONTAINER_RUNTIME_MODE`): `none` when it is off. Absent from an older runner; the worker reads that as unknown. */
  containerRuntimeMode?: 'none' | 'rootless' | 'privileged';
  /** Whether the runner's container runtime has a Docker Hub mirror (`DEVAILOOP_CONTAINER_RUNTIME_MIRROR_IMAGE`). Absent from an older runner; the worker reads that as unknown. */
  dockerHubMirror?: boolean;
  /** Protocol 4: the result of the last swap, told once, by the runner that started after it. */
  lastUpdate?: LastUpdate;
  /** An update helper is still working: the runner that answers is not the final verdict yet. */
  swapping?: boolean;
}

/** Whether the runner took the instance, or why it will not serve it. */
export type BindInstanceReply = { ok: true } | { ok: false; reason: string };

/** The images a cleanup removed, by name, or by id for one that had lost its tag. */
export type PruneImagesReply = { removed: string[] };

/** How ensuring devailoop-agent-base ended: it is there (`skipped` when it already was), or why it is not. */
export type EnsureBaseImageReply = { built: true; image: string; skipped: boolean } | { built: false; reason: string };

/**
 * How a `screenshot` ended. `ok` carries one result for each variant, in order: a PNG (base64) or why that variant has
 * none; `pulledMs` is how long the pull this request waited for took, null when the image was already there.
 * Otherwise `reason` says why no variant could be screenshotted (the image could not be pulled, or the browser could not run).
 */
export type ScreenshotReply =
  | { ok: true; pulledMs: number | null; results: ({ png: string } | { error: string })[] }
  | { ok: false; reason: string };

/** The id of devailoop-agent-base, or null when it is not there. */
export type BaseImageReply = { id: string | null };

export function encodeFrame(type: FrameType, payload: Buffer | string = Buffer.alloc(0)): Buffer {
  const body = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : payload;
  const header = Buffer.alloc(5);
  header.writeUInt8(type, 0);
  header.writeUInt32BE(body.length, 1);
  return Buffer.concat([header, body]);
}

/** Frames bigger than this are refused: nothing legitimate comes near it. */
const MAX_FRAME_BYTES = 64 * 1024 * 1024;

/**
 * The largest frame a connection may send before its request frame has been taken. The biggest request is a screenshot
 * of 4 variants of 1 MiB of HTML; JSON escaping can grow that up to 6 times (control characters), so 32 MiB fits it.
 */
export const MAX_REQUEST_FRAME_BYTES = 32 * 1024 * 1024;

/** Turns a stream of bytes back into frames, however they were split on the way. */
export class FrameReader {
  private chunks: Buffer[] = [];
  private size = 0;

  constructor(
    private readonly onFrame: (type: number, payload: Buffer) => void,
    /** The most a frame may hold; read at each frame, so the caller may lower it once it knows what is coming. */
    private readonly maxBytes: () => number = () => MAX_FRAME_BYTES,
  ) {}

  push(chunk: Buffer): void {
    this.chunks.push(chunk);
    this.size += chunk.length;
    // Pieces are joined only once a whole frame is there, so a large frame sent in small pieces costs one copy.
    while (this.size >= 5) {
      if (this.chunks[0]!.length < 5) this.chunks = [Buffer.concat(this.chunks)];
      const length = this.chunks[0]!.readUInt32BE(1);
      if (length > Math.min(this.maxBytes(), MAX_FRAME_BYTES)) throw new Error(`a frame of ${length} bytes is too big`);
      if (this.size < 5 + length) return;
      const all = this.chunks.length === 1 ? this.chunks[0]! : Buffer.concat(this.chunks);
      const type = all.readUInt8(0);
      const payload = all.subarray(5, 5 + length);
      const rest = all.subarray(5 + length);
      this.chunks = rest.length ? [rest] : [];
      this.size = rest.length;
      this.onFrame(type, payload);
    }
  }
}

/** Where the runner listens: `host:port`, or the path of a Unix socket. */
export function connectionOptions(address: string): { host: string; port: number } | { path: string } {
  if (address.startsWith('/')) return { path: address };
  const match = /^(.+):(\d+)$/.exec(address);
  if (!match)
    throw new Error(`"${address}" is not a runner address: write it as host:port or as the path of a socket.`);
  return { host: match[1]!, port: Number(match[2]) };
}
