import {
  GIT_BROKER_REFUSAL_TEXT,
  GitBranchNameSchema,
  GitCommitIdSchema,
  GIT_BROKER_TOOL_NAMES,
  LeadToolInputs,
  type GitFileChange,
  type GitDiffResult,
  type GitLogResult,
  type GitShowResult,
  type GitStatusResult,
} from '@acp/core';
import { isChangeReviewer, type EngineAgent } from '@acp/orchestrator';
import { READ_ONLY_GIT_CONFIG, READ_ONLY_GIT_ENV } from '../workspace/git.js';
import {
  GitBrokerError,
  GitCommandError,
  SAFE_GIT_CONFIG,
  type GitRunner,
  type GitBroker,
  type GitBrokerAccess,
  type GitBrokerView,
  type GitViewSource,
} from '../workspace/index.js';
import type { Workspace } from '../workspace/manager.js';

/**
 * The git broker's tools for the agents of a VM project (ADR-0043): `git_status`, `git_diff`,
 * `git_log` and `git_show`. The host decides what each agent sees, from the agent's identity in
 * its own records; no tool input names a view, a run, a ref or a repository.
 *
 * - a helper and the tester see their own workspace and the run's anchors: the commit they
 *   started from, the ticket branch and the target;
 * - a change reviewer sees the change under review: the sealed commits of the helper it reviews,
 *   against the ticket branch (no tree is read);
 * - the lead sees the run's ticket branch and its helpers' branch tips (for `git_show`).
 *
 * The answer's text is sent to the model and never stored or logged; this module logs nothing.
 */

/** What the tools need of one live run: plain facts, copied from the engine state per call. */
export interface GitToolsRun {
  runId: string;
  projectId: string;
  agents: readonly EngineAgent[];
  /** The worktrees the server made in this run, by agent run id. */
  workspaces: ReadonlyMap<string, Workspace>;
}

/** The VM an agent holds from `prepare` until it ends (the service's `vms`). */
export interface GitToolsHold {
  runId: string;
  projectId: string;
  generation: number | undefined;
}

export interface GitToolsDeps {
  /** Makes the broker over the view source below (the views need this module's records). */
  createBroker(views: GitViewSource): GitBroker;
  /** The run, by id, while it is live. */
  runOf(runId: string): GitToolsRun | undefined;
  /** The recorded ticket branch of a run, with the project's folder. */
  ticketBranchOf(runId: string):
    | {
        projectRoot: string;
        branch: string;
        baseBranch: string;
        baseCommit: string;
      }
    | undefined;
  /**
   * Every git lookup made to build a view (`createViewLookups`): one place, so none can run
   * without the read-only safeguards.
   */
  lookups: ViewLookups;
}

/** The git questions a view needs answered, each asked read-only. */
export interface ViewLookups {
  /** The tip of a local branch of the repository at `root` now; null when the branch is absent. */
  branchTip(root: string, branch: string): Promise<string | null>;
  /** `commit`, when it is a commit of the repository at `root`; a refusal (`unavailable`) if not. */
  requireCommit(root: string, commit: string): Promise<string>;
}

/**
 * The only git calls made to build a view (ADR-0043): the ticket tip, the target tip and the
 * recorded start commits. Each runs with the broker's read-only environment and configuration (no
 * system config, no lazy fetch of a missing object, no transport, no program a repository names),
 * a branch only as `refs/heads/<name>` after the name was checked, a commit only as a full hex id.
 * Anything git cannot answer is `unavailable`: there is no fallback to a plainer call, and no
 * git output reaches an error or a log.
 */
export function createViewLookups(git: GitRunner): ViewLookups {
  const unavailable = () => new GitBrokerError('unavailable');
  const run = async (root: string, args: readonly string[]): Promise<string | null> => {
    try {
      const out = await git([...SAFE_GIT_CONFIG, ...READ_ONLY_GIT_CONFIG, ...args], {
        cwd: root,
        env: READ_ONLY_GIT_ENV,
      });
      return out.stdout.trim();
    } catch (error) {
      // `--verify --quiet` answers exit 1 for a name that names nothing.
      if (error instanceof GitCommandError && error.exitCode === 1) return null;
      throw unavailable();
    }
  };
  return {
    async branchTip(root, branch) {
      if (!GitBranchNameSchema.safeParse(branch).success) throw unavailable();
      const tip = await run(root, [
        'rev-parse',
        '--verify',
        '--quiet',
        `refs/heads/${branch}^{commit}`,
      ]);
      if (tip === null) return null;
      if (!GitCommitIdSchema.safeParse(tip).success) throw unavailable();
      return tip;
    },
    async requireCommit(root, commit) {
      if (!GitCommitIdSchema.safeParse(commit).success) throw unavailable();
      const found = await run(root, ['rev-parse', '--verify', '--quiet', `${commit}^{commit}`]);
      if (found !== commit) throw unavailable();
      return commit;
    },
  };
}

