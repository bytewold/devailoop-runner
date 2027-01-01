/**
 * A Project's Environment: the Dockerfile its Agent image is built from. The image every
 * Environment builds on, and the one a Project without a good image of its own runs in.
 */
export const AGENT_BASE_IMAGE = 'devailoop-agent-base';

/** The most text an Environment may hold, in characters. */
export const MAX_ENVIRONMENT_LENGTH = 64 * 1024;

/** How long one build may take before it is stopped. */
export const ENVIRONMENT_BUILD_TIME_LIMIT_MS = 30 * 60 * 1000;

/** The most of a build's log that is kept: its end, where a failure shows. */
export const MAX_BUILD_LOG_CHARS = 256 * 1024;

export const ENVIRONMENT_BUILD_STATES = ['queued', 'building', 'succeeded', 'failed'] as const;
export type EnvironmentBuildState = (typeof ENVIRONMENT_BUILD_STATES)[number];

/*
 * The check below reads a Dockerfile as BuildKit's parser does (frontend/dockerfile/parser): wherever the two read it
 * differently, a second FROM or a parser directive can be hidden from the check.
 * The exports here are copied into apps/web/src/lib/environment-risks.ts.
 */

/** What BuildKit trims from the start of a line (Go's unicode.IsSpace). trim() takes U+FEFF too, and leaves U+0085. */
const SPACE = '[\\t\\n\\v\\f\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]';
export const LEADING_SPACE = new RegExp(`^${SPACE}+`);
export const BLANK_OR_COMMENT = new RegExp(`^${SPACE}*(?:#|$)`);
/** A line ending in one backslash, then at most spaces and tabs, is continued. After two backslashes or more it is not. */
export const CONTINUATION = /(^|[^\\])\\[ \t]*$/;

/** The lines as BuildKit splits them: at each "\n", with the "\r"s before it dropped, and without a byte-order mark. */
export function linesOf(dockerfile: string): string[] {
  // The lookbehind tries each run of "\r" once, so that a long one cannot make the check slow.
  return dockerfile
    .replace(/^\uFEFF/, '')
    .split('\n')
    .map((line) => line.replace(/(?<!\r)\r+$/, ''));
}

/** A line that is part of an instruction, without the backslash that continues it. */
type Line = { text: string; continued: boolean };

/** The lines instructions are made of: BuildKit skips comments and blank lines, also inside a continued instruction. */
function instructionLines(dockerfile: string): Line[] {
  return linesOf(dockerfile)
    .filter((line) => !BLANK_OR_COMMENT.test(line))
    .map((line) => ({ text: line.replace(CONTINUATION, '$1'), continued: CONTINUATION.test(line) }));
}

/** The instruction that starts at `lines[start]`, read to its end or until it holds `enough` characters. */
function instructionAt(lines: Line[], start: number, enough = Infinity): string {
  let text = '';
  for (let index = start; index < lines.length && text.length < enough; index++) {
    const line = lines[index]!;
    // Nothing goes between continued lines, so a word split over two lines is one word.
    text += text ? line.text : line.text.replace(LEADING_SPACE, '');
    if (!line.continued) break;
  }
  return text;
}

/**
 * The lines an instruction may start on. Before the first "<" these are exactly where BuildKit starts one. A "<" may
 * open a heredoc, after whose end BuildKit starts afresh, whatever the lines before seem to continue, so from there on
 * every line counts: more than BuildKit reads, to be safe, rather than working out where each heredoc ends.
 */
function instructionStarts(lines: Line[]): number[] {
  const starts: number[] = [];
  let within = false;
  let heredoc = false;
  lines.forEach(({ text, continued }, index) => {
    const blank = text.replace(LEADING_SPACE, '') === '';
    if (!blank && (heredoc || !within)) starts.push(index);
    within = continued && (within || !blank);
    heredoc ||= text.includes('<');
  });
  return starts;
}

const OWN_FROM = new RegExp(`^FROM[\\t\\v\\f\\r ]+${AGENT_BASE_IMAGE}(:latest)?${SPACE}*$`, 'i');
const ANY_FROM = /^FROM(?:[\t\v\f\r ]|$)/i;

/**
 * Why an Environment's Dockerfile is refused, or null if it may be built. It must build on
 * devailoop-agent-base and nothing else, and may not choose its own BuildKit frontend, which
 * would be another image run during the build.
 */
