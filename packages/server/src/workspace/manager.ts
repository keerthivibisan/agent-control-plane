import { createHash, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { GitBranchNameSchema, HARNESS_MANIFEST_PATH } from '@acp/core';
import { z } from 'zod';
import { errorFields, silentLogger, type Logger } from '../logger.js';
import { changedFiles, parseNumstat, type ChangedFile } from './diff.js';
import { GitCommandError, TreeInspectRefusal, VmRefusedError, WorkspaceError } from './errors.js';
import { AGENT_ATTACHMENTS_DIR } from '../attachments/agent-copies.js';
import {
  READ_ONLY_GIT_CONFIG,
  READ_ONLY_GIT_ENV,
  VM_TREE_GIT_ENV,
  createGitRunner,
  isInsideRoot,
  type GitResult,
  type GitRunner,
} from './git.js';
import { assertSafeId, branchFor, isSafeId } from './ids.js';
import { createVmLayout, type SnapshotExcludes, type VmFolderReach } from './vm-layout.js';
import { addVmWorktree, commonDirOf, registeredAdminDir } from './vm-worktree.js';
import { outputPathspecs, readSmallFile, setupOutputsOf } from './setup-outputs.js';
import {
  ALWAYS_PROTECTED,
  legacyTicketBranchPlan,
  type TicketBranchPlan,
} from './ticket-branch-plan.js';

/**
 * Git worktrees for managed workers (ADR-0013 §2, §5; orchestration-lifecycle §0).
 *
 * - Each worker gets `<dataDir>/worktrees/<run>/<agent>` on branch `acp/<run>/<agent>`, created
 *   from the project's current HEAD. The owner's working tree is never written by an agent.
 * - `changes` shows what the agent changed (committed or not) against the commit it started from.
 * - `merge` runs only on the owner's click. It fast-forwards the project's base branch, and only
 *   when the project's tree is clean and still on that branch; anything else is a typed refusal.
 * - Every git call disables hooks and fsmonitor, so a repository file can never make git start
 *   another program.
 * - ADR-0021 (review loop): a run's ticket branch is created from its target branch's tip;
 *   helpers start from its tip; a helper's change is sealed (committed), integrated with the tip in
 *   the helper's own worktree, and the ticket branch is moved to it only by compare-and-swap, never
 *   while checked out. The owner merges the ticket branch into the target once, as a fast-forward:
 *   of a clean tree when the target is checked out, else of the target's ref by compare-and-swap.
 * - ADR-0025: the ticket branch's name comes from the ticket or the project's branching strategy
 *   (`acp/<KEY>` without one), and its target from the ticket or the strategy (the checked-out
 *   branch without one). §10: it starts at the tip of its source (the ticket's `from`, else the
 *   strategy's default source, else the target), which is only read. Every ticket-branch operation refuses a long-lived branch: the run's
 *   target, `main`, `master`, the strategy's branches, the checked-out branch and `origin`'s
 *   default branch.
 * - Git operations are serialized per worktree and per repository (U-V: concurrent `git add` in one
 *   worktree collided on its index). A worktree's lock is always taken before its repository's.
 * - ADR-0043 (proposed): a project with a VM sees one host folder, `<dataDir>/projects/<id>/`, so
 *   its helpers' worktrees, ticket checkouts and read checkouts live there (`vm-layout.ts`). Every
 *   other project keeps the folders above, unchanged.
 */

export interface Workspace {
  runId: string;
  agentId: string;
  /** Top level of the project's git repository; merges land here. */
  repoRoot: string;
  /** The worktree checkout. */
  path: string;
  /** Where the agent works: the worktree plus the project's subdirectory inside its repository. */
  cwd: string;
  branch: string;
  /** The branch the project had checked out at creation; merges go back into it. */
  baseBranch: string;
  /** The commit the worktree started from; reviews diff against it. */
  baseCommit: string;
  /**
   * ADR-0043: the project the worktree belongs to. A worktree inside a project's VM folder is
   * only accepted when this names that project; the legacy folder does not need it.
   */
  projectId?: string | undefined;
}

/** For P3-D: a workspace read back from the database is parsed and re-checked before use. */
export const WorkspaceSchema = z.object({
  runId: z.string(),
  agentId: z.string(),
  repoRoot: z.string().min(1),
  path: z.string().min(1),
  cwd: z.string().min(1),
  branch: z.string().min(1),
  baseBranch: z.string().min(1),
  baseCommit: z.string().regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/),
  projectId: z.string().min(1).optional(),
});

export interface WorkspaceChanges {
  files: ChangedFile[];
  /** Unified diff against `baseCommit`, cut at a line boundary when over the size cap. */
  diff: string;
  diffTruncated: boolean;
}

export type MergeResult =
  | {
      outcome: 'merged';
      /** The base branch's new head (the agent's branch tip). */
      commit: string;
      previousBaseCommit: string;
      /** True when the moved base was first merged into the agent's branch (opt-in). */
      integratedMovedBase: boolean;
    }
  | { outcome: 'no-changes' };

export interface MergeOptions {
  /**
   * When the base branch gained commits since the worktree was created, merge them into the
   * agent's branch inside its worktree first (never in the owner's tree), then fast-forward. Off
   * by default: the owner reviewed a diff against the old base, so a moved base is refused.
   */
  integrateMovedBase?: boolean;
  /** Short role name for the commit message, e.g. "API builder". Control characters are removed. */
  role?: string;
}

/** ADR-0021: where a new worktree starts instead of the project's HEAD. */
export interface CreateOptions {
  /**
   * ADR-0043: the project the worktree is for. For a project with a VM the worktree is made inside
   * its VM folder; without a VM (or without this) it is made in the legacy folder.
   */
  projectId?: string;
  /** The ticket branch and its tip commit: the worktree starts there and reviews diff against it. */
  from?: { branch: string; commit: string };
  /**
   * ADR-0030, a resolver's worktree: after creating it at `from`, merge this commit in without
   * committing (`merge --no-commit --no-ff`), leaving any conflicts in the files for the agent to
   * edit. The server's `seal` then concludes the merge (a two-parent commit).
   */
  mergeTarget?: { commit: string };
}

/** ADR-0030: the private candidate an operation builds before any agent is involved. */
export type CandidateResult =
  /** The target is already in the ticket branch: nothing to update. */
  | { kind: 'up-to-date'; mergeBase: string }
  /** Git merged it cleanly; `candidate` is pinned under `refs/acp/resolutions/<operation>`. */
  | { kind: 'clean'; candidate: string; mergeBase: string }
  /** Git left conflicts in these files (the temporary merge was aborted). */
  | { kind: 'conflict'; files: string[]; mergeBase: string };

/** ADR-0030: what the server's check of a resolver's sealed merge found. */
export interface ResolutionCheck {
  /** The commit contains the pinned target commit (it is a real merge of it). */
  containsTarget: boolean;
  /** Files of the given list that still hold conflict markers at the commit. */
  markerFiles: string[];
}

/**
 * A run's ticket branch in the project's repository (ADR-0021 §4), as the database records it
 * for the run (`ticket_branches`): the manager acts on no other branch.
 */
export interface TicketBranchRef {
  /** The registered project folder (may be a subfolder of its repository). */
  projectRoot: string;
  /** The recorded name (core's `TicketBranchNameSchema`). */
  branch: string;
  /** The recorded target (`base_branch`): created from it, merged into it; never the branch. */
  baseBranch: string;
  /** More long-lived names the branch must not be (the project strategy's; ADR-0025). */
  protectedNames?: readonly string[];
}

export interface CreatedTicketBranch {
  branch: string;
  /** The target branch (ADR-0025) or, without one, the branch the project had checked out. */
  baseBranch: string;
  /** The source's commit at creation (the target's, without a source); the branch starts there. */
  baseCommit: string;
  /** ADR-0025 §10: the branch it started from, only when that is not the target. */
  sourceBranch?: string;
}

export interface SealResult {
  /** False when the helper's branch has no difference from where it started. */
  changed: boolean;
  /** The helper branch's tip after sealing. */
  headCommit: string;
  /** Files that differ from where it started. */
  changedFiles: number;
  /**
   * ADR-0038 §2: their repository paths, at most `SEAL_FILES_MAX` (names only, never content),
   * for the failure context's likely authors.
   */
  files: string[];
}

/** Most changed paths a seal reports (`SealResult.files`). */
export const SEAL_FILES_MAX = 500;

export type IntegrateResult =
  /** The tip was merged into the helper's branch (or was already in it); `commit` is the result. */
  | { outcome: 'integrated'; commit: string }
  /** Everything the helper changed is already on the ticket branch. */
  | { outcome: 'no-changes'; commit: string };

export interface TicketBranchReview extends WorkspaceChanges {
  /** The ticket branch's current tip. */
  tip: string;
  /** The base branch's current head. */
  baseHead: string;
  /** The base branch gained commits the tip lacks: a fast-forward is not possible. */
  baseMoved: boolean;
}

export interface TicketMergeResult {
  /** The base branch's new head (the ticket branch tip). */
  commit: string;
  previousBaseCommit: string;
  /** False when the merged ticket branch could not be deleted afterwards (it is fully merged). */
  branchDeleted: boolean;
  /**
   * True when the target was the checked-out branch (its clean tree was fast-forwarded); false
   * when only its ref moved, by compare-and-swap (ADR-0025).
   */
  movedCheckout: boolean;
}

/** A temporary detached checkout of one commit (checks on the ticket branch tip). */
export interface CommitCheckout {
  runId: string;
  repoRoot: string;
  path: string;
  /** The checkout plus the project's subfolder inside its repository. */
  cwd: string;
  commit: string;
}

export interface CleanupResult {
  removed: { runId: string; agentId: string }[];
  kept: number;
  failed: number;
}

/**
 * ADR-0043: a read-only role's detached checkout inside a project's VM folder
 * (`<vm folder>/read/<runId>`, or `read/assistant`).
 */
export interface ReadCheckout {
  projectId: string;
  /** The run id, or `assistant`. */
  name: string;
  /** Top of the project's git repository; the checkout is registered there. */
  repoRoot: string;
  /** The checkout itself. */
  path: string;
  /** Where the role works: the checkout plus the project's subfolder inside its repository. */
  cwd: string;
  /** The commit checked out. */
  commit: string;
}

/** The owner's checkout and the commit a read checkout shows. */
export interface ReadCheckoutInput {
  projectId: string;
  /** The registered project folder (the owner's checkout); the repository is found from it. */
  projectRoot: string;
  commit: string;
}

/** What `WorkspaceManager.inspect` hands to its callback. Valid only until the callback returns. */
export interface InspectedTree {
  /** The tree's git folder: trusted, from the owner's repository (never the tree's own `.git`). */
  gitDir: string;
  /** The files to compare: a host-only copy for a VM tree, the worktree itself otherwise. */
  workTree: string;
  /** The branch head the tree was read at, resolved once. */
  head: string;
  /** Names and paths the copy leaves out (empty outside a VM). */
  exclusions: readonly string[];
  /**
   * The same, as structure: `names` at any level, `paths` from the top of the repository. A
   * comparison keeps the tracked entries under them as they are at `head`, since the copy cannot
   * show them.
   */
  excluded: SnapshotExcludes;
  /** True when `workTree` is a copy made by the VM. */
  copied: boolean;
}

export interface WorkspaceManager {
  create(
    projectRoot: string,
    runId: string,
    agentId: string,
    options?: CreateOptions,
  ): Promise<Workspace>;
  changes(ws: Workspace, options?: { maxDiffBytes?: number }): Promise<WorkspaceChanges>;
  merge(ws: Workspace, options?: MergeOptions): Promise<MergeResult>;
  /** Removes the worktree and its branch. Idempotent; also used to release a merged workspace. */
  discard(ws: Workspace): Promise<void>;
  /**
   * On start: removes worktrees under the data dir that are not in `keep` (the workspaces the
   * database still references, including NEEDS_REVIEW ones, whose work must stay reviewable).
   * A worktree of a run `runExists` says is gone (its project was removed, ADR-0036) is deleted
   * with the file system only: no git command, and its branch stays. Without `runExists`, every
   * orphan's worktree and branch are removed with git.
   */
  cleanupOrphans(
    keep: Iterable<{ runId: string; agentId: string }>,
    runExists?: (runId: string) => boolean,
  ): Promise<CleanupResult>;

  // ------------------------------------------------------------- ADR-0021 ticket branch

