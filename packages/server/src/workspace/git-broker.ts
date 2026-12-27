import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import {
  GIT_BROKER_MAX_LOG_ENTRIES,
  GIT_BROKER_MAX_PATCH_BYTES,
  GIT_BROKER_REFUSAL_TEXT,
  GIT_BROKER_STATUS_PAGE_SIZE,
  GitCommitIdSchema,
  GitDiffInputSchema,
  GitDiffResultSchema,
  GitLogInputSchema,
  GitLogResultSchema,
  GitShowInputSchema,
  GitShowResultSchema,
  GitStatusInputSchema,
  GitStatusResultSchema,
  type GitAnchor,
  type GitBrokerRefusalCode,
  type GitDiffInput,
  type GitDiffResult,
  type GitFileChange,
  type GitLogInput,
  type GitLogResult,
  type GitResolved,
  type GitShowInput,
  type GitShowResult,
  type GitStatusInput,
  type GitStatusResult,
} from '@acp/core';
import { HttpError } from '../errors.js';
import { errorFields, silentLogger, type Logger } from '../logger.js';
import { GitCommandError, TreeInspectRefusal } from './errors.js';
import { LOG_FORMAT, fileChanges, parseLog } from './git-broker-parse.js';
import { READ_ONLY_GIT_CONFIG, READ_ONLY_GIT_ENV, type GitRunner } from './git.js';
import type { SnapshotExcludes } from './vm-layout.js';
import {
  SAFE_GIT_CONFIG,
  VM_TREE_GIT_CONFIG,
  type InspectedTree,
  type Workspace,
  type WorkspaceManager,
} from './manager.js';

/**
 * The git broker (ADR-0043): the read-only answers an agent in a project's VM gets about its
 * repository, in place of a native git with authority. The server fixes who asks and what they may
 * see; this module turns an allowed question into fixed `git` argument arrays and bounded results.
 *
 * - A **view** is something the host recorded (a workspace, or the commits of a ticket). Authority
 *   comes from `GitViewSource`, which the host implements from its own records, never from input.
 * - **Commit ids** from input are accepted only when they are a recorded anchor or reachable from
 *   one. A valid-looking hash alone grants nothing.
 * - **Workspace reads** (`git_status`, and `git_diff` of the tree) go through
 *   `WorkspaceManager.inspect`: a host-only copy the VM sent as a strict tar, and the trusted git
 *   folder. Git compares that copy through a temporary index made from the pinned head, with its
 *   own object folder in front of the repository's, so nothing in the repository (its index,
 *   refs or objects) changes. No VM is started and no tree is repaired.
 * - **Commit reads** (`git_log`, `git_show`, and the `change-vs-ticket` and `ticket-vs-start`
 *   comparisons) use the repository's objects only and need no VM.
 * - No hooks, fsmonitor, external diff, textconv or filter runs; a tree that names a configured
 *   filter is refused. Output is bounded and says when it was cut. Nothing read is stored or
 *   logged: the logger gets ids, counts and refusal codes only.
 *
 * Nothing here writes a ref, commits, fetches or pushes. The control service exposes the four
 * tools to the agents of a VM project (`control/git-tools.ts`), each with its own view.
 */

/** Why a request was refused; its sentence is `GIT_BROKER_REFUSAL_TEXT[code]`. */
export class GitBrokerError extends Error {
  override readonly name = 'GitBrokerError';
  constructor(readonly code: GitBrokerRefusalCode) {
    super(GIT_BROKER_REFUSAL_TEXT[code]);
  }
}

/** The host-derived context of one request. None of it comes from a model. */
export interface GitBrokerAccess {
  projectId: string;
  runId: string;
  /** The agent that asked, for the view source's decision and the log. */
  callerAgentRunId: string;
  /** The view asked about; the input's `viewId` must be this one. */
  viewId: string;
  /** When given, the views this caller may use; any other is refused before it is resolved. */
  allowedViewIds?: readonly string[];
  /** The VM generation the caller was prepared in; a workspace read refuses another one. */
  vmGeneration?: number;
  /**
   * A read of the tree needs `vmGeneration`: without one the read is refused
   * (`generation_unknown`) instead of running unchecked. Set for every agent in a project's VM;
   * a project without a VM has no generation to know.
   */
  generationRequired?: boolean;
}