export interface GitTools {
  /** The view source the broker is made with (`createGitBroker({ views })`). */
  views: GitViewSource;
  /** True for the four tool names. */
  handles(name: string): boolean;
  /**
   * The answer text, or a thrown `Error` with a fixed sentence. `hold` is the agent's VM hold:
   * without one (an agent on the host) the tools refuse.
   */
  reply(
    runId: string,
    agentRunId: string,
    hold: GitToolsHold | undefined,
    name: string,
    input: unknown,
  ): Promise<string>;
}

const NOT_IN_VM = 'The git tools are only available to agents that run in their project VM.';
const NO_VIEW = 'This agent has no repository view in this run.';

/** The view an agent gets: its id (host-built) and the facts the broker needs. */
const WORKSPACE_VIEW = 'ws:';
const CHANGE_VIEW = 'change:';
const TICKET_VIEW = 'ticket:';

export function createGitTools(deps: GitToolsDeps): GitTools {
  /** The view id for the caller, from its role; null when it has none. */
  function viewIdOf(run: GitToolsRun, caller: EngineAgent): string | null {
    if (caller.kind === 'lead') return `${TICKET_VIEW}${run.runId}`;
    if (caller.kind === 'worker' || caller.kind === 'tester') {
      return run.workspaces.has(caller.id) ? `${WORKSPACE_VIEW}${caller.id}` : null;
    }
    if (isChangeReviewer(caller)) {
      const reviewed = caller.reviewsAgentRunId;
      return reviewed !== undefined && run.workspaces.has(reviewed)
        ? `${CHANGE_VIEW}${reviewed}`
        : null;
    }
    return null;
  }

  /**
   * The recorded view for this caller. The id is re-checked against the caller's role and the
   * run's own records, so a view id from anywhere else is no view.
   */
  const views: GitViewSource = {
    async resolve(request) {
      const run = deps.runOf(request.runId);
      if (run === undefined || run.projectId !== request.projectId) return undefined;
      const caller = run.agents.find((a) => a.id === request.callerAgentRunId);
      if (caller === undefined || viewIdOf(run, caller) !== request.viewId) return undefined;
      const row = deps.ticketBranchOf(run.runId);
      const ticketTip =
        row === undefined ? null : await deps.lookups.branchTip(row.projectRoot, row.branch);
      const target =
        row === undefined ? null : await deps.lookups.branchTip(row.projectRoot, row.baseBranch);
      const repoRoot = row?.projectRoot;
      const common = { id: request.viewId, projectId: run.projectId, runId: run.runId };

      if (caller.kind === 'lead') {
        if (repoRoot === undefined) return undefined;
        const helperBranches = [...run.workspaces.entries()]
          .filter(([id]) => id !== caller.id)
          .map(([, ws]) => ws.branch);
        return {
          ...common,
          repoRoot,
          start:
            row === undefined ? null : await deps.lookups.requireCommit(repoRoot, row.baseCommit),
          ticketTip,
          target,
          helperBranches,
        } satisfies GitBrokerView;
      }
      const ownsTree = caller.kind === 'worker' || caller.kind === 'tester';
      const reviewed = ownsTree ? caller.id : (caller.reviewsAgentRunId ?? caller.id);
      const ws = run.workspaces.get(reviewed);
      if (ws === undefined) return undefined;
      return {
        ...common,
        repoRoot: ws.repoRoot,
        workspace: ws,
        ...(!ownsTree && { commitsOnly: true }),
        start: await deps.lookups.requireCommit(ws.repoRoot, ws.baseCommit),
        ticketTip,
        target,
      } satisfies GitBrokerView;
    },
  };

  const broker = deps.createBroker(views);

  // A crash may have left temporary folders: swept once, before the first read (no read runs yet).
  let swept: Promise<void> | undefined;

  return {
    views,
    handles: (name) => GIT_BROKER_TOOL_NAMES.some((n) => n === name),

    async reply(runId, agentRunId, hold, name, input) {
      if (hold === undefined || hold.runId !== runId) throw new Error(NOT_IN_VM);
      const run = deps.runOf(runId);
      const caller = run?.agents.find((a) => a.id === agentRunId);
      if (run === undefined || caller === undefined || run.projectId !== hold.projectId) {
        throw new Error(NO_VIEW);
      }
      const viewId = viewIdOf(run, caller);
      if (viewId === null) throw new Error(NO_VIEW);
      const access: GitBrokerAccess = {
        projectId: run.projectId,
        runId,
        callerAgentRunId: agentRunId,
        viewId,
        allowedViewIds: [viewId],
        // A tree is read only in a generation the host knows the agent was prepared in.
        generationRequired: true,
        ...(hold.generation !== undefined && { vmGeneration: hold.generation }),
      };
      try {
        swept ??= broker.sweep().catch(() => undefined);
        await swept;
        return await ask(access, name, input);
      } catch (error) {
        if (error instanceof GitBrokerError) {
          throw new Error(`${error.code}: ${GIT_BROKER_REFUSAL_TEXT[error.code]}`, {
            cause: error,
          });
        }
        throw error;
      }
    },
  };

  async function ask(access: GitBrokerAccess, name: string, input: unknown): Promise<string> {
    // The agent-facing schemas have no view id: the host's own goes in, and anything else the
    // agent sent (a view id, a ref, a flag) is an invalid input before it reaches the broker.
    const viewId = access.viewId;
    switch (name) {
      case 'git_status': {
        const p = LeadToolInputs.git_status.safeParse(input);
        if (!p.success) throw new GitBrokerError('invalid_input');
        return renderStatus(await broker.status(access, { ...p.data, viewId }));
      }
      case 'git_diff': {
        const p = LeadToolInputs.git_diff.safeParse(input);
        if (!p.success) throw new GitBrokerError('invalid_input');
        return renderDiff(await broker.diff(access, { ...p.data, viewId }));
      }
      case 'git_log': {
        const p = LeadToolInputs.git_log.safeParse(input);
        if (!p.success) throw new GitBrokerError('invalid_input');
        return renderLog(await broker.log(access, { ...p.data, viewId }));
      }
      case 'git_show': {
        const p = LeadToolInputs.git_show.safeParse(input);
        if (!p.success) throw new GitBrokerError('invalid_input');
        return renderShow(await broker.show(access, { ...p.data, viewId }));
      }
      default:
        throw new GitBrokerError('invalid_input');
    }
  }
}