  /**
   * Creates the ticket branch (ADR-0025 §4) with `branch --no-track` at its source's tip (§10: the
   * plan's source, else its target), or at the project's current HEAD when the plan has neither
   * (a ticket key alone is the legacy plan: `acp/<KEY>`). The first free name is taken (`-r<n>`): a name that exists in the repository, or
   * that `isTaken` reports (an open ticket branch the database knows), is skipped. A missing
   * local target is refused (`target-branch-missing`), a missing local source too
   * (`source-branch-missing`), and so is a name that is a long-lived branch.
   */
  createTicketBranch(
    projectRoot: string,
    plan: string | TicketBranchPlan,
    isTaken?: (branch: string) => boolean,
  ): Promise<CreatedTicketBranch>;
  /**
   * Before a run starts (ADR-0025): the plan's target and source exist locally and its first name
   * is not a long-lived branch. Returns the target and the tip the branch would start at (the
   * source's); refuses like `createTicketBranch`.
   */
  checkTicketBranchPlan(
    projectRoot: string,
    plan: TicketBranchPlan,
  ): Promise<{ target: string; commit: string; sourceBranch?: string }>;
  /** The ticket branch's current tip, or null when the branch does not exist. */
  ticketBranchTip(ref: TicketBranchRef): Promise<string | null>;
  /**
   * Before the branch is pushed (ADR-0025): the guard passes and the branch is at `expectedTip`,
   * the tip the app recorded, so nothing changed outside the app is published.
   */
  verifyTicketBranch(ref: TicketBranchRef, expectedTip: string): Promise<void>;
  /**
   * The helper branch's tip when its worktree has nothing unsealed (tracked or untracked), else
   * null: checks recorded for a commit must have run on exactly that commit.
   */
  sealedHead(ws: Workspace): Promise<string | null>;
  /**
   * ADR-0043, the git broker: runs `fn` with the files of the tree `ws` available to read-only
   * host git, and nothing else changed. A VM tree is copied (a strict tar from inside the VM, no
   * `.git`, the same exclusions as a seal) into a host-only folder that is removed afterwards;
   * the git folder is the one the owner's repository registered. The tree's own index, branch and
   * objects are not touched, no merge is written back and no tree is repaired: a tree marked
   * behind its branch refuses (`TreeInspectRefusal`, `tree-behind`), a VM that is not running
   * refuses (`vm-not-running`; inspection never starts one) and so does a VM that is no longer
   * `options.generation` (`vm-changed`). One operation at a time per tree, with seals and merges.
   */
  inspect<T>(
    ws: Workspace,
    options: { generation?: number },
    fn: (tree: InspectedTree) => Promise<T>,
  ): Promise<T>;
  /** Commits the helper's pending edits (one commit, attributed to the app) and reports the change. */
  seal(ws: Workspace, options?: { role?: string }): Promise<SealResult>;
  /**
   * ADR-0043 §6: before a new turn in an agent's VM tree. When a merge's files could not be
   * written into the tree (it is behind its branch), they are written again; otherwise it throws
   * `VM_TREE_BEHIND`. Nothing to do for a tree that is in step, or outside a VM folder.
   */
  syncVmTree(ws: Workspace): Promise<void>;
  /**
   * F-1: the worktree's git directories, absolute (`--git-dir`, its private folder under the
   * repository's `worktrees/`, and `--git-common-dir`, the repository's `.git`), each also as its
   * real path when that differs. A Full auto helper's sandbox may not write them.
   */
  gitDirs(ws: Workspace): Promise<string[]>;
  /**
   * F-1: when the helper switched its worktree to another branch (`workspace-branch-changed`),
   * detaches that worktree's HEAD where it is (`checkout --detach`: no ref moves, files and index
   * stay), so the other branch is no longer held by it. True when it detached; false when the
   * worktree is gone, already detached or still on its own branch.
   */
  detachForeignBranch(ws: Workspace): Promise<boolean>;
  /**
   * F-1, the owner's "Reset to the last reviewed commit": moves the ticket branch from `from` (the
   * tip the owner saw) back to `recorded` (the app's record) with `update-ref` (compare-and-swap).
   * Refused when the branch is a long-lived one, is checked out in any worktree (stale entries of
   * removed worktrees are pruned first), moved again, or `recorded` is gone. A branch already at
   * `recorded` is left as it is. No other ref is touched.
   */
  resetTicketBranch(ref: TicketBranchRef, recorded: string, from: string): Promise<void>;
  /**
   * Merges the ticket branch tip into the sealed helper branch (`merge --no-ff`, in the helper's
   * own worktree). A conflict is aborted and refused with `merge-conflict` and the file names.
   */
  integrate(ws: Workspace, ticketTip: string): Promise<IntegrateResult>;
  /** The helper's committed change relative to `against` (`against...HEAD`), for reviews. */
  changeDiff(
    ws: Workspace,
    against: string,
    options?: { maxDiffBytes?: number },
  ): Promise<WorkspaceChanges>;
  /**
   * Moves the ticket branch from `expected` to `next` by compare-and-swap (`update-ref`), only when
   * `next` contains `expected` and the branch is not checked out in any worktree.
   */
  advanceTicketBranch(ref: TicketBranchRef, expected: string, next: string): Promise<void>;
  /**
   * ADR-0026 §5: the change between two recorded commits (`base...head`), read from the project's
   * repository after its branches are gone (a merged or discarded ticket branch, a merged change).
   * Null when git no longer has either commit. Nothing is stored.
   */
  diffCommits(
    projectRoot: string,
    base: string,
    head: string,
    options?: { maxDiffBytes?: number },
  ): Promise<WorkspaceChanges | null>;
  /** The combined change `base...tip` the owner merges, and whether the base moved. */
  reviewTicketBranch(
    ref: TicketBranchRef & { baseBranch: string },
    options?: { maxDiffBytes?: number },
  ): Promise<TicketBranchReview>;
  /**
   * The owner's single merge (ADR-0021 §4) into the ticket's target (`baseBranch`, ADR-0025): the
   * ticket branch at `expectedTip` and the target not moved past it (a fast-forward only). When
   * the target is checked out in the project, its tree must be clean, and `merge --ff-only`
   * moves it; when it is checked out nowhere, its ref moves by compare-and-swap and no working
   * tree is touched; checked out in another worktree, it is refused. Then the ticket branch is
   * deleted.
   */
  mergeTicketBranch(
    ref: TicketBranchRef & { baseBranch: string },
    expectedTip: string,
  ): Promise<TicketMergeResult>;
  /**
   * "Update from main": merges the base branch head into the ticket branch tip in a temporary
   * worktree (never the owner's tree), then moves the ticket branch by compare-and-swap.
   */
  updateTicketFromBase(
    ref: TicketBranchRef & { baseBranch: string; runId: string },
    expectedTip: string,
  ): Promise<{ headCommit: string; baseHead: string }>;
  /** Deletes the ticket branch (`branch -D`). Only for a branch the database records as the run's. */
  discardTicketBranch(ref: TicketBranchRef): Promise<void>;
  /**
   * A temporary detached checkout of `commit` under `<dataDir>/ticket-checkouts/<runId>/`, or, for
   * a project with a VM (`options.projectId`, ADR-0043), under its VM folder.
   */
  checkoutCommit(
    projectRoot: string,
    runId: string,
    commit: string,
    options?: { projectId?: string },
  ): Promise<CommitCheckout>;
  removeCheckout(checkout: CommitCheckout): Promise<void>;
  /**
   * On start: removes every temporary commit checkout (none survives a restart), in the legacy
   * folder and in every project's VM folder. One of a run `runExists` says is gone (ADR-0036) is
   * deleted with the file system only, no git command.
   */
  cleanupCheckouts(runExists?: (runId: string) => boolean): Promise<number>;

  // ------------------------------------------------------------- ADR-0043 read checkouts

  /**
   * For a project with a VM only (else `invalid-workspace`): creates, or moves to `commit`, the
   * detached checkout `<vm folder>/read/<runId>` for the run's read-only roles. A refresh removes
   * and re-adds it, so edits made in it are gone and no git command runs inside the VM folder.
   */
  readCheckout(input: ReadCheckoutInput & { runId: string }): Promise<ReadCheckout>;
  /** Removes the run's read checkout. Idempotent. */
  dropReadCheckout(input: { projectId: string; projectRoot: string; runId: string }): Promise<void>;
  /** The project assistant's read checkout, `<vm folder>/read/assistant`, at `commit`. */
  assistantCheckout(input: ReadCheckoutInput): Promise<ReadCheckout>;
  /**
   * On start: removes the read checkouts of every project's VM folder that no run needs: the
   * assistant's always (no chat survives a restart), a run's when `runExists` says the run is gone
   * (file system only, no git command; ADR-0036) or, without `runExists`, every one.
   */
  cleanupReadCheckouts(runExists?: (runId: string) => boolean): Promise<number>;

  // ------------------------------------------------------------- ADR-0043 run folders

  /**
   * For a project with a VM only (else undefined): the run's folder inside its VM folder,
   * `<vm folder>/runs/<runId>/<segments…>`, made one level at a time with a link check at each
   * (an agent in the VM is root and could plant one). It holds what the VM must see but the
   * data folder's `runs/` cannot show it: the lead's attachment copies and the skills plugin.
   */
  vmRunFolder(
    projectId: string,
    runId: string,
    segments?: readonly string[],
  ): Promise<({ path: string } & VmPlacer) | undefined>;
  /** ADR-0043: how to put files in a project's VM folder, or undefined when it has no VM. */
  vmPlacer(projectId: string): Promise<VmPlacer | undefined>;
  /** Removes `<vm folder>/runs/<runId>`; a link in its place is removed itself, never followed. */
  removeVmRunFolder(projectId: string, runId: string): Promise<void>;
  /** On start: removes every run folder of every project's VM folder (no agent survives). */
  cleanupVmRunFolders(): Promise<number>;

  // ------------------------------------------------------------- ADR-0030 conflict resolution

  /** A local branch's tip, or null when it does not exist (read only). */
  branchTip(projectRoot: string, branch: string): Promise<string | null>;
  /**
   * Merges `targetTip` into `ticketTip` in a temporary detached checkout (never the owner's tree,
   * never the ticket branch itself). A clean result is pinned by `refs/acp/resolutions/<op>` so it
   * survives the checkout's removal; a conflict is aborted and reported with its file names.
   */
  prepareCandidate(
    ref: TicketBranchRef & { runId: string },
    input: { operationId: string; ticketTip: string; targetTip: string },
  ): Promise<CandidateResult>;
  /** Pins a resolver's sealed merge as the operation's candidate. */
  pinCandidate(projectRoot: string, operationId: string, commit: string): Promise<void>;
  /** Removes an operation's candidate ref (idempotent). */
  dropCandidate(projectRoot: string, operationId: string): Promise<void>;
  /**
   * Every path the combined change touches (ADR-0030 §4): `target..candidate` (what the ticket
   * adds to the new target) and `mergeBase..target` (what the target update brings).
   */
  combinedPaths(
    projectRoot: string,
    input: { mergeBase: string; targetCommit: string; candidateCommit: string },
  ): Promise<string[]>;
  /** Checks a resolver's sealed merge: it contains the target, and no conflict markers remain. */
  checkResolution(
    projectRoot: string,
    input: { commit: string; targetCommit: string; files: readonly string[] },
  ): Promise<ResolutionCheck>;
  /**
   * ADR-0024 §3, the run summary: the files and lines one sealed change brought, read from the
   * project's repository (no worktree needed). When `headCommit` is the merge the review loop made
   * of the ticket tip into the helper's branch, the change is what that merge adds to the tip (its
   * second parent); otherwise it is `baseCommit..headCommit`. Line counts leave binary files out
   * (null when every changed file is binary). Null when git cannot tell (a commit is gone).
   */
  lineCounts(
    projectRoot: string,
    baseCommit: string,
    headCommit: string,
  ): Promise<LineCounts | null>;
}

/**
 * ADR-0043: writing into a project's VM folder, which its agents can change at any moment. Build
 * the content in `stage()` (host-only), then `place` it at a new name in a folder made with
 * `childDir`; nothing is written file by file through an agent-writable folder.
 */
export interface VmPlacer {
  /** `<parent>/<name>`, made when absent; refuses a link or a file in its place. */
  childDir: (parent: string, name: string) => Promise<string>;
  /** A fresh, empty host-only folder outside every project folder. */
  stage: () => Promise<string>;
  /** Moves `staged` (inside a `stage()` folder) to `<parent>/<name>`, checked; see `VmLayout`. */
  place: (staged: string, parent: string, name: string) => Promise<string>;
}

export interface LineCounts {
  files: number;
  additions: number | null;
  deletions: number | null;
}

export interface WorkspaceManagerDeps {
  dataDir: string;
  git?: GitRunner;
  logger?: Logger;
  /**
   * ADR-0043: the VM workspace the database records for a project, or undefined when it has no VM.
   * Only such a project's agent folders move into `<dataDir>/projects/<id>/`.
   */
  projectRootOf?: (projectId: string) => string | undefined;
  /**
   * ADR-0043: the project's registered folder (the owner's checkout). Start-up cleanup of a VM
   * folder asks this repository, never the folder's own `.git`; absent, such folders are removed
   * with the file system only.
   */
  ownerRootOf?: (projectId: string) => string | undefined;
  /** ADR-0043: which project folders start-up sweeps may enter (see `VmLayoutDeps`). */
  vmSweepable?: (projectId: string) => boolean;
  /** Tests only: the `rename` that places a folder in a VM folder (see `VmLayoutDeps`). */
  vmRename?: (from: string, to: string) => Promise<void>;
  /**
   * ADR-0043 §6: how a VM folder is reached (`sbx exec`). Without it every write, removal and
   * snapshot of a VM folder is refused.
   */
  vmReach?: VmFolderReach | undefined;
}

export const DEFAULT_MAX_DIFF_BYTES = 512 * 1024;

/** Prepended to every git call: no hooks, no fsmonitor command, no submodule recursion. */
export const SAFE_GIT_CONFIG: readonly string[] = [
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'submodule.recurse=false',
];

/**
 * ADR-0043: added to every host git call on a tree a project's VM can write (after the trusted
 * `--git-dir` and `--work-tree`). No attributes file of the owner's (the tree's own
 * `.gitattributes` still apply, but only drivers the owner configured can run, and a seal refuses
 * a filter the owner did not configure), and no submodule is looked into.
 */
export const VM_TREE_GIT_CONFIG: readonly string[] = [
  '-c',
  'core.attributesFile=/dev/null',
  '-c',
  'diff.ignoreSubmodules=all',
  '-c',
  'status.submoduleSummary=false',
];

/**
 * ADR-0043: the folders a project's VM can write, as given and as real paths. Git never discovers
 * a repository inside them (`confinedRoots` of the git runner, and the manager's own check).
 */
export function vmConfinedRoots(dataDir: string): string[] {
  const roots = [join(dataDir, 'projects')];
  try {
    const real = join(realpathSync(dataDir), 'projects');
    if (!roots.includes(real)) roots.push(real);
  } catch {
    // The data folder does not exist yet: its real path is the one given.
  }
  return roots;
}

/** Commits the manager makes are attributed to the app, so they never need the owner's identity. */
export const COMMIT_CONFIG: readonly string[] = [
  '-c',
  'user.name=Agent Control Plane',
  '-c',
  'user.email=agent-control-plane@localhost',
  '-c',
  'commit.gpgsign=false',
];

/** A full commit id, as `rev-parse` prints it. */
const FULL_COMMIT = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const CHECKOUTS_DIR = 'ticket-checkouts';
/** The assistant's read checkout is named like this; a run id can never be (see `readCheckout`). */
const ASSISTANT_CHECKOUT = 'assistant';
/**
 * ADR-0043 §6: the answer while an agent's VM tree is behind its branch (a merge's files could not
 * be written into it). Every use that reads the tree tries again first.
 */
export const VM_TREE_BEHIND =
  "The agent's folder in the VM is missing a merge that could not be written into it; it is written again before its next seal or turn, or discard the change.";

/** The most conflicting file names kept on a refusal (core's `ChangeReviewDto.conflictFiles`). */
const MAX_CONFLICT_FILES = 100;
const DIFF_BASE = ['diff', '-M', '--no-color', '--no-ext-diff', '--no-textconv'] as const;