export function environmentProblem(dockerfile: string): string | null {
  if (dockerfile.length > MAX_ENVIRONMENT_LENGTH) {
    return `The Environment is too long: it may be at most ${MAX_ENVIRONMENT_LENGTH} characters.`;
  }
  // BuildKit drops a byte-order mark and a leading "#!" line before it looks for parser directives,
  // so a directive may follow them. Refuse the "#!" line, and any "key=value" comment line before
  // the first instruction (more than BuildKit reads as directives, to be safe).
  let leading = true;
  const directive = new RegExp(`^#${SPACE}*[a-z]+\\s*=`, 'i');
  for (const raw of linesOf(dockerfile)) {
    const line = raw.replace(LEADING_SPACE, '');
    if (line === '') continue;
    if (!line.startsWith('#')) break;
    if (leading && line.startsWith('#!')) {
      return 'The Environment may not start with a "#!" line. Remove that line.';
    }
    leading = false;
    if (directive.test(line)) {
      return 'The Environment may not have a parser directive such as "# syntax=". Remove that line.';
    }
  }
  const lines = instructionLines(dockerfile);
  const [first, ...others] = instructionStarts(lines);
  if (first === undefined || !OWN_FROM.test(instructionAt(lines, first))) {
    return `The Environment must start with "FROM ${AGENT_BASE_IMAGE}", so the Agent's image keeps what the Agent needs.`;
  }
  const second = others.find((start) => ANY_FROM.test(instructionAt(lines, start, 'FROM '.length)));
  if (second !== undefined) {
    const problem = `The Environment may have only one FROM, "FROM ${AGENT_BASE_IMAGE}". To take files from another image, use COPY --from=<image>.`;
    // After a "<" the line may be no instruction to BuildKit, so say why it is refused all the same.
    if (!lines.slice(0, second).some(({ text }) => text.includes('<'))) return problem;
    return `${problem} After a "<", no line may start with "from", even inside a command or a heredoc: put something before it on that line, or join it to the line above.`;
  }
  return null;
}

/**
 * The repository a Project's Environment images are tagged in. It is named by the Project's id,
 * which no other Project of the instance shares, whichever Organisation it belongs to, so
 * workers of different Organisations may use one Docker host without sharing an image.
 */
export function environmentRepository(projectId: number): string {
  return `devailoop-env-${projectId}`;
}

/**
 * The tag of the image a Project's Environment builds, from the hash of its Dockerfile: the
 * first 12 hex digits of its SHA-256, which the runner works out.
 */
export function environmentImageTag(projectId: number, hash: string): string {
  return `${environmentRepository(projectId)}:${hash}`;
}

/** Whether a name is one of this Project's Environment images, in the exact form the runner gives them. */
export function isEnvironmentImageOf(projectId: number, image: string): boolean {
  const [repository, tag, ...rest] = image.split(':');
  return rest.length === 0 && repository === environmentRepository(projectId) && /^[0-9a-f]{12}$/.test(tag ?? '');
}

/**
 * Where each Project's directory is, in the worker's data directory: `projects/<code>`. It holds the
 * Project's Agent home (`home`) and its Tickets' working copies (`working-copies`), side by side, with `transfer` and the worker's
 * `staging`. A session's container mounts only the home (read-write), `transfer` and `working-copies` (read-only) and its own
 * working copy over `working-copies`, never the directory whole, so it cannot rename, remove or replace an entry of
 * `working-copies` (DAIL-2764): another Ticket's working copy is never writable to it.
 */
export const PROJECTS_DIR = 'projects';

/**
 * Makes sure a name that becomes one folder of a path (a Project code, a Ticket Number) cannot leave
 * its parent: it throws on an empty name, "." and "..", and on a slash, backslash or NUL.
 */
export function assertPathSegment(value: string, what: string): string {
  if (typeof value !== 'string' || value === '' || value === '.' || value === '..' || /[\\/\0]/.test(value))
    throw new Error(`${what} is not a safe folder name: ${JSON.stringify(value)}`);
  return value;
}

/** A Project's directory, given the data directory (/data in the worker and in every Agent container). */
export function projectDirOf(dataDir: string, projectCode: string): string {
  return `${dataDir.replace(/\/+$/, '')}/${PROJECTS_DIR}/${assertPathSegment(projectCode, 'The Project code')}`;
}

/**
 * Where each Project's Agent home was before the Project directory: `agent-homes/<code>`. The worker
 * moves them to `projects/<code>/home` when it starts.
 */
export const AGENT_HOMES_DIR = 'agent-homes';

/**
 * A Project's Agent home: `projects/<code>/home`. Caches and anything else a Run leaves in its
 * home stay with its own Project.
 */
export function agentHomeOf(dataDir: string, projectCode: string): string {
  return `${projectDirOf(dataDir, projectCode)}/${HOME_DIR}`;
}

/** Where each Ticket's own Agent home is, in its Project's directory: `projects/<code>/homes/<Ticket Number>`. */
export const TICKET_HOMES_DIR = 'homes';

/** The Agent homes of a Project's Tickets, given the data directory. */
export function ticketHomesOf(dataDir: string, projectCode: string): string {
  return `${projectDirOf(dataDir, projectCode)}/${TICKET_HOMES_DIR}`;
}

