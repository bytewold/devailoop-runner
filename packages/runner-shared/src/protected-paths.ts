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
  // `.config/git` is git's second global config (`$XDG_CONFIG_HOME/git/config`, also `attributes` and `ignore`): it can set
  // `core.fsmonitor`, `core.hooksPath` or `core.sshCommand`. The rest of `.config` stays writable.
  ...['.bash_profile', '.bashrc', '.profile', '.zprofile', '.zshrc', '.gitconfig', '.config/git'].map((path) => ({
    base: 'home' as const,
    path,
  })),
];

/** The protected paths as absolute paths, for a session whose working copy and home are these. */
export function protectedPathsOf(workingCopy: string, home: string): string[] {
  return PROTECTED_PATHS.map((entry) => join(entry.base === 'home' ? home : workingCopy, entry.path));
}

/** Shell startup files besides `PROTECTED_PATHS`' that a command may not write in the home either. */
export const HOME_SHELL_FILES = ['.bash_aliases', '.bash_login', '.bash_logout', '.zshenv', '.zlogin', '.zlogout'];

/** What a command's sandbox denies in the home: the home entries of `PROTECTED_PATHS` and `HOME_SHELL_FILES`. */
export function homeDenyWrite(home: string): string[] {
  return [
    ...PROTECTED_PATHS.filter((entry) => entry.base === 'home').map((entry) => join(home, entry.path)),
    ...HOME_SHELL_FILES.map((name) => join(home, name)),
  ];
}

/**
 * The working copy's protected paths, for the sandbox of the Test command. Not for git: a repository may track
 * `.claude/skills` or `.claude/settings.json`, and a checkout or merge must be able to change them. `srt`'s own
 * fixed list, which git keeps, covers only part of this one.
 */
export function workingCopyDenyWrite(workingCopy: string): string[] {
  return PROTECTED_PATHS.filter((e) => e.base === 'working-copy').map((e) => join(workingCopy, e.path));
}

/** What the sandbox of the Test command denies: the home's list and the working copy's protected paths. */
export function commandDenyWrite(workingCopy: string, home: string): string[] {
  return [...homeDenyWrite(home), ...workingCopyDenyWrite(workingCopy)];
}
