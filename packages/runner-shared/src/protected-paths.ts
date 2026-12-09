import { join } from 'node:path';

/** Where a protected path is found. */
export type ProtectedBase = 'working-copy' | 'home';

/** A path the Agent may not change, whichever engine runs the session. */
export interface ProtectedPath {
  base: ProtectedBase;
  /** Relative to its base. A directory covers everything in it. */
  path: string;
}

/**
 * The paths a session's tools and commands may not change: what would run code outside the sandbox
 * or alter its settings the next time something reads it. The same list for every engine: commands are
 * held by the sandbox, and file tools by the engine's own check. The Claude engine does not rely on Claude
 * Code's list (it lets its file tools write `.claude/launch.json`): the worker's hook, `protected-write-guard.ts`,
 * refuses these, with `Edit` deny rules behind it (docs/agent-security.md). The rest of `.git/` stays writable, as a commit must write objects and refs.
 */
export const PROTECTED_PATHS: ProtectedPath[] = [
  ...[
    '.mcp.json',
    '.gitmodules',
    '.gitconfig',
    '.ripgreprc',
    '.idea',
    '.vscode',
    '.claude/agents',
    '.claude/commands',
    '.claude/hooks',
    '.claude/launch.json',
    '.claude/loop.md',
    '.claude/output-styles',
    '.claude/routines',
    '.claude/scheduled_tasks.json',
    '.claude/settings.json',
    '.claude/settings.local.json',
    '.claude/skills',
    '.claude/workflows',
    '.git/hooks',
    '.git/config',
  ].map((path) => ({ base: 'working-copy' as const, path })),
  ...['.bash_profile', '.bashrc', '.profile', '.zprofile', '.zshrc', '.gitconfig'].map((path) => ({
    base: 'home' as const,
    path,
  })),
];

/** The protected paths as absolute paths, for a session whose working copy and home are these. */
export function protectedPathsOf(workingCopy: string, home: string): string[] {
  return PROTECTED_PATHS.map((entry) => join(entry.base === 'home' ? home : workingCopy, entry.path));
}
