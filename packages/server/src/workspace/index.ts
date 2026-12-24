export {
  COMMIT_CONFIG,
  DEFAULT_MAX_DIFF_BYTES,
  SAFE_GIT_CONFIG,
  VM_TREE_GIT_CONFIG,
  WorkspaceSchema,
  VM_TREE_BEHIND,
  createWorkspaceManager,
  vmConfinedRoots,
} from './manager.js';
export type {
  CleanupResult,
  CommitCheckout,
  CreateOptions,
  CreatedTicketBranch,
  IntegrateResult,
  LineCounts,
  ReadCheckout,
  ReadCheckoutInput,
  SealResult,
  TicketBranchRef,
  TicketBranchReview,
  TicketMergeResult,
  VmPlacer,
  MergeOptions,
  MergeResult,
  Workspace,
  WorkspaceChanges,
  WorkspaceManager,
  WorkspaceManagerDeps,
} from './manager.js';
export { VM_TREE_GIT_ENV, confinedGitRefusal, createGitRunner, isInsideRoot } from './git.js';
export type { ExecFileFn, ExecFileOptions, GitResult, GitRunOptions, GitRunner } from './git.js';
export { GitCommandError, WorkspaceError } from './errors.js';
export type { WorkspaceErrorCode } from './errors.js';
export type { ChangedFile } from './diff.js';
export { isSafeId } from './ids.js';
export {
  ALWAYS_PROTECTED,
  legacyTicketBranchPlan,
  strategyProtectedNames,
  ticketBranchPlan,
} from './ticket-branch-plan.js';
export type { TicketBranchPlan } from './ticket-branch-plan.js';
export { VM_SNAPSHOTS_DIR, VM_STAGING_DIR, VM_TRASH_DIR, createVmLayout } from './vm-layout.js';
export { VM_SNAPSHOT_LIMITS, assertNoLinkAbove, extractTar, packTree } from './vm-tar.js';
export { addVmWorktree, registeredAdminDir } from './vm-worktree.js';
export type {
  SnapshotExcludes,
  TrashOutcome,
  VmArgv,
  VmExec,
  VmFolderKind,
  VmFolderReach,
  VmLayout,
  VmLayoutDeps,
} from './vm-layout.js';
