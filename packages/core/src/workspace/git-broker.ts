import { z } from 'zod';

/**
 * The git broker's contracts (ADR-0043): what an agent in a project's VM may ask the host about
 * its repository (`git_status`, `git_diff`, `git_log`, `git_show`) and what it gets back. Agents
 * have no native git with authority in the VM, so these four read-only questions are the whole
 * surface. Inputs are closed (`strict`): an unknown key, a flag or a ref name is a validation
 * failure, never an argument. The host fixes the run, the caller and the view from its own
 * records, so no input names a repository, a git directory, a ref or a run.
 *
 * Nothing here carries file contents except the bounded `patch` and `content` fields of results,
 * which the host never stores or logs.
 */

// ------------------------------------------------------------------------------------ limits

/** Most bytes of one patch, and of one historical file, in a result (UTF-8). */
export const GIT_BROKER_MAX_PATCH_BYTES = 32 * 1024;
/** Most commits one `git_log` answer lists. */
export const GIT_BROKER_MAX_LOG_ENTRIES = 50;
/** Most changed files one `git_status` page lists, and one `git_diff` / `git_show` answer counts. */
export const GIT_BROKER_STATUS_PAGE_SIZE = 200;
/** Most literal paths one `git_diff` may name. */
export const GIT_BROKER_MAX_PATHS = 20;
/** Longest repository-relative path an input may carry, in UTF-16 units. */
export const GIT_BROKER_MAX_PATH_LENGTH = 1024;
/** Most characters of an author name or commit subject in a log entry. */
export const GIT_BROKER_MAX_TEXT_CHARS = 200;
/** Most names the `exclusions` of a result lists. */
export const GIT_BROKER_MAX_EXCLUSIONS = 50;

/** The tools of the broker, as the control channel will name them. */
export const GIT_BROKER_TOOLS = ['git_status', 'git_diff', 'git_log', 'git_show'] as const;
export type GitBrokerTool = (typeof GIT_BROKER_TOOLS)[number];

// ------------------------------------------------------------------------------- selectors

/**
 * A repository-relative path taken literally. Refused: an empty path, an absolute path (leading
 * `/`, a drive letter, a backslash), a `.` or `..` or empty segment, NUL and other control
 * characters, a leading `:` (git's pathspec magic) and a first segment `.git`. Glob characters
 * are not special: the host runs git with `--literal-pathspecs`. A leading `-` is allowed (a file
 * may be called `-x`); the host always puts paths after `--`.
 */
export function isLiteralRepoPath(path: string): boolean {
  if (path.length === 0 || path.length > GIT_BROKER_MAX_PATH_LENGTH) return false;
  if (path.startsWith('/') || path.startsWith(':') || /^[A-Za-z]:/.test(path)) return false;
  if (path.includes('\\')) return false;
  // eslint-disable-next-line no-control-regex -- control characters are exactly what is refused
  if (/[\u0000-\u001f\u007f]/.test(path)) return false;
  const segments = path.split('/');
  if (segments.some((s) => s === '' || s === '.' || s === '..')) return false;
  return segments[0]?.toLowerCase() !== '.git';
}

export const GitLiteralPathSchema = z
  .string()
  .max(GIT_BROKER_MAX_PATH_LENGTH)
  .refine(isLiteralRepoPath, {
    message: 'not a literal repository-relative path',
  });

/** A full commit id, lowercase hexadecimal (SHA-1 or SHA-256). Never a ref, a range or a prefix. */
export const GitCommitIdSchema = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);

/** The id of a view the host recorded (a workspace or a commit checkout). Authority is not in it. */
export const GitViewIdSchema = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[A-Za-z0-9._:-]+$/);

/** A page selector the host handed out earlier. Opaque to the agent; the host parses its own. */
export const GitCursorSchema = z
  .string()
  .max(140)
  .regex(/^[A-Za-z0-9._-]+$/);

/**
 * What `git_diff` compares. `workspace-*`: the files in the agent's tree now (a sampled copy,
 * untracked files included) against its branch head or its start commit. `change-vs-ticket`: the
 * agent's sealed change (its branch head) against the ticket branch, from their merge base.
 * `ticket-vs-start`: what the ticket branch has gained since the commit the run started from.
 */
export const GIT_COMPARISONS = [
  'workspace-vs-head',
  'workspace-vs-start',
  'change-vs-ticket',
  'ticket-vs-start',
] as const;
export const GitComparisonSchema = z.enum(GIT_COMPARISONS);
export type GitComparison = z.infer<typeof GitComparisonSchema>;

/** The history anchors the host records for a view; `git_log` starts from one. */
export const GIT_ANCHORS = ['workspace-head', 'workspace-start', 'ticket-tip', 'target'] as const;
export const GitAnchorSchema = z.enum(GIT_ANCHORS);
export type GitAnchor = z.infer<typeof GitAnchorSchema>;