// ------------------------------------------------------------------------------- rendering

const short = (id: string | null): string => (id === null ? 'none' : id.slice(0, 12));

function fileLine(f: GitFileChange): string {
  const counts = f.binary
    ? 'binary'
    : f.additions === null || f.deletions === null
      ? ''
      : `+${f.additions} -${f.deletions}`;
  const name = f.oldPath === undefined ? f.path : `${f.oldPath} -> ${f.path}`;
  return `${f.status} ${name}${counts === '' ? '' : ` (${counts})`}`;
}

function header(r: {
  resolved: {
    start: string | null;
    head: string | null;
    ticketTip: string | null;
    target: string | null;
  };
  exclusions: string[];
}): string[] {
  const lines = [
    `start ${short(r.resolved.start)} head ${short(r.resolved.head)} ticket ${short(r.resolved.ticketTip)} target ${short(r.resolved.target)}`,
  ];
  if (r.exclusions.length > 0) {
    lines.push(`Not in this answer (left out of the copy): ${r.exclusions.join(', ')}`);
  }
  return lines;
}

function renderStatus(r: GitStatusResult): string {
  const lines = [...header(r), `${r.total} changed file(s) against ${short(r.base)}:`];
  lines.push(...r.files.map(fileLine));
  if (r.nextCursor !== null) lines.push(`More: ask again with cursor "${r.nextCursor}".`);
  return lines.join('\n');
}

function renderDiff(r: GitDiffResult): string {
  const lines = [
    ...header(r),
    `${r.comparison}: ${short(r.from)} -> ${r.to === null ? 'your files' : short(r.to)}, ${r.totalFiles} changed file(s):`,
    ...r.files.map(fileLine),
  ];
  if (r.truncated) lines.push('(cut: ask again with fewer paths)');
  if (r.patch !== '') lines.push('', r.patch);
  return lines.join('\n');
}

function renderLog(r: GitLogResult): string {
  const lines = [...header(r), `${r.anchor} from ${short(r.from)}:`];
  for (const e of r.entries) {
    lines.push(`${e.commit} ${e.authoredAt} ${e.author}: ${e.subject}`);
  }
  if (r.nextCursor !== null) lines.push(`More: ask again with cursor "${r.nextCursor}".`);
  return lines.join('\n');
}

function renderShow(r: GitShowResult): string {
  const lines = [
    ...header(r),
    `${r.commit.commit} ${r.commit.authoredAt} ${r.commit.author}: ${r.commit.subject}`,
  ];
  if (r.what === 'file') {
    lines.push(
      r.binary ? `binary file, ${r.size ?? 0} bytes` : `file, ${r.size ?? 0} bytes`,
      ...(r.truncated ? ['(cut)'] : []),
      '',
      r.content,
    );
    return lines.join('\n');
  }
  lines.push(`${r.totalFiles} changed file(s):`, ...r.files.map(fileLine));
  if (r.truncated) lines.push('(cut: ask again with a path)');
  if (r.content !== '') lines.push('', r.content);
  return lines.join('\n');
}
