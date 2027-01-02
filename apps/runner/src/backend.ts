import type { UrlCheckOutcome } from '@devailoop/runner-shared';
import type { EnsureBaseImageInput } from './agent-base';
import type {
  BuildImageReply,
  NoticeFrame,
  PageReadingRefusal,
  ContainerRuntimeRefusal,
  ContainerRuntimeRequest,
  EnsureBaseImageReply,
  LocalLlmCheckReply,
  PruneImagesReply,
  SandboxCheckReply,
  ScreenshotReply,
} from './protocol';
import type { EngineProfile } from './engines';
import type { SessionTranscripts } from './request-checks';

/** The platforms a runner can run its containers on. */
export type RunnerBackendKind = 'docker' | 'kubernetes';

/** What a running container, command or build reports back; the runner passes it on to the worker's connection. */
export interface RunEvents {
  stdout(chunk: Buffer): void;
  stderr(chunk: Buffer): void;
  /** It could not be run at all; the message says why. Nothing follows. */
  error(message: string, refusal?: PageReadingRefusal | ContainerRuntimeRefusal): void;
  /** Informational, during the run: the run goes on. A backend or caller that has no way to tell it leaves it out. */
  notice?(notice: NoticeFrame): void;
  /** It ended and everything it wrote has been passed on. `outOfMemory` is also told on stderr, by the backend. */
  exit(result: {
    code: number | null;
    signal: string | null;
    outOfMemory: boolean;
    pageReadingLost?: boolean;
    /** An engine command's: the whole container ended, for memory (`outOfMemory` is then true). */
    containerEnded?: boolean;
    /** `outOfMemory` with the container far below its own limit: the machine ran out of memory. */
    machineMemory?: boolean;
  }): void;
}

/** A session's or command's container, from its start until it is removed. */
export interface RunningContainer {
  readonly name: string;
  /** Standard input of a session. */
  write(chunk: Buffer): void;
  end(): void;
  /** Sends a signal to what runs in it. SIGKILL removes the container. */
  signal(signal: string): void;
  /** Removes the container, which ends the run. Safe to call again. */
  remove(): void;
}

export interface SessionSpec {
  project: string;
  /** An Environment image of the Project, already checked; the backend's default image when not given. */
  image?: string;
  cwd: string;
  env: Record<string, string>;
  args: string[];
  profile: EngineProfile;
  readOnly: boolean;
  /** The home is the working copy's Ticket's own (protocol 13). */
  ticketHome?: boolean;
  /** What of the Project's transcripts it is given (protocol 14); absent from an older worker. */
  transcripts?: SessionTranscripts;
  /** The session may open pages on these sites (protocol 6). */
  pageReading?: { sites: string[] };
  /** A container runtime for the session (protocol 7); always with `pageReading`. */
  containerRuntime?: ContainerRuntimeRequest;
}

export interface CommandSpec {
  project: string;
  image?: string;
  cwd: string;
  script: string;
  allowedDomains: string[];
  denyRead: string[];
  denyWrite?: string[];
  /** The home is the working copy's Ticket's own (protocol 13). */
  ticketHome?: boolean;
  /** The command runs behind the egress proxy for these sites, with no model endpoint (protocol 8). */
  pageReading?: { sites: string[] };
  /** A container runtime for the command (protocol 8); always with `pageReading`. */
  containerRuntime?: ContainerRuntimeRequest;
}

/** Whether a request is a Project command (a Test step's) rather than a session. */
export const isCommandSpec = (spec: SessionSpec | CommandSpec): spec is CommandSpec => 'script' in spec;

export interface EngineExecSpec {
  project: string;
  cwd: string;
  script: string;
  allowedDomains: string[];
  denyRead: string[];
  denyWrite: string[];
  readOnly: boolean;
}

export interface EngineContainerSpec {
  project: string;
  image?: string;
  cwd: string;
  readOnly: boolean;
  /** The home is the working copy's Ticket's own (protocol 13). */
  ticketHome?: boolean;
}

/** A session container of the new engine, kept for the commands that run in it. */
export interface EngineContainer {
  readonly name: string;
  /** Runs one command in it. `kill` stops only that command, and may be called more than once. */
  exec(spec: EngineExecSpec, events: RunEvents): { kill(): void };
  remove(): void;
}