// -------------------------------------------------------------------------------- inputs

export const GitStatusInputSchema = z.strictObject({
  viewId: GitViewIdSchema,
  /** The next page, from a result's `nextCursor`. */
  cursor: GitCursorSchema.optional(),
});
export type GitStatusInput = z.infer<typeof GitStatusInputSchema>;

export const GitDiffInputSchema = z.strictObject({
  viewId: GitViewIdSchema,
  comparison: GitComparisonSchema,
  /** Limits the patch and the statistics to these paths (a folder name selects what is in it). */
  paths: z.array(GitLiteralPathSchema).max(GIT_BROKER_MAX_PATHS).optional(),
});
export type GitDiffInput = z.infer<typeof GitDiffInputSchema>;

export const GitLogInputSchema = z.strictObject({
  viewId: GitViewIdSchema,
  anchor: GitAnchorSchema,
  /** Only commits that changed this path. */
  path: GitLiteralPathSchema.optional(),
  cursor: GitCursorSchema.optional(),
});
export type GitLogInput = z.infer<typeof GitLogInputSchema>;

export const GitShowInputSchema = z
  .strictObject({
    viewId: GitViewIdSchema,
    commit: GitCommitIdSchema,
    /** `patch`: what the commit changed (default). `file`: the file as it was at the commit. */
    what: z.enum(['patch', 'file']).optional(),
    path: GitLiteralPathSchema.optional(),
  })
  .refine((input) => input.what !== 'file' || input.path !== undefined, {
    message: 'a file needs its path',
    path: ['path'],
  });
export type GitShowInput = z.infer<typeof GitShowInputSchema>;

// ------------------------------------------------------------------- the agent-facing inputs

/**
 * What an agent sends to each tool: the inputs above without `viewId`. The host binds the view
 * from the calling agent's identity (the run, the agent and its role), so no argument can name
 * another one. Closed like the full inputs: an unknown key is a validation failure. They are plain
 * objects (no refinement), because the tool servers read their `shape`; the host rebuilds the full
 * input with its own `viewId` and parses it with the refined schema before anything runs.
 */
export const GitStatusToolInputSchema = GitStatusInputSchema.omit({ viewId: true });
export const GitDiffToolInputSchema = GitDiffInputSchema.omit({ viewId: true });
export const GitLogToolInputSchema = GitLogInputSchema.omit({ viewId: true });
export const GitShowToolInputSchema = z.strictObject({
  commit: GitCommitIdSchema,
  what: z.enum(['patch', 'file']).optional(),
  path: GitLiteralPathSchema.optional(),
});

// ------------------------------------------------------------------------------- results

const IsoSchema = z.iso.datetime();
const CommitOrNull = GitCommitIdSchema.nullable();

/** The commits a request resolved (mutable anchors are read once); `null`: the view has none. */
export const GitResolvedSchema = z.strictObject({
  start: CommitOrNull,
  head: CommitOrNull,
  ticketTip: CommitOrNull,
  target: CommitOrNull,
});
export type GitResolved = z.infer<typeof GitResolvedSchema>;

/** What every answer says about itself. */
const AnswerBase = {
  viewId: GitViewIdSchema,
  resolved: GitResolvedSchema,
  /** When the host read the repository (and, for a workspace read, copied the tree). */
  capturedAt: IsoSchema,
  /** The VM generation a workspace read was copied in; `null` for an answer from commits only. */
  vmGeneration: z.number().int().nonnegative().nullable(),
  /**
   * Names the copy of the tree left out (attachment copies, setup outputs, heavy folders the
   * branch does not track): a file under one of them is not in a workspace answer.
   */
  exclusions: z
    .array(z.string().min(1).max(GIT_BROKER_MAX_PATH_LENGTH))
    .max(GIT_BROKER_MAX_EXCLUSIONS),
} as const;

export const GIT_FILE_STATUSES = [
  'added',
  'modified',
  'deleted',
  'renamed',
  'copied',
  'type-changed',
  'untracked',
] as const;

export const GitFileChangeSchema = z.strictObject({
  path: z.string().min(1).max(4096),
  /** The old name of a renamed or copied file. */
  oldPath: z.string().min(1).max(4096).optional(),
  status: z.enum(GIT_FILE_STATUSES),
  /** Git treats the file as binary: no patch, and no line counts. */
  binary: z.boolean(),
  additions: z.number().int().nonnegative().nullable(),
  deletions: z.number().int().nonnegative().nullable(),
});
export type GitFileChange = z.infer<typeof GitFileChangeSchema>;