/**
 * What the host recorded for one view. The commit ids are read once per request by the host
 * (a mutable branch is resolved then, not later).
 */
export interface GitBrokerView {
  id: string;
  projectId: string;
  runId: string;
  /** The owner's repository. */
  repoRoot: string;
  /** Present for a workspace view: the agent's tree and branch. */
  workspace?: Workspace;
  /**
   * With a `workspace`: its branch is the view's head, but the tree is not read. For a viewer
   * that has no business in another agent's files (a change reviewer reads the sealed commits).
   */
  commitsOnly?: boolean;
  /**
   * Branches of the run's other agents (the lead's helpers): their tips count as anchors for
   * `git_show` and nothing else. A name that is not an app branch, or has no tip, is skipped.
   */
  helperBranches?: readonly string[];
  /** The commit the run started from. */
  start: string | null;
  /** The ticket branch's tip. */
  ticketTip: string | null;
  /** The recorded target branch's tip. */
  target: string | null;
}

export interface GitViewSource {
  /** The recorded view for this caller, or undefined (unknown, or not theirs). */
  resolve(request: {
    projectId: string;
    runId: string;
    callerAgentRunId: string;
    viewId: string;
  }): GitBrokerView | undefined | Promise<GitBrokerView | undefined>;
}

export interface GitBrokerDeps {
  /** The app's data folder: the broker's temporary folders live under `<dataDir>/git-broker`. */
  dataDir: string;
  git: GitRunner;
  manager: Pick<WorkspaceManager, 'inspect'>;
  views: GitViewSource;
  logger?: Logger;
  now?: () => Date;
}

export interface GitBroker {
  status(access: GitBrokerAccess, input: GitStatusInput): Promise<GitStatusResult>;
  diff(access: GitBrokerAccess, input: GitDiffInput): Promise<GitDiffResult>;
  log(access: GitBrokerAccess, input: GitLogInput): Promise<GitLogResult>;
  show(access: GitBrokerAccess, input: GitShowInput): Promise<GitShowResult>;
  /** Removes temporary folders a crash left behind (call at start-up, before any request). */
  sweep(): Promise<void>;
}

export const GIT_BROKER_DIR = 'git-broker';

/** Repeated on every call: hooks, fsmonitor, filters' attribute files and submodules are off. */
const READ_CONFIG: readonly string[] = [
  '--literal-pathspecs',
  ...SAFE_GIT_CONFIG,
  ...VM_TREE_GIT_CONFIG,
  '-c',
  'gc.auto=0',
  '-c',
  'maintenance.auto=false',
  // No signature check on any read: `log.showSignature` of the repository would run its verifier.
  '-c',
  'log.showSignature=false',
  // A partial clone's missing object is never fetched (see `READ_ONLY_GIT_ENV`).
  ...READ_ONLY_GIT_CONFIG,
];

/** The environment of every broker git call: no system config or attributes, no lazy fetch. */
const READ_ENV = READ_ONLY_GIT_ENV;

const DIFF_OPTIONS = [
  '-M',
  '--no-color',
  '--no-ext-diff',
  '--no-textconv',
  '--src-prefix=a/',
  '--dst-prefix=b/',
] as const;

/** Bytes of the start of a file git looks at to decide it is binary. */
const BINARY_SNIFF = 8000;
const BRANCH_REF = /^acp\/[A-Za-z0-9._-]{1,100}\/[A-Za-z0-9._-]{1,100}$/;
const LOG_CURSOR = /^([0-9a-f]{40}|[0-9a-f]{64})\.(\d{1,6})$/;
const PAGE_CURSOR = /^\d{1,6}$/;

type Run = (
  args: readonly string[],
  options?: { maxOutputBytes?: number; input?: string },
) => Promise<{ stdout: string; truncated: boolean }>;

interface Request {
  view: GitBrokerView;
  /** Reads the repository's objects (no work tree, no index). */
  objects: Run;
  /** The workspace's branch head as it is now; null for a view without a workspace. */
  head: string | null;
  /** The tips of the view's `helperBranches` as they are now. */
  helperTips: string[];
}

