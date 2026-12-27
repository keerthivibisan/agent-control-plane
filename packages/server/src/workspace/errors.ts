import type { GatewayRefusal } from '../vm/vm-exec.js';
/**
 * Why the workspace manager refused or failed. Refusals (`base-dirty`, `base-moved`, ...) are
 * expected outcomes the panel explains to the owner; P3-D maps them to an ErrorDto (ADR-0013 §5).
 */
export type WorkspaceErrorCode =
  /** A run or agent id is not a safe single path segment. */
  | 'invalid-id'
  /** A workspace record does not match the paths and branch this manager would have created. */
  | 'invalid-workspace'
  | 'not-a-git-repo'
  /** The project has no branch checked out, so there is nothing to merge back into. */
  | 'detached-head'
  | 'no-commits'
  | 'workspace-exists'
  /** The project's working tree has uncommitted changes to tracked files. */
  | 'base-dirty'
  /** The project no longer has the base branch checked out. */
  | 'base-branch-changed'
  /** The base branch gained commits that the agent's branch does not contain. */
  | 'base-moved'
  /** The agent's worktree is no longer on its own branch. */
  | 'workspace-branch-changed'
  /** Integrating the moved base into the agent's branch conflicted; nothing was changed. */
  | 'merge-conflict'
  /** Git refused the fast-forward in the project (e.g. an untracked file would be overwritten). */
  | 'merge-failed'
  /**
   * ADR-0021, ADR-0025: not a safe ticket branch name, a long-lived branch (the target, `main`,
   * `master`, a strategy branch, `origin`'s default), or a commit id that is not one.
   */
  | 'invalid-ticket-branch'
  /** ADR-0021: the ticket branch no longer exists in the repository. */
  | 'ticket-branch-missing'
  /** ADR-0021: the ticket branch tip is not the commit the server recorded (compare-and-swap). */
  | 'ticket-branch-moved'
  /** ADR-0021: the ticket branch is checked out in a worktree, so its ref is not moved. */
  | 'ticket-branch-checked-out'
  /** ADR-0021: the new tip does not contain the old one, so the move would drop commits. */
  | 'not-fast-forward'
  /** ADR-0021: the helper's copy has edits that were not sealed (committed) before integrating. */
  | 'workspace-unsealed'
  /** ADR-0021: no free ticket branch name (the name, `-r1` … `-r99`) was found. */
  | 'ticket-branch-exists'
  /** ADR-0025: the ticket's target branch does not exist in the project's repository. */
  | 'target-branch-missing'
  /** ADR-0025 §10: the branch the ticket branch starts from does not exist in the repository. */
  | 'source-branch-missing'
  /** ADR-0025: the target is checked out in another worktree, so its ref is not moved. */
  | 'target-checked-out'
  | 'git-failed';

export class WorkspaceError extends Error {
  override readonly name = 'WorkspaceError';
  constructor(
    readonly code: WorkspaceErrorCode,
    message: string,
    /**
     * `merge-conflict` (ADR-0021): the repository-relative names of the files that conflicted
     * (at most 100). Names only, never contents.
     */
    readonly conflictFiles: readonly string[] = [],
  ) {
    super(message);
  }
}

/**
 * A git command exited with an error. `stderr` is kept for diagnosis by the caller but must never
 * be logged: it can quote file paths and contents (AGENTS.md §6).
 */
export class GitCommandError extends Error {
  override readonly name = 'GitCommandError';
  constructor(
    readonly subcommand: string,
    readonly exitCode: number | null,
    readonly stderr: string,
  ) {
    super(`git ${subcommand} failed (exit ${exitCode ?? 'unknown'})`);
  }
}

/**
 * ADR-0043: the exec gateway refused to start a command in a project's VM. `not-running`: the VM
 * is stopped or gone (nothing is started: a command would start it). `stale`: the VM is not the
 * generation the caller read its state in. `unknown`: sbx did not answer, or the VM is neither
 * running nor stopped. Still a `WorkspaceError`, so a caller that does not care keeps working.
 */
export class VmRefusedError extends WorkspaceError {
  constructor(
    readonly why: GatewayRefusal,
    message: string,
  ) {
    super('invalid-workspace', message);
  }
}

/**
 * Why `WorkspaceManager.inspect` read nothing (ADR-0043, the git broker). `vm-not-running`: the VM
 * is not running (inspection never starts one). `vm-changed`: it is not the generation the caller
 * asked for. `tree-behind`: the tree is marked behind its branch; only the synchronization path
 * repairs that, never a read.
 */
export class TreeInspectRefusal extends Error {
  override readonly name = 'TreeInspectRefusal';
  constructor(readonly reason: 'vm-not-running' | 'vm-changed' | 'tree-behind') {
    super(`The tree was not read (${reason})`);
  }
}