/** A Ticket's own Agent home, given the data directory: what only that Ticket's sessions and commands may change. */
export function ticketHomeOf(dataDir: string, ticketNumber: string): string {
  return `${ticketHomesOf(dataDir, projectCodeOfTicket(ticketNumber))}/${assertPathSegment(ticketNumber, 'The Ticket Number')}`;
}

/**
 * Where each Project's Claude Code directory is, in the data directory: `claude-configs/<code>`.
 * It is Claude Code's CLAUDE_CONFIG_DIR in the Project's sessions, holding their transcripts, so
 * no session of one Project has another's transcripts anywhere it can reach. A session's container
 * has only the transcript folder of its own working directory in it (runner protocol 14).
 */
export const CLAUDE_CONFIGS_DIR = 'claude-configs';

/** A Project's Claude Code directory, given the data directory (/data in the worker and in every Agent container). */
export function claudeConfigOf(dataDir: string, projectCode: string): string {
  return `${dataDir.replace(/\/+$/, '')}/${CLAUDE_CONFIGS_DIR}/${assertPathSegment(projectCode, 'The Project code')}`;
}

/** The folder of a Claude Code directory that holds the transcripts, one folder in it for each working directory. */
export const TRANSCRIPTS_DIR = 'projects';

/**
 * How Claude Code names the folder of a session's transcript in `projects`: after its working directory, every other
 * character a dash. A name past 200 characters it would shorten, which a working directory of the runner's never reaches.
 * A test of the worker's runs Claude Code to keep this so.
 */
export const transcriptFolderName = (cwd: string): string => cwd.replace(/[^a-zA-Z0-9]/g, '-');

/** The folder of the transcripts of sessions working in `cwd`, in the Claude Code directory `claudeDir`. */
export const transcriptFolderOf = (claudeDir: string, cwd: string): string =>
  `${claudeDir}/${TRANSCRIPTS_DIR}/${transcriptFolderName(cwd)}`;

/**
 * Where every Project's sessions kept Claude Code's directory before each Project had its own.
 * The worker moves the transcripts out of it into each Project's directory when it starts, then removes it.
 */
export const SHARED_CLAUDE_CONFIG_DIR = 'claude';

/** Where each Ticket's working copy is, in its Project's directory: `projects/<code>/working-copies/<Ticket Number>`. */
export const WORKING_COPIES_DIR = 'working-copies';

/** A Project's Agent home, in its Project's directory (`agentHomeOf`). */
export const HOME_DIR = 'home';

/** Where the worker leaves what the Project's sessions may read but not write, in its Project's directory. */
export const TRANSFER_DIR = 'transfer';

/**
 * The working copy of a branch merge: a name no Ticket has (a Ticket Number ends in a number, this in `B<id>`), which
 * still belongs to the Project, so that the working copy, the sandboxed git's directory and the bundles made for it are
 * the Project's own and no other Project's merge can read them. The runner accepts it as a working directory
 * (`WORKING_COPY_PATTERN` in its request-checks.ts): a change of the name needs a change there and a runner release.
 */
export const branchWorkingCopyName = (projectCode: string, branchId: number) => `${projectCode}-B${branchId}`;

/** The code of the Project a Ticket Number belongs to: everything before the last dash. */
export function projectCodeOfTicket(ticketNumber: string): string {
  return ticketNumber.slice(0, ticketNumber.lastIndexOf('-'));
}

/** A Project's working copies, given the data directory. */
export function workingCopiesOf(dataDir: string, projectCode: string): string {
  return `${projectDirOf(dataDir, projectCode)}/${WORKING_COPIES_DIR}`;
}

/** A Ticket's working copy, given the data directory (/data in the worker and in every Agent container). */
export function workingCopyOf(dataDir: string, ticketNumber: string): string {
  return `${workingCopiesOf(dataDir, projectCodeOfTicket(ticketNumber))}/${assertPathSegment(ticketNumber, 'The Ticket Number')}`;
}

/** Where each Repository's mirror is, in the data directory: `mirrors/<owner>/<name>.git`. Only the worker itself uses them. */
export const MIRRORS_DIR = 'mirrors';

/** Where each relevance check's checkout of the default branch is, in the data directory: `relevance-checks/<PROJECT>/<question id>`. Removed when the answer ends. */
export const RELEVANCE_CHECKS_DIR = 'relevance-checks';

/** A question's checkout of the default branch, given the data directory. Its path depends only on the Project and the question, so it is known before the checkout is made. */
export function defaultBranchCheckoutOf(dataDir: string, projectCode: string, questionId: number): string {
  return `${dataDir.replace(/\/+$/, '')}/${RELEVANCE_CHECKS_DIR}/${assertPathSegment(projectCode, 'The Project code')}/${assertPathSegment(String(questionId), 'The question id')}`;
}

/** Where a chat on a Ticket that has no working copy is answered from, in the data directory. Always empty. */
export const CHAT_WITHOUT_WORKING_COPY_DIR = 'chat-without-working-copy';