export function createGitBroker(deps: GitBrokerDeps): GitBroker {
  const logger = deps.logger ?? silentLogger;
  const now = deps.now ?? (() => new Date());
  const root = join(deps.dataDir, GIT_BROKER_DIR);
  /** Workspaces with a tree read in flight: one at a time each. */
  const inFlight = new Set<string>();
  const commonDirs = new Map<string, string>();

  const refuse = (code: GitBrokerRefusalCode): GitBrokerError => new GitBrokerError(code);

  // ------------------------------------------------------------------------ access and views

  async function resolveView(access: GitBrokerAccess, viewId: string): Promise<GitBrokerView> {
    // The model's id must be the one the host bound; anything else is another view's name.
    if (viewId !== access.viewId) throw refuse('view_not_found');
    if (access.allowedViewIds !== undefined && !access.allowedViewIds.includes(access.viewId)) {
      throw refuse('view_not_found');
    }
    const view = await deps.views.resolve({
      projectId: access.projectId,
      runId: access.runId,
      callerAgentRunId: access.callerAgentRunId,
      viewId: access.viewId,
    });
    // A source that returns another run's or project's view is as wrong as no view.
    if (
      view === undefined ||
      view.id !== access.viewId ||
      view.projectId !== access.projectId ||
      view.runId !== access.runId
    ) {
      throw refuse('view_not_found');
    }
    const ws = view.workspace;
    if (
      ws !== undefined &&
      (ws.runId !== access.runId ||
        // A legacy project's workspace record has no project id; a VM project's names its own.
        (ws.projectId !== undefined && ws.projectId !== access.projectId))
    ) {
      throw refuse('view_not_found');
    }
    for (const id of [view.start, view.ticketTip, view.target]) {
      if (id !== null && !GitCommitIdSchema.safeParse(id).success) throw refuse('unavailable');
    }
    return view;
  }

  /** Git on the repository's objects only: no work tree, no index, nothing written. */
  async function commonDirOf(repoRoot: string): Promise<string> {
    const known = commonDirs.get(repoRoot);
    if (known !== undefined) return known;
    const found = (
      await deps.git(
        [
          ...SAFE_GIT_CONFIG,
          ...READ_ONLY_GIT_CONFIG,
          'rev-parse',
          '--path-format=absolute',
          '--git-common-dir',
        ],
        { cwd: repoRoot, env: READ_ENV },
      )
    ).stdout.trim();
    if (found === '') throw refuse('unavailable');
    commonDirs.set(repoRoot, found);
    return found;
  }

  async function open(access: GitBrokerAccess, viewId: string): Promise<Request> {
    const view = await resolveView(access, viewId);
    const commonDir = await commonDirOf(view.repoRoot);
    const objects: Run = (args, options = {}) =>
      deps.git([...READ_CONFIG, `--git-dir=${commonDir}`, ...args], {
        cwd: deps.dataDir,
        env: READ_ENV,
        ...options,
      });
    let head: string | null = null;
    const ws = view.workspace;
    if (ws !== undefined) {
      if (!BRANCH_REF.test(ws.branch)) throw refuse('unavailable');
      // `refs/heads/` in front: the name can never be read as an option.
      const out = await objects([
        'rev-parse',
        '--verify',
        '--quiet',
        `refs/heads/${ws.branch}^{commit}`,
      ]);
      head = out.stdout.trim();
      if (!GitCommitIdSchema.safeParse(head).success) throw refuse('unavailable');
    }
    const helperTips: string[] = [];
    for (const branch of view.helperBranches ?? []) {
      if (!BRANCH_REF.test(branch)) continue;
      const tip = await objects([
        'rev-parse',
        '--verify',
        '--quiet',
        `refs/heads/${branch}^{commit}`,
      ])
        .then((out) => out.stdout.trim())
        .catch((error: unknown) => {
          // Exit 1 with `--quiet`: no such branch (a merged helper's branch is gone).
          if (error instanceof GitCommandError && error.exitCode === 1) return '';
          throw error;
        });
      if (GitCommitIdSchema.safeParse(tip).success) helperTips.push(tip);
    }
    return { view, objects, head, helperTips };
  }

  const resolvedOf = (request: Request, head: string | null = request.head): GitResolved => ({
    start: request.view.start,
    head,
    ticketTip: request.view.ticketTip,
    target: request.view.target,
  });

  /** The commits a view may read from: its recorded anchors. */
  const anchorsOf = (request: Request): string[] =>
    [
      request.view.start,
      request.head,
      request.view.ticketTip,
      request.view.target,
      ...request.helperTips,
    ].filter((id): id is string => id !== null);

  /**
   * A commit is allowed when it is a recorded anchor or reachable from one. Both a commit that
   * does not exist and one that no anchor reaches are refused alike, so a refusal says nothing
   * about what the repository holds.
   */
  async function requireAllowedCommit(request: Request, commit: string): Promise<void> {
    const anchors = anchorsOf(request);
    if (anchors.includes(commit)) return;
    for (const anchor of anchors) {
      try {
        await request.objects(['merge-base', '--is-ancestor', commit, anchor]);
        return;
      } catch (error) {
        // 1: not an ancestor. 128: not a commit of this repository. Anything else is a failure.
        if (error instanceof GitCommandError && (error.exitCode === 1 || error.exitCode === 128)) {
          continue;
        }
        throw error;
      }
    }
    throw refuse('commit_not_allowed');
  }

  // ------------------------------------------------------------------ the tree: a temporary index

  async function brokerRoot(): Promise<string> {
    await mkdir(root, { recursive: true, mode: 0o700 });
    return root;
  }

  /** Runs git on `tree` through a temporary index; see the module comment. */
  async function withTempIndex<T>(tree: InspectedTree, fn: (g: Run) => Promise<T>): Promise<T> {
    const tmp = await mkdtemp(join(await brokerRoot(), 'i-'));
    try {
      const commonDir = (
        await deps.git(
          [
            ...SAFE_GIT_CONFIG,
            ...READ_ONLY_GIT_CONFIG,
            `--git-dir=${tree.gitDir}`,
            'rev-parse',
            '--path-format=absolute',
            '--git-common-dir',
          ],
          { cwd: deps.dataDir, env: READ_ENV },
        )
      ).stdout.trim();
      // The alternates list is `:`-separated: a repository path with one cannot be named in it.
      if (commonDir === '' || commonDir.includes(':')) throw refuse('unavailable');
      await mkdir(join(tmp, 'objects'), { mode: 0o700 });
      const env = {
        ...READ_ENV,
        // Its own index, and its own object folder in front of the repository's: what `add`
        // writes goes to the temporary folder, and the repository stays as it was.
        GIT_INDEX_FILE: join(tmp, 'index'),
        GIT_OBJECT_DIRECTORY: join(tmp, 'objects'),
        GIT_ALTERNATE_OBJECT_DIRECTORIES: join(commonDir, 'objects'),
      };
      const g: Run = (args, options = {}) =>
        deps.git(
          [...READ_CONFIG, `--git-dir=${tree.gitDir}`, `--work-tree=${tree.workTree}`, ...args],
          { cwd: tree.workTree, env, ...options },
        );
      return await fn(g);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }

  /** Git exit 1 where it means "no match" (`config --get-regexp`). */
  async function orNone(run: Promise<{ stdout: string }>): Promise<string> {
    try {
      return (await run).stdout;
    } catch (error) {
      if (error instanceof GitCommandError && error.exitCode === 1) return '';
      throw error;
    }
  }

  /**
   * Staging in the temporary index would run a configured clean filter on files an agent wrote.
   * The host does not: a tree whose attributes name any filter is refused (a name no driver is
   * configured for does nothing in git, but a tree that names one is not one to stage). The words
   * `set`, `unset` and `unspecified` are what `check-attr` prints for "no value", and also what a
   * driver of that name would be called: they pass only when no driver has that name. Returns the
   * configured driver names, so the staging call can switch their commands off as well.
   */
  async function refuseFilters(g: Run): Promise<string[]> {
    const listed = await orNone(
      g(['config', '--get-regexp', '^filter\\..*\\.(clean|smudge|process)$']),
    );
    const configured = new Set<string>();
    for (const line of listed.split('\n')) {
      const key = line.split(' ')[0] ?? '';
      if (key.startsWith('filter.')) configured.add(key.slice(7, key.lastIndexOf('.')));
    }
    // `-c name=value` cannot carry such a name: not worth the doubt.
    if ([...configured].some((name) => name.includes('=') || name.includes('\n'))) {
      throw refuse('filter_unsupported');
    }
    const files = (await g(['ls-files', '-z', '--cached', '--others', '--exclude-standard']))
      .stdout;
    if (files !== '') {
      const attrs = (
        await g(['check-attr', '-z', '--stdin', 'filter'], { input: files })
      ).stdout.split('\0');
      for (let i = 0; i + 2 < attrs.length; i += 3) {
        const value = attrs[i + 2] ?? '';
        const noValue = value === 'unspecified' || value === 'unset' || value === 'set';
        if (!noValue || configured.has(value)) throw refuse('filter_unsupported');
      }
    }
    return [...configured].sort();
  }

  /** `-c` overrides that empty every configured driver: belt and braces behind `refuseFilters`. */
  const filtersOff = (names: readonly string[]): string[] =>
    names.flatMap((name) => [
      '-c',
      `filter.${name}.clean=`,
      '-c',
      `filter.${name}.smudge=`,
      '-c',
      `filter.${name}.process=`,
      '-c',
      `filter.${name}.required=false`,
    ]);

  /**
   * The tracked entries a snapshot cannot show, because it leaves their folder out (setup outputs,
   * attachment copies, heavy folders): put back into the index as they are at `head`, so staging
   * the copy does not turn them into deletions. The seal keeps them out of a commit in the same
   * way (ADR-0027 §3).
   */
  async function keepExcluded(g: Run, head: string, excluded: SnapshotExcludes): Promise<void> {
    if (excluded.names.length === 0 && excluded.paths.length === 0) return;
    const names = new Set(excluded.names);
    const kept: string[] = [];
    for (const line of (await g(['ls-tree', '-r', '-z', head])).stdout.split('\0')) {
      const tab = line.indexOf('\t');
      if (tab < 0) continue;
      const path = line.slice(tab + 1);
      const under =
        path.split('/').some((part) => names.has(part)) ||
        excluded.paths.some((p) => path === p || path.startsWith(`${p}/`));
      if (!under) continue;
      const [mode, , sha] = line.slice(0, tab).split(' ');
      if (mode !== undefined && sha !== undefined) kept.push(`${mode} ${sha}\t${path}`);
    }
    if (kept.length > 0) {
      await g(['update-index', '-z', '--index-info'], { input: `${kept.join('\0')}\0` });
    }
  }

  interface TreeComparison {
    files: GitFileChange[];
    patch: string;
    truncated: boolean;
  }

  /**
   * The tree's files against `base`: stages the tree in the temporary index (so untracked files
   * count and renames are found), then lists the changes and, when `withPatch`, the bounded patch.
   */
  async function compareTree(
    g: Run,
    head: string,
    base: string,
    paths: readonly string[],
    withPatch: boolean,
    excluded: SnapshotExcludes,
  ): Promise<TreeComparison> {
    await g(['read-tree', head]);
    const untracked = new Set(
      (await g(['ls-files', '-z', '--others', '--exclude-standard'])).stdout
        .split('\0')
        .filter((p) => p !== ''),
    );
    const drivers = await refuseFilters(g);
    // The configuration goes in front of the subcommand: `-c` is a git option, not an `add` one.
    await g([...filtersOff(drivers), 'add', '--all']);
    await keepExcluded(g, head, excluded);
    const scope = paths.length === 0 ? [] : ['--', ...paths];
    const list = (await g(['diff', '--cached', '-M', '-z', '--name-status', base, ...scope]))
      .stdout;
    const counts = (await g(['diff', '--cached', '-M', '-z', '--numstat', base, ...scope])).stdout;
    const files = fileChanges(list, counts, untracked);
    if (!withPatch) return { files, patch: '', truncated: false };
    const patch = await g(['diff', '--cached', ...DIFF_OPTIONS, base, ...scope], {
      maxOutputBytes: GIT_BROKER_MAX_PATCH_BYTES,
    });
    return { files, patch: patch.stdout, truncated: patch.truncated };
  }

  /** One in-flight tree read per workspace; maps the manager's and the gateway's refusals. */
  async function readTree<T>(
    request: Request,
    access: GitBrokerAccess,
    fn: (g: Run, tree: InspectedTree) => Promise<T>,
  ): Promise<{ value: T; tree: InspectedTree }> {
    const ws = request.view.workspace;
    if (ws === undefined || request.view.commitsOnly === true) {
      throw refuse('comparison_unavailable');
    }
    // Before the lock: a caller whose generation is unknown reads nothing, and holds nothing up.
    if (access.generationRequired === true && access.vmGeneration === undefined) {
      throw refuse('generation_unknown');
    }
    if (inFlight.has(ws.path)) throw refuse('busy');
    inFlight.add(ws.path);
    try {
      return await deps.manager.inspect(
        ws,
        access.vmGeneration === undefined ? {} : { generation: access.vmGeneration },
        (tree) => withTempIndex(tree, async (g) => ({ value: await fn(g, tree), tree })),
      );
    } catch (error) {
      if (error instanceof TreeInspectRefusal) {
        throw refuse(
          error.reason === 'tree-behind'
            ? 'tree_out_of_sync'
            : error.reason === 'vm-changed'
              ? 'vm_changed'
              : 'vm_not_running',
        );
      }
      // The service says the VM is neither running nor stopped (starting or stopping).
      if (error instanceof HttpError && error.code === 'vm_state_unknown') {
        throw refuse('vm_not_running');
      }
      throw error;
    } finally {
      inFlight.delete(ws.path);
    }
  }

  const capturedAt = () => now().toISOString();

  // ------------------------------------------------------------------------------- the four tools

  async function status(access: GitBrokerAccess, input: GitStatusInput): Promise<GitStatusResult> {
    const request = await open(access, input.viewId);
    let offset = 0;
    if (input.cursor !== undefined) {
      if (!PAGE_CURSOR.test(input.cursor)) throw refuse('bad_cursor');
      offset = Number(input.cursor);
    }
    const { value, tree } = await readTree(request, access, async (g, tree) =>
      compareTree(g, tree.head, tree.head, [], false, tree.excluded),
    );
    const page = value.files.slice(offset, offset + GIT_BROKER_STATUS_PAGE_SIZE);
    const next = offset + page.length;
    return GitStatusResultSchema.parse({
      viewId: input.viewId,
      resolved: resolvedOf(request, tree.head),
      capturedAt: capturedAt(),
      vmGeneration: tree.copied ? (access.vmGeneration ?? null) : null,
      exclusions: [...tree.exclusions],
      base: tree.head,
      files: page,
      total: value.files.length,
      nextCursor: next < value.files.length ? String(next) : null,
    });
  }

  async function diff(access: GitBrokerAccess, input: GitDiffInput): Promise<GitDiffResult> {
    const request = await open(access, input.viewId);
    const paths = input.paths ?? [];
    const { view, head } = request;
    const base = {
      viewId: input.viewId,
      comparison: input.comparison,
      capturedAt: capturedAt(),
    };

    if (input.comparison === 'workspace-vs-head' || input.comparison === 'workspace-vs-start') {
      if (input.comparison === 'workspace-vs-start' && view.start === null) {
        throw refuse('comparison_unavailable');
      }
      const { value, tree } = await readTree(request, access, (g, tree) =>
        compareTree(
          g,
          tree.head,
          input.comparison === 'workspace-vs-head' ? tree.head : (view.start ?? tree.head),
          paths,
          true,
          tree.excluded,
        ),
      );
      return GitDiffResultSchema.parse({
        ...base,
        resolved: resolvedOf(request, tree.head),
        vmGeneration: tree.copied ? (access.vmGeneration ?? null) : null,
        exclusions: [...tree.exclusions],
        from: input.comparison === 'workspace-vs-head' ? tree.head : view.start,
        to: null,
        ...boundFiles(value.files),
        patch: value.patch,
        truncated: value.truncated || value.files.length > GIT_BROKER_STATUS_PAGE_SIZE,
      });
    }

    // The commit comparisons: the repository's objects only, through the merge base.
    const [left, right] =
      input.comparison === 'change-vs-ticket'
        ? [view.ticketTip, head]
        : [view.start, view.ticketTip];
    if (left === null || right === null) throw refuse('comparison_unavailable');
    const mergeBase = (
      await request.objects(['merge-base', left, right]).catch(() => null)
    )?.stdout.trim();
    if (mergeBase === undefined || !GitCommitIdSchema.safeParse(mergeBase).success) {
      throw refuse('comparison_unavailable');
    }
    const range = `${left}...${right}`;
    const scope = paths.length === 0 ? [] : ['--', ...paths];
    const list = (await request.objects(['diff', '-z', '--name-status', '-M', range, ...scope]))
      .stdout;
    const counts = (await request.objects(['diff', '-z', '--numstat', '-M', range, ...scope]))
      .stdout;
    const files = fileChanges(list, counts);
    const patch = await request.objects(['diff', ...DIFF_OPTIONS, range, ...scope], {
      maxOutputBytes: GIT_BROKER_MAX_PATCH_BYTES,
    });
    return GitDiffResultSchema.parse({
      ...base,
      resolved: resolvedOf(request),
      vmGeneration: null,
      exclusions: [],
      from: mergeBase,
      to: right,
      ...boundFiles(files),
      patch: patch.stdout,
      truncated: patch.truncated || files.length > GIT_BROKER_STATUS_PAGE_SIZE,
    });
  }

  const boundFiles = (files: GitFileChange[]) => ({
    files: files.slice(0, GIT_BROKER_STATUS_PAGE_SIZE),
    totalFiles: files.length,
  });

  async function log(access: GitBrokerAccess, input: GitLogInput): Promise<GitLogResult> {
    const request = await open(access, input.viewId);
    const anchored: Record<GitAnchor, string | null> = {
      'workspace-head': request.head,
      'workspace-start': request.view.start,
      'ticket-tip': request.view.ticketTip,
      target: request.view.target,
    };
    let from = anchored[input.anchor];
    let offset = 0;
    if (input.cursor !== undefined) {
      const parsed = LOG_CURSOR.exec(input.cursor);
      if (parsed === null) throw refuse('bad_cursor');
      // A later page continues from the commit the first page resolved, not from where a moving
      // branch is now; the commit is checked like any other.
      const commit = parsed[1];
      if (commit === undefined) throw refuse('bad_cursor');
      from = commit;
      offset = Number(parsed[2]);
      await requireAllowedCommit(request, commit);
    }
    if (from === null) throw refuse('comparison_unavailable');
    const out = await request.objects([
      'log',
      '-z',
      LOG_FORMAT,
      '--no-show-signature',
      '--no-color',
      '--no-decorate',
      '--no-notes',
      '-n',
      String(GIT_BROKER_MAX_LOG_ENTRIES + 1),
      `--skip=${offset}`,
      from,
      ...(input.path === undefined ? [] : ['--', input.path]),
    ]);
    const entries = parseLog(out.stdout);
    const page = entries.slice(0, GIT_BROKER_MAX_LOG_ENTRIES);
    return GitLogResultSchema.parse({
      viewId: input.viewId,
      resolved: resolvedOf(request),
      capturedAt: capturedAt(),
      vmGeneration: null,
      exclusions: [],
      anchor: input.anchor,
      from,
      entries: page,
      nextCursor:
        entries.length > GIT_BROKER_MAX_LOG_ENTRIES ? `${from}.${offset + page.length}` : null,
    });
  }

  async function show(access: GitBrokerAccess, input: GitShowInput): Promise<GitShowResult> {
    const request = await open(access, input.viewId);
    await requireAllowedCommit(request, input.commit);
    const what = input.what ?? 'patch';
    const meta = parseLog(
      (
        await request.objects([
          'log',
          '-z',
          LOG_FORMAT,
          '--no-show-signature',
          '--no-color',
          '-n',
          '1',
          input.commit,
        ])
      ).stdout,
    )[0];
    if (meta === undefined) throw refuse('unavailable');
    const result = {
      viewId: input.viewId,
      resolved: resolvedOf(request),
      capturedAt: capturedAt(),
      vmGeneration: null,
      exclusions: [],
      commit: meta,
      what,
    };

    if (what === 'file') {
      // `<commit>:<path>` names one entry of the commit's tree; the path is literal there too.
      const spec = `${input.commit}:${input.path ?? ''}`;
      const kind = (
        await request.objects(['cat-file', '-t', spec]).catch(() => null)
      )?.stdout.trim();
      if (kind !== 'blob') throw refuse('path_not_found');
      const size = Number((await request.objects(['cat-file', '-s', spec])).stdout.trim());
      const blob = await request.objects(['cat-file', 'blob', spec], {
        maxOutputBytes: GIT_BROKER_MAX_PATCH_BYTES,
      });
      const binary = blob.stdout.slice(0, BINARY_SNIFF).includes('\0');
      return GitShowResultSchema.parse({
        ...result,
        files: [],
        totalFiles: 0,
        content: binary ? '' : blob.stdout,
        size,
        binary,
        truncated: blob.truncated && !binary,
      });
    }

    // What the commit changed against its first parent (a root commit: against nothing).
    const parent =
      meta.parents[0] ??
      (
        await request.objects(['hash-object', '-t', 'tree', '--stdin'], { input: '' })
      ).stdout.trim();
    const scope = input.path === undefined ? [] : ['--', input.path];
    const list = (
      await request.objects(['diff', '-z', '--name-status', '-M', parent, input.commit, ...scope])
    ).stdout;
    const counts = (
      await request.objects(['diff', '-z', '--numstat', '-M', parent, input.commit, ...scope])
    ).stdout;
    const files = fileChanges(list, counts);
    const patch = await request.objects(['diff', ...DIFF_OPTIONS, parent, input.commit, ...scope], {
      maxOutputBytes: GIT_BROKER_MAX_PATCH_BYTES,
    });
    return GitShowResultSchema.parse({
      ...result,
      ...boundFiles(files),
      content: patch.stdout,
      size: null,
      binary: false,
      truncated: patch.truncated || files.length > GIT_BROKER_STATUS_PAGE_SIZE,
    });
  }

  // ------------------------------------------------------------------ logging and the public face

  /**
   * One call: its outcome is logged with ids, the operation and counts only (never what was read,
   * never git's stderr, never an error message), and a failure that is not a refusal becomes the
   * generic `unavailable`.
   */
  async function observed<I, T extends { files?: unknown[]; entries?: unknown[] }>(
    op: string,
    access: GitBrokerAccess,
    schema: { safeParse(value: unknown): { success: true; data: I } | { success: false } },
    raw: unknown,
    run: (input: I) => Promise<T>,
  ): Promise<T> {
    const ids = {
      op,
      projectId: access.projectId,
      runId: access.runId,
      callerAgentRunId: access.callerAgentRunId,
      viewId: access.viewId,
    };
    try {
      // The schema is the contract: a flag, a ref or an extra key never gets as far as git.
      const parsed = schema.safeParse(raw);
      if (!parsed.success) throw refuse('invalid_input');
      const result = await run(parsed.data);
      logger.log('info', 'git_broker.read', {
        ...ids,
        outcome: 'ok',
        items: result.files?.length ?? result.entries?.length ?? 0,
      });
      return result;
    } catch (error) {
      if (error instanceof GitBrokerError) {
        logger.log('info', 'git_broker.refused', { ...ids, outcome: error.code });
        throw error;
      }
      logger.log('warn', 'git_broker.failed', { ...ids, ...errorFields(error) });
      throw refuse('unavailable');
    }
  }

  return {
    status: (access, input) =>
      observed('git_status', access, GitStatusInputSchema, input, (i) => status(access, i)),
    diff: (access, input) =>
      observed('git_diff', access, GitDiffInputSchema, input, (i) => diff(access, i)),
    log: (access, input) =>
      observed('git_log', access, GitLogInputSchema, input, (i) => log(access, i)),
    show: (access, input) =>
      observed('git_show', access, GitShowInputSchema, input, (i) => show(access, i)),
    async sweep() {
      for (const name of await readdir(root).catch(() => [] as string[])) {
        await rm(join(root, name), { recursive: true, force: true });
      }
    },
  };
}