export const GitStatusResultSchema = z.strictObject({
  ...AnswerBase,
  /** The commit the changes are measured from: the branch head. */
  base: GitCommitIdSchema,
  files: z.array(GitFileChangeSchema).max(GIT_BROKER_STATUS_PAGE_SIZE),
  /** All changed files, whatever this page shows. */
  total: z.number().int().nonnegative(),
  nextCursor: GitCursorSchema.nullable(),
});
export type GitStatusResult = z.infer<typeof GitStatusResultSchema>;

export const GitDiffResultSchema = z.strictObject({
  ...AnswerBase,
  comparison: GitComparisonSchema,
  /** The commit compared from, and the one compared to (`null`: the files in the tree). */
  from: GitCommitIdSchema,
  to: CommitOrNull,
  files: z.array(GitFileChangeSchema).max(GIT_BROKER_STATUS_PAGE_SIZE),
  /** Changed files in all; `files` lists the first ones when there are more. */
  totalFiles: z.number().int().nonnegative(),
  patch: z.string(),
  /** The patch, or the file list, was cut: ask again for fewer paths. */
  truncated: z.boolean(),
});
export type GitDiffResult = z.infer<typeof GitDiffResultSchema>;

export const GitLogEntrySchema = z.strictObject({
  commit: GitCommitIdSchema,
  parents: z.array(GitCommitIdSchema).max(16),
  authoredAt: IsoSchema,
  author: z.string().max(GIT_BROKER_MAX_TEXT_CHARS),
  subject: z.string().max(GIT_BROKER_MAX_TEXT_CHARS),
});
export type GitLogEntry = z.infer<typeof GitLogEntrySchema>;

export const GitLogResultSchema = z.strictObject({
  ...AnswerBase,
  anchor: GitAnchorSchema,
  /** The commit the list starts from, as resolved when the first page was asked. */
  from: GitCommitIdSchema,
  entries: z.array(GitLogEntrySchema).max(GIT_BROKER_MAX_LOG_ENTRIES),
  nextCursor: GitCursorSchema.nullable(),
});
export type GitLogResult = z.infer<typeof GitLogResultSchema>;

export const GitShowResultSchema = z.strictObject({
  ...AnswerBase,
  commit: GitLogEntrySchema,
  what: z.enum(['patch', 'file']),
  /** `patch`: what the commit changed, against its first parent. */
  files: z.array(GitFileChangeSchema).max(GIT_BROKER_STATUS_PAGE_SIZE),
  totalFiles: z.number().int().nonnegative(),
  /** `patch`: the patch text. `file`: the file's text (empty for a binary file). */
  content: z.string(),
  /** `file`: the file's size in bytes at the commit. */
  size: z.number().int().nonnegative().nullable(),
  binary: z.boolean(),
  truncated: z.boolean(),
});
export type GitShowResult = z.infer<typeof GitShowResultSchema>;

// -------------------------------------------------------------------------------- refusals

/**
 * Why the broker answered nothing. `view_not_found` covers an unknown view, another run's view and
 * a view the caller may not use, so an agent cannot learn which exist. `commit_not_allowed` covers
 * a commit that does not exist and one that no allowed anchor reaches, for the same reason.
 */
export const GIT_BROKER_REFUSALS = [
  'invalid_input',
  'view_not_found',
  'comparison_unavailable',
  'commit_not_allowed',
  'path_not_found',
  'bad_cursor',
  'vm_not_running',
  'vm_changed',
  'generation_unknown',
  'tree_out_of_sync',
  'filter_unsupported',
  'busy',
  'unavailable',
] as const;
export const GitBrokerRefusalCodeSchema = z.enum(GIT_BROKER_REFUSALS);
export type GitBrokerRefusalCode = z.infer<typeof GitBrokerRefusalCodeSchema>;

/** The sentences agents see: fixed, with no path, name or content in them. */
export const GIT_BROKER_REFUSAL_TEXT: Record<GitBrokerRefusalCode, string> = {
  invalid_input: 'The request is not valid for this tool.',
  view_not_found: 'There is no such view for this run.',
  comparison_unavailable: 'This view has no such comparison.',
  commit_not_allowed: 'That commit is not part of the history this view may read.',
  path_not_found: 'No such file at that commit.',
  bad_cursor: 'That page selector is not valid; ask again without it.',
  vm_not_running: "The project's VM is not running, so the tree cannot be read now.",
  vm_changed: "The project's VM restarted since this agent started; the tree was not read.",
  generation_unknown:
    "The project's VM generation this agent started in is not known, so its tree was not read.",
  tree_out_of_sync:
    "The agent's folder in the VM is missing a merge that has to be written into it first; the host repairs this before the next turn.",
  filter_unsupported:
    'The tree names a git filter that the project configures; the host does not run it, so the tree cannot be compared.',
  busy: 'Another read of this tree is running; try again in a moment.',
  unavailable: 'The repository could not be read now.',
};