export interface BuildContext {
  /** Progress text for the worker's build log. */
  say(text: string): void;
  /** Aborted when the worker goes away: nobody is waiting for the image any more. */
  signal: AbortSignal;
}

export interface Leftovers {
  containers: number;
  images: number;
  baseImages: number;
}

/**
 * What the runner needs from the place it runs containers: one operation for each kind of request it serves. The
 * runner itself checks every request (Project codes, working directories, lists, the images a session may use), then
 * calls the backend, so those checks are the same for every backend. A backend decides how things are run, built and
 * labelled, and says why it cannot in the words of its own platform.
 */
export interface ContainerBackend {
  /** Which platform the backend runs containers on; `hello` tells it. */
  readonly kind: RunnerBackendKind;
  /** What a session's or command's container may take, as the exit frame tells the worker when one runs out of it. */
  readonly memoryLimit?: string;
  /** The container runtime mode `hello` tells, where it is the backend's to say (Kubernetes); else the environment says. */
  readonly containerRuntimeMode?: 'none' | 'rootless';
  /** The image sessions run in when their Project has no Environment image. */
  readonly defaultImage: string;
  /** Why a request for this image of the Project may not be served, or null. The runner has checked the image's name. */
  environmentImageProblem(image: string, projectId: number, project: string): Promise<string | null>;
  /** Run a session: its output, input and signals; stdin stays open. */
  runSession(spec: SessionSpec, events: RunEvents): RunningContainer;
  /** Run a Project's command to its end; stdin is closed. */
  runCommand(spec: CommandSpec, events: RunEvents): RunningContainer;
  /**
   * Start a session container for the new engine and wait until commands can run in it. Null when the signal
   * aborted first (the container is removed). `onEnded` is called when it ends after it was ready, with whether it was
   * killed for memory (false when that is not known).
   */
  startEngineContainer(
    spec: EngineContainerSpec,
    signal: AbortSignal,
    onEnded: (result: { outOfMemory: boolean; machineMemory?: boolean }) => void,
  ): Promise<EngineContainer | { problem: string } | null>;
  /** Whether the sandbox works in this image, by default the default one. A pass may be remembered; a failure is not. */
  checkSandbox(image?: string): Promise<SandboxCheckReply>;
  /** Asks a Local LLM for one token from a container like a session's. */
  checkLocalLlm(request: { host: string; port: number; model: string }): Promise<LocalLlmCheckReply>;
  /** Requests one URL under `srt` from a container like a command's, with no mount and no credential. */
  checkUrl(request: { url: string; allowedDomains: string[] }): Promise<UrlCheckOutcome>;
  /** Build a Project's Environment image. `refused` when this backend may not build here. Null when the worker went away. */
  buildEnvironmentImage(
    input: { projectId: number; dockerfile: string },
    context: BuildContext,
  ): Promise<BuildImageReply | { refused: string } | null>;
  /** Remove the Environment images this runner made that are not in `keep`. */
  pruneEnvironmentImages(keep: Record<string, string[]>): Promise<PruneImagesReply>;
  /** Make devailoop-agent-base from the runner's recipe unless the image already comes from it. Null when the worker went away. */
  ensureAgentBase(input: EnsureBaseImageInput, context: BuildContext): Promise<EnsureBaseImageReply | null>;
  /**
   * Take a screenshot of each page in the screenshot image, pulling the image first when it is not there. `onPulling` is
   * called when a pull begins that this request waits for; the pull is not undone when `signal` aborts.
   */
  screenshot(
    input: { variants: { html: string }[] },
    context: { onPulling(): void; signal: AbortSignal },
  ): Promise<ScreenshotReply>;
  /** The id of devailoop-agent-base, or null when there is none. */
  baseImageId(): Promise<string | null>;
  /** Binds the backend to the instance, or says why it may not serve it: another instance already uses this host. */
  bindInstance(instance: string): Promise<string | null>;
  /** Removes what cut-off sessions and builds left behind. */
  removeLeftovers(): Promise<Leftovers>;
  /** Why the runner may not be stopped now, from what the backend still runs, or null. */
  busyReason(): Promise<string | null>;
}