export function createWorkspaceManager(deps: WorkspaceManagerDeps): WorkspaceManager {
  if (!isAbsolute(deps.dataDir)) {
    throw new WorkspaceError('invalid-workspace', 'dataDir must be an absolute path');
  }
  const confinedRoots = vmConfinedRoots(deps.dataDir);
  const git = deps.git ?? createGitRunner({ confinedRoots });
  const logger = deps.logger ?? silentLogger;
  const inConfined = (path: string) => confinedRoots.some((root) => isInsideRoot(path, root));

  /** ADR-0043: the project folders of projects with a VM; absent, every project is legacy. */
  const vm = createVmLayout({
    dataDir: deps.dataDir,
    projectRootOf: deps.projectRootOf,
    ...(deps.vmRename !== undefined && { rename: deps.vmRename }),
    ...(deps.vmSweepable !== undefined && { sweepable: deps.vmSweepable }),
    exec: deps.vmReach?.exec,
    argv: deps.vmReach?.argv,
  });

  let rootPromise: Promise<string> | undefined;
  /** `<dataDir>/worktrees`, created on first use and resolved through symlinks (macOS /private). */
  function worktreesRoot(): Promise<string> {
    rootPromise ??= (async () => {
      const root = join(deps.dataDir, 'worktrees');
      await mkdir(root, { recursive: true });
      return realpath(root);
    })();
    return rootPromise;
  }

  /**
   * One git operation at a time per key (a worktree path or a repository root): concurrent calls
   * on one worktree collided on its index (U-V). Each call waits for the previous one, whatever
   * its outcome, and the queue entry is dropped when it is the last.
   */
  const queues = new Map<string, Promise<unknown>>();
  function serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = queues.get(key) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(fn);
    queues.set(key, next);
    void next
      .catch(() => undefined)
      .finally(() => {
        if (queues.get(key) === next) queues.delete(key);
      });
    return next;
  }
  const worktreeKey = (path: string) => `worktree:${path}`;
  const repoKey = (repoRoot: string) => `repo:${repoRoot}`;

  async function run(
    args: readonly string[],
    cwd: string,
    maxOutputBytes?: number,
    /** The broker's reads: no lazy fetch and no transport (`READ_ONLY_GIT_ENV`). */
    readOnly = false,
  ) {
    // ADR-0043: inside a VM folder git would trust a `.git` an agent can rewrite; such a tree is
    // only reached through `treeGit`, with its git folder from the owner's repository.
    if (inConfined(cwd)) {
      throw new WorkspaceError(
        'invalid-workspace',
        'Host git does not run in a VM folder without its trusted git folder',
      );
    }
    return git([...SAFE_GIT_CONFIG, ...(readOnly ? READ_ONLY_GIT_CONFIG : []), ...args], {
      cwd,
      ...(readOnly ? { env: READ_ONLY_GIT_ENV } : {}),
      ...(maxOutputBytes === undefined ? {} : { maxOutputBytes }),
    });
  }

  async function out(args: readonly string[], cwd: string): Promise<string> {
    return (await run(args, cwd)).stdout;
  }

  /** Stdout, or null when git exits non-zero (expected for `--verify --quiet` style probes). */
  async function probe(args: readonly string[], cwd: string): Promise<string | null> {
    try {
      return (await run(args, cwd)).stdout.trim();
    } catch (error) {
      if (error instanceof GitCommandError) return null;
      throw error;
    }
  }

  /** For commands whose exit code is the answer (`--is-ancestor`, `diff --quiet`): 0 → true. */
  async function test(args: readonly string[], cwd: string): Promise<boolean> {
    try {
      await run(args, cwd);
      return true;
    } catch (error) {
      if (error instanceof GitCommandError && error.exitCode === 1) return false;
      throw error;
    }
  }

  /** Git bound to one tree: `run`, `out`, `probe` and `test` without a `cwd`. */
  interface BoundGit {
    run(args: readonly string[], maxOutputBytes?: number, input?: string): Promise<GitResult>;
    out(args: readonly string[]): Promise<string>;
    probe(args: readonly string[]): Promise<string | null>;
    test(args: readonly string[]): Promise<boolean>;
  }

  function bind(
    exec: (args: readonly string[], maxOutputBytes?: number, input?: string) => Promise<GitResult>,
  ): BoundGit {
    return {
      run: exec,
      out: async (args) => (await exec(args)).stdout,
      async probe(args) {
        try {
          return (await exec(args)).stdout.trim();
        } catch (error) {
          if (error instanceof GitCommandError) return null;
          throw error;
        }
      },
      async test(args) {
        try {
          await exec(args);
          return true;
        } catch (error) {
          if (error instanceof GitCommandError && error.exitCode === 1) return false;
          throw error;
        }
      },
    };
  }

  /** Git in a trusted folder (the owner's repository, a host-only checkout). */
  const at = (cwd: string): BoundGit =>
    bind((args, maxOutputBytes) => run(args, cwd, maxOutputBytes));

  const placer: VmPlacer = {
    childDir: (parent, name) => vm.childDir(parent, name),
    stage: () => vm.stage(),
    place: (staged, parent, name) => vm.place(staged, parent, name),
  };

  /** Git in the owner's repository, for `vm-worktree.ts`. */
  const trustedGit = (args: readonly string[], cwd: string) => run(args, cwd);

  /**
   * ADR-0043: adds a worktree into `<parent>/<name>` of a VM folder without git ever writing
   * there (`addVmWorktree`), and remembers its git folder.
   */
  async function addInVm(
    repoRoot: string,
    parent: string,
    name: string,
    add: (path: string) => string[],
    prepare?: (staged: string) => Promise<void>,
  ): Promise<string> {
    return addVmWorktree({
      vm,
      git: trustedGit,
      repoRoot,
      parent,
      name,
      add,
      ...(prepare !== undefined && { prepare }),
    });
  }

  /**
   * ADR-0030 in a VM project: the resolver's merge of the target, made in the new worktree while
   * it is still in its host-only stage (git writes only there). Conflicts stay for the resolver;
   * any other failure refuses the worktree.
   */
  async function mergeForResolver(staged: string, target: string): Promise<void> {
    try {
      await run([...COMMIT_CONFIG, 'merge', '--quiet', '--no-commit', '--no-ff', target], staged);
    } catch (error) {
      const merging = await probe(['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'], staged);
      if (merging === null || merging === '') {
        throw new WorkspaceError(
          'git-failed',
          `Could not prepare the merge for the resolver (${errorName(error)})`,
        );
      }
    }
  }

  /** A VM tree's git folder by tree path, re-checked against the owner's repository on each use. */
  const adminDirs = new Map<string, string>();

  /**
   * ADR-0043: the git folder (`<common dir>/worktrees/<name>`) the owner's repository keeps for
   * the worktree at `path`. Found from the repository only, never from the tree: its `gitdir` file
   * must name exactly `<path>/.git`. The tree's own `.git` is never read, so a forged one (a file
   * or a whole folder with its own config, hooks or filters) has no effect.
   */
  async function adminDirOf(repoRoot: string, path: string, readOnly = false): Promise<string> {
    const want = join(path, '.git');
    const recordedIs = async (dir: string) =>
      (await readFile(join(dir, 'gitdir'), 'utf8').catch(() => null))?.trim() === want;
    const cached = adminDirs.get(path);
    if (cached !== undefined && (await recordedIs(cached))) return cached;
    adminDirs.delete(path);
    if (!isAbsolute(repoRoot) || inConfined(repoRoot)) {
      throw new WorkspaceError('invalid-workspace', "The tree's repository is not the owner's");
    }
    const common = await commonDirOf(
      readOnly ? (args, cwd) => run(args, cwd, undefined, true) : trustedGit,
      repoRoot,
    );
    if (inConfined(common)) {
      throw new WorkspaceError('invalid-workspace', "The tree's repository is not the owner's");
    }
    const dir = await registeredAdminDir(common, path);
    if (dir !== null) {
      adminDirs.set(path, dir);
      return dir;
    }
    throw new WorkspaceError(
      'invalid-workspace',
      "The VM tree is not a worktree registered in the project's repository",
    );
  }

  /**
   * ADR-0043 §6: the git of each VM tree whose operation is running (`withTree`), by tree path.
   * Operations on one tree are serial (`worktreeKey`), so there is at most one per path.
   */
  const vmSessions = new Map<string, BoundGit>();

  /**
   * Git for a worktree or checkout. Outside a VM folder: git in the folder, as always. Inside one,
   * only within `withTree`: the work tree is then a host-only copy, never the agent's folder.
   */
  function treeGit(w: { repoRoot: string; path: string }): Promise<BoundGit> {
    if (!inConfined(w.path)) {
      return Promise.resolve(
        bind((args, maxOutputBytes, input) =>
          git([...SAFE_GIT_CONFIG, ...args], {
            cwd: w.path,
            ...(maxOutputBytes === undefined ? {} : { maxOutputBytes }),
            ...(input === undefined ? {} : { input }),
          }),
        ),
      );
    }
    const session = vmSessions.get(w.path);
    if (session === undefined) {
      return Promise.reject(
        new WorkspaceError(
          'invalid-workspace',
          "Host git reaches an agent's VM tree only through a host-only copy",
        ),
      );
    }
    return Promise.resolve(session);
  }

  /** ADR-0043 §6: heavy folders left out of a snapshot, unless the tree's HEAD tracks one. */
  const SNAPSHOT_SKIPPED_NAMES = ['node_modules', '.venv', '__pycache__'] as const;

  /**
   * What a snapshot of the VM tree `w` leaves out (`withTree`, `inspect`): the attachment copies,
   * the declared setup outputs and the heavy folders the tree's HEAD does not track.
   */
  async function snapshotExcludes(
    w: Workspace,
    g: BoundGit,
    strict = false,
  ): Promise<SnapshotExcludes> {
    const outputs = await setupOutputs(w, strict);
    const tracked = await g.out(['ls-tree', '-r', '-z', '--name-only', 'HEAD']);
    const parts = new Set(tracked.split('\0').flatMap((p) => p.split('/')));
    const names = [AGENT_ATTACHMENTS_DIR, ...SNAPSHOT_SKIPPED_NAMES.filter((n) => !parts.has(n))];
    return { names, paths: outputs };
  }

  /**
   * Runs `fn` with git for the tree `w`. Outside a VM folder: git in the tree. Inside one (ADR-0043
   * §6): the git folder is the one the owner's repository registered (`adminDirOf`), and the work
   * tree is a host-only folder: an empty one, or with `snapshot`, a copy of the agent's tree made
   * by the VM (`VmLayout.snapshot`) without `.git`, the attachment copies, the declared setup
   * outputs and heavy folders the tree's HEAD does not track. Host git never runs in, reads or
   * writes the agent's folder; a change git makes to the copy (a merge) is written back into the
   * tree from inside the VM (`writeBack`). The copy is removed afterwards.
   */
  async function withTree<T>(
    w: Workspace,
    snapshot: boolean,
    fn: (g: BoundGit, copy: string | null) => Promise<T>,
    /** The broker's reads (`inspect`): git may fetch nothing and start no transport. */
    readOnly = false,
  ): Promise<T> {
    if (!inConfined(w.path)) return fn(await treeGit(w), null);
    const nested = vmSessions.get(w.path);
    if (nested !== undefined) return fn(nested, null);
    const gitDir = await adminDirOf(w.repoRoot, w.path, readOnly);
    const empty = await vm.stage();
    let workTree = empty;
    const g = bind((args, maxOutputBytes, input) =>
      git(
        [
          `--git-dir=${gitDir}`,
          `--work-tree=${workTree}`,
          ...SAFE_GIT_CONFIG,
          ...VM_TREE_GIT_CONFIG,
          ...(readOnly ? READ_ONLY_GIT_CONFIG : []),
          ...args,
        ],
        {
          cwd: workTree,
          env: readOnly ? READ_ONLY_GIT_ENV : VM_TREE_GIT_ENV,
          ...(maxOutputBytes === undefined ? {} : { maxOutputBytes }),
          ...(input === undefined ? {} : { input }),
        },
      ),
    );
    vmSessions.set(w.path, g);
    let copy: string | null = null;
    try {
      if (snapshot) {
        const excludes = await snapshotExcludes(w, g);
        copy = await vm.snapshot(w.path, excludes);
        workTree = copy;
        // A tree left behind its branch (a write-back that failed, or never ended) is brought up
        // to it first, and then copied again: the first copy is what the VM had before.
        if (await resyncIfBehind(w, g, gitDir)) {
          await vm.dropSnapshot(copy);
          copy = null;
          copy = await vm.snapshot(w.path, excludes);
          workTree = copy;
        }
      }
      return await fn(g, copy);
    } finally {
      vmSessions.delete(w.path);
      await rm(empty, { recursive: true, force: true });
      if (copy !== null) await vm.dropSnapshot(copy);
    }
  }

  /** The files a commit range changed: written (added, changed) and removed. */
  async function changesBetween(
    g: BoundGit,
    from: string,
    to: string,
  ): Promise<{ write: string[]; remove: string[] }> {
    const raw = (
      await g.out(['diff-tree', '-r', '-z', '--no-renames', '--name-status', from, to])
    ).split('\0');
    const write: string[] = [];
    const remove: string[] = [];
    for (let i = 0; i + 1 < raw.length; i += 2) {
      const status = raw[i] ?? '';
      const name = raw[i + 1] ?? '';
      if (name === '') continue;
      if (status === 'D') remove.push(name);
      else write.push(name);
    }
    return { write, remove };
  }

  /**
   * ADR-0043 §6: after git changed the host-only copy of a VM tree from `from` to `to` (a merge),
   * writes the files that changed into the agent's tree from inside the VM, and removes those that
   * went. Nothing else in the tree is touched.
   */
  async function writeBack(
    w: Workspace,
    g: BoundGit,
    copy: string | null,
    from: string,
    to: string,
  ): Promise<void> {
    if (copy === null) return;
    if (from !== to) {
      const { write, remove } = await changesBetween(g, from, to);
      try {
        await vm.overwrite(w.path, copy, write, remove);
      } catch (error) {
        logger.log('warn', 'workspace.vm_write_back_failed', errorFields(error));
        // HEAD moved but the tree did not: the mark written before the merge stays, so no seal
        // runs (it would record the old files as reverting the merge) until it is written again.
        throw new WorkspaceError('invalid-workspace', VM_TREE_BEHIND);
      }
    }
    await clearBehind(w.path);
  }

  /**
   * ADR-0043 §6: a merge into a VM tree's branch, made in its host-only copy. The intent is written
   * to disk first (`markBehind`, the commit the tree is at), so a crash after HEAD moves, or while
   * the files go into the VM, leaves the tree marked behind; `writeBack` clears it once the VM has
   * the files. A merge that did not move HEAD clears it too.
   */
  async function mergeInCopy(
    w: Workspace,
    g: BoundGit,
    copy: string | null,
    merge: () => Promise<void>,
  ): Promise<string> {
    const from = (await g.out(['rev-parse', '--verify', 'HEAD^{commit}'])).trim();
    if (copy !== null) await markBehind(w.path, from);
    try {
      await merge();
    } catch (error) {
      const now = (await g.probe(['rev-parse', '--verify', 'HEAD^{commit}'])) ?? '';
      if (copy !== null && now === from) await clearBehind(w.path);
      throw error;
    }
    const to = (await g.out(['rev-parse', '--verify', 'HEAD^{commit}'])).trim();
    await writeBack(w, g, copy, from, to);
    return to;
  }

  // ---- ADR-0043 §6: VM trees left behind their branch by a write-back that failed ----

  /** `<dataDir>/vm-out-of-sync/<sha256 of the tree path>.json`: host-only, survives a restart. */
  const behindDir = join(deps.dataDir, 'vm-out-of-sync');
  const BehindSchema = z.object({
    path: z.string(),
    from: z.string().regex(/^[0-9a-f]{40,64}$/),
  });
  /** The commit each marked tree's files are at (in the VM); its branch may be further on. */
  let behind: Map<string, string> | undefined;
  const behindFile = (path: string) =>
    join(behindDir, `${createHash('sha256').update(path).digest('hex')}.json`);

  /** The trees marked behind, read from disk on first use (the start-up check). */
  async function behindTrees(): Promise<Map<string, string>> {
    if (behind !== undefined) return behind;
    const found = new Map<string, string>();
    for (const name of await readdir(behindDir).catch(() => [] as string[])) {
      if (!name.endsWith('.json')) continue;
      try {
        const parsed = BehindSchema.parse(
          JSON.parse(await readFile(join(behindDir, name), 'utf8')),
        );
        found.set(parsed.path, parsed.from);
      } catch (error) {
        logger.log('warn', 'workspace.vm_behind_marker_unreadable', errorFields(error));
      }
    }
    behind ??= found;
    return behind;
  }

  async function markBehind(path: string, from: string): Promise<void> {
    const trees = await behindTrees();
    // The earliest commit the tree is still at stays the start of the range.
    const at = trees.get(path) ?? from;
    await mkdir(behindDir, { recursive: true, mode: 0o700 });
    const file = behindFile(path);
    await writeFile(`${file}.tmp`, JSON.stringify({ path, from: at }), { mode: 0o600 });
    await rename(`${file}.tmp`, file);
    trees.set(path, at);
  }

  async function clearBehind(path: string): Promise<void> {
    const trees = await behindTrees();
    if (!trees.delete(path)) return;
    await rm(behindFile(path), { force: true });
  }

  /**
   * Writes a behind tree's missing merge into it again. The files the branch changed since the
   * commit the tree is at are checked out of the branch's commit into a fresh host-only folder
   * (with its own index; nothing from the agent's tree, so no link of it is ever followed) and
   * sent into the VM; the files the range removed are removed there. True when it wrote anything
   * (the caller copies the tree again); false when the tree was not marked, or its branch never
   * moved (the mark is then cleared). Throws `VM_TREE_BEHIND` while it cannot.
   */
  async function resyncIfBehind(w: Workspace, g: BoundGit, gitDir: string): Promise<boolean> {
    const from = (await behindTrees()).get(w.path);
    if (from === undefined) return false;
    const to = (await g.out(['rev-parse', '--verify', 'HEAD^{commit}'])).trim();
    if (to === from) {
      await clearBehind(w.path);
      return false;
    }
    const stage = await vm.stage();
    try {
      const { write, remove } = await changesBetween(g, from, to);
      const fresh = join(stage, 'files');
      await mkdir(fresh, { mode: 0o700 });
      if (write.length > 0) {
        await git(
          [
            `--git-dir=${gitDir}`,
            `--work-tree=${fresh}`,
            ...SAFE_GIT_CONFIG,
            ...VM_TREE_GIT_CONFIG,
            'checkout',
            to,
            '--pathspec-from-file=-',
            '--pathspec-file-nul',
          ],
          {
            cwd: fresh,
            // Its own index: the tree's index (the one in the owner's git folder) is not touched.
            env: { ...VM_TREE_GIT_ENV, GIT_INDEX_FILE: join(stage, 'index') },
            input: write.map((p) => `:(literal)${p}`).join('\0'),
          },
        );
      }
      await vm.overwrite(w.path, fresh, write, remove);
    } catch (error) {
      logger.log('warn', 'workspace.vm_resync_failed', errorFields(error));
      throw new WorkspaceError('invalid-workspace', VM_TREE_BEHIND);
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
    await clearBehind(w.path);
    logger.log('info', 'workspace.vm_tree_resynced', {});
    return true;
  }

  /**
   * ADR-0043: refuses to seal a VM tree whose `.gitattributes` names a filter driver the owner's
   * configuration does not define. Git would skip such a filter, but nothing an agent writes
   * chooses what git runs on the host.
   */
  async function refuseForeignFilters(g: BoundGit): Promise<void> {
    const configured = new Set<string>();
    const listed = await g.probe([
      'config',
      '--get-regexp',
      '^filter\\..*\\.(clean|smudge|process|required)$',
    ]);
    for (const line of (listed ?? '').split('\n')) {
      const key = line.split(' ')[0] ?? '';
      if (key.startsWith('filter.')) configured.add(key.slice(7, key.lastIndexOf('.')));
    }
    const files = await g.out(['ls-files', '-z', '--cached', '--others', '--exclude-standard']);
    if (files === '') return;
    const attrs = (
      await g.run(['check-attr', '-z', '--stdin', 'filter'], undefined, files)
    ).stdout.split('\0');
    for (let i = 0; i + 2 < attrs.length; i += 3) {
      const value = attrs[i + 2] ?? '';
      if (value === 'unspecified' || value === 'unset' || value === 'set') continue;
      if (!configured.has(value)) {
        throw new WorkspaceError(
          'invalid-workspace',
          "The agent's tree names a git filter the project does not configure",
        );
      }
    }
  }

  async function validate(ws: Workspace): Promise<Workspace> {
    const parsed = WorkspaceSchema.safeParse(ws);
    if (!parsed.success) throw new WorkspaceError('invalid-workspace', 'Malformed workspace');
    const w = parsed.data;
    assertSafeId(w.runId, 'runId');
    assertSafeId(w.agentId, 'agentId');
    const root = await worktreesRoot();
    // A record from the database is only trusted if it names exactly what `create` would have
    // made, so a tampered row can never point `discard` at another directory or branch. Two
    // layouts exist: the legacy folder, and the VM folder of the project the record names.
    const ok =
      isAbsolute(w.repoRoot) &&
      (w.path === join(root, w.runId, w.agentId) || (await inVmFolder(w))) &&
      w.branch === branchFor(w.runId, w.agentId) &&
      (w.cwd === w.path || w.cwd.startsWith(w.path + sep)) &&
      !relative(w.path, w.cwd).split(sep).includes('..') &&
      !w.baseBranch.startsWith('-');
    if (!ok) throw new WorkspaceError('invalid-workspace', 'Workspace does not match its ids');
    return w;
  }

  /** ADR-0043: the worktree is where `create` puts it for a project with a VM, for that project. */
  async function inVmFolder(w: Workspace): Promise<boolean> {
    const place = await vm.locate(w.path);
    if (place === undefined || w.projectId !== place.projectId) return false;
    const vmRoot = await vm.rootOf(place.projectId);
    return vmRoot !== undefined && w.path === join(vmRoot, 'worktrees', w.runId, w.agentId);
  }

  async function requireWorktree(w: Workspace): Promise<void> {
    const g = await treeGit(w);
    // ADR-0043 §6: a VM tree is never looked at from the host; a missing one fails its snapshot.
    if (!inConfined(w.path) && !(await exists(w.path))) {
      throw new WorkspaceError('invalid-workspace', 'The worktree no longer exists');
    }
    const head = await g.probe(['symbolic-ref', '--quiet', 'HEAD']);
    if (head !== `refs/heads/${w.branch}`) {
      throw new WorkspaceError(
        'workspace-branch-changed',
        `The agent's worktree is no longer on ${w.branch}`,
      );
    }
  }

  /** Setup outputs declared by the harness file at a worktree's base commit, by commit. */
  const baseOutputs = new Map<string, readonly string[]>();

  /**
   * ADR-0027 §3: the setup steps' `outputs` (relative to the project folder) as paths from the
   * top of the repository: those the harness file at the worktree's base commit declares, and
   * those of the owner's checkout (whose setup steps are the ones that ran). Never staged.
   */
  async function setupOutputs(w: Workspace, strict = false): Promise<string[]> {
    const g = await treeGit(w);
    const subdir = relative(w.path, w.cwd).split(sep).join('/');
    const prefix = subdir === '' ? '' : `${subdir}/`;
    const key = `${w.repoRoot}\0${w.baseCommit}\0${prefix}`;
    const manifest = `${prefix}${HARNESS_MANIFEST_PATH}`;
    let fromBase = baseOutputs.get(key);
    if (strict) {
      // The broker's read (git fetches nothing): a harness file that is in the commit's tree and
      // cannot be read (a partial clone's missing blob) is an error, not an empty list, or the
      // outputs would be left in the copy and counted as changes. `ls-tree` reads trees only.
      const listed = await g.out(['ls-tree', '-z', w.baseCommit, '--', manifest]);
      fromBase = setupOutputsOf(
        listed === '' ? null : await g.out(['show', `${w.baseCommit}:${manifest}`]),
      );
    } else if (fromBase === undefined) {
      fromBase = setupOutputsOf(await g.probe(['show', `${w.baseCommit}:${manifest}`]));
      baseOutputs.set(key, fromBase);
    }
    const owner = setupOutputsOf(
      await readSmallFile(join(w.repoRoot, ...subdir.split('/'), HARNESS_MANIFEST_PATH)),
    );
    return [...new Set([...fromBase, ...owner])].map((o) => `${prefix}${o}`);
  }

  /**
   * Stages everything in the agent's worktree, so new files show up in the review too, except the
   * owner's attachment copies (ADR-0026 §4) and the setup steps' outputs (ADR-0027 §3). Their own
   * `.gitignore` is not enough: the agent may write in its worktree, so it could delete that file
   * or stage a copy itself. Outputs are unstaged back to HEAD (never removed from the index), so
   * a folder the repository already tracks is left as it was.
   */
  async function stageAll(w: Workspace): Promise<void> {
    const g = await treeGit(w);
    if (inConfined(w.path)) await refuseForeignFilters(g);
    const outputs = await setupOutputs(w);
    await g.run([
      'add',
      '--all',
      '--',
      ':/',
      `:(top,exclude)${AGENT_ATTACHMENTS_DIR}`,
      ...outputPathspecs('', outputs, 'top,exclude'),
    ]);
    await g.run([
      'rm',
      '-r',
      '--cached',
      '--quiet',
      '--ignore-unmatch',
      '--',
      `:(top)${AGENT_ATTACHMENTS_DIR}`,
    ]);
    if (outputs.length > 0) {
      await g.run(['reset', '--quiet', '--', ...outputPathspecs('', outputs, 'top')]);
    }
  }

  /**
   * Refuses a branch where any commit since the agent's start touched the attachment copies or a
   * setup output (the agent committed them itself): removing them later would still leave them in
   * its history.
   */
  async function refuseCommittedCopies(w: Workspace, commit: string): Promise<void> {
    const g = await treeGit(w);
    const listed = await g.out([
      'rev-list',
      `${w.baseCommit}..${commit}`,
      '--',
      `:(top)${AGENT_ATTACHMENTS_DIR}`,
    ]);
    if (listed.trim() !== '') {
      throw new WorkspaceError(
        'invalid-workspace',
        `The agent's branch contains ${AGENT_ATTACHMENTS_DIR}; attachments are never committed`,
      );
    }
    const outputs = await setupOutputs(w);
    if (outputs.length === 0) return;
    const touched = await g.out([
      'rev-list',
      `${w.baseCommit}..${commit}`,
      '--',
      ...outputPathspecs('', outputs, 'top'),
    ]);
    if (touched.trim() !== '') {
      throw new WorkspaceError(
        'invalid-workspace',
        "The agent's branch contains a setup step's output folder; setup outputs are never committed",
      );
    }
  }

  async function removeIfEmpty(dir: string): Promise<void> {
    // ADR-0043 §6: nothing in a VM folder is removed from the host (an empty folder stays).
    if (inConfined(dir)) return;
    try {
      await rmdir(dir);
    } catch {
      // Not empty or already gone: both are fine.
    }
  }

  /**
   * ADR-0043: removes a folder of a VM folder through the trash (`VmLayout.trash`): moved out of
   * the agents' reach in one checked rename, only then removed. A move that did not check out is
   * left and logged, never removed.
   */
  async function trashVm(path: string): Promise<void> {
    // In the VM while it runs, through the host trash while it is held stopped (`VmLayout.remove`).
    const outcome = await vm.remove(path);
    if (outcome === 'left') logger.log('warn', 'workspace.vm_folder_left_unremoved', {});
  }

  async function removeWorktree(repoCwd: string | null, path: string): Promise<void> {
    if (inConfined(path)) {
      // Git never removes a VM tree in place (it would recurse through folders an agent can
      // swap); the tree goes through the trash, and its registration is pruned afterwards.
      await trashVm(path);
      if (repoCwd !== null) await probe(['worktree', 'prune'], repoCwd);
      return;
    }
    if (repoCwd !== null) {
      try {
        await run(['worktree', 'remove', '--force', '--force', path], repoCwd);
      } catch (error) {
        logger.log('warn', 'workspace.worktree_remove_failed', errorFields(error));
      }
    }
    // Only ever a path under the worktrees root (validated or enumerated by the caller).
    if (await exists(path)) await rm(path, { recursive: true, force: true });
    if (repoCwd !== null) await probe(['worktree', 'prune'], repoCwd);
  }

  async function deleteBranch(repoCwd: string, branch: string): Promise<void> {
    if (
      (await probe(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], repoCwd)) !== null
    ) {
      await run(['branch', '-D', branch], repoCwd);
    }
  }

  /** The repository top and the project's subfolder inside it. */
  async function repoOf(projectRoot: string): Promise<{ repoRoot: string; subdir: string }> {
    if (!isAbsolute(projectRoot)) {
      throw new WorkspaceError('not-a-git-repo', 'The project root must be an absolute path');
    }
    let project: string;
    try {
      project = await realpath(projectRoot);
    } catch {
      throw new WorkspaceError('not-a-git-repo', 'The project folder does not exist');
    }
    const top = await probe(['rev-parse', '--show-toplevel'], project);
    if (top === null || top === '') {
      throw new WorkspaceError('not-a-git-repo', 'The project is not inside a git repository');
    }
    const repoRoot = await realpath(top);
    return { repoRoot, subdir: relative(repoRoot, project) };
  }

  /**
   * The part of the ticket-branch guard (ADR-0025) that needs no repository: a safe branch name
   * that is not `main`, `master` or one of `reserved` (the run's target, the strategy's branches).
   */
  function assertBranchName(branch: string, reserved: readonly string[] = []): void {
    if (!GitBranchNameSchema.safeParse(branch).success) {
      throw new WorkspaceError('invalid-ticket-branch', 'Not a ticket branch name');
    }
    if (ALWAYS_PROTECTED.includes(branch) || reserved.includes(branch)) {
      throw longLived(branch);
    }
  }

  function longLived(branch: string): WorkspaceError {
    return new WorkspaceError(
      'invalid-ticket-branch',
      `${branch} is a long-lived branch, never a ticket branch; the app does not act on it`,
    );
  }

  const reservedOf = (ref: TicketBranchRef): string[] => [
    ref.baseBranch,
    ...(ref.protectedNames ?? []),
  ];

  /** The branch the project's own checkout is on, or null when detached. */
  async function currentBranch(repoRoot: string): Promise<string | null> {
    const name = await probe(['symbolic-ref', '--quiet', '--short', 'HEAD'], repoRoot);
    return name === null || name === '' ? null : name;
  }

  /**
   * `origin`'s default branch as the repository already knows it (`refs/remotes/origin/HEAD`,
   * set by `git clone`); null when unknown. Local only: never asks the remote.
   */
  async function originDefault(repoRoot: string): Promise<string | null> {
    const ref = await probe(['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'], repoRoot);
    const prefix = 'refs/remotes/origin/';
    if (ref === null || !ref.startsWith(prefix)) return null;
    const name = ref.slice(prefix.length);
    return GitBranchNameSchema.safeParse(name).success ? name : null;
  }

  /**
   * The ticket-branch guard (ADR-0025, replacing the `acp/<KEY>`-only rule): the recorded branch
   * is refused when it is the run's target, `main` or `master`, a strategy branch, `origin`'s
   * default branch, or (`checkedOut`, for operations that change it) the project's checked-out
   * branch. The caller holds the repository's lock.
   */
  async function guardTicketBranch(
    repoRoot: string,
    ref: TicketBranchRef,
    options: { checkedOut: boolean },
  ): Promise<void> {
    assertBranchName(ref.branch, reservedOf(ref));
    if ((await originDefault(repoRoot)) === ref.branch) throw longLived(ref.branch);
    if (options.checkedOut && (await currentBranch(repoRoot)) === ref.branch) {
      throw new WorkspaceError(
        'ticket-branch-checked-out',
        `${ref.branch} is checked out in the project; switch away from it first`,
      );
    }
  }

  /**
   * Where a new ticket branch starts (ADR-0025 §4, §10): the target must exist locally (no fetch:
   * the app never reaches the remote for this), or the checked-out branch stands for it; the
   * branch starts at the source's tip when the plan names another branch, else the target's.
   * Only refs are read: the checkout is never switched.
   */
  async function startOf(
    repoRoot: string,
    plan: TicketBranchPlan,
  ): Promise<{ baseBranch: string; baseCommit: string; sourceBranch?: string }> {
    const target = await targetOf(repoRoot, plan);
    const source = plan.source;
    if (source === null || source === target.baseBranch) return target;
    if (!GitBranchNameSchema.safeParse(source).success) {
      throw new WorkspaceError('invalid-ticket-branch', 'The source is not a valid branch name');
    }
    const tip = await refTip(repoRoot, source);
    if (tip === null || !FULL_COMMIT.test(tip)) {
      throw new WorkspaceError(
        'source-branch-missing',
        `The branch ${source}, which the ticket branch starts from, does not exist in the project yet`,
      );
    }
    return { baseBranch: target.baseBranch, baseCommit: tip, sourceBranch: source };
  }

  /** The plan's target and its tip, or the checked-out branch's without one. */
  async function targetOf(
    repoRoot: string,
    plan: TicketBranchPlan,
  ): Promise<{ baseBranch: string; baseCommit: string }> {
    if (plan.target === null) {
      const baseBranch = await currentBranch(repoRoot);
      if (baseBranch === null || baseBranch.startsWith('-')) {
        throw new WorkspaceError('detached-head', 'The project has no branch checked out');
      }
      const baseCommit = await probe(
        ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'],
        repoRoot,
      );
      if (baseCommit === null || !FULL_COMMIT.test(baseCommit)) {
        throw new WorkspaceError('no-commits', 'The project has no commits yet');
      }
      return { baseBranch, baseCommit };
    }
    const target = plan.target;
    if (!GitBranchNameSchema.safeParse(target).success) {
      throw new WorkspaceError('invalid-ticket-branch', 'The target is not a valid branch name');
    }
    const tip = await refTip(repoRoot, target);
    if (tip === null || !FULL_COMMIT.test(tip)) {
      throw new WorkspaceError(
        'target-branch-missing',
        `The target branch ${target} does not exist in the project yet`,
      );
    }
    return { baseBranch: target, baseCommit: tip };
  }

  /** Every name a new ticket branch must not take (the caller holds the repository's lock). */
  async function reservedFor(
    repoRoot: string,
    plan: TicketBranchPlan,
    target: string,
  ): Promise<Set<string>> {
    const names = new Set([...ALWAYS_PROTECTED, ...plan.protectedNames, target]);
    // The source is a branch the ticket branch is made from, so it is never the ticket branch.
    if (plan.source !== null) names.add(plan.source);
    const current = await currentBranch(repoRoot);
    if (current !== null) names.add(current);
    const def = await originDefault(repoRoot);
    if (def !== null) names.add(def);
    return names;
  }

  function assertCommit(commit: string, what: string): void {
    if (!FULL_COMMIT.test(commit)) {
      throw new WorkspaceError('invalid-ticket-branch', `${what} is not a full commit id`);
    }
  }

  async function refTip(repoRoot: string, branch: string): Promise<string | null> {
    const tip = await probe(
      ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`],
      repoRoot,
    );
    return tip === null || tip === '' ? null : tip;
  }

  async function requireTip(repoRoot: string, branch: string, expected: string): Promise<void> {
    const tip = await refTip(repoRoot, branch);
    if (tip === null) {
      throw new WorkspaceError('ticket-branch-missing', `${branch} no longer exists`);
    }
    if (tip !== expected) {
      throw new WorkspaceError(
        'ticket-branch-moved',
        `${branch} is not at the commit the control plane recorded; it was changed outside the app`,
      );
    }
  }

  async function isCheckedOut(repoRoot: string, branch: string): Promise<boolean> {
    const list = await out(['worktree', 'list', '--porcelain', '-z'], repoRoot);
    return list.split('\0').includes(`branch refs/heads/${branch}`);
  }

  /** Names of unmerged files in `cwd` (a merge in progress), at most MAX_CONFLICT_FILES. */
  async function conflictNames(g: BoundGit): Promise<string[]> {
    const names = await g.probe(['diff', '--name-only', '--diff-filter=U', '-z']);
    return (names ?? '')
      .split('\0')
      .filter((n) => n !== '')
      .slice(0, MAX_CONFLICT_FILES);
  }

  /**
   * `merge --no-ff <commit>` in `cwd` with the app's identity; on any failure the merge is aborted
   * and refused as `merge-conflict` with the conflicting file names.
   */
  async function mergeOrAbort(g: BoundGit, commit: string, message: string): Promise<void> {
    try {
      await g.run([
        ...COMMIT_CONFIG,
        'merge',
        '--quiet',
        '--no-edit',
        '--no-ff',
        '-m',
        message,
        commit,
      ]);
    } catch {
      const files = await conflictNames(g);
      await g.probe(['merge', '--abort']);
      throw new WorkspaceError(
        'merge-conflict',
        files.length > 0
          ? `The changes conflict with the ticket branch in ${files.length} file(s)`
          : 'Git could not merge the changes',
        files,
      );
    }
  }

  async function diffRange(
    g: BoundGit,
    range: string,
    maxDiffBytes: number,
  ): Promise<WorkspaceChanges> {
    const nameStatus = await g.out([...DIFF_BASE, '-z', '--name-status', range, '--']);
    const numstat = await g.out([...DIFF_BASE, '-z', '--numstat', range, '--']);
    const diff = await g.run([...DIFF_BASE, range, '--'], maxDiffBytes);
    return {
      files: changedFiles(nameStatus, numstat),
      diff: diff.stdout,
      diffTruncated: diff.truncated,
    };
  }

  let checkoutsPromise: Promise<string> | undefined;
  function checkoutsRoot(): Promise<string> {
    checkoutsPromise ??= (async () => {
      const root = join(deps.dataDir, CHECKOUTS_DIR);
      await mkdir(root, { recursive: true });
      return realpath(root);
    })();
    return checkoutsPromise;
  }

  async function addCheckout(
    repoRoot: string,
    subdir: string,
    runId: string,
    commit: string,
    vmRoot?: string,
  ): Promise<CommitCheckout> {
    assertSafeId(runId, 'runId');
    let runDir: string;
    if (vmRoot === undefined) {
      runDir = join(await checkoutsRoot(), runId);
      await mkdir(runDir, { recursive: true });
    } else {
      // ADR-0043: inside the project's VM folder, whose agents could have planted a link.
      runDir = await vm.childDir(await vm.kindDir(vmRoot, CHECKOUTS_DIR), runId);
    }
    let path = join(runDir, randomUUID());
    try {
      if (vmRoot === undefined) {
        await run(['worktree', 'add', '--quiet', '--detach', path, commit], repoRoot);
      } else {
        path = await addInVm(repoRoot, runDir, basename(path), (staged) => [
          '--quiet',
          '--detach',
          staged,
          commit,
        ]);
      }
    } catch (error) {
      // ADR-0043: a failed placement may have left part of it in the VM; removing it is best effort.
      await removeWorktree(repoRoot, path).catch((cleanup: unknown) => {
        logger.log('warn', 'workspace.checkout_cleanup_failed', errorFields(cleanup));
      });
      await removeIfEmpty(runDir);
      // ADR-0043: a refused placement says why itself.
      if (error instanceof WorkspaceError) throw error;
      throw new WorkspaceError(
        'git-failed',
        `Could not prepare a temporary checkout (${errorName(error)})`,
      );
    }
    return { runId, repoRoot, path, cwd: subdir === '' ? path : join(path, subdir), commit };
  }

  async function dropCheckout(checkout: CommitCheckout): Promise<void> {
    // Only ever a folder this manager made: `<dataDir>/ticket-checkouts/<run>/<uuid>`, or the same
    // inside a project's VM folder (ADR-0043): `<dataDir>/projects/<id>/ticket-checkouts/<run>/<uuid>`.
    let runDir = join(await checkoutsRoot(), checkout.runId);
    const place = await vm.locate(checkout.path);
    if (place !== undefined) runDir = join(place.folder, CHECKOUTS_DIR, checkout.runId);
    const rel = relative(runDir, checkout.path);
    if (!isSafeId(checkout.runId) || rel === '' || rel.includes(sep) || rel.startsWith('.')) {
      throw new WorkspaceError('invalid-workspace', 'Not a temporary checkout');
    }
    const repoCwd = (await exists(checkout.repoRoot)) ? checkout.repoRoot : null;
    await removeWorktree(repoCwd, checkout.path);
    await removeIfEmpty(runDir);
  }

  return {
    async create(projectRoot, runId, agentId, options = {}) {
      assertSafeId(runId, 'runId');
      assertSafeId(agentId, 'agentId');
      const { repoRoot, subdir } = await repoOf(projectRoot);
      // ADR-0043: a project with a VM gets its worktree inside its VM folder; any other, the legacy one.
      const projectId = options.projectId;
      const vmRoot = projectId === undefined ? undefined : await vm.rootOf(projectId);
      const target0 = options.mergeTarget?.commit;
      if (target0 !== undefined) assertCommit(target0, 'The target commit');
      const ws = await serial(repoKey(repoRoot), () =>
        createIn(repoRoot, subdir, runId, agentId, options.from, vmRoot, projectId, target0),
      );
      // ADR-0043 §6: a VM worktree's merge was made in its host-only stage, before it was placed.
      if (options.mergeTarget === undefined || vmRoot !== undefined) return ws;
      assertCommit(options.mergeTarget.commit, 'The target commit');
      const target = options.mergeTarget.commit;
      return serial(worktreeKey(ws.path), async () => {
        const g = await treeGit(ws);
        try {
          await g.run([...COMMIT_CONFIG, 'merge', '--quiet', '--no-commit', '--no-ff', target]);
        } catch (error) {
          // Exit 1 with conflicts is the expected case: they stay for the resolver. Anything
          // else (no merge in progress afterwards) is a failure, and the worktree goes.
          const merging = await g.probe(['rev-parse', '--verify', '--quiet', 'MERGE_HEAD']);
          if (merging === null || merging === '') {
            await removeWorktree(repoRoot, ws.path).catch(() => undefined);
            await deleteBranch(repoRoot, ws.branch).catch(() => undefined);
            throw new WorkspaceError(
              'git-failed',
              `Could not prepare the merge for the resolver (${errorName(error)})`,
            );
          }
        }
        return ws;
      });
    },

    async changes(ws, options = {}) {
      const w = await validate(ws);
      return serial(worktreeKey(w.path), () =>
        withTree(w, true, () => changesOf(w, options.maxDiffBytes)),
      );
    },

    async merge(ws, options = {}) {
      const w = await validate(ws);
      return serial(worktreeKey(w.path), () =>
        serial(repoKey(w.repoRoot), () =>
          withTree(w, true, (_, copy) => mergeIn(w, options, copy)),
        ),
      );
    },

    async discard(ws) {
      const w = await validate(ws);
      const repoCwd = (await exists(w.repoRoot)) ? w.repoRoot : null;
      await serial(worktreeKey(w.path), async () => {
        const remove = async () => {
          await removeWorktree(repoCwd, w.path);
          if (repoCwd !== null) await deleteBranch(repoCwd, w.branch);
        };
        await (repoCwd === null ? remove() : serial(repoKey(repoCwd), remove));
        // Gone with its tree: nothing is left to write back.
        await clearBehind(w.path);
      });
      // `validate` proved the path is `<worktrees folder>/<run>/<agent>`, in either layout.
      await removeIfEmpty(dirname(w.path));
    },

    async syncVmTree(ws) {
      const w = await validate(ws);
      if (!inConfined(w.path) || !(await behindTrees()).has(w.path)) return;
      // A snapshot brings a behind tree up to its branch, or refuses with `VM_TREE_BEHIND`.
      await serial(worktreeKey(w.path), () => withTree(w, true, () => Promise.resolve()));
    },
    async cleanupOrphans(keep, runExists) {
      const keepSet = new Set<string>();
      for (const k of keep) keepSet.add(`${k.runId}/${k.agentId}`);
      const result: CleanupResult = { removed: [], kept: 0, failed: 0 };
      for (const root of await folderRoots('worktrees', await worktreesRoot())) {
        await sweepWorktrees(root, keepSet, runExists, result);
      }
      return result;
    },

    async createTicketBranch(projectRoot, planInput, isTaken = () => false) {
      const plan = typeof planInput === 'string' ? legacyTicketBranchPlan(planInput) : planInput;
      const { repoRoot } = await repoOf(projectRoot);
      return serial(repoKey(repoRoot), async () => {
        const { baseBranch, baseCommit, sourceBranch } = await startOf(repoRoot, plan);
        const reserved = await reservedFor(repoRoot, plan, baseBranch);
        for (let attempt = 0; attempt < 100; attempt++) {
          const branch = plan.nameFor(attempt);
          // A long-lived branch is refused, not skipped: the ticket's own name is wrong.
          if (reserved.has(branch)) throw longLived(branch);
          // A name in use (any branch, or an open ticket branch of another run) is never reused.
          if (isTaken(branch) || (await refTip(repoRoot, branch)) !== null) continue;
          try {
            await run(['branch', '--no-track', branch, baseCommit], repoRoot);
          } catch (error) {
            throw new WorkspaceError(
              'git-failed',
              `Could not create the ticket branch (${errorName(error)})`,
            );
          }
          return {
            branch,
            baseBranch,
            baseCommit,
            ...(sourceBranch !== undefined && { sourceBranch }),
          };
        }
        throw new WorkspaceError('ticket-branch-exists', 'No free ticket branch name was found');
      });
    },

    async checkTicketBranchPlan(projectRoot, plan) {
      const { repoRoot } = await repoOf(projectRoot);
      return serial(repoKey(repoRoot), async () => {
        const { baseBranch, baseCommit, sourceBranch } = await startOf(repoRoot, plan);
        const reserved = await reservedFor(repoRoot, plan, baseBranch);
        const first = plan.nameFor(0);
        if (reserved.has(first)) throw longLived(first);
        return {
          target: baseBranch,
          commit: baseCommit,
          ...(sourceBranch !== undefined && { sourceBranch }),
        };
      });
    },

    async verifyTicketBranch(ref, expectedTip) {
      assertBranchName(ref.branch, reservedOf(ref));
      assertCommit(expectedTip, 'The ticket branch tip');
      const { repoRoot } = await repoOf(ref.projectRoot);
      await serial(repoKey(repoRoot), async () => {
        await guardTicketBranch(repoRoot, ref, { checkedOut: false });
        await requireTip(repoRoot, ref.branch, expectedTip);
      });
    },

    async ticketBranchTip(ref) {
      assertBranchName(ref.branch, reservedOf(ref));
      const { repoRoot } = await repoOf(ref.projectRoot);
      return refTip(repoRoot, ref.branch);
    },

    async inspect(ws, options, fn) {
      const w = await validate(ws);
      return serial(worktreeKey(w.path), async () => {
        if (!inConfined(w.path)) {
          // A legacy project (no VM): the worktree is the owner's own folder, read as it is (and,
          // like every broker read, fetching nothing).
          const g = bind((args, maxOutputBytes, input) =>
            git([...SAFE_GIT_CONFIG, ...READ_ONLY_GIT_CONFIG, ...args], {
              cwd: w.path,
              env: READ_ONLY_GIT_ENV,
              ...(maxOutputBytes === undefined ? {} : { maxOutputBytes }),
              ...(input === undefined ? {} : { input }),
            }),
          );
          await requireWorktree(w);
          return fn({
            gitDir: (await g.out(['rev-parse', '--absolute-git-dir'])).trim(),
            workTree: w.path,
            head: (await g.out(['rev-parse', '--verify', 'HEAD^{commit}'])).trim(),
            exclusions: [],
            excluded: { names: [], paths: [] },
            copied: false,
          });
        }
        if ((await behindTrees()).has(w.path)) throw new TreeInspectRefusal('tree-behind');
        return withTree(
          w,
          false,
          async (g) => {
            await requireWorktree(w);
            const head = (await g.out(['rev-parse', '--verify', 'HEAD^{commit}'])).trim();
            // Strict: a harness file that cannot be read is a refusal, never "no outputs".
            const excludes = await snapshotExcludes(w, g, true);
            let copy: string;
            try {
              copy = await vm.snapshot(w.path, excludes, {
                ...(options.generation === undefined ? {} : { generation: options.generation }),
              });
            } catch (error) {
              if (error instanceof VmRefusedError && error.why === 'not-running') {
                throw new TreeInspectRefusal('vm-not-running');
              }
              if (error instanceof VmRefusedError && error.why === 'stale') {
                throw new TreeInspectRefusal('vm-changed');
              }
              throw error;
            }
            try {
              return await fn({
                gitDir: await adminDirOf(w.repoRoot, w.path),
                workTree: copy,
                head,
                exclusions: [...excludes.names, ...excludes.paths],
                excluded: excludes,
                copied: true,
              });
            } finally {
              await vm.dropSnapshot(copy);
            }
          },
          true,
        );
      });
    },

    async sealedHead(ws) {
      const w = await validate(ws);
      return serial(worktreeKey(w.path), () =>
        withTree(w, true, async (g) => {
          await requireWorktree(w);
          // Untracked files too (`--untracked-files=all`): they would be part of a later seal.
          // ADR-0027 §3: setup outputs are never sealed, so they do not count as pending either.
          const outputs = await setupOutputs(w);
          const pending = await g.out([
            'status',
            '--porcelain=v1',
            '-z',
            '--untracked-files=all',
            ...(outputs.length === 0
              ? []
              : ['--', ':/', ...outputPathspecs('', outputs, 'top,exclude')]),
          ]);
          if (pending !== '') return null;
          return (await g.out(['rev-parse', '--verify', 'HEAD^{commit}'])).trim();
        }),
      );
    },

    async seal(ws, options = {}) {
      const w = await validate(ws);
      return serial(worktreeKey(w.path), () =>
        withTree(w, true, async (g) => {
          await requireWorktree(w);
          await stageAll(w);
          // ADR-0030: a resolver's worktree holds a merge in progress; it is concluded even when the
          // result's tree equals HEAD's (a merge commit still records the target as merged).
          const merging = await g.probe(['rev-parse', '--verify', '--quiet', 'MERGE_HEAD']);
          const inMerge = merging !== null && merging !== '';
          if (inMerge || !(await g.test(['diff', '--cached', '--quiet', 'HEAD', '--']))) {
            await g.run([
              ...COMMIT_CONFIG,
              'commit',
              '--quiet',
              '--no-verify',
              '-m',
              commitMessage(w, options.role),
            ]);
          }
          const headCommit = (await g.out(['rev-parse', '--verify', 'HEAD^{commit}'])).trim();
          await refuseCommittedCopies(w, headCommit);
          const names = await g.out([
            ...DIFF_BASE,
            '-z',
            '--name-only',
            w.baseCommit,
            headCommit,
            '--',
          ]);
          const all = names.split('\0').filter((n) => n !== '');
          return {
            changed: all.length > 0,
            headCommit,
            changedFiles: all.length,
            files: all.slice(0, SEAL_FILES_MAX),
          };
        }),
      );
    },

    async gitDirs(ws) {
      const w = await validate(ws);
      return serial(worktreeKey(w.path), () =>
        withTree(w, false, async (g) => {
          await requireWorktree(w);
          const raw = (await g.out(['rev-parse', '--git-dir', '--git-common-dir']))
            .split('\n')
            .map((l) => l.trim())
            .filter((l) => l !== '');
          if (raw.length !== 2) {
            throw new WorkspaceError('git-failed', 'Git did not say where its folders are');
          }
          const dirs: string[] = [];
          for (const dir of raw) {
            // Relative answers are relative to the worktree folder git ran in.
            const given = isAbsolute(dir) ? dir : join(w.path, dir);
            if (!dirs.includes(given)) dirs.push(given);
            const real = await realpath(given).catch(() => null);
            if (real !== null && !dirs.includes(real)) dirs.push(real);
          }
          return dirs;
        }),
      );
    },

    async detachForeignBranch(ws) {
      const w = await validate(ws);
      return serial(worktreeKey(w.path), async () => {
        const inVm = inConfined(w.path);
        if (!inVm && !(await exists(w.path))) return false;
        return withTree(w, false, async (g) => {
          const head = await g.probe(['symbolic-ref', '--quiet', 'HEAD']);
          if (head === null || head === '' || head === `refs/heads/${w.branch}`) return false;
          if (inVm) {
            // ADR-0043 §6: only HEAD (in the owner's git folder) moves; the tree is not touched.
            const commit = (await g.out(['rev-parse', '--verify', 'HEAD^{commit}'])).trim();
            await g.run(['update-ref', '--no-deref', 'HEAD', commit]);
          } else {
            await g.run(['checkout', '--quiet', '--detach']);
          }
          return true;
        });
      });
    },

    async resetTicketBranch(ref, recorded, from) {
      assertBranchName(ref.branch, reservedOf(ref));
      assertCommit(recorded, 'The last reviewed commit');
      assertCommit(from, 'The current tip');
      const { repoRoot } = await repoOf(ref.projectRoot);
      await serial(repoKey(repoRoot), async () => {
        await guardTicketBranch(repoRoot, ref, { checkedOut: true });
        // Worktrees the app already removed leave entries until pruned; they hold nothing.
        await probe(['worktree', 'prune'], repoRoot);
        if (await isCheckedOut(repoRoot, ref.branch)) {
          throw new WorkspaceError(
            'ticket-branch-checked-out',
            `${ref.branch} is checked out in a worktree, so it is not moved; discard the changes whose helpers switched to it first`,
          );
        }
        const tip = await refTip(repoRoot, ref.branch);
        if (tip === null) {
          throw new WorkspaceError('ticket-branch-missing', `${ref.branch} no longer exists`);
        }
        if (tip === recorded) return;
        if (tip !== from) {
          throw new WorkspaceError(
            'ticket-branch-moved',
            `${ref.branch} changed again since you looked; look at it once more`,
          );
        }
        if ((await probe(['cat-file', '-e', `${recorded}^{commit}`], repoRoot)) === null) {
          throw new WorkspaceError(
            'git-failed',
            'The last reviewed commit is no longer in the repository',
          );
        }
        try {
          await run(['update-ref', `refs/heads/${ref.branch}`, recorded, from], repoRoot);
        } catch {
          throw new WorkspaceError(
            'ticket-branch-moved',
            `${ref.branch} changed again since you looked; look at it once more`,
          );
        }
      });
    },

    async lineCounts(projectRoot, baseCommit, headCommit) {
      if (!FULL_COMMIT.test(baseCommit) || !FULL_COMMIT.test(headCommit)) return null;
      try {
        const { repoRoot } = await repoOf(projectRoot);
        const parents = (await out(['rev-list', '--parents', '-n', '1', headCommit], repoRoot))
          .trim()
          .split(' ');
        const tip = parents.length === 3 ? parents[2] : undefined;
        const fromTip =
          tip !== undefined &&
          (await test(['merge-base', '--is-ancestor', baseCommit, tip], repoRoot));
        const from = fromTip && tip !== undefined ? tip : baseCommit;
        const numstat = await out(
          [...DIFF_BASE, '-z', '--numstat', from, headCommit, '--'],
          repoRoot,
        );
        const counts = [...parseNumstat(numstat).values()];
        const text = counts.filter((c) => c.additions !== null && c.deletions !== null);
        const sum = (pick: (c: (typeof counts)[number]) => number | null) =>
          text.length === 0 ? null : text.reduce((n, c) => n + (pick(c) ?? 0), 0);
        return {
          files: counts.length,
          additions: sum((c) => c.additions),
          deletions: sum((c) => c.deletions),
        };
      } catch {
        // A commit the summary names is gone (or the project moved): the lines are unknown.
        return null;
      }
    },

    async integrate(ws, ticketTip) {
      const w = await validate(ws);
      assertCommit(ticketTip, 'The ticket branch tip');
      return serial(worktreeKey(w.path), () =>
        withTree(w, true, async (g, copy) => {
          await requireWorktree(w);
          // Integration happens on a sealed change only: no edit may slip in unreviewed.
          await stageAll(w);
          if (!(await g.test(['diff', '--cached', '--quiet', 'HEAD', '--']))) {
            throw new WorkspaceError(
              'workspace-unsealed',
              "The helper's copy has changes that were not sealed; seal it first",
            );
          }
          const known = await g.probe([
            'rev-parse',
            '--verify',
            '--quiet',
            `${ticketTip}^{commit}`,
          ]);
          if (known !== ticketTip) {
            throw new WorkspaceError('ticket-branch-missing', 'The ticket branch tip is unknown');
          }
          let head = (await g.out(['rev-parse', '--verify', 'HEAD^{commit}'])).trim();
          // Everything on the helper's branch is already on the ticket branch.
          if (await g.test(['merge-base', '--is-ancestor', head, ticketTip])) {
            return { outcome: 'no-changes', commit: ticketTip };
          }
          if (!(await g.test(['merge-base', '--is-ancestor', ticketTip, head]))) {
            head = await mergeInCopy(w, g, copy, () =>
              mergeOrAbort(g, ticketTip, `Merge the ticket branch into ${w.branch}`),
            );
          }
          if (await g.test(['diff', '--quiet', ticketTip, head, '--'])) {
            return { outcome: 'no-changes' as const, commit: head };
          }
          return { outcome: 'integrated' as const, commit: head };
        }),
      );
    },

    async changeDiff(ws, against, options = {}) {
      const w = await validate(ws);
      assertCommit(against, 'The commit to compare with');
      return serial(worktreeKey(w.path), () =>
        withTree(w, false, async (g) => {
          await requireWorktree(w);
          return diffRange(g, `${against}...HEAD`, options.maxDiffBytes ?? DEFAULT_MAX_DIFF_BYTES);
        }),
      );
    },

    async advanceTicketBranch(ref, expected, next) {
      assertBranchName(ref.branch, reservedOf(ref));
      assertCommit(expected, 'The expected tip');
      assertCommit(next, 'The new tip');
      const { repoRoot } = await repoOf(ref.projectRoot);
      await serial(repoKey(repoRoot), async () => {
        await guardTicketBranch(repoRoot, ref, { checkedOut: true });
        await advanceIn(repoRoot, ref.branch, expected, next);
      });
    },

    async diffCommits(projectRoot, base, head, options = {}) {
      assertCommit(base, 'The base commit');
      assertCommit(head, 'The head commit');
      const { repoRoot } = await repoOf(projectRoot);
      return serial(repoKey(repoRoot), async () => {
        for (const commit of [base, head]) {
          const known = await test(
            ['rev-parse', '--verify', '--quiet', `${commit}^{commit}`],
            repoRoot,
          );
          if (!known) return null;
        }
        return diffRange(
          at(repoRoot),
          `${base}...${head}`,
          options.maxDiffBytes ?? DEFAULT_MAX_DIFF_BYTES,
        );
      });
    },

    async reviewTicketBranch(ref, options = {}) {
      assertBranchName(ref.branch, reservedOf(ref));
      const { repoRoot } = await repoOf(ref.projectRoot);
      return serial(repoKey(repoRoot), async () => {
        await guardTicketBranch(repoRoot, ref, { checkedOut: false });
        const tip = await refTip(repoRoot, ref.branch);
        if (tip === null) {
          throw new WorkspaceError('ticket-branch-missing', `${ref.branch} no longer exists`);
        }
        const baseHead = await refTip(repoRoot, ref.baseBranch);
        if (baseHead === null) {
          throw new WorkspaceError('base-branch-changed', `${ref.baseBranch} no longer exists`);
        }
        const changes = await diffRange(
          at(repoRoot),
          `${baseHead}...${tip}`,
          options.maxDiffBytes ?? DEFAULT_MAX_DIFF_BYTES,
        );
        const baseMoved = !(await test(['merge-base', '--is-ancestor', baseHead, tip], repoRoot));
        return { ...changes, tip, baseHead, baseMoved };
      });
    },

    async mergeTicketBranch(ref, expectedTip) {
      assertBranchName(ref.branch, reservedOf(ref));
      assertCommit(expectedTip, 'The ticket branch tip');
      if (ref.baseBranch.startsWith('-')) {
        throw new WorkspaceError('base-branch-changed', 'Not a branch name');
      }
      const { repoRoot } = await repoOf(ref.projectRoot);
      return serial(repoKey(repoRoot), async () => {
        await guardTicketBranch(repoRoot, ref, { checkedOut: true });
        const target = ref.baseBranch;
        // ADR-0025: the owner's tree is touched only when it is on the target (as before).
        const onTarget = (await currentBranch(repoRoot)) === target;
        if (!onTarget && (await isCheckedOut(repoRoot, target))) {
          throw new WorkspaceError(
            'target-checked-out',
            `${target} is checked out in another worktree; merge it there or switch that worktree away`,
          );
        }
        if (onTarget) {
          const dirty = await out(
            ['status', '--porcelain=v1', '-z', '--untracked-files=no'],
            repoRoot,
          );
          if (dirty !== '') {
            throw new WorkspaceError(
              'base-dirty',
              'The project has uncommitted changes; commit or stash them, then merge again',
            );
          }
        }
        await requireTip(repoRoot, ref.branch, expectedTip);
        const baseHead = await refTip(repoRoot, target);
        if (baseHead === null) {
          throw new WorkspaceError('base-branch-changed', `${target} no longer exists`);
        }
        if (!(await test(['merge-base', '--is-ancestor', baseHead, expectedTip], repoRoot))) {
          throw new WorkspaceError(
            'base-moved',
            `${target} has new commits since the ticket branch was made; update it from ${target} first`,
          );
        }
        if (onTarget) {
          // Fast-forward only: git itself refuses to overwrite anything in the owner's tree.
          try {
            await run(['merge', '--quiet', '--ff-only', expectedTip], repoRoot);
          } catch (error) {
            throw new WorkspaceError('merge-failed', `Git refused the merge (${errorName(error)})`);
          }
        } else {
          // Checked out nowhere: move the ref from the head just read, never anything else.
          try {
            await run(
              [
                'update-ref',
                '-m',
                'acp: merge ticket branch',
                `refs/heads/${target}`,
                expectedTip,
                baseHead,
              ],
              repoRoot,
            );
          } catch {
            throw new WorkspaceError('base-moved', `${target} changed while it was being merged`);
          }
        }
        let branchDeleted = true;
        try {
          // Fully merged now (the target is at its tip). `-d` compares with the checked-out
          // branch, so a target that is not checked out needs `-D`, after the tip is re-checked.
          await requireTip(repoRoot, ref.branch, expectedTip);
          await run(['branch', onTarget ? '-d' : '-D', ref.branch], repoRoot);
        } catch (error) {
          branchDeleted = false;
          logger.log('warn', 'workspace.ticket_branch_delete_failed', errorFields(error));
        }
        return {
          commit: expectedTip,
          previousBaseCommit: baseHead,
          branchDeleted,
          movedCheckout: onTarget,
        };
      });
    },

    async updateTicketFromBase(ref, expectedTip) {
      assertBranchName(ref.branch, reservedOf(ref));
      assertCommit(expectedTip, 'The ticket branch tip');
      const { repoRoot, subdir } = await repoOf(ref.projectRoot);
      return serial(repoKey(repoRoot), async () => {
        await guardTicketBranch(repoRoot, ref, { checkedOut: true });
        await requireTip(repoRoot, ref.branch, expectedTip);
        const baseHead = await refTip(repoRoot, ref.baseBranch);
        if (baseHead === null) {
          throw new WorkspaceError('base-branch-changed', `${ref.baseBranch} no longer exists`);
        }
        if (await test(['merge-base', '--is-ancestor', baseHead, expectedTip], repoRoot)) {
          return { headCommit: expectedTip, baseHead };
        }
        // In a temporary detached checkout of the tip, never the owner's tree.
        const checkout = await addCheckout(repoRoot, subdir, ref.runId, expectedTip);
        let headCommit: string;
        try {
          await mergeOrAbort(
            at(checkout.path),
            baseHead,
            `Merge ${ref.baseBranch} into ${ref.branch}`,
          );
          headCommit = (
            await out(['rev-parse', '--verify', 'HEAD^{commit}'], checkout.path)
          ).trim();
        } finally {
          await dropCheckout(checkout).catch((error: unknown) => {
            logger.log('warn', 'workspace.checkout_remove_failed', errorFields(error));
          });
        }
        await advanceIn(repoRoot, ref.branch, expectedTip, headCommit);
        return { headCommit, baseHead };
      });
    },

    async discardTicketBranch(ref) {
      assertBranchName(ref.branch, reservedOf(ref));
      const { repoRoot } = await repoOf(ref.projectRoot);
      await serial(repoKey(repoRoot), async () => {
        if ((await refTip(repoRoot, ref.branch)) === null) return;
        await guardTicketBranch(repoRoot, ref, { checkedOut: true });
        if (await isCheckedOut(repoRoot, ref.branch)) {
          throw new WorkspaceError(
            'ticket-branch-checked-out',
            `${ref.branch} is checked out; switch away from it to discard it`,
          );
        }
        await run(['branch', '-D', ref.branch], repoRoot);
      });
    },

    async checkoutCommit(projectRoot, runId, commit, options = {}) {
      assertCommit(commit, 'The commit');
      const { repoRoot, subdir } = await repoOf(projectRoot);
      const vmRoot =
        options.projectId === undefined ? undefined : await vm.rootOf(options.projectId);
      return serial(repoKey(repoRoot), () => addCheckout(repoRoot, subdir, runId, commit, vmRoot));
    },

    async removeCheckout(checkout) {
      const remove = () => dropCheckout(checkout);
      await ((await exists(checkout.repoRoot))
        ? serial(repoKey(checkout.repoRoot), remove)
        : remove());
    },

    async cleanupCheckouts(runExists) {
      let removed = 0;
      for (const root of await folderRoots(CHECKOUTS_DIR, await checkoutsRoot())) {
        for (const runEntry of await readdir(root, { withFileTypes: true })) {
          if (!runEntry.isDirectory() || !isSafeId(runEntry.name)) continue;
          const runDir = join(root, runEntry.name);
          removed += await sweepCheckouts(runDir, runExists?.(runEntry.name) === false);
          await removeIfEmpty(runDir);
        }
      }
      return removed;
    },

    async readCheckout(input) {
      assertSafeId(input.runId, 'runId');
      // The assistant's folder has a fixed name; a run can never take it.
      if (input.runId === ASSISTANT_CHECKOUT) {
        throw new WorkspaceError('invalid-id', 'runId is reserved');
      }
      return refreshRead(input, input.runId);
    },

    assistantCheckout: (input) => refreshRead(input, ASSISTANT_CHECKOUT),

    async dropReadCheckout(input) {
      assertSafeId(input.runId, 'runId');
      const vmRoot = await vm.rootOf(input.projectId, { missing: 'undefined' });
      if (vmRoot === undefined) return;
      // ADR-0043 §6: a path only; the removal itself runs in the VM (or with it held stopped).
      const path = join(await vm.kindDir(vmRoot, 'read'), input.runId);
      // The repository may be gone with its project: then only the folder is removed.
      const repo = await repoOf(input.projectRoot).then(
        (r) => r.repoRoot,
        () => null,
      );
      await (repo === null
        ? clearReadPath(null, path)
        : serial(repoKey(repo), () => clearReadPath(repo, path)));
    },

    async cleanupReadCheckouts(runExists) {
      let removed = 0;
      let folders: string[] = [];
      try {
        folders = await vm.projectFolders();
      } catch (error) {
        logger.log('warn', 'workspace.vm_folders_unreadable', errorFields(error));
      }
      for (const folder of folders) {
        let dir: string | null;
        try {
          dir = await vm.existingKindDir(folder, 'read');
        } catch (error) {
          logger.log('warn', 'workspace.vm_folder_unreadable', errorFields(error));
          continue;
        }
        if (dir === null) continue;
        for (const entry of await readdir(dir, { withFileTypes: true })) {
          if (!entry.isDirectory() || !isSafeId(entry.name)) continue;
          const assistant = entry.name === ASSISTANT_CHECKOUT;
          // A run that still exists keeps its checkout; it is refreshed before its next use.
          if (!assistant && runExists?.(entry.name) === true) continue;
          const path = join(dir, entry.name);
          try {
            const gone = !assistant && runExists !== undefined;
            await removeWorktree(gone ? null : await worktreeCommonDir(path), path);
            removed++;
          } catch (error) {
            logger.log('warn', 'workspace.read_checkout_cleanup_failed', errorFields(error));
          }
        }
      }
      return removed;
    },

    async vmRunFolder(projectId, runId, segments = []) {
      assertSafeId(runId, 'runId');
      const vmRoot = await vm.rootOf(projectId);
      if (vmRoot === undefined) return undefined;
      let path = await vm.childDir(await vm.kindDir(vmRoot, 'runs'), runId);
      for (const segment of segments) path = await vm.childDir(path, segment);
      return { path, ...placer };
    },

    async vmPlacer(projectId) {
      return (await vm.rootOf(projectId)) === undefined ? undefined : placer;
    },

    async removeVmRunFolder(projectId, runId) {
      assertSafeId(runId, 'runId');
      const vmRoot = await vm.rootOf(projectId, { missing: 'undefined' });
      if (vmRoot === undefined) return;
      // ADR-0043 §6: removed in the VM (a link there is removed itself), or with it held stopped.
      await trashVm(join(await vm.kindDir(vmRoot, 'runs'), runId));
    },

    async cleanupVmRunFolders() {
      let removed = 0;
      let folders: string[] = [];
      try {
        folders = await vm.projectFolders();
      } catch (error) {
        logger.log('warn', 'workspace.vm_folders_unreadable', errorFields(error));
      }
      for (const folder of folders) {
        try {
          const dir = await vm.existingKindDir(folder, 'runs');
          if (dir === null) continue;
          for (const entry of await readdir(dir, { withFileTypes: true })) {
            // A link or file in the folder is not ours to judge; a safe-id folder is a run's.
            if (!entry.isDirectory() || !isSafeId(entry.name)) continue;
            await trashVm(join(dir, entry.name));
            removed++;
          }
        } catch (error) {
          logger.log('warn', 'workspace.vm_run_folder_cleanup_failed', errorFields(error));
        }
      }
      return removed;
    },

    async branchTip(projectRoot, branch) {
      // Any branch, the long-lived target included: this only reads its tip.
      if (!GitBranchNameSchema.safeParse(branch).success) {
        throw new WorkspaceError('invalid-ticket-branch', 'Not a branch name');
      }
      const { repoRoot } = await repoOf(projectRoot);
      return refTip(repoRoot, branch);
    },

    async prepareCandidate(ref, input) {
      assertBranchName(ref.branch, reservedOf(ref));
      assertCommit(input.ticketTip, 'The ticket branch tip');
      assertCommit(input.targetTip, 'The target tip');
      assertSafeId(input.operationId, 'operationId');
      const { repoRoot, subdir } = await repoOf(ref.projectRoot);
      return serial(repoKey(repoRoot), async () => {
        await guardTicketBranch(repoRoot, ref, { checkedOut: true });
        await requireTip(repoRoot, ref.branch, input.ticketTip);
        const mergeBase = (
          await out(['merge-base', input.ticketTip, input.targetTip], repoRoot)
        ).trim();
        if (
          await test(['merge-base', '--is-ancestor', input.targetTip, input.ticketTip], repoRoot)
        ) {
          return { kind: 'up-to-date', mergeBase };
        }
        const checkout = await addCheckout(repoRoot, subdir, ref.runId, input.ticketTip);
        try {
          try {
            await run(
              [
                ...COMMIT_CONFIG,
                'merge',
                '--quiet',
                '--no-edit',
                '--no-ff',
                '-m',
                `Merge ${ref.baseBranch} into ${ref.branch}`,
                input.targetTip,
              ],
              checkout.path,
            );
          } catch {
            const files = await conflictNames(at(checkout.path));
            await probe(['merge', '--abort'], checkout.path);
            if (files.length === 0) {
              throw new WorkspaceError('git-failed', 'Git could not merge the target');
            }
            return { kind: 'conflict', files, mergeBase };
          }
          const candidate = (
            await out(['rev-parse', '--verify', 'HEAD^{commit}'], checkout.path)
          ).trim();
          await pinIn(repoRoot, input.operationId, candidate);
          return { kind: 'clean', candidate, mergeBase };
        } finally {
          await dropCheckout(checkout).catch((error: unknown) => {
            logger.log('warn', 'workspace.checkout_remove_failed', errorFields(error));
          });
        }
      });
    },

    async pinCandidate(projectRoot, operationId, commit) {
      assertSafeId(operationId, 'operationId');
      assertCommit(commit, 'The candidate');
      const { repoRoot } = await repoOf(projectRoot);
      await serial(repoKey(repoRoot), () => pinIn(repoRoot, operationId, commit));
    },

    async dropCandidate(projectRoot, operationId) {
      assertSafeId(operationId, 'operationId');
      const { repoRoot } = await repoOf(projectRoot);
      await serial(repoKey(repoRoot), async () => {
        await probe(['update-ref', '-d', candidateRef(operationId)], repoRoot);
      });
    },

    async combinedPaths(projectRoot, input) {
      assertCommit(input.mergeBase, 'The merge base');
      assertCommit(input.targetCommit, 'The target commit');
      assertCommit(input.candidateCommit, 'The candidate');
      const { repoRoot } = await repoOf(projectRoot);
      const names = async (from: string, to: string) =>
        (await out([...DIFF_BASE, '-z', '--name-only', from, to, '--'], repoRoot))
          .split('\0')
          .filter((n) => n !== '');
      const ticket = await names(input.targetCommit, input.candidateCommit);
      const target = await names(input.mergeBase, input.targetCommit);
      return [...new Set([...ticket, ...target])];
    },

    async checkResolution(projectRoot, input) {
      assertCommit(input.commit, 'The resolved commit');
      assertCommit(input.targetCommit, 'The target commit');
      const { repoRoot } = await repoOf(projectRoot);
      const containsTarget = await test(
        ['merge-base', '--is-ancestor', input.targetCommit, input.commit],
        repoRoot,
      );
      const files = input.files.filter((f) => f !== '' && !f.startsWith('-'));
      if (files.length === 0) return { containsTarget, markerFiles: [] };
      // `git grep` exits 1 when nothing matches. Lines that are exactly a marker, as git writes
      // them (`<<<<<<< ours`, `=======`, `>>>>>>> theirs`); never the file content itself.
      const found = await probe(
        [
          'grep',
          '-l',
          '-E',
          '-e',
          '^(<<<<<<<|>>>>>>>)( .*)?$',
          '-e',
          '^=======$',
          input.commit,
          '--',
          ...files,
        ],
        repoRoot,
      );
      const markerFiles = (found ?? '')
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l !== '')
        .map((l) => (l.startsWith(`${input.commit}:`) ? l.slice(input.commit.length + 1) : l));
      return { containsTarget, markerFiles };
    },
  };

  function candidateRef(operationId: string): string {
    return `refs/acp/resolutions/${operationId}`;
  }

  /** Pins a candidate so it survives its temporary checkout; the caller holds the repo's lock. */
  async function pinIn(repoRoot: string, operationId: string, commit: string): Promise<void> {
    await run(
      ['update-ref', '-m', 'acp: resolution candidate', candidateRef(operationId), commit],
      repoRoot,
    );
  }

  /** The compare-and-swap move of a ticket branch; the caller holds the repository's lock. */
  async function advanceIn(
    repoRoot: string,
    branch: string,
    expected: string,
    next: string,
  ): Promise<void> {
    await requireTip(repoRoot, branch, expected);
    if (!(await test(['merge-base', '--is-ancestor', expected, next], repoRoot))) {
      throw new WorkspaceError(
        'not-fast-forward',
        'The change does not contain the ticket branch tip, so it was not moved',
      );
    }
    if (await isCheckedOut(repoRoot, branch)) {
      throw new WorkspaceError(
        'ticket-branch-checked-out',
        `${branch} is checked out in a worktree; the control plane does not move it`,
      );
    }
    try {
      await run(
        ['update-ref', '-m', 'acp: advance ticket branch', `refs/heads/${branch}`, next, expected],
        repoRoot,
      );
    } catch {
      // Someone moved it between the check and the swap: the swap itself refused.
      throw new WorkspaceError('ticket-branch-moved', `${branch} changed while it was being moved`);
    }
  }

  /**
   * The folders to sweep at start: the legacy one and the `kind` folder of every project's VM
   * folder that has one (ADR-0043). Never made here, never followed through a link.
   */
  async function folderRoots(
    kind: 'worktrees' | 'ticket-checkouts',
    legacy: string,
  ): Promise<string[]> {
    const roots = [legacy];
    let folders: string[];
    try {
      folders = await vm.projectFolders();
    } catch (error) {
      logger.log('warn', 'workspace.vm_folders_unreadable', errorFields(error));
      return roots;
    }
    for (const folder of folders) {
      try {
        const dir = await vm.existingKindDir(folder, kind);
        if (dir !== null) roots.push(dir);
      } catch (error) {
        logger.log('warn', 'workspace.vm_folder_unreadable', errorFields(error));
      }
    }
    return roots;
  }

  /**
   * ADR-0043: makes `<vm folder>/read/<name>` a detached worktree at `commit`. An existing one is
   * removed first and added again: git then only runs in the owner's repository, never inside a
   * folder the project's agents can write, and edits they made in it are gone.
   */
  async function refreshRead(input: ReadCheckoutInput, name: string): Promise<ReadCheckout> {
    assertCommit(input.commit, 'The commit');
    const vmRoot = await vm.rootOf(input.projectId);
    if (vmRoot === undefined) {
      throw new WorkspaceError('invalid-workspace', 'The project has no VM, so no read checkout');
    }
    const { repoRoot, subdir } = await repoOf(input.projectRoot);
    return serial(repoKey(repoRoot), async () => {
      const readDir = await vm.kindDir(vmRoot, 'read');
      const path = join(readDir, name);
      await clearReadPath(repoRoot, path);
      try {
        // Same path every time (a follow-up turn resumes its session by its folder), but git
        // only ever writes in a host-only stage folder; the result is moved there and checked.
        await addInVm(repoRoot, readDir, name, (staged) => [
          '--quiet',
          '--detach',
          staged,
          input.commit,
        ]);
      } catch (error) {
        await clearReadPath(repoRoot, path);
        // ADR-0043: a refused placement says why itself.
        if (error instanceof WorkspaceError) throw error;
        throw new WorkspaceError(
          'git-failed',
          `Could not prepare a read checkout (${errorName(error)})`,
        );
      }
      return {
        projectId: input.projectId,
        name,
        repoRoot,
        path,
        cwd: subdir === '' ? path : join(path, subdir),
        commit: input.commit,
      };
    });
  }

  /** Removes a read checkout and its registration, whatever state it is in (a link included). */
  async function clearReadPath(repoRoot: string | null, path: string): Promise<void> {
    if (inConfined(path)) {
      // ADR-0043: through the trash, then the registration is pruned (see `removeWorktree`).
      await removeWorktree(repoRoot, path);
      return;
    }
    if (
      repoRoot !== null &&
      (await lstat(path).then(
        () => true,
        () => false,
      ))
    ) {
      try {
        await run(['worktree', 'remove', '--force', '--force', path], repoRoot);
      } catch (error) {
        logger.log('warn', 'workspace.worktree_remove_failed', errorFields(error));
      }
    }
    // Never follows a link: a planted one is removed itself.
    await rm(path, { recursive: true, force: true });
    if (repoRoot !== null) await probe(['worktree', 'prune'], repoRoot);
  }

  /**
   * Removes every folder in a run's checkout folder, links excluded. When the run is gone
   * (`runGone`, ADR-0036) with the file system only; else with git, asked only from the top of a
   * worktree (see `removeOrphan`). Returns how many were removed.
   */
  async function sweepCheckouts(runDir: string, runGone: boolean): Promise<number> {
    let removed = 0;
    for (const entry of await readdir(runDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const path = join(runDir, entry.name);
      try {
        await removeWorktree(runGone ? null : await worktreeCommonDir(path), path);
        removed++;
      } catch (error) {
        logger.log('warn', 'workspace.checkout_cleanup_failed', errorFields(error));
      }
    }
    return removed;
  }

  /** One `<root>/<run>/<agent>` folder tree of worktrees: keeps what is active, removes the rest. */
  async function sweepWorktrees(
    root: string,
    keepSet: ReadonlySet<string>,
    runExists: ((runId: string) => boolean) | undefined,
    result: CleanupResult,
  ): Promise<void> {
    for (const runEntry of await readdir(root, { withFileTypes: true })) {
      // Anything this manager would not have created is left alone (links included).
      if (!runEntry.isDirectory() || !isSafeId(runEntry.name)) continue;
      const runId = runEntry.name;
      const runDir = join(root, runId);
      for (const agentEntry of await readdir(runDir, { withFileTypes: true })) {
        if (!agentEntry.isDirectory() || !isSafeId(agentEntry.name)) continue;
        const agentId = agentEntry.name;
        if (keepSet.has(`${runId}/${agentId}`)) {
          result.kept++;
          continue;
        }
        try {
          if (runExists !== undefined && !runExists(runId)) {
            await removeWorktree(null, join(runDir, agentId));
          } else {
            await removeOrphan(join(runDir, agentId), branchFor(runId, agentId));
          }
          result.removed.push({ runId, agentId });
        } catch (error) {
          result.failed++;
          logger.log('warn', 'workspace.orphan_cleanup_failed', errorFields(error));
        }
      }
      await removeIfEmpty(runDir);
    }
  }

  async function createIn(
    repoRoot: string,
    subdir: string,
    runId: string,
    agentId: string,
    from: CreateOptions['from'],
    vmRoot: string | undefined,
    projectId: string | undefined,
    mergeTarget?: string,
  ): Promise<Workspace> {
    let baseBranch: string | null;
    let baseCommit: string | null;
    if (from === undefined) {
      baseBranch = await probe(['symbolic-ref', '--quiet', '--short', 'HEAD'], repoRoot);
      if (baseBranch === null || baseBranch === '') {
        throw new WorkspaceError('detached-head', 'The project has no branch checked out');
      }
      baseCommit = await probe(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], repoRoot);
      if (baseCommit === null || baseCommit === '') {
        throw new WorkspaceError('no-commits', 'The project has no commits yet');
      }
    } else {
      // ADR-0021: a helper of a review-loop run starts from the ticket branch tip.
      assertBranchName(from.branch);
      assertCommit(from.commit, 'The start commit');
      if ((await refTip(repoRoot, from.branch)) === null) {
        throw new WorkspaceError('ticket-branch-missing', `${from.branch} no longer exists`);
      }
      const known = await probe(
        ['rev-parse', '--verify', '--quiet', `${from.commit}^{commit}`],
        repoRoot,
      );
      if (known !== from.commit) {
        throw new WorkspaceError('invalid-ticket-branch', 'The start commit is not in the project');
      }
      baseBranch = from.branch;
      baseCommit = from.commit;
    }

    // A VM folder is writable by the project's agents: its folders are made with `lstat` checks.
    const root =
      vmRoot === undefined ? await worktreesRoot() : await vm.kindDir(vmRoot, 'worktrees');
    const runDir = join(root, runId);
    const path = join(runDir, agentId);
    const branch = branchFor(runId, agentId);
    // ADR-0043 §6: a VM folder is not looked at from the host; placing there refuses a taken path.
    if (vmRoot === undefined && (await exists(path))) {
      throw new WorkspaceError('workspace-exists', 'A workspace for this agent already exists');
    }
    if (
      (await probe(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], repoRoot)) !== null
    ) {
      throw new WorkspaceError('workspace-exists', `Branch ${branch} already exists`);
    }
    if (vmRoot === undefined) await mkdir(runDir, { recursive: true });
    else await vm.childDir(root, runId);
    try {
      if (vmRoot === undefined) {
        await run(['worktree', 'add', '--quiet', '-b', branch, path, baseCommit], repoRoot);
      } else {
        const start = baseCommit;
        await addInVm(
          repoRoot,
          runDir,
          agentId,
          (staged) => ['--quiet', '-b', branch, staged, start],
          mergeTarget === undefined ? undefined : (staged) => mergeForResolver(staged, mergeTarget),
        );
      }
    } catch (error) {
      if (vmRoot !== undefined) await deleteBranch(repoRoot, branch).catch(() => undefined);
      await removeIfEmpty(runDir);
      // ADR-0043: a refused placement says why itself.
      if (error instanceof WorkspaceError) throw error;
      throw new WorkspaceError('git-failed', `Could not create the worktree (${errorName(error)})`);
    }
    return {
      runId,
      agentId,
      repoRoot,
      path,
      cwd: subdir === '' ? path : join(path, subdir),
      branch,
      baseBranch,
      baseCommit,
      ...(vmRoot !== undefined && projectId !== undefined && { projectId }),
    };
  }

  async function changesOf(
    w: Workspace,
    maxDiffBytes: number | undefined,
  ): Promise<WorkspaceChanges> {
    await requireWorktree(w);
    await stageAll(w);
    const g = await treeGit(w);
    const base = ['diff', '--cached', '-M', '--no-color', '--no-ext-diff', '--no-textconv'];
    const nameStatus = await g.out([...base, '-z', '--name-status', w.baseCommit, '--']);
    const numstat = await g.out([...base, '-z', '--numstat', w.baseCommit, '--']);
    const diff = await g.run([...base, w.baseCommit, '--'], maxDiffBytes ?? DEFAULT_MAX_DIFF_BYTES);
    return {
      files: changedFiles(nameStatus, numstat),
      diff: diff.stdout,
      diffTruncated: diff.truncated,
    };
  }

  async function mergeIn(
    w: Workspace,
    options: MergeOptions,
    copy: string | null,
  ): Promise<MergeResult> {
    await requireWorktree(w);

    // 1. The owner's tree: clean (tracked files) and still on the base branch.
    const dirty = await out(['status', '--porcelain=v1', '-z', '--untracked-files=no'], w.repoRoot);
    if (dirty !== '') {
      throw new WorkspaceError(
        'base-dirty',
        'The project has uncommitted changes; commit or stash them, then merge again',
      );
    }
    const current = await probe(['symbolic-ref', '--quiet', '--short', 'HEAD'], w.repoRoot);
    if (current !== w.baseBranch) {
      throw new WorkspaceError(
        'base-branch-changed',
        `The project is no longer on ${w.baseBranch}; switch back to it to merge`,
      );
    }

    // 2. The agent's pending edits become one commit on its branch.
    await stageAll(w);
    const g = await treeGit(w);
    if (!(await g.test(['diff', '--cached', '--quiet', 'HEAD', '--']))) {
      await g.run([
        ...COMMIT_CONFIG,
        'commit',
        '--quiet',
        '--no-verify',
        '-m',
        commitMessage(w, options.role),
      ]);
    }
    let tip = (await g.out(['rev-parse', '--verify', 'HEAD^{commit}'])).trim();
    await refuseCommittedCopies(w, tip);
    if (await g.test(['diff', '--quiet', w.baseCommit, tip, '--'])) {
      return { outcome: 'no-changes' };
    }

    // 3. The base must not have moved past the agent's branch (unless integration is asked for).
    const baseHead = (
      await out(['rev-parse', '--verify', `refs/heads/${w.baseBranch}^{commit}`], w.repoRoot)
    ).trim();
    let integratedMovedBase = false;
    if (!(await test(['merge-base', '--is-ancestor', baseHead, tip], w.repoRoot))) {
      if (options.integrateMovedBase !== true) {
        throw new WorkspaceError(
          'base-moved',
          `${w.baseBranch} has new commits since this agent started; review again before merging`,
        );
      }
      tip = await mergeInCopy(w, g, copy, async () => {
        try {
          await g.run([
            ...COMMIT_CONFIG,
            'merge',
            '--quiet',
            '--no-edit',
            '--no-ff',
            '-m',
            `Merge ${w.baseBranch} into ${w.branch}`,
            baseHead,
          ]);
        } catch {
          await g.probe(['merge', '--abort']);
          throw new WorkspaceError(
            'merge-conflict',
            `The agent's changes conflict with new commits on ${w.baseBranch}`,
          );
        }
      });
      integratedMovedBase = true;
    }

    // 4. Fast-forward only: git itself refuses to overwrite anything in the owner's tree.
    try {
      await run(['merge', '--quiet', '--ff-only', tip], w.repoRoot);
    } catch (error) {
      throw new WorkspaceError('merge-failed', `Git refused the merge (${errorName(error)})`);
    }
    return { outcome: 'merged', commit: tip, previousBaseCommit: baseHead, integratedMovedBase };
  }

  /**
   * The git directory a worktree belongs to, or null when `path` is not the top of one. Only treat
   * the directory as a worktree if git says it is the top of one. Otherwise git would search parent
   * directories and could answer for an unrelated repository.
   */
  async function worktreeCommonDir(path: string): Promise<string | null> {
    // ADR-0043: a VM folder's `.git` can be forged, so git is never asked there. The owner's
    // repository answers instead, and only for a folder it has registered as a worktree;
    // otherwise the folder goes with the file system only.
    if (inConfined(path)) return trustedRepoOf(path);
    const top = await probe(['rev-parse', '--show-toplevel'], path);
    const isWorktree = top !== null && top !== '' && (await realpath(top)) === path;
    return isWorktree
      ? await probe(['rev-parse', '--path-format=absolute', '--git-common-dir'], path)
      : null;
  }

  /** ADR-0043: the owner's repository when it has `path` (in a VM folder) as a worktree; else null. */
  async function trustedRepoOf(path: string): Promise<string | null> {
    try {
      const place = await vm.locate(path);
      const owner = place === undefined ? undefined : deps.ownerRootOf?.(place.projectId);
      if (owner === undefined) return null;
      const { repoRoot } = await repoOf(owner);
      await adminDirOf(repoRoot, path);
      return repoRoot;
    } catch (error) {
      logger.log('warn', 'workspace.vm_cleanup_repo_unknown', errorFields(error));
      return null;
    }
  }

  async function removeOrphan(path: string, branch: string): Promise<void> {
    const common = await worktreeCommonDir(path);
    await removeWorktree(common, path);
    if (common !== null) await deleteBranch(common, branch);
  }
}

function commitMessage(w: Workspace, role: string | undefined): string {
  // Control characters (newlines included) would forge extra message lines; replace them.
  const clean = Array.from(role ?? '', (ch) => {
    const code = ch.charCodeAt(0);
    return code < 0x20 || code === 0x7f ? ' ' : ch;
  })
    .join('')
    .trim()
    .slice(0, 60);
  const who = clean ? `"${clean}"` : 'agent';
  return `Changes by ${who} (run ${w.runId}, agent ${w.agentId})`;
}

function errorName(error: unknown): string {
  return error instanceof GitCommandError ? error.message : errorFields(error).errorName;
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}
