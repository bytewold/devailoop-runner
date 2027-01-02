// The settings of Claude Code's own command sandbox. A session and the start-up check of that sandbox
// (`claude-guard-check.ts`) both take them from here, so that what is tried is what a session is given.

export interface ClaudeSandboxInput<Network extends object> {
  /** The hosts its commands may reach. */
  hosts: string[];
  /** Network settings beyond the hosts. */
  network?: Network;
  allowWrite: string[];
  denyWrite: string[];
  denyRead: string[];
  /** What is read inside a denied path. */
  allowRead: string[];
  /** Environment variables its commands do not get. */
  credentialVars: readonly string[];
}

/** The `sandbox` setting of a Claude Code session. */
export function claudeSandboxSettings<Network extends object = object>(input: ClaudeSandboxInput<Network>) {
  return {
    enabled: true,
    failIfUnavailable: true,
    autoAllowBashIfSandboxed: true,
    allowUnsandboxedCommands: false,
    network: { allowedDomains: input.hosts, ...(input.network as Network) },
    filesystem: {
      allowWrite: input.allowWrite,
      denyWrite: input.denyWrite,
      denyRead: input.denyRead,
      ...(input.allowRead.length > 0 ? { allowRead: input.allowRead } : {}),
    },
    credentials: { envVars: input.credentialVars.map((name) => ({ name, mode: 'deny' as const })) },
  };
}
