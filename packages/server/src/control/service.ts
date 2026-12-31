import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, relative } from 'node:path';
import {
  ADDED_BLOCK_REASON,
  APPROVAL_TIMEOUT_MS,
  HARD_MAX_DEPTH,
  PLAYBOOK_HOLD_MS,
  type LeadAutonomy,
  type RunDecision,
  type AgentVmSpec,
  type RunPlaybook,
  isEmptyStartingPoints,
  isPathInside,
  renderStartingPoints,
  type StartingPoints,
  LeadToolInputs,
  type AgentEffort,
  type RunAgentKind,
  type Attachment,
  type FullAutoSpec,
  type ManagedAgentEvent,
  type ManagedAgentSpec,
  type ManagedAgentHandle,
  type ManagedExecutionAdapter,
  type ManagedFailureCode,
  type ManagedProviderId,
  type NormalizedEvent,
  type PermissionDecision,
  type PermissionRequest,
  type CompileContext,
  type HarnessManifest,
  type ProjectApprovals,
  type ProjectWorkflow,
  type RegisteredRoot,
  type RunBudget,
  type RunStatus,
  type AnyWorkflowGraph,
  type TicketPlan,
  type ProjectLeadResumeAction,
} from '@acp/core';
import { failureRoutedComment } from './failure-routing.js';
import {
  ApprovalDecisionRequestSchema,
  ChatRequestSchema,
  ReviewActionRequestSchema,
  StartRunRequestSchema,
  StartWithPlaybookRequestSchema,
  type RunDecisionsResponse,
  type AgentRunDto,
  type ApprovalDto,
  type ChatMessageDto,
  type ConflictResolutionDto,
  type ConflictResolutionViewDto,
  type ManagedProviderAvailabilityDto,
  type ResumeQueuedDto,
  type ReviewDto,
  type RunDetailDto,
  type RunSummaryDto,
  type RunWorkflowDto,
  type RunWorkflowGraphDto,
  type StreamNoticeDto,
  type TicketBranchDto,
  type TicketBranchReviewDto,
} from '@acp/core/api';
import {
  MAX_PAGE_SIZE,
  withTransaction,
  type AcpDatabase,
  type AgentRunsIn,
  type ProjectLeadRepositories,
  type Repositories,
  type WorkspaceRow,
} from '@acp/db';
import {
  AGENT_NOTE_LINE,
  agentDepth,
  agentEvent,
  agentSetupFailed,
  agentLaunchMode,
  allowlistTarget,
  cancelRun,
  checkReviewAction,
  chooseRunPlaybook,
  recordTicketType,
  closeHold,
  completeCancellation,
  continueStages,
  createRun,
  decideApproval,
  decidePlan,
  decidePlanOption,
  deriveRunWorkflow,
  deriveRunWorkflowGraph,
  effectiveMode,
  expireApprovals,
  followUpChat,
  followUpEvent,
  followUpView,
  isActiveAgentStatus,
  isApprovalOverdue,
  isHoldOverdue,
  isRunOverdue,
  isTerminalRunStatus,
  leadHasEnded,
  leadToolCall,
  ownerChat,
  pluginSkillName,
  programOf,
  resolveAgentModel,
  reviewRouteOf,
  recordReview,
  recoverAfterRestart,
  requestPermission,
  runGraphV3Of,
  runLimits,
  serveLeadByProjectLead,
  stopAgent,
  stopFollowUp,
  timeOutRun,
  viewChangeReply,
  workflowWords,
  YOUR_WORKFLOW_HEADING,
  type AllowlistTarget,
  type AllowlistVerdict,
  type EngineContext,
  type EngineEffect,
  type EngineResult,
  type CreateRunInput,
  type PlanOption,
  type FollowUpFacts,
  type PlanDecision,
  type Refusal,
  type RunLimits,
  type RunState,
} from '@acp/orchestrator';
import type { WorktreeSetup, WorktreeSetupInput } from '../board/checks.js';
import type { HoldPlanner } from '../workflow/hold-planner.js';
import { autonomyBrief } from '../lead/autonomy-brief.js';
import type { CodeHostService } from '../code-host/index.js';
import { HttpError, notFound } from '../errors.js';
import { errorFields, type Logger } from '../logger.js';
import {
  WorkspaceError,
  createGitBroker,
  type GitRunner,
  type LineCounts,
  type VmFolderReach,
  type Workspace,
  type WorkspaceManager,
} from '../workspace/index.js';
import { createGitTools, createViewLookups } from './git-tools.js';
import { STOP_UNCONFIRMED_REASON, VM_CHANGED_REASON, type VmAgentRuntime } from '../vm/types.js';
import {
  createSkillsPlugins,
  type SkillsPluginTarget,
  type SkillsPlugins,
} from '../workflow/skills-plugin.js';
import {
  createAgentProfiles,
  type AgentProfile,
  type AgentProfiles,
} from '../workflow/agent-profile.js';
import { allowlistVerdict, type AllowlistContext } from './allowlist.js';
import {
  isSlotRefusal,
  runHoldsSlot,
  StartRefusal,
  type ResumeTarget,
  type SlotReservation,
} from '../lead/start-queue.js';
import {
  DENY_READ_UNAVAILABLE_LINE,
  MANAGED_PROVIDER_NAMES,
  capabilityRefusal,
  dropsSkills,
  skillsIgnoredLine,
  vmProviderLine,
  type CapabilityRefusal,
} from './capabilities.js';
import { SELF_RECORDED_USAGE, managedSessionEvents, managedUsageEvent } from './managed-usage.js';
import { createFullAutoPaths, FULL_AUTO_DENIED_MESSAGE, type FullAutoPaths } from './full-auto.js';
import { createCsrfToken } from './csrf.js';
import type { StandingLead } from '../lead/standing-lead.js';
import {
  lastNoticeSeq,
  noticesBlock,
  pushNotice,
  removeToldNotices,
  type LeadNotice,
  type NoticeOrigin,
} from '../lead/engine-notices.js';
import { createLeadToolBridge, type LeadToolBridge } from '../lead/tool-bridge.js';
import type { LeadTurnStart, LeadTurnStartInput } from '../lead/wake-loop.js';
import {
  CODE_MAP_WAIT_MS,
  codeMapToolReply,
  repoMapText,
  startRunCodeMap,
  type RunCodeMap,
  type RunCodeMapSource,
} from './code-map.js';
import { createConflictResolution } from './conflict-resolution.js';
import { createMailbox, deliveryLine, emptyMail, type RunMail } from './mailbox.js';
import { refusalError, workspaceError } from './errors.js';
import {
  summaryOf,
  toAgentDto,
  toApprovalDto,
  toChatMessageDto,
  toRunDetail,
  toRunSummary,
} from './mappers.js';
import {
  createReviewCheckouts,
  type ReviewCheckout,
  type ReviewCheckouts,
} from './review-checkouts.js';
import {
  REVIEWER_DIFF_MAX_BYTES,
  VIEW_DIFF_MAX_BYTES,
  createReviewLoop,
  type CommitChecksHooks,
  type MergeOutcome,
} from './review-loop.js';
import { reviewCounts, toChangeReviewDtos, toTicketBranchDto } from './review-loop-dto.js';
import { hasReviewableChange, isReadOnlyRole } from './roles.js';
import { TICKET_SUMMARY_SO_FAR, createRunSummaries, endTrigger } from './run-summary.js';
import {
  ATTACHMENTS_DIR,
  createAttachmentFiles,
  type AttachmentFiles,
} from '../attachments/files.js';
import {
  AGENT_ATTACHMENTS_DIR,
  RUN_ATTACHMENTS_DIR,
  attachmentsBrief,
  placeAgentCopies,
} from '../attachments/agent-copies.js';
import { agentName } from './session-names.js';
import {
  createSessionScheduler,
  type SessionScheduler,
  type SessionSlot,
} from './session-scheduler.js';
import { createRunStore, type RunStore } from './store.js';
import { workspaceFromRow } from './workspaces.js';

/**
 * The control panel's run service (P3-D): wires the pure engine (`@acp/orchestrator`), the managed
 * adapter, the database and the workspace manager together.
 *
 * Every change goes through `apply`: the engine decides, the new state is **persisted first**, then
 * notices are published and the engine's effects are carried out in order
 * (orchestration-lifecycle §1). Effects never wait on each other except a worker's start, which
 * first creates its git worktree; messages for a worker that is still starting are held until it
 * runs.
 */

/** Live work interrupted by a restart is never relaunched (ADR-0013 §7). */
const NON_TERMINAL: readonly RunStatus[] = [
  'QUEUED',
  'PLANNING',
  'PLAN_REVIEW',
  'RUNNING',
  'BLOCKED',
  'REVIEW',
  'CANCELLING',
  'NEEDS_REVIEW',
];
/**
 * Run states the run timeout applies to; a run under review, or a plan waiting for the owner
 * (PLAN_REVIEW), waits for the owner. So does a loop run whose only pending work is a change at
 * the owner's decision: that time is not counted (`isRunOverdue`, P-D).
 */
const WORKING: readonly RunStatus[] = ['QUEUED', 'PLANNING', 'RUNNING', 'BLOCKED'];

/** P-D: the ticket's line when a rework turn could not continue the helper's saved session. */
export function reworkNewSessionLine(role: string): string {
  return `${role} could not continue its earlier conversation, so it reworks its change in a new session, in the same folder with its earlier work.`;
}

export const DEFAULT_RUN_TIMEOUT_MS = 2 * 60 * 60 * 1000;
const DEFAULT_SWEEP_INTERVAL_MS = 15_000;
/** Stop all: abort, then give the processes this long before the run is marked cancelled anyway. */
const DEFAULT_CANCEL_GRACE_MS = 10_000;
/** CX-4: a provider found unavailable is asked again at most this often (the injected clock). */
export const AVAILABILITY_RECHECK_MS = 60_000;
/** CX-4: the reason given when `checkAvailable` itself failed (it should never throw). */
export const AVAILABILITY_CHECK_FAILED = 'The provider could not be checked.';

export type Availability = { ok: true } | { ok: false; reason: string };

export const LEAD_READ_ONLY_MESSAGE =
  'The lead agent works read-only in the project. Start a worker agent to change files or run commands.';
export const PLANNER_READ_ONLY_MESSAGE =
  'The planner works read-only in the project. Write the plan with submit_plan; helpers make the changes after approval.';
export const REVIEWER_READ_ONLY_MESSAGE =
  'The reviewer only reads the merged result. Post your findings with post_review.';
/** ADR-0037 §3: a researcher's tool use the adapter's gate did not settle: denied, never asked. */
export const RESEARCHER_READ_ONLY_MESSAGE =
  'The researcher works read-only in the project. Report what you found with report_findings.';
/** A follow-up turn's tool use the adapter's gate did not settle (ADR-0020): denied, never asked. */
export const FOLLOW_UP_READ_ONLY_MESSAGE =
  'This run has ended: you can only read the project and answer. New work needs a new run.';

/**
 * ADR-0044 §8 step 4: what a standing-lead turn's tool call gets when the server gave the control
 * service no tool bridge (`leadTurnTools`): a turn without it can only end as an interrupt.
 */
export const LEAD_TURN_NO_TOOLS_MESSAGE =
  'The standing lead has no control tools here. Look at the project and answer; nothing else can be done in this turn.';

/** Terminal run states: the run's temporary files (its skills plugin) can go. */
const TERMINAL: readonly RunStatus[] = ['COMPLETED', 'FAILED', 'CANCELLED'];

/**
 * Added to the first message of a helper that may start helpers (depth 2). The adapter ends a
 * helper's query when its turn ends, so a parent that wants to hear from its helpers has to stay
 * in its turn; the server then tells it when each one ends (`notifyParent`).
 */
export const PARENT_HELPER_NOTE =
  'You may start helpers of your own with start_agent. If you do, stay with them until they finish: ' +
  'check on them with agent_status. You will also get a message when each of them ends.';

/** What a run's agents get from the project's setup (ADR-0012 amendment). */
export interface AgentSetup {
  /** Project context for `ManagedAgentSpec.context`; empty for none. */
  context: string;
  /** The project's chosen model, or null for the provider default. */
  model: string | null;
}

const NO_SETUP: AgentSetup = { context: '', model: null };

/** Whether a worker's changes may be merged, from its harness checks (ADR-0017 §4). */
export interface ReviewGate {
  /** Names of required checks whose latest result on these changes is not a pass. */
  failedRequired: readonly string[];
  /** Checks are running on these changes right now. */
  running: boolean;
}

/**
 * Phase 4 wiring (P4-D): the board layer's view into the run service. Every hook is optional, so
 * the Phase 3 control panel (and its tests) run unchanged without them.
 */
export interface ControlWorkspaceHooks {
  /** Inside each transition's database transaction (a ticket's status follows its run). */
  inCommit?: (prev: RunState | null, next: RunState) => void;
  /** After a transition was committed and its effects started (notices, checks on review). */
  afterCommit?: (prev: RunState | null, next: RunState) => void;
  /** The project's context files and model for a run's agents; read once per run. */
  agentSetup?: (projectId: string) => Promise<AgentSetup>;
  /**
   * The project's allowlist and harness checks; null when nothing may run unasked. `policy`
   * (ADR-0021): the run's snapshotted approval mode and command allowlist, which then decide.
   */
  allowlist?: (projectId: string, policy?: ProjectApprovals) => Promise<AllowlistContext | null>;
  /** ADR-0021: the harness checks per commit (the merge gate and the checks it starts). */
  commitChecks?: CommitChecksHooks;
  /**
   * ADR-0027 §1: runs the project's setup steps in a new helper's or tester's worktree before it
   * starts. Not called for rework turns (the worktree is set up), nor for reading roles.
   */
  setupWorktree?: (input: WorktreeSetupInput) => Promise<WorktreeSetup>;
  /**
   * ADR-0030: the harness file of the project's own checkout (never a candidate's), for the
   * conflict-resolution policy gate; null without a valid one.
   */
  readManifest?: (projectId: string) => Promise<HarnessManifest | null>;
  reviewGate?: (runId: string, agentRunId: string) => ReviewGate;
  /** The owner merged although a required check failed; `reason` is their own text. */
  mergedAnyway?: (input: {
    runId: string;
    agentRunId: string;
    role: string;
    reason: string;
    failedChecks: readonly string[];
  }) => void;
}

export interface TicketRunInput {
  projectId: string;
  ticketId: string;
  title: string;
  /** The lead's brief (`ticketRunPrompts`: `ticketLeadPrompt`, or the orchestrator's brief). */
  leadPrompt: string;
  /** Separate planner mode (ADR-0019): the planner's brief (`ticketRunPrompts`). */
  plannerPrompt?: string;
  /** ADR-0037 §3: the ticket part of every researcher's brief (`ticketResearcherPrompt`). */
  researcherPrompt?: string;
  /** The project's workflow, snapshotted with the run (ADR-0019). */
  workflow?: ProjectWorkflow;
  limits: RunLimits;
  budget: RunBudget;
  /** ADR-0021 §3: the review loop for this run (the board resolves the overrides); absent: legacy. */
  reviewLoop?: CreateRunInput['reviewLoop'];
  /** ADR-0021 §1: the approval policy snapshotted with the run; absent: the legacy allowlist. */
  approvals?: ProjectApprovals;
  /**
   * ADR-0023: the project's workflow graph, validated, snapshotted with the run and compiled with
   * `graphContext` (both or neither); version 3 from the board (ADR-0037). Absent: the version 1
   * `workflow` (legacy test runs).
   */
  graph?: AnyWorkflowGraph;
  graphContext?: CompileContext;
  /** Runs in the same transaction as the new run's insert (the ticket's status and current run). */
  inTransaction?: (runId: string) => void;
  /**
   * ADR-0046 §2: the playbook the run follows, recorded with the run in the same transaction (id
   * and name as they are at Start; null for the workflow computed for a project with no saved
   * playbook). Absent: nothing is recorded (runs made by tests and by callers before playbooks).
   */
  playbook?: RunPlaybook;
  /**
   * ADR-0046 §3: the project's lead autonomy at Start (`guided` or `open`; absent is `strict`),
   * snapshotted with the run. Only the owner's route sets a project's mode.
   */
  leadAutonomy?: LeadAutonomy;
  /**
   * ADR-0046 §7: what lets the lead (or the owner) choose another playbook while the run waits.
   * The run is held only when this is given, the mode is guided or open, the standing lead
   * serves the project and the owner did not name the playbook. Kept in memory with the live run.
   */
  holdPlanner?: HoldPlanner;
}

/** The part of the start queue the control service needs (`StartQueue`). */
export interface ControlSlotGate {
  reserveResume(target: ResumeTarget): Promise<SlotReservation | undefined>;
  queueResume(target: ResumeTarget, action: ProjectLeadResumeAction): ResumeQueuedDto;
}

/** An owner action that waits for a slot answered `202` with this, not the usual body. */
export function isResumeQueued(value: unknown): value is ResumeQueuedDto {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { queued?: unknown }).queued === true &&
    'resume' in value
  );
}

export interface ControlServiceDeps {
  db: AcpDatabase;
  repos: Repositories;
  /**
   * The managed adapters by provider (ADR-0031 §2); empty when managed execution is off. An agent
   * runs only on its own provider's adapter, never on another.
   */
  adapters: ReadonlyMap<ManagedProviderId, ManagedExecutionAdapter>;
  workspaces: WorkspaceManager;
  /** Used only to re-derive a stored workspace's repository root after a restart. */
  git: GitRunner;
  dataDir: string;
  /** False: the control routes answer `managed_disabled`; restart recovery still runs. */
  enabled: boolean;
  logger: Logger;
  now: () => Date;
  publish: (notice: StreamNoticeDto) => void;
  runTimeoutMs?: number;
  approvalTimeoutMs?: number;
  cancelGraceMs?: number;
  /**
   * ADR-0033 §6: how long a change's merge may wait for its required checks. Default 10 minutes;
   * tests pass a short one.
   */
  mergeTimeoutMs?: number;
  /** Interval of the approval-expiry / run-timeout sweep; null disables the timer (tests). */
  sweepIntervalMs?: number | null;
  /** Ingests what is on disk now; awaited before a worker's worktree is removed. */
  flushIngestion?: () => Promise<void>;
  /**
   * ADR-0032 §5: ingests the session and usage events of a managed provider ACP does not observe
   * from files (Codex) through the ingestion pipeline. Omitted: that usage reaches only the run's
   * budget, as before CX-4.
   */
  ingestManaged?: (events: readonly NormalizedEvent[]) => void;
  newId?: () => string;
  csrfToken?: string;
  /** Phase 4 board wiring; omitted for the Phase 3 control panel alone. */
  workspace?: ControlWorkspaceHooks;
  /** ADR-0025: the owner's push and pull requests; omitted, those routes answer 404. */
  codeHost?: CodeHostService;
  /** The reviewer's temporary checkouts (ADR-0019); defaults to `<dataDir>/review-checkouts`. */
  reviewCheckouts?: ReviewCheckouts;
  /**
   * ADR-0043: a project's VM workspace, or undefined when it has no VM. Used by the default
   * reviewer checkouts to place a VM project's checkouts in its VM folder.
   */
  projectRootOf?: (projectId: string) => string | undefined;
  /** ADR-0043 §6: how the default reviewer checkouts reach a VM folder (`sbx exec`). */
  vmReach?: VmFolderReach | undefined;
  /**
   * ADR-0043: before start-up removes anything in a project's VM folder, its VM is stopped (an
   * agent from before a crash may still run there). `prepare` stops them; `sweepable` then says
   * which project folders may be swept (those whose VM is stopped or gone). Absent: no VM.
   */
  vmSweep?: { prepare(): Promise<void>; sweepable(projectId: string): boolean };
  /**
   * ADR-0043 (proposed): runs every agent of a project that has a VM inside it (the lead, the
   * planner, the researcher, helpers, the tester, reviewers, follow-up and rework turns). Omitted
   * (demo mode, no `sbx`): no project has a VM, so every agent runs on the host as before.
   */
  vmRuntime?: VmAgentRuntime;
  /**
   * ADR-0044 §8 step 3: the one place every managed session of the machine takes a slot (the
   * assistant's chats too, so the composition root passes the same one to both). Omitted: this
   * service makes its own, with the default cap, which is only right when nothing else starts
   * sessions.
   */
  sessions?: SessionScheduler;
  /**
   * ADR-0044 §8 step 4: the standing lead's side of a run (who serves it, its milestones as lead
   * events). Omitted, or with dispatch off, every run keeps its own lead exactly as before.
   */
  standingLead?: StandingLead;
  /**
   * Whether a run was made for the standing lead (its stored mode), whatever the dispatch flag says:
   * such a run never gets a lead of its own. Omitted, no run is.
   */
  isStandingRun?: (runId: string) => boolean;
  /**
   * ADR-0048 §2 (lead decision on the P5 review, finding 1): the start queue's slot for an owner
   * action, or a standing lead's tool, on a run that holds no slot. Omitted (no standing lead), or
   * returning undefined, nothing is gated, as before.
   */
  slotGate?: () => ControlSlotGate | undefined;
  /**
   * ADR-0044 §5, step 5: what a standing lead's turn needs for its tools: the lead's stored state
   * (turns, questions) and what to do when a yield was accepted. Omitted, a turn has no tools and
   * can only end as an interrupt (step 4).
   */
  leadTurnTools?: {
    repos: Pick<ProjectLeadRepositories, 'leads' | 'turns' | 'questions'>;
    onYielded(turnId: string, generation: number): void;
    /** ADR-0048 §3: the start queue's `start_ticket`; absent, the tool is refused. */
    startTicket?: (projectId: string, input: unknown) => Promise<string>;
  };
  /** The run-scoped skills plugins (ADR-0019 §4); defaults to `<dataDir>/runs/<runId>/…`. */
  skillsPlugins?: SkillsPlugins;
  /** Reads a stage's project agent file (ADR-0019 §6); injected so tests use a temp home. */
  agentProfiles?: AgentProfiles;
  /**
   * The user's home folder, for Full auto's deny-read list (ADR-0022). Defaults to
   * `os.homedir()`; tests pass a temp folder.
   */
  homeDir?: string;
  /** Claude Code's config folder, also denied to Full auto's sandboxed commands. */
  claudeDir?: string;
  /** Codex's home (`CODEX_HOME`, else `~/.codex`), also denied to them (CX-4). */
  codexHome?: string;
  /** Full auto's per-run temp folders and deny-read list; defaults to `<dataDir>/sandbox-tmp`. */
  fullAutoPaths?: FullAutoPaths;
  /** ADR-0026 §4: the attachments' bytes; defaults to `<dataDir>/attachments`. */
  attachmentFiles?: AttachmentFiles;
  /**
   * ADR-0034 §4 (CM-2): the project code map. A ticket run builds its base commit's map in the
   * background; agents get the repository map and the `code_map` tool from it. Omitted: no map,
   * and `code_map` refuses.
   */
  codeMap?: RunCodeMapSource;
  /** How long the first launches wait for the run's map; default `CODE_MAP_WAIT_MS` (15 s). */
  codeMapWaitMs?: number;
}

export interface ControlCounters {
  /** Content-free engine diagnostics by code (worker text dropped, invalid usage, ...). */
  diagnostics: Record<string, number>;
  /** Tool uses the lead asked for and that were denied without asking (lead is read-only). */
  leadToolUsesDenied: number;
  /** Agents whose own estimated cost passed `softCostUsdPerRun` (ADR-0014; never summed). */
  costWarnings: number;
}

export interface ControlService {
  readonly enabled: boolean;
  readonly csrfToken: string;
  /** ADR-0026 §4: the attachments' bytes in the app's data folder (the board serves them). */
  readonly attachmentFiles: AttachmentFiles;
  /** Orphan worktree cleanup and the sweep timer; call once before serving requests. */
  start(): Promise<void>;
  /** Aborts every running agent without recording anything; restart recovery handles them. */
  close(): Promise<void>;
  listRuns(): RunSummaryDto[];
  getRun(runId: string): RunDetailDto;
  createRun(body: unknown): RunDetailDto;
  /** Returns the owner's message as stored. */
  chat(runId: string, body: unknown): ChatMessageDto;
  decideApproval(approvalId: string, body: unknown): ApprovalDto;
  stopAgent(runId: string, agentRunId: string): AgentRunDto;
  /** The owner's message to one worker; sent, never stored (worker conversation, ADR-0015). */
  messageAgent(runId: string, agentRunId: string, body: unknown): Promise<AgentRunDto>;
  /** Stop all for one run. */
  stopRun(runId: string): RunSummaryDto;
  review(runId: string): Promise<ReviewDto>;
  /**
   * Merge, merge anyway (a required check failed; needs a reason) or discard one worker's changes;
   * returns the updated review.
   */
  reviewAction(runId: string, body: unknown): Promise<ReviewDto | ResumeQueuedDto>;
  /** ADR-0021 §4: the run's ticket branch, its combined change `base...tip` and its checks. */
  ticketBranch(runId: string): Promise<TicketBranchReviewDto>;
  /**
   * ADR-0021 §4: the owner's merge (once, as a fast-forward), merge anyway, request changes,
   * discard or update from the base branch; returns the ticket branch afterwards.
   */
  ticketBranchAction(runId: string, body: unknown): Promise<TicketBranchReviewDto>;
  /**
   * F-1: the owner's "Reset to the last reviewed commit" for a ticket branch changed outside the
   * app (`ResetTicketBranchRequest`); returns the ticket branch afterwards.
   */
  resetTicketBranch(runId: string, body: unknown): Promise<TicketBranchReviewDto>;
  /**
   * ADR-0025 §4: the owner's Push & open PR for the run's ticket branch (`OpenPullRequestRequest`),
   * or the link to the open one; returns the ticket branch with its pull request.
   */
  openPullRequest(
    runId: string,
    body: unknown,
    ticket: { key: string; title: string },
  ): Promise<TicketBranchDto>;
  /** ADR-0025: reads the pull request's state now; merged on GitHub completes the run. */
  refreshPullRequest(runId: string): Promise<TicketBranchDto>;
  /** ADR-0030: the run's latest conflict-resolution operation and the project's policy. */
  conflictResolution(runId: string): Promise<ConflictResolutionViewDto>;
  /** ADR-0030: the owner's "Update target / Resolve conflicts" (CSRF). */
  startConflictResolution(runId: string): Promise<ConflictResolutionDto>;
  /** ADR-0030: the owner cancels the operation under way. */
  cancelConflictResolution(runId: string): Promise<ConflictResolutionDto>;
  /** ADR-0030: the owner applies a candidate the policy gate held (`PromoteResolutionRequest`). */
  promoteConflictResolution(runId: string, body: unknown): Promise<ConflictResolutionDto>;
  /** A plan-first run for a board ticket (ADR-0016): PLANNING, its lead starts on the brief. */
  createTicketRun(input: TicketRunInput): RunDetailDto;
  /**
   * Every refusal `createTicketRun` would give, with nothing written or started: a Start that will
   * be queued answers them before it queues (ADR-0048 §1, P5 review finding 3).
   */
  checkTicketRun(input: TicketRunInput): void;
  /**
   * ADR-0046 §7.4: the owner's "Start with <playbook>" while the run's hold is open (CSRF): the run
   * starts with that playbook (the one it was created with, or another).
   */
  startWithPlaybook(runId: string, body: unknown): RunDetailDto;
  /** ADR-0046 §9: the run's decisions in order. */
  runDecisions(runId: string): RunDecisionsResponse;
  /**
   * ADR-0046 §7, §9, §12: the standing lead's brief part for the run: its autonomy, the choice of
   * playbook while the hold is open, and the decisions so far. Undefined for a strict run.
   */
  autonomyBrief(runId: string): string | undefined;
  /**
   * The owner's Continue after a restart (ADR-0019, `continueStages`): starts the post-merge stage
   * the restart held. Refused while an agent works, a change is unreviewed, or nothing waits.
   */
  continueRun(runId: string): Promise<RunDetailDto | ResumeQueuedDto>;
  /** Each workflow stage's live state on the run (`deriveRunWorkflow`). */
  runWorkflow(runId: string): RunWorkflowDto;
  /**
   * ADR-0023: the graph the run snapshotted (a version 1 run's workflow migrated) and each node's
   * live state (`deriveRunWorkflowGraph`).
   */
  runWorkflowGraph(runId: string): RunWorkflowGraphDto;
  /** The owner's decision on the plan waiting in PLAN_REVIEW; returns the decided plan. */
  decidePlan(
    runId: string,
    planId: string,
    decision: PlanDecision,
    comment?: string,
  ): Promise<TicketPlan | ResumeQueuedDto>;
  /**
   * ADR-0037 §4: the owner's decision on the plan options of a run with several planners
   * (`decidePlanOption`): approve one (`planOptionId`, required when two or more wait) or ask
   * every planner for changes (a comment is required). Returns the chosen option, or null.
   */
  decidePlanOption(
    runId: string,
    decision: PlanDecision,
    input: { planOptionId?: string; comment?: string },
  ): Promise<PlanOption | null | ResumeQueuedDto>;
  /** The run's engine state if this process holds it (live or loaded); never loads it. */
  peek(runId: string): RunState | undefined;
  /** A worker's worktree, when it has one that still exists. */
  agentWorkspace(runId: string, agentRunId: string): Promise<Workspace | undefined>;
  /** Active worktrees as extra roots of their run's project (scheduler and pipeline). */
  extraRoots(): RegisteredRoot[];
  /** True for paths under the managed worktrees directory (never offered as a new project). */
  isManagedPath(cwd: string): boolean;
  /**
   * ADR-0043: whether agents of the project are running, or starting, in its VM. Another
   * project's VM start refuses while this is true, and never stops this VM.
   */
  vmInUse(projectId: string): boolean;
  /**
   * ADR-0044 §8 step 4: one short session of a project's standing lead for a run, in the project's
   * VM, read-only, fresh (nothing resumed). The session's events never reach the run's engine: it
   * records usage only. The caller's slot is released when the session is over and its stop is
   * confirmed. Refused (`ok: false`) with a short code when no session could start.
   */
  startLeadTurn(input: LeadTurnStartInput): Promise<LeadTurnStart>;
  /** Expires overdue approvals, times out runs and finishes stuck cancellations. */
  sweep(): void;
  /** Tests: resolves when no worker start, send or pump step is in flight. */
  idle(): Promise<void>;
  counters(): ControlCounters;
  /** Counts a diagnostic code (no text) with the service's own, e.g. the start queue's. */
  countDiagnostic(code: string): void;
  /** ADR-0031 (CX-4): each registered managed provider's last availability check. */
  providerAvailability(): ManagedProviderAvailabilityDto[];
  /**
   * ADR-0035: whether a registered provider can start an agent now, through the same cache and
   * check as a run's agents (CX-4). Unregistered: not available.
   */
  checkProvider(provider: ManagedProviderId): Promise<Availability>;
  /**
   * ADR-0036: the project's runs that keep it from being removed, oldest first: a run that has not
   * ended (database or memory), one whose agents, follow-up turn or merges are still at work in
   * this process, or one with a conflict resolution under way.
   */
  activeRuns(projectId: string): { runId: string; status: RunStatus }[];
  /**
   * ADR-0036: drops what this process holds in memory for runs whose rows were deleted (a removed
   * project). Only call it for runs `activeRuns` did not list.
   */
  forgetRuns(runIds: readonly string[]): void;
}

interface LiveRun {
  state: RunState;
  handles: Map<string, ManagedAgentHandle>;
  /** Workers whose worktree is being created. */
  starting: Set<string>;
  /**
   * ADR-0033: messages queued for agents that are starting, held for agents that cannot take
   * input now, and the run's metadata-only outbox. In memory only.
   */
  mail: RunMail;
  /** Workspaces created by this process. */
  workspaces: Map<string, Workspace>;
  cancellingSince: number | null;
  /** The project's context and model, read once when the run's first agent starts. */
  setup?: Promise<AgentSetup>;
  /** Reviewers' checkouts being made or in use, by agent run id (null: creating it failed). */
  reviewCheckouts: Map<string, Promise<ReviewCheckout | null>>;
  /**
   * The ended lead's follow-up turn process (ADR-0020), kept apart from `handles`: the lead's
   * agent record stays ended, and a run's cancellation never waits for it.
   */
  followUp: ManagedAgentHandle | undefined;
  /** ADR-0021: the merge under way per agent (the lead's `merge_change` awaits its reply). */
  merges: Map<string, Promise<MergeOutcome>>;
  /** ADR-0021: one merge into the ticket branch at a time per run. */
  mergeChain: Promise<unknown>;
  /** ADR-0021: the latest commit whose checks were started per agent. */
  checkTargets: Map<string, string>;
  /**
   * ADR-0034 (CM-2): the run's code map, started when the ticket run was created in this process;
   * a run loaded after a restart has only the cached repository map (its commit comes from the
   * ticket branch record).
   */
  codeMap?: RunCodeMap;
  repoMap?: { commit: string; text: string };
  /**
   * ADR-0046 §12: for a run made for the standing lead, what the engine told the run's lead (its
   * start brief, then its notices), kept for the next turn's brief and dropped when a turn that
   * carried them yields. In memory only (`lead/engine-notices.ts`).
   */
  standingNotices: LeadNotice[];
  /** The number of the newest notice ever kept for this run's standing lead (they never repeat). */
  standingNoticeSeq: number;
}

/** A code map source with no maps: `code_map` then refuses (no `deps.codeMap`). */
const NO_MAP_SOURCE: RunCodeMapSource = {
  ensureForCommit: () => Promise.reject(new Error('no code map')),
  mapAt: () => undefined,
};

/** The most checks an editing agent's brief lists by name and command (ADR-0027 §4). */
const BRIEF_MAX_CHECKS = 10;

/**
 * ADR-0033 §2: messages held for the ended lead, put before the owner's message of its next
 * follow-up turn. Sent, never stored.
 */
function heldBlock(texts: readonly string[]): string {
  return [
    'Messages that arrived for you after your own work ended, oldest first (for your information; this chat has no control tools):',
    ...texts.map((t, i) => `${i + 1}. ${t}`),
  ].join('\n\n');
}

/** One argument list as the agent would type it (arguments with spaces or quotes are quoted). */
function commandLine(argv: readonly string[]): string {
  return argv.map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : JSON.stringify(a))).join(' ');
}

/**
 * ADR-0027 §4: one to three short lines for an editing agent's first brief, only when the project
 * has a harness file: the setup steps that ran (names) and the checks it may run (names and the
 * exact commands; the allowlist pre-approves exactly those, per the run's approval mode).
 */
export function setupBriefLines(setup: Extract<WorktreeSetup, { ok: true }>): string[] {
  if (!setup.hasHarness) return [];
  const lines: string[] = [];
  if (setup.ran.length > 0) {
    lines.push(`The project's setup already ran in your copy: ${setup.ran.join(', ')}.`);
  }
  const checks = setup.checks.slice(0, BRIEF_MAX_CHECKS);
  if (checks.length > 0) {
    const list = checks.map(
      (c) => `${c.name} (\`${commandLine(c.argv)}\`${c.cwd !== undefined ? ` in ${c.cwd}` : ''})`,
    );
    lines.push(
      `You may run the project's checks with exactly these commands: ${list.join('; ')}${setup.checks.length > checks.length ? '; and more in .acp/harness.json' : ''}.`,
    );
  }
  return lines;
}

/** The brief with `lines` added, before the closing note line when it ends with one. */
function withBriefLines(prompt: string, lines: readonly string[]): string {
  if (lines.length === 0) return prompt;
  const block = lines.join('\n');
  if (!prompt.endsWith(AGENT_NOTE_LINE)) return `${prompt}\n\n${block}`;
  const head = prompt.slice(0, prompt.length - AGENT_NOTE_LINE.length).trimEnd();
  return `${head}\n\n${block}\n\n${AGENT_NOTE_LINE}`;
}

/** What `launch` needs from a `start-agent` effect. */
interface LaunchInput {
  agentRunId: string;
  kind: RunAgentKind;
  cwd: string;
  prompt: string;
  setup: AgentSetup;
  /** The stage's model (`start-agent.model`); else the agent file's, else the project's. */
  model?: string | undefined;
  /** ADR-0028 §1: the node's reasoning effort (`start-agent.effort`); absent: the model's default. */
  effort?: AgentEffort | undefined;
  plugin?: { path: string; skills: readonly string[] } | undefined;
  /** The stage's agent file (ADR-0019 §6), when it could be read; its `model` is the fallback. */
  agentFile?: { profile: AgentProfile; model: string | null } | undefined;
  canStartHelpers?: boolean;
  /** ADR-0021: a rework turn resumes this session (null: fresh). */
  rework?: { resumeSessionId: string | null } | undefined;
  /** ADR-0021: what a reviewer reviews. */
  reviewScope?: 'change' | 'final' | undefined;
  /** ADR-0026 §4: the lead's or planner's attachment copies, readable without asking. */
  readOnlyDirs?: string[] | undefined;
  /**
   * ADR-0022, ADR-0023 §5: a helper's or tester's sandbox paths, with auto mode (its block runs
   * Full auto) or without (a Full auto block a ticket or run tightened).
   */
  protection?: AgentProtection | undefined;
  /** ADR-0034 §4 (CM-3): a helper's starting points, rendered with the run's map at launch. */
  startingPoints?: StartingPoints | undefined;
  /** ADR-0043: the agent runs in its project's VM (`ManagedAgentSpec.vm`), never on the host. */
  vm?: AgentVmSpec | undefined;
}

/** The VM an agent holds from `prepare` until it ends, so it is stopped exactly once. */
interface VmHold {
  vm: AgentVmSpec;
  projectId: string;
  runId: string;
}

/** An agent's read checkout of the project inside its project's VM folder (ADR-0043). */
interface ReadHold {
  projectId: string;
  projectRoot: string;
  runId: string;
}

/** What `vmFor` answers: nothing for a project without a VM, else the VM or why there is none. */
type VmPlacement = { ok: true; vm: AgentVmSpec } | { ok: false; reason: string } | undefined;

/** The temp folder of an agent inside its VM (`/tmp`); there is no host temp folder there. */
const VM_TEMP_DIR = '/tmp';

/** What a pump needs to record a self-recorded provider's usage (`usageRecorder`). */
interface UsageSource {
  provider: ManagedProviderId;
  cwd: string;
  /** The model the server asked for; the `started` event's reported model replaces it. */
  model: string | null;
  /**
   * ADR-0043 §6: the agent runs in its project's VM. The host reads no file of its config folder
   * (an agent there can swap any folder for a link), so its usage is recorded from the stream,
   * as for Codex.
   */
  inVm: boolean;
}

/** How a helper or tester is protected at launch (`ManagedAgentSpec.fullAuto` or `.sandbox`). */
interface AgentProtection {
  autoMode: boolean;
  paths: FullAutoSpec;
}

type Applied<T> = { ok: true; value: T } | { ok: false; refusal: Refusal };

/**
 * The raw tool input of a permission request, used only to match it against the project allowlist.
 * It never reaches the engine state, the database, the logs or the UI: `parkForOwner` passes named
 * fields only (ADR-0009, ADR-0013 amendment).
 */
function toolInputOf(request: PermissionRequest): unknown {
  return request.input;
}

export function createControlService(deps: ControlServiceDeps): ControlService {
  const { logger } = deps;
  const hooks: ControlWorkspaceHooks = deps.workspace ?? {};
  const store: RunStore = createRunStore({ db: deps.db, now: deps.now });
  const reviewCheckouts =
    deps.reviewCheckouts ??
    createReviewCheckouts({
      dataDir: deps.dataDir,
      git: deps.git,
      logger,
      ...(deps.projectRootOf !== undefined && { projectRootOf: deps.projectRootOf }),
      ownerRootOf: (projectId) => deps.repos.projects.getById(projectId)?.rootPath,
      ...(deps.vmReach !== undefined && { vmReach: deps.vmReach }),
      ...(deps.vmSweep !== undefined && {
        sweepable: (projectId: string) => deps.vmSweep?.sweepable(projectId) === true,
      }),
    });
  const skillsPlugins = deps.skillsPlugins ?? createSkillsPlugins({ dataDir: deps.dataDir });
  const agentProfiles = deps.agentProfiles ?? createAgentProfiles();
  const attachmentFiles =
    deps.attachmentFiles ?? createAttachmentFiles({ root: join(deps.dataDir, ATTACHMENTS_DIR) });
  const fullAutoPaths =
    deps.fullAutoPaths ??
    createFullAutoPaths({
      homeDir: deps.homeDir ?? homedir(),
      dataDir: deps.dataDir,
      ...(deps.claudeDir !== undefined && { claudeDir: deps.claudeDir }),
      ...(deps.codexHome !== undefined && { codexHome: deps.codexHome }),
    });
  /** Reviewer checkouts in use, for the observation pipeline's roots (by agent run id). */
  const activeCheckouts = new Map<string, { projectId: string; checkout: ReviewCheckout }>();
  /** ADR-0043: each agent's VM, by agent run id, so it is stopped exactly once. */
  const vms = new Map<string, VmHold>();
  /**
   * ADR-0043: the git broker's tools for the agents of a VM project. Each agent's view comes from
   * the run's own records (`git-tools.ts`); no tool input names one.
   */
  const gitTools = createGitTools({
    createBroker: (views) =>
      createGitBroker({
        dataDir: deps.dataDir,
        git: deps.git,
        manager: deps.workspaces,
        views,
        logger,
      }),
    runOf: (runId) => {
      const live = runs.get(runId);
      return live === undefined
        ? undefined
        : {
            runId,
            projectId: live.state.run.projectId,
            agents: live.state.agents,
            workspaces: live.workspaces,
          };
    },
    ticketBranchOf: (runId) => {
      const row = store.loopRepos.ticketBranches.getByRun(runId);
      const live = runs.get(runId);
      const project =
        live === undefined ? undefined : deps.repos.projects.getById(live.state.run.projectId);
      return row === undefined || project === undefined
        ? undefined
        : {
            projectRoot: project.rootPath,
            branch: row.branch,
            baseBranch: row.baseBranch,
            baseCommit: row.baseCommit,
          };
    },
    lookups: createViewLookups(deps.git),
  });
  /** ADR-0043: each lead, planner, researcher or follow-up's read checkout, by agent run id. */
  const readCheckouts = new Map<string, ReadHold>();
  /**
   * ADR-0043: each agent's release in progress, by agent run id. The next turn of the same agent
   * starts only after it (its VM identity, its read checkout and its stop never overlap), and a
   * forced cancellation waits for it to say the agent is gone. Never rejects.
   */
  const releases = new Map<string, Promise<boolean>>();
  /**
   * ADR-0043: agents whose stop was not confirmed, by agent run id, with their project. Each keeps
   * its VM hold and its read checkout; no agent of the project is prepared while one is here, and
   * every sweep asks again until the stop is confirmed.
   */
  const unconfirmed = new Map<string, string>();
  const sessions = deps.sessions ?? createSessionScheduler({ logger });
  /**
   * ADR-0044 §8 step 3: the slots of sessions that ended but whose stop is not confirmed (a VM
   * agent), by agent run id. Each stays counted until the stop is confirmed (`releaseAndConfirm`).
   */
  const slotsAwaitingStop = new Map<string, SessionSlot[]>();
  /** ADR-0044 §8 step 4: runs a standing-lead turn session is starting or running for. */
  const leadTurnRuns = new Map<string, number>();
  /** Per turn: the run, and how many of its standing notices the turn's brief carried. */
  const leadTurnNotices = new Map<string, { runId: string; upTo: number }>();
  /**
   * ADR-0046 §7: what resolves a playbook choice, per run whose hold is open. In memory with the
   * live run; dropped when the hold closes. After a restart no hold is open, so none is needed.
   */
  const holdPlanners = new Map<string, HoldPlanner>();
  const newId = deps.newId ?? (() => randomUUID());
  const csrfToken = deps.csrfToken ?? createCsrfToken();
  const runTimeoutMs = deps.runTimeoutMs ?? DEFAULT_RUN_TIMEOUT_MS;
  const approvalTimeoutMs = deps.approvalTimeoutMs ?? APPROVAL_TIMEOUT_MS;
  const cancelGraceMs = deps.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS;
  const sweepIntervalMs =
    deps.sweepIntervalMs === undefined ? DEFAULT_SWEEP_INTERVAL_MS : deps.sweepIntervalMs;

  const runs = new Map<string, LiveRun>();
  /** Parked SDK permission callbacks, by approval id (the approval bridge). */
  const permissions = new Map<string, (decision: PermissionDecision) => void>();
  const tasks = new Set<Promise<unknown>>();
  /** Event pumps live as long as their agent; `close` waits for them, `idle` does not. */
  const pumps = new Set<Promise<void>>();
  const reviewing = new Set<string>();
  const counters: ControlCounters = { diagnostics: {}, leadToolUsesDenied: 0, costWarnings: 0 };
  let closed = false;
  let sweepTimer: ReturnType<typeof setInterval> | undefined;
  /** CX-4: each provider's last `checkAvailable` result, kept for the server's lifetime. */
  const availability = new Map<ManagedProviderId, { result: Availability; checkedAt: Date }>();
  /** CX-4: the check under way per provider, so concurrent starts share one. */
  const availabilityChecks = new Map<ManagedProviderId, Promise<Availability>>();

  /** Agent folders under the data dir: helpers' worktrees and reviewers' checkouts. */
  const worktreesDirs = (() => {
    const dirs: string[] = [];
    // ADR-0043: `projects` holds the agent folders of projects with a VM.
    for (const name of ['worktrees', 'review-checkouts', 'ticket-checkouts', 'projects']) {
      const dir = join(deps.dataDir, name);
      dirs.push(dir);
      try {
        const real = join(realpathSync(deps.dataDir), name);
        if (real !== dir) dirs.push(real);
      } catch {
        // The data dir does not exist yet; the plain path is enough.
      }
    }
    return dirs;
  })();

  const ctx = (): EngineContext => ({ now: deps.now(), newId });

  /** ADR-0033: lead/agent message delivery, held messages and the metadata-only outbox. */
  const mailbox = createMailbox({
    now: () => deps.now(),
    newId,
    logger,
    countDiagnostic: (code) => countDiagnostic(code),
    track: (promise) => track(promise),
    followUpOpen: (live) => {
      const view = followUpView(live.state, followUpFacts(live as LiveRun));
      return view !== undefined && view.state !== 'unavailable';
    },
  });

  /** ADR-0021: the review loop's git effects and the owner's loop actions. */
  const loop = createReviewLoop({
    store,
    projectRoot: (projectId) => deps.repos.projects.getById(projectId)?.rootPath,
    workspaces: deps.workspaces,
    logger,
    commitChecks: () => hooks.commitChecks,
    apply: (live, command) => apply(live as LiveRun, command),
    workspaceFor: (live, row) => workspaceFor(live as LiveRun, row),
    ...(deps.flushIngestion !== undefined && { flushIngestion: deps.flushIngestion }),
    appComment: (live, text) => appComment(live as LiveRun, text),
    ...(deps.codeHost !== undefined && { codeHost: deps.codeHost }),
    notify: (live) => notify('runs-changed', live as LiveRun),
    track,
    countDiagnostic: (code) => countDiagnostic(code),
    tipGate: (runId, tip) => resolution.tipGateOverride(runId, tip),
    ...(deps.mergeTimeoutMs !== undefined && { mergeTimeoutMs: deps.mergeTimeoutMs }),
  });

  /** ADR-0030: "Update target / Resolve conflicts" operations (server-owned git, policy gate). */
  const resolution = createConflictResolution({
    store,
    workspaces: deps.workspaces,
    logger,
    now: () => deps.now(),
    projectRoot: (projectId) => deps.repos.projects.getById(projectId)?.rootPath,
    refOf: (live, row) => loop.refOf(live as LiveRun, row),
    readManifest: async (projectId) => (await hooks.readManifest?.(projectId)) ?? null,
    commitChecks: () => hooks.commitChecks,
    apply: (live, command) => apply(live as LiveRun, command),
    release: (live, agentRunId) => loop.release(live as LiveRun, agentRunId),
    appComment: (live, text) => appComment(live as LiveRun, text),
    ownerComment: (live, text) => ownerComment(live as LiveRun, text),
    notify: (live) => notify('runs-changed', live as LiveRun),
    track,
    delivery: {
      openPullRequest: async (live, draft) => {
        const l = live as LiveRun;
        const ticket = ticketOf(l);
        if (ticket === null) throw new HttpError(409, 'no_ticket', 'The run has no ticket');
        await loop.openPullRequest(l, { draft }, ticket);
      },
      mergeLocally: async (live) => {
        const l = live as LiveRun;
        await loop.ticketBranchAction(
          l,
          { action: 'merge' },
          {
            ownerComment: (text) => ownerComment(l, text),
            appComment: (text) => appComment(l, text),
          },
        );
      },
    },
  });

  /** The run's ticket as the lead's brief states its type (ADR-0046 §6.4); undefined with none. */
  function ticketOfRun(
    state: RunState,
  ): { key: string; type: string; typeSource: 'owner' | 'default' | 'lead' } | undefined {
    const ticketId = state.run.ticketId;
    const ticket = ticketId === null ? undefined : store.workspaceRepos.tickets.getById(ticketId);
    return ticket === undefined
      ? undefined
      : { key: ticket.key, type: ticket.type, typeSource: ticket.typeSource };
  }

  function ticketOf(live: LiveRun): { key: string; title: string } | null {
    const ticketId = live.state.run.ticketId;
    const ticket = ticketId === null ? undefined : store.workspaceRepos.tickets.getById(ticketId);
    return ticket === undefined ? null : { key: ticket.key, title: ticket.title };
  }

  /** The owner's own words (ADR-0016, ADR-0021 §6), kept on the run's ticket. */
  function ownerComment(live: LiveRun, text: string): void {
    const ticketId = live.state.run.ticketId;
    if (ticketId === null) return;
    try {
      store.workspaceRepos.comments.insert({
        ticketId,
        runId: live.state.run.id,
        author: 'owner',
        body: text.slice(0, 8000),
        kind: 'comment',
      });
    } catch (error) {
      logger.log('error', 'owner comment not stored', {
        runId: live.state.run.id,
        ...errorFields(error),
      });
    }
  }

  /**
   * ADR-0024 §3: one comment by author `app` on the run's ticket (app data only: branch names,
   * commit ids, counts, pull request numbers), followed by the board's notice.
   */
  function appComment(live: LiveRun, text: string): void {
    const ticketId = live.state.run.ticketId;
    if (ticketId === null) return;
    try {
      store.workspaceRepos.comments.insert({
        ticketId,
        runId: live.state.run.id,
        author: 'app',
        body: text,
        // ADR-0026: a one-line event (a merge, a pull request) on the Conversation tab.
        kind: 'system',
      });
    } catch (error) {
      logger.log('error', 'app comment not stored', {
        runId: live.state.run.id,
        ...errorFields(error),
      });
    }
  }

  /** ADR-0024 §3: the run summary comments, composed from the app's own records. */
  const summaries = createRunSummaries({
    store,
    logger,
    publish: deps.publish,
    lastEventId: () => deps.repos.events.maxId() ?? 0,
    lineCounts: (live) => lineCountsOf(live as LiveRun),
    track,
    countDiagnostic: (code) => countDiagnostic(code),
  });

  /**
   * The files and lines of each change, where git can tell (ADR-0024 §3): a loop change from its
   * sealed commit in the project's repository (its worktree may be gone), a legacy change from
   * its worktree while it is still there. Never rejects; an unknown count is left out.
   */
  async function lineCountsOf(live: LiveRun): Promise<Map<string, LineCounts>> {
    const out = new Map<string, LineCounts>();
    const project = deps.repos.projects.getById(live.state.run.projectId);
    if (project === undefined) return out;
    const loopRun = live.state.integration !== undefined;
    for (const row of store.repos.workspaces.listForRun(live.state.run.id)) {
      try {
        if (loopRun) {
          const head = store.loopRepos.workspaceChanges.getByAgentRun(row.agentRunId)?.headCommit;
          if (head === undefined || head === null || row.baseCommit === null) continue;
          const counts = await deps.workspaces.lineCounts(project.rootPath, row.baseCommit, head);
          if (counts !== null) out.set(row.agentRunId, counts);
        } else if (row.state === 'active') {
          const ws = await workspaceFor(live, row);
          const { files } = await deps.workspaces.changes(ws, { maxDiffBytes: 1 });
          const text = files.filter((f) => f.additions !== null && f.deletions !== null);
          const sum = (pick: (f: (typeof files)[number]) => number | null) =>
            text.length === 0 ? null : text.reduce((n, f) => n + (pick(f) ?? 0), 0);
          out.set(row.agentRunId, {
            files: files.length,
            additions: sum((f) => f.additions),
            deletions: sum((f) => f.deletions),
          });
        }
      } catch (error) {
        logger.log('info', 'change line counts unavailable', {
          runId: live.state.run.id,
          agentRunId: row.agentRunId,
          ...errorFields(error),
        });
      }
    }
    return out;
  }

  function track<T>(promise: Promise<T>): void {
    const p = promise.catch((error: unknown) => {
      logger.log('error', 'control task failed', errorFields(error));
    });
    tasks.add(p);
    void p.finally(() => tasks.delete(p));
  }

  /** Runs `fn` after the current call stack, so effects never re-enter `apply` mid-loop. */
  function defer(fn: () => void): void {
    track(Promise.resolve().then(fn));
  }

  function newLive(state: RunState): LiveRun {
    return {
      state,
      handles: new Map(),
      starting: new Set(),
      mail: emptyMail(),
      workspaces: new Map(),
      cancellingSince: state.run.status === 'CANCELLING' ? deps.now().getTime() : null,
      reviewCheckouts: new Map(),
      followUp: undefined,
      merges: new Map(),
      mergeChain: Promise.resolve(),
      checkTargets: new Map(),
      standingNotices: [],
      standingNoticeSeq: 0,
    };
  }

  function notify(kind: StreamNoticeDto['kind'], live: LiveRun): void {
    deps.publish({
      kind,
      lastEventId: deps.repos.events.maxId() ?? 0,
      sessionIds: [],
      projectIds: [live.state.run.projectId],
      runIds: [live.state.run.id],
    });
  }

  function get(runId: string): LiveRun {
    const cached = runs.get(runId);
    if (cached !== undefined) return cached;
    const state = store.load(runId);
    if (state === undefined) throw notFound(`Run ${runId} not found`);
    const live = newLive(state);
    runs.set(runId, live);
    return live;
  }

  function projectIds(): string[] {
    return deps.repos.projects.list().map((p) => p.id);
  }

  /** The owner's decision on one change (`reviewAction`), once any slot it needs is taken. */
  async function reviewActionNow(
    runId: string,
    live: LiveRun,
    input: ReturnType<typeof ReviewActionRequestSchema.parse>,
  ): Promise<ReviewDto> {
    if (live.state.integration !== undefined) {
      // ADR-0021: the owner decides a change instead of the lead (merges go into the ticket
      // branch, never the base branch); the engine checks each action first.
      await loop.ownerChangeAction(live, input, (failedChecks) => {
        const role = live.state.agents.find((a) => a.id === input.agentRunId)?.role ?? 'Helper';
        try {
          hooks.mergedAnyway?.({
            runId,
            agentRunId: input.agentRunId,
            role,
            reason: input.reason ?? '',
            failedChecks,
          });
        } catch (error) {
          logger.log('error', 'merge-anyway record failed', { runId, ...errorFields(error) });
        }
      });
      logger.log('info', 'change decided by owner', {
        runId,
        agentRunId: input.agentRunId,
        action: input.action,
      });
      return review(runId);
    }
    // A run without the review loop has no rework: each change is merged or discarded.
    if (input.action === 'rework') {
      throw new HttpError(
        409,
        'rework_unavailable',
        'This run has no review loop, so its changes cannot be sent back for rework',
      );
    }
    if (input.action === 'discard') {
      await applyReview(runId, input.agentRunId, 'discard');
      return review(runId);
    }
    // ADR-0017 §4: a failed required check blocks a plain merge; "merge anyway" needs a reason.
    const gate = hooks.reviewGate?.(runId, input.agentRunId) ?? {
      failedRequired: [],
      running: false,
    };
    if (gate.running) {
      throw new HttpError(
        409,
        'checks_running',
        'The checks are still running on these changes; wait for them to finish',
      );
    }
    const failed = gate.failedRequired;
    if (input.action === 'merge') {
      if (failed.length > 0) {
        throw new HttpError(
          409,
          'checks_failed',
          `A required check did not pass (${failed.join(', ')}); fix it, or merge anyway with a reason`,
        );
      }
      await applyReview(runId, input.agentRunId, 'merge');
      return review(runId);
    }
    if (failed.length === 0) {
      throw new HttpError(
        409,
        'merge_anyway_unavailable',
        'There are no failed checks to override; use merge instead',
      );
    }
    const outcome = await applyReview(runId, input.agentRunId, 'merge');
    const reason = input.reason ?? '';
    if (outcome === 'merged' && hooks.mergedAnyway !== undefined) {
      const role = get(runId).state.agents.find((a) => a.id === input.agentRunId)?.role ?? 'Helper';
      try {
        hooks.mergedAnyway({
          runId,
          agentRunId: input.agentRunId,
          role,
          reason,
          failedChecks: failed,
        });
      } catch (error) {
        logger.log('error', 'merge-anyway record failed', { runId, ...errorFields(error) });
      }
    }
    logger.log('info', 'merged anyway', { runId, agentRunId: input.agentRunId, outcome });
    return review(runId);
  }

  /**
   * Standing lead tools that need no slot (ADR-0048 §2, lead decision on the P5 verification, N3):
   * the ones that only read, and the ones that free or keep a slot (merge or discard a change,
   * stop an agent). The rest may make a run that waits for the owner work again, so they take one.
   */
  const SLOT_FREE_LEAD_TOOLS: ReadonlySet<string> = new Set([
    'list_agents',
    'agent_status',
    'view_change',
    'get_review_findings',
    'view_workflow',
    'code_map',
    'classify_ticket',
    'merge_change',
    'discard_change',
    'stop_agent',
  ]);

  /** A standing run that is open and holds no slot now: an action on it needs one first. */
  function resumeTargetOf(live: LiveRun): ResumeTarget | undefined {
    const { run } = live.state;
    const ticketId = run.ticketId ?? null;
    if (ticketId === null || deps.isStandingRun?.(run.id) !== true) return undefined;
    if (run.status === 'COMPLETED' || run.status === 'FAILED' || run.status === 'CANCELLED') {
      return undefined;
    }
    const view = { status: run.status, hold: live.state.hold, agents: live.state.agents };
    if (runHoldsSlot(view)) return undefined;
    return { runId: run.id, projectId: run.projectId, ticketId };
  }

  /**
   * Everything a ticket run's creation decides before it writes anything: the engine's own
   * refusals and the guided lead's provider check. Pure and side-effect free, so a Start can run
   * it as a check (P5 review, finding 3) and the creation runs it again.
   */
  function buildTicketRun(input: TicketRunInput) {
    if (closed)
      throw refusalError({ code: 'run-not-active', message: 'The server is shutting down.' });
    const runId = newId();
    // ADR-0044 §6: decided once, here; the run keeps its mode for good (a trigger holds it).
    const standing = deps.standingLead?.serves(input.projectId) === true;
    const autonomy = input.leadAutonomy;
    const guided = autonomy === 'guided' || autonomy === 'open';
    // ADR-0046 §7.1: the hold opens for a standing run of a guided or open project whose
    // playbook the owner did not name. A per-ticket lead, and a project whose lead is off,
    // start at once.
    const planner = input.holdPlanner;
    const holds =
      guided &&
      standing &&
      planner !== undefined &&
      input.playbook?.source !== 'owner' &&
      input.graph?.version === 3;
    const result = createRun(
      {
        runId,
        leadAgentRunId: newId(),
        projectId: input.projectId,
        title: input.title.slice(0, 200),
        budget: input.budget,
        limits: input.limits,
        ticket: {
          ticketId: input.ticketId,
          leadPrompt: input.leadPrompt,
          ...(input.plannerPrompt !== undefined && { plannerPrompt: input.plannerPrompt }),
          ...(input.researcherPrompt !== undefined && {
            researcherPrompt: input.researcherPrompt,
          }),
        },
        ...(input.workflow !== undefined && { workflow: input.workflow }),
        ...(input.reviewLoop !== undefined && { reviewLoop: input.reviewLoop }),
        ...(input.approvals !== undefined && { approvals: input.approvals }),
        ...(input.graph !== undefined && { graph: input.graph }),
        ...(input.graphContext !== undefined && { graphContext: input.graphContext }),
        ...(guided && { leadAutonomy: autonomy }),
        ...(holds && input.graph?.version === 3 && { hold: { floor: input.graph } }),
        registeredProjectIds: projectIds(),
      },
      ctx(),
    );
    if (!result.ok) throw refusalError(result.refusal);
    if (guided) {
      // ADR-0046 §16: a lead on a provider without control tools cannot decide anything, so the
      // run is not started in a mode that promises it can.
      const leadAgent = result.state.agents.find((a) => a.kind === 'lead');
      const adapter = leadAgent === undefined ? undefined : deps.adapters.get(leadAgent.provider);
      if (adapter !== undefined && !adapter.capabilities.leadTools) {
        throw new HttpError(
          409,
          'lead_provider_unsupported',
          "This project lets the lead choose and skip, but the lead's provider cannot offer those tools. Use another provider for the lead, or set the project's lead autonomy to strict.",
        );
      }
    }
    return { runId, standing, guided, autonomy, holds, result };
  }

  /**
   * ADR-0048 §2 (lead decision on the P5 review, finding 1): an action on a run that waits for the
   * owner takes a slot first, through the start queue's own check, and holds it while it is
   * carried out (after it, a run that works again holds its slot by its state). With no slot free,
   * an owner action that can wait (`action`) is kept ahead of new starts and answered as queued;
   * any other is refused (409 `no_slot`). Nothing on the run changed in either case.
   */
  async function withSlot<T>(
    live: LiveRun,
    action: ProjectLeadResumeAction | null,
    fn: () => T | Promise<T>,
  ): Promise<T | ResumeQueuedDto> {
    const gate = deps.slotGate?.();
    const target = gate === undefined ? undefined : resumeTargetOf(live);
    if (gate === undefined || target === undefined) return fn();
    let reservation: SlotReservation | undefined;
    try {
      // Waits for a fresh measure of the host when the facts are missing or older than their
      // cache time: an action is never let through on a guess (P5 verification, N1).
      reservation = await gate.reserveResume(target);
    } catch (error) {
      if (isSlotRefusal(error) && action !== null) {
        countDiagnostic('owner-action-queued');
        return gate.queueResume(target, action);
      }
      if (error instanceof StartRefusal) {
        countDiagnostic('owner-action-no-slot');
        throw new HttpError(
          409,
          error.code === 'resume-waiting' ? 'resume_waiting' : 'no_slot',
          error.message,
        );
      }
      throw error;
    }
    try {
      return await fn();
    } finally {
      reservation?.release();
    }
  }

  /**
   * The one way state changes: engine command → persist → publish → effects. A refusal changes
   * nothing. A persistence failure throws before anything is published or carried out.
   */
  function apply<T>(
    live: LiveRun,
    command: (state: RunState, c: EngineContext) => EngineResult<T>,
  ): Applied<T> {
    if (closed) {
      return {
        ok: false,
        refusal: { code: 'run-not-active', message: 'The server is shutting down.' },
      };
    }
    const prev = live.state;
    const result = command(prev, ctx());
    if (!result.ok) return result;
    if (result.state === prev && result.effects.length === 0) {
      return { ok: true, value: result.value };
    }
    commit(prev, result.state, result.effects);
    live.state = result.state;
    notify('runs-changed', live);
    if (result.effects.some((e) => e.type === 'chat-message')) notify('chat-message', live);
    perform(live, result.effects);
    afterTransition(live, prev);
    afterCommit(prev, live.state, result.effects);
    return { ok: true, value: result.value };
  }

  /** Persists a transition, with the board's own writes (if any) in the same transaction. */
  function commit(
    prev: RunState | null,
    next: RunState,
    effects: readonly EngineEffect[],
    extra?: () => void,
  ): void {
    if (hooks.inCommit === undefined && extra === undefined) {
      store.commit(prev, next, effects);
      return;
    }
    withTransaction(deps.db, () => {
      store.commit(prev, next, effects);
      extra?.();
      hooks.inCommit?.(prev, next);
    });
  }

  /** The board layer reacts after the fact; its failures never undo a committed transition. */
  /** The words of one decision for the ticket's Conversation (ADR-0046 §9): ids and the lead's own reason. */
  function decisionLine(d: RunDecision): string {
    const who = d.by === 'lead' ? 'The project lead' : d.by === 'owner' ? 'You' : 'The app';
    const why = d.reason === '' || d.reason === ADDED_BLOCK_REASON ? '' : ` Reason: ${d.reason}`;
    switch (d.kind) {
      case 'playbook':
        return d.reason === ADDED_BLOCK_REASON
          ? `${who} added the block "${d.subject.label}" to the run.`
          : `${who} ${d.by === 'owner' ? 'started' : 'chose'} the playbook "${d.subject.label}" for this run.${why}`;
      case 'skip':
        return `${who} skipped the block "${d.subject.label}".${why}`;
      case 'repeat':
        return `${who} ran another round of the loop "${d.subject.label}".${why}`;
      case 'classify':
        return `${who} set the ticket type: ${d.subject.label}.${why}`;
      case 'hold-closed':
        return `The wait for the lead's playbook choice ended (${d.subject.label}); the run started with its own playbook.`;
    }
  }

  /** One `system` comment per new decision, in order (ADR-0046 §9). Never throws. */
  function decisionComments(prev: RunState | null, next: RunState): void {
    const ticketId = next.run.ticketId;
    const fresh = (next.decisions ?? []).slice(prev?.decisions?.length ?? 0);
    if (ticketId === null || fresh.length === 0) return;
    for (const decision of fresh) {
      try {
        store.workspaceRepos.comments.insert({
          ticketId,
          runId: next.run.id,
          author: 'app',
          body: decisionLine(decision).slice(0, 8000),
          kind: 'system',
        });
      } catch (error) {
        logger.log('error', 'decision comment not stored', {
          runId: next.run.id,
          ...errorFields(error),
        });
      }
    }
  }

  function afterCommit(
    prev: RunState | null,
    next: RunState,
    effects: readonly EngineEffect[] = [],
  ): void {
    // ADR-0046 §7: a closed hold needs no planner any more.
    if (next.hold === undefined) holdPlanners.delete(next.run.id);
    decisionComments(prev, next);
    // ADR-0044 §8 step 4: the one place run milestones become lead events (never throws).
    deps.standingLead?.observe(prev, next, effects);
    if (hooks.afterCommit === undefined) return;
    try {
      hooks.afterCommit(prev, next);
    } catch (error) {
      logger.log('error', 'board update failed', { runId: next.run.id, ...errorFields(error) });
    }
  }

  function applyOrThrow<T>(
    live: LiveRun,
    command: (state: RunState, c: EngineContext) => EngineResult<T>,
  ): T {
    const result = apply(live, command);
    if (!result.ok) throw refusalError(result.refusal);
    return result.value;
  }

  function perform(live: LiveRun, effects: readonly EngineEffect[]): void {
    const runId = live.state.run.id;
    // ADR-0021 §4: the ticket branch must exist before the lead hears of the plan's approval (or,
    // in separate-planner mode, starts): a lead starts helpers at once, and `start_agent` is
    // refused until `ticketBranchCreated`. The effects after `create-ticket-branch` wait for it;
    // when the creation fails the run is stopped and they are dropped.
    const branchAt = effects.findIndex((e) => e.type === 'create-ticket-branch');
    if (branchAt !== -1) {
      const branchEffect = effects[branchAt];
      const after = effects.slice(branchAt + 1);
      perform(live, effects.slice(0, branchAt));
      if (branchEffect?.type !== 'create-ticket-branch') return;
      track(
        loop.createTicketBranch(live, branchEffect.ticketKey).then((created) => {
          const status = live.state.run.status;
          if (closed || !created || status === 'CANCELLING' || TERMINAL.includes(status)) {
            logger.log('info', 'effects after the ticket branch dropped', {
              runId,
              count: after.length,
            });
            return;
          }
          perform(live, after);
        }),
      );
      return;
    }
    for (const effect of effects) {
      switch (effect.type) {
        case 'start-agent':
          startAgent(live, effect);
          break;
        case 'send-to-agent':
          if (keepForStandingLead(live, effect)) break;
          mailbox.send(live, effect.agentRunId, effect.text, effect.message);
          break;
        case 'interrupt-agent': {
          const handle = live.handles.get(effect.agentRunId);
          // Not awaited: the turn may be parked in a permission callback another effect resolves.
          if (handle !== undefined) track(handle.interrupt());
          break;
        }
        case 'abort-agent': {
          mailbox.discardQueued(live, effect.agentRunId);
          // A launch still waiting for a session slot never starts (ADR-0044 §8 step 3).
          sessions.cancel(effect.agentRunId);
          live.handles.get(effect.agentRunId)?.abort();
          break;
        }
        case 'approval-requested':
          logger.log('info', 'approval requested', { runId, approvalId: effect.approvalId });
          notify('approval-requested', live);
          break;
        case 'resolve-permission': {
          const resolve = permissions.get(effect.approvalId);
          permissions.delete(effect.approvalId);
          resolve?.(effect.decision);
          break;
        }
        case 'chat-message':
        case 'link-session':
          // Stored in the same transaction as the state (RunStore.commit).
          break;
        case 'review-comment':
          // Stored as a ticket comment in the same transaction (RunStore.commit); the board layer
          // publishes the ticket notice.
          logger.log('info', 'review comment stored', { runId, agentRunId: effect.agentRunId });
          break;
        case 'agent-note':
          // ADR-0026 §3: stored in the same transaction (RunStore.commit); no text is logged.
          logger.log('info', 'agent note stored', { runId, agentRunId: effect.agentRunId });
          break;
        case 'record-findings':
          // ADR-0037 §3: stored in the same transaction (RunStore.commit); no text is logged.
          logger.log('info', 'research findings stored', { runId, agentRunId: effect.agentRunId });
          break;
        case 'failure-routed':
          // ADR-0038 §4 (FR-5): a one-line app comment from the app's own records; ids and the
          // kind only in the log.
          appComment(live, failureRoutedComment(live.state, effect));
          logger.log('info', 'failure routed', {
            runId,
            ...(effect.fixerAgentRunId !== null ? { agentRunId: effect.fixerAgentRunId } : {}),
            code: effect.kind,
          });
          break;
        case 'record-test-results':
          // ADR-0038 §1: stored in the same transaction (RunStore.commit); no text is logged.
          logger.log('info', 'test results stored', {
            runId,
            agentRunId: effect.agentRunId,
            code: effect.status,
          });
          break;
        // ADR-0030: the resolver's report, seal and end go to its conflict-resolution operation.
        case 'helper-outcome':
          resolution.onHelperOutcome(effect.agentRunId, effect.outcome, effect.assessment);
          break;
        case 'seal-resolution':
          resolution.sealResolution(live, effect.agentRunId, effect.operationId);
          break;
        case 'resolver-ended':
          resolution.resolverEnded(live, effect.agentRunId, effect.operationId);
          break;
        case 'start-follow-up':
          startFollowUp(live, effect);
          break;
        case 'abort-follow-up':
          sessions.cancel(followUpKey(live));
          live.followUp?.abort();
          break;
        case 'create-review-checkout':
          createReviewCheckout(live, effect);
          break;
        // ADR-0021 review loop: git work on the server, results reported back to the engine.
        case 'seal-change':
          loop.sealChange(live, effect.agentRunId);
          break;
        case 'create-ticket-branch':
          // Handled before the loop: the effects after it wait for the branch.
          break;
        case 'merge-change':
          loop.mergeChange(live, effect);
          break;
        case 'discard-change':
          loop.discardChange(live, effect.agentRunId);
          break;
        // ADR-0027 §5: Checks blocks, run by the check service, results back to the engine.
        case 'run-change-checks':
          loop.runChangeChecks(live, effect);
          break;
        case 'run-branch-checks':
          loop.runBranchChecks(live);
          break;
        case 'change-round':
        case 'change-comment':
          // Stored in the same transaction as the state (RunStore.commit); no text is logged.
          logger.log('info', `${effect.type} stored`, { runId, agentRunId: effect.agentRunId });
          break;
        case 'remove-review-checkout':
          removeReviewCheckout(live, effect.agentRunId);
          break;
        case 'handover-summary':
          // ADR-0024 §3: composed from the records once this transition is committed.
          summaries.schedule(live, { kind: 'handover', note: effect.note });
          break;
        case 'plan-submitted':
        case 'plan-decided':
          // The plan is in the state and stored with it; the board layer publishes the notice.
          logger.log('info', effect.type === 'plan-submitted' ? 'plan submitted' : 'plan decided', {
            runId,
            planId: effect.planId,
          });
          break;
        // ADR-0037 §4: several planners' plan options. The options live with the run until AR-4
        // stores the drafts; the chosen plan is stored like any approved plan (`plan-decided`).
        case 'plan-option-submitted':
          logger.log('info', 'plan option submitted', {
            runId,
            planOptionId: effect.planOptionId,
          });
          break;
        case 'plan-options-ready':
          logger.log('info', 'plan options ready', { runId, count: effect.planOptionIds.length });
          break;
        case 'plan-option-decided':
          logger.log('info', 'plan option decided', {
            runId,
            status: effect.status,
            planId: effect.planId,
            notChosen: effect.notChosen.length,
          });
          break;
        case 'budget-overshoot':
          logger.log('warn', 'agent over budget', {
            runId,
            agentRunId: effect.agentRunId,
            used: effect.used,
            limit: effect.limit,
            overshoot: effect.overshoot,
          });
          break;
        case 'diagnostic':
          counters.diagnostics[effect.code] = (counters.diagnostics[effect.code] ?? 0) + 1;
          logger.log('warn', 'engine diagnostic', {
            runId,
            agentRunId: effect.agentRunId,
            code: effect.code,
          });
          // P-D: the owner reads it on the ticket in plain words (app data only: the role).
          if (effect.code === 'rework-session-replaced') {
            const role = live.state.agents.find((a) => a.id === effect.agentRunId)?.role;
            appComment(live, reworkNewSessionLine(role ?? 'A helper'));
          }
          break;
      }
    }
  }

  function afterTransition(live: LiveRun, prev: RunState): void {
    const status = live.state.run.status;
    if (status === 'CANCELLING' && prev.run.status !== 'CANCELLING') {
      live.cancellingSince = deps.now().getTime();
    }
    if (status === 'CANCELLING') defer(() => maybeCompleteCancellation(live));
    if (status === 'REVIEW' && prev.run.status !== 'REVIEW') {
      defer(() => resolveEmptyReviews(live));
    } else if (status === 'REVIEW') {
      // The tester ends while the run is already in review (ADR-0019): same empty-review rule.
      const pendingBefore = new Set(
        prev.agents.filter((a) => a.review === 'pending').map((a) => a.id),
      );
      if (live.state.agents.some((a) => a.review === 'pending' && !pendingBefore.has(a.id))) {
        defer(() => resolveEmptyReviews(live));
      }
    }
    if (TERMINAL.includes(status) && !TERMINAL.includes(prev.run.status)) {
      removeSkillsPlugin(live.state.run.projectId, live.state.run.id);
      removeSandboxTemp(live.state.run.id);
      // ADR-0043: nothing of an ended run stays in its VM: any agent still held (a start that
      // never finished, say) is stopped, and its read checkout goes.
      for (const [agentRunId, hold] of [...vms]) {
        if (hold.runId === live.state.run.id) releaseVm(agentRunId);
      }
      for (const [agentRunId, hold] of [...readCheckouts]) {
        if (hold.runId === live.state.run.id) releaseVm(agentRunId);
      }
    }
    if (status !== prev.run.status) {
      logger.log('info', 'run status changed', { runId: live.state.run.id, status });
    }
    // ADR-0024 §3: a facts-only summary when a run ends without a handover (or a legacy run
    // reaches review). The handover's own comes from its effect.
    const ended = endTrigger(prev, live.state);
    if (ended !== null) summaries.schedule(live, ended);
    // ADR-0033 §2: messages held for an agent go to it once it can take input again (the engine
    // sends each finish notice itself, ADR-0033 §4).
    mailbox.flush(live);
  }

  function countDiagnostic(code: string): void {
    counters.diagnostics[code] = (counters.diagnostics[code] ?? 0) + 1;
  }

  function maybeCompleteCancellation(live: LiveRun): void {
    if (closed || live.state.run.status !== 'CANCELLING') return;
    if (live.handles.size > 0 || live.starting.size > 0) return;
    apply(live, completeCancellation);
    live.cancellingSince = null;
  }

  /** A helper or tester that never got a worktree has nothing to review: record that, not a fake diff. */
  function resolveEmptyReviews(live: LiveRun): void {
    if (closed || live.state.run.status !== 'REVIEW') return;
    for (const agent of live.state.agents) {
      if (!hasReviewableChange(agent.kind) || agent.review !== 'pending') continue;
      if (live.starting.has(agent.id) || live.workspaces.has(agent.id)) continue;
      if (store.repos.workspaces.getByAgentRun(agent.id) !== undefined) continue;
      apply(live, (s, c) => recordReview(s, agent.id, 'no-changes', c));
    }
  }

  function endWithError(live: LiveRun, agentRunId: string, failure?: ManagedFailureCode): void {
    const finished: ManagedAgentEvent = {
      type: 'finished',
      outcome: 'error',
      reportedCostUsd: null,
      ...(failure !== undefined && { failure }),
    };
    defer(() => {
      apply(live, (s, c) => agentEvent(s, agentRunId, finished, c));
      maybeCompleteCancellation(live);
    });
  }

  /**
   * The agent may still start: the run is open and it was not stopped while its folder, setup or
   * skills were being prepared. Otherwise its queued messages go and a pending cancellation may
   * finish.
   */
  function stillStarting(live: LiveRun, agentRunId: string): boolean {
    const agent = live.state.agents.find((a) => a.id === agentRunId);
    if (!closed && agent?.status === 'STARTING') return true;
    mailbox.discardQueued(live, agentRunId);
    defer(() => maybeCompleteCancellation(live));
    return false;
  }

  /**
   * Where each role starts (ADR-0013 §2, ADR-0019): the lead and the planner read the owner's
   * project in place; the reviewer reads its temporary checkout of the main branch; helpers and
   * the tester work in their own worktree, made from the current main branch.
   */
  /**
   * The lead's start brief ends with its workflow in words, which the turn's brief already shows
   * from the live state: say so there instead of telling it twice.
   */
  function withoutWorkflowSection(state: RunState, prompt: string): string {
    try {
      const section = `\n\n${YOUR_WORKFLOW_HEADING}\n${workflowWords(state)}`;
      return prompt.includes(section) ? prompt.replace(section, '') : prompt;
    } catch {
      return prompt;
    }
  }

  /** Keeps one engine text for the standing lead's next turn (content is never logged). */
  function noteForStandingLead(
    live: LiveRun,
    notice: { origin: NoticeOrigin; from?: string; text: string },
  ): void {
    const { seq, dropped } = pushNotice(live.standingNotices, live.standingNoticeSeq, notice);
    live.standingNoticeSeq = seq;
    if (dropped > 0) countDiagnostic('lead-notice-dropped');
  }

  /**
   * ADR-0046 §12: a text for the lead of a run made for the standing lead: an engine notice, a
   * specialist's question, the approved plan, or what the owner wrote to the run. That lead has no
   * session here to receive it, so the text waits for its next turn instead of being queued for an
   * agent that never starts or dropped. Returns true when it was kept.
   */
  function keepForStandingLead(
    live: LiveRun,
    effect: Extract<EngineEffect, { type: 'send-to-agent' }>,
  ): boolean {
    const target = live.state.agents.find((a) => a.id === effect.agentRunId);
    if (target?.kind !== 'lead' || deps.isStandingRun?.(live.state.run.id) !== true) return false;
    // A helper's own words (ADR-0033 `question` and `message` kinds) are data to the lead; what the
    // engine says (and the owner's chat text) is read as directions, as a lead of its own reads it.
    const author =
      effect.message === undefined || effect.message.from === 'engine'
        ? undefined
        : live.state.agents.find((a) => a.id === effect.message?.from);
    noteForStandingLead(
      live,
      author === undefined
        ? { origin: 'engine', text: effect.text }
        : { origin: 'agent', from: `${author.role} (agentId ${author.id})`, text: effect.text },
    );
    // The message is as good as delivered: the lead reads it in its next turn's brief. Without
    // this the run's message record would leave out every message to a standing run's lead.
    mailbox.keptForStandingLead(live, effect.agentRunId, effect.text, effect.message);
    return true;
  }

  function startAgent(live: LiveRun, effect: Extract<EngineEffect, { type: 'start-agent' }>): void {
    const runId = live.state.run.id;
    const agentRunId = effect.agentRunId;
    const project = deps.repos.projects.getById(live.state.run.projectId);
    if (project === undefined) {
      logger.log('warn', 'agent start failed', { runId, agentRunId, code: 'unavailable' });
      endWithError(live, agentRunId);
      return;
    }
    // ADR-0031 §2: before any folder is made, an agent whose provider has no adapter ends.
    if (adapterOf(live, agentRunId) === undefined) {
      refuseNoAdapter(live, agentRunId);
      return;
    }
    // ADR-0044 §6, §8 step 4: a run made for the standing lead has no session of its own for the
    // lead; the standing lead's turns serve it (`startLeadTurn`). The run keeps this mode.
    if (effect.kind === 'lead' && deps.isStandingRun?.(runId) === true) {
      // What a lead of its own would start with (the ticket, research findings, the approved
      // plan) goes to the standing lead's next turn instead (ADR-0046 §12).
      noteForStandingLead(live, {
        origin: 'engine',
        text: `The brief a lead of its own would start with:\n${withoutWorkflowSection(live.state, effect.prompt)}`,
      });
      countDiagnostic('lead-served-by-standing-lead');
      logger.log('info', 'run lead served by the standing lead', { runId, agentRunId });
      // The lead row stands for the project lead on this run: say so, not "starting".
      defer(() => {
        apply(live, (s, c) => serveLeadByProjectLead(s, agentRunId, c));
      });
      return;
    }
    const kind = effect.kind;
    const base = {
      agentRunId,
      kind,
      prompt: kind === 'lead' ? withTicketSummary(live, effect.prompt) : effect.prompt,
      model: effect.model,
      effort: effect.effort,
    };
    // ADR-0043: a project with a VM runs every agent in it; its folders are read from there.
    const inVm = projectUsesVm(project.id);
    // ADR-0037 §3: a researcher reads the owner's tree like the planner, with no worktree.
    // With a VM (ADR-0043) all three read a checkout in the project's VM folder instead, since the
    // VM cannot see the owner's checkout.
    if (kind === 'lead' || kind === 'planner' || kind === 'researcher') {
      if (
        !inVm &&
        hooks.agentSetup === undefined &&
        effect.skills === undefined &&
        effect.agent === undefined &&
        ticketAttachments(live).length === 0
      ) {
        launch(live, { ...base, cwd: project.rootPath, setup: NO_SETUP });
        return;
      }
      live.starting.add(agentRunId);
      track(
        (async () => {
          const setup = await setupFor(live);
          let cwd = project.rootPath;
          if (inVm) {
            const checkout = await readCheckoutFor(live, project, agentRunId);
            if ('reason' in checkout) {
              live.starting.delete(agentRunId);
              refuseVm(live, agentRunId, checkout.reason);
              return;
            }
            cwd = checkout.cwd;
          }
          const plugin = await pluginFor(live, project.rootPath, effect, inVm);
          const agentFile = await agentFileFor(live, project.rootPath, effect);
          // ADR-0026 §4: the lead's and planner's copies are outside the owner's checkout (the
          // run's folder), readable without asking (`readOnlyDirs`).
          const copies = await withAttachments(
            live,
            agentRunId,
            kind,
            cwd,
            project.rootPath,
            base.prompt,
            inVm,
          );
          const placed = await vmFor(live, agentRunId, cwd, inVm);
          live.starting.delete(agentRunId);
          if (!stillStarting(live, agentRunId)) {
            releaseVm(agentRunId);
            return;
          }
          if (placed !== undefined && !placed.ok) {
            refuseVm(live, agentRunId, placed.reason);
            return;
          }
          launch(live, {
            ...base,
            prompt: copies.prompt,
            readOnlyDirs: copies.readOnlyDirs,
            cwd,
            setup,
            plugin,
            agentFile,
            ...(placed?.ok === true && { vm: placed.vm }),
          });
        })(),
      );
      return;
    }
    if (kind === 'reviewer') {
      live.starting.add(agentRunId);
      track(
        (async () => {
          const checkout = await (live.reviewCheckouts.get(agentRunId) ?? Promise.resolve(null));
          if (checkout === null) {
            live.starting.delete(agentRunId);
            mailbox.discardQueued(live, agentRunId);
            logger.log('warn', 'agent start failed', { runId, agentRunId, code: 'no-checkout' });
            endWithError(live, agentRunId);
            return;
          }
          const setup = await setupFor(live);
          const plugin = await pluginFor(live, project.rootPath, effect, inVm);
          const agentFile = await agentFileFor(live, project.rootPath, effect);
          const brief =
            effect.reviewScope === 'change'
              ? await changeReviewerPrompt(live, agentRunId, effect.prompt)
              : effect.prompt;
          const { prompt } = await withAttachments(
            live,
            agentRunId,
            kind,
            checkout.cwd,
            project.rootPath,
            brief,
            inVm,
          );
          const placed = await vmFor(live, agentRunId, checkout.cwd, inVm);
          live.starting.delete(agentRunId);
          if (!stillStarting(live, agentRunId)) {
            releaseVm(agentRunId);
            return;
          }
          if (placed !== undefined && !placed.ok) {
            refuseVm(live, agentRunId, placed.reason);
            return;
          }
          launch(live, {
            ...base,
            prompt,
            cwd: checkout.cwd,
            setup,
            plugin,
            agentFile,
            reviewScope: effect.reviewScope,
            ...(placed?.ok === true && { vm: placed.vm }),
          });
        })(),
      );
      return;
    }
    const worker = live.state.agents.find((a) => a.id === agentRunId);
    // Depth 2 (ADR-0013 amendment): the engine marks the helper; the server checks the rule again.
    // The tester never starts helpers (ADR-0019).
    const canStartHelpers =
      kind === 'worker' &&
      effect.canStartHelpers === true &&
      worker !== undefined &&
      runLimits(live.state).maxDepth === HARD_MAX_DEPTH &&
      agentDepth(live.state, worker) === 1;
    const prompt = canStartHelpers ? `${effect.prompt}\n\n${PARENT_HELPER_NOTE}` : effect.prompt;

    if (effect.rework !== undefined) {
      reworkAgent(live, effect, project.rootPath);
      return;
    }

    live.starting.add(agentRunId);
    track(
      (async () => {
        let ws: Workspace;
        try {
          let options = fromTicketBranch(live, effect.fromBranch);
          if (effect.resolution !== undefined) {
            // ADR-0030: the operation's pinned tip with its target merged in, conflicts left.
            const prepared = resolution.workspaceOptions(effect.resolution.operationId);
            if (prepared === undefined) {
              throw new WorkspaceError('invalid-workspace', 'The conflict resolution is over');
            }
            options = prepared;
          }
          ws = await deps.workspaces.create(project.rootPath, runId, agentRunId, {
            ...options,
            projectId: project.id,
          });
        } catch (error) {
          live.starting.delete(agentRunId);
          mailbox.discardQueued(live, agentRunId);
          logger.log('warn', 'agent start failed', {
            runId,
            agentRunId,
            code: error instanceof WorkspaceError ? error.code : errorFields(error).errorName,
          });
          endWithError(live, agentRunId);
          return;
        }
        try {
          store.repos.workspaces.insert({
            runId,
            agentRunId,
            worktreePath: ws.path,
            branch: ws.branch,
            baseBranch: ws.baseBranch,
            baseCommit: ws.baseCommit,
          });
        } catch (error) {
          // Without a record the worktree could never be reviewed: remove it and fail the agent.
          logger.log('error', 'workspace record failed', {
            runId,
            agentRunId,
            ...errorFields(error),
          });
          await deps.workspaces.discard(ws).catch(() => undefined);
          live.starting.delete(agentRunId);
          mailbox.discardQueued(live, agentRunId);
          endWithError(live, agentRunId);
          return;
        }
        live.workspaces.set(agentRunId, ws);
        // ADR-0027 §1: the project's setup runs in the new worktree before the agent starts.
        let briefLines: string[] = [];
        if (hooks.setupWorktree !== undefined) {
          const prepared = await hooks
            .setupWorktree({
              runId,
              agentRunId,
              projectId: project.id,
              cwd: ws.cwd,
              commit: ws.baseCommit,
            })
            .catch((error: unknown): WorktreeSetup => {
              logger.log('warn', 'worktree setup failed', {
                runId,
                agentRunId,
                ...errorFields(error),
              });
              return { ok: false, reason: 'The project setup could not run.' };
            });
          if (!prepared.ok) {
            live.starting.delete(agentRunId);
            mailbox.discardQueued(live, agentRunId);
            const role = live.state.agents.find((a) => a.id === agentRunId)?.role ?? 'A helper';
            logger.log('info', 'agent not started: setup did not pass', { runId, agentRunId });
            defer(() => {
              const failure = {
                reason: prepared.reason,
                ...(prepared.outputTail !== undefined && { outputTail: prepared.outputTail }),
              };
              const applied = apply(live, (s, c) => agentSetupFailed(s, agentRunId, failure, c));
              // The ticket says why too (app data: the step's name and how it ended).
              if (applied.ok) appComment(live, `${role} did not start: ${prepared.reason}`);
              maybeCompleteCancellation(live);
            });
            return;
          }
          briefLines = setupBriefLines(prepared);
        }
        const setup = await setupFor(live);
        const plugin = await pluginFor(live, project.rootPath, effect, inVm);
        // From the owner's checkout (`project.rootPath`), never the helper's own worktree.
        const agentFile = await agentFileFor(live, project.rootPath, effect);
        const placed = await vmFor(live, agentRunId, ws.cwd, inVm);
        // ADR-0043: in a VM there is no OS sandbox (the VM is the boundary), so no sandbox paths
        // are prepared; the block's Full auto still picks the permission mode.
        const protection =
          placed === undefined
            ? await protectionFor(live, agentRunId, ws)
            : vmProtectionFor(live, agentRunId);
        const briefed = withBriefLines(prompt, briefLines);
        const withCopies = (
          await withAttachments(live, agentRunId, kind, ws.cwd, project.rootPath, briefed, inVm)
        ).prompt;
        live.starting.delete(agentRunId);
        // Stopped while its worktree was being made: the worktree stays for review or discard.
        if (!stillStarting(live, agentRunId)) {
          releaseVm(agentRunId);
          return;
        }
        if (placed !== undefined && !placed.ok) {
          refuseVm(live, agentRunId, placed.reason);
          return;
        }
        if (protection === null) {
          mailbox.discardQueued(live, agentRunId);
          endWithError(live, agentRunId);
          return;
        }
        launch(live, {
          ...base,
          prompt: withCopies,
          cwd: ws.cwd,
          setup,
          plugin,
          agentFile,
          canStartHelpers,
          protection,
          startingPoints: effect.startingPoints,
          ...(placed?.ok === true && { vm: placed.vm }),
        });
      })(),
    );
  }

  /** The owner's attachments on the run's ticket (ADR-0026 §4); none for a run without one. */
  function ticketAttachments(live: LiveRun): Attachment[] {
    const ticketId = live.state.run.ticketId;
    return ticketId === null ? [] : store.workspaceRepos.attachments.listForTicket(ticketId);
  }

  /**
   * The run's folder of attachment copies (ADR-0026 §4), or one agent's folder in it: the lead
   * and the planner each get their own.
   */
  function runAttachmentsDir(runId: string, agentRunId?: string): string {
    const all = join(deps.dataDir, 'runs', runId, RUN_ATTACHMENTS_DIR);
    return agentRunId === undefined ? all : join(all, agentRunId);
  }

  /**
   * ADR-0026 §4: places read-only copies of the ticket's attachments for one agent (see
   * `attachments/agent-copies.ts`) and adds their names and paths to its brief. Never inside the
   * owner's checkout. The lead and the planner read the owner's checkout in place, so theirs go
   * in the run's folder (one per agent), which they may read without asking (`readOnlyDirs`). A
   * failure to copy never blocks the start: the brief simply has no attachments.
   */
  async function withAttachments(
    live: LiveRun,
    agentRunId: string,
    kind: RunAgentKind,
    cwd: string,
    projectRoot: string,
    prompt: string,
    inVm = false,
  ): Promise<{ prompt: string; readOnlyDirs?: string[] }> {
    const list = ticketAttachments(live);
    if (list.length === 0) return { prompt };
    const inRunFolder = kind === 'lead' || kind === 'planner' || kind === 'researcher';
    try {
      // ADR-0043: a VM project's copies are placed in its VM folder (see `vmAttachments`).
      if (inVm) return await vmAttachments(live, agentRunId, cwd, prompt, list, inRunFolder);
      const dir = inRunFolder
        ? runAttachmentsDir(live.state.run.id, agentRunId)
        : join(cwd, AGENT_ATTACHMENTS_DIR);
      if (isPathInside(projectRoot, dir)) return { prompt };
      const copies = await placeAgentCopies(attachmentFiles, list, dir, {
        gitignore: !inRunFolder,
      });
      const brief = attachmentsBrief(copies);
      if (brief === '') return { prompt };
      return {
        prompt: `${prompt}\n\n${brief}`,
        ...(inRunFolder && { readOnlyDirs: [dir] }),
      };
    } catch (error) {
      countDiagnostic('attachments-unavailable');
      logger.log('warn', 'attachment copies failed', {
        runId: live.state.run.id,
        kind,
        ...errorFields(error),
      });
      return { prompt };
    }
  }

  /**
   * ADR-0043: a VM project's attachment copies. The VM sees only its project folder, and its
   * agents can change any folder there at any moment, so the copies are made in a host-only stage
   * folder and moved, in one checked rename, to a new randomly named folder:
   * `<vm folder>/runs/<run>/attachments/<agent>/<uuid>` for the lead, planner and researcher
   * (read without asking), `<cwd>/.acp-attachments/<uuid>` for the others (never sealed).
   */
  async function vmAttachments(
    live: LiveRun,
    agentRunId: string,
    cwd: string,
    prompt: string,
    list: readonly Attachment[],
    inRunFolder: boolean,
  ): Promise<{ prompt: string; readOnlyDirs?: string[] }> {
    const { projectId, id: runId } = live.state.run;
    const placer = await deps.workspaces.vmPlacer(projectId);
    if (placer === undefined) {
      throw new WorkspaceError('invalid-workspace', 'The project has no VM folder');
    }
    let parent: string;
    if (inRunFolder) {
      const folder = await deps.workspaces.vmRunFolder(projectId, runId, [
        RUN_ATTACHMENTS_DIR,
        agentRunId,
      ]);
      if (folder === undefined) {
        throw new WorkspaceError('invalid-workspace', 'The project has no VM folder');
      }
      parent = folder.path;
    } else {
      parent = await placer.childDir(cwd, AGENT_ATTACHMENTS_DIR);
    }
    const staged = join(await placer.stage(), 'copies');
    const copies = await placeAgentCopies(attachmentFiles, list, staged, {
      gitignore: !inRunFolder,
    });
    if (copies.length === 0) return { prompt };
    const dir = await placer.place(staged, parent, randomUUID());
    const brief = attachmentsBrief(
      copies.map((c) => ({ ...c, path: join(dir, relative(staged, c.path)) })),
    );
    return {
      prompt: `${prompt}\n\n${brief}`,
      ...(inRunFolder && { readOnlyDirs: [dir] }),
    };
  }

  /**
   * ADR-0026 §2: a later run's lead starts with the ticket's latest summary from an earlier run,
   * so the summary it hands over covers the whole ticket. Text the lead wrote for the ticket
   * (capped at MAX_TICKET_SUMMARY_CHARS), never conversation.
   */
  function withTicketSummary(live: LiveRun, prompt: string): string {
    const ticketId = live.state.run.ticketId;
    if (ticketId === null) return prompt;
    const earlier = store.workspaceRepos.comments
      .listForTicket(ticketId)
      .filter((c) => c.kind === 'ticket-summary' && c.runId !== live.state.run.id)
      .at(-1);
    if (earlier === undefined) return prompt;
    return `${prompt}\n\n${TICKET_SUMMARY_SO_FAR}\n${earlier.body}`;
  }

  /**
   * ADR-0021: where a worker's or tester's worktree starts: the ticket branch's recorded tip when
   * the engine names it (`start-agent.fromBranch`), else the project's HEAD (legacy runs).
   */
  function fromTicketBranch(
    live: LiveRun,
    branch: string | undefined,
  ): { from?: { branch: string; commit: string } } {
    if (branch === undefined) return {};
    const row = store.loopRepos.ticketBranches.getByRun(live.state.run.id);
    // The engine and the record agree on the name; a mismatch fails the start (never main).
    if (row === undefined || row.branch !== branch || row.state !== 'open') {
      return { from: { branch, commit: '' } };
    }
    return { from: { branch, commit: row.headCommit } };
  }

  /**
   * A rework turn (ADR-0021 §3): the same helper in its own worktree, resuming its session, with
   * the lead's or owner's comments as the prompt. Never with `canStartHelpers`.
   */
  function reworkAgent(
    live: LiveRun,
    effect: Extract<EngineEffect, { type: 'start-agent' }>,
    projectRoot: string,
  ): void {
    const runId = live.state.run.id;
    const agentRunId = effect.agentRunId;
    live.starting.add(agentRunId);
    track(
      (async () => {
        const row = store.repos.workspaces.getByAgentRun(agentRunId);
        let ws: Workspace | undefined;
        try {
          ws =
            row !== undefined && row.state === 'active' ? await workspaceFor(live, row) : undefined;
        } catch (error) {
          logger.log('warn', 'rework workspace unavailable', {
            runId,
            agentRunId,
            ...errorFields(error),
          });
        }
        if (ws === undefined) {
          live.starting.delete(agentRunId);
          mailbox.discardQueued(live, agentRunId);
          logger.log('warn', 'agent start failed', { runId, agentRunId, code: 'no-worktree' });
          endWithError(live, agentRunId);
          return;
        }
        // ADR-0043: a rework turn runs in the VM like the first turn did, in the same folder.
        const inVm = projectUsesVm(live.state.run.projectId);
        if (inVm) {
          try {
            // A tree left behind its branch by a failed write-back is written again first.
            await deps.workspaces.syncVmTree(ws);
          } catch (error) {
            live.starting.delete(agentRunId);
            mailbox.discardQueued(live, agentRunId);
            countDiagnostic('vm-tree-behind');
            logger.log('warn', 'agent start failed', {
              runId,
              agentRunId,
              code: 'vm-tree-behind',
              ...errorFields(error),
            });
            endWithError(live, agentRunId);
            return;
          }
        }
        const setup = await setupFor(live);
        const plugin = await pluginFor(live, projectRoot, effect, inVm);
        const agentFile = await agentFileFor(live, projectRoot, effect);
        const placed = await vmFor(live, agentRunId, ws.cwd, inVm);
        const protection =
          placed === undefined
            ? await protectionFor(live, agentRunId, ws)
            : vmProtectionFor(live, agentRunId);
        const { prompt } = await withAttachments(
          live,
          agentRunId,
          effect.kind,
          ws.cwd,
          projectRoot,
          effect.prompt,
          inVm,
        );
        live.starting.delete(agentRunId);
        if (!stillStarting(live, agentRunId)) {
          releaseVm(agentRunId);
          return;
        }
        if (placed !== undefined && !placed.ok) {
          refuseVm(live, agentRunId, placed.reason);
          return;
        }
        if (protection === null) {
          mailbox.discardQueued(live, agentRunId);
          endWithError(live, agentRunId);
          return;
        }
        launch(live, {
          agentRunId,
          kind: effect.kind,
          prompt,
          model: effect.model,
          effort: effect.effort,
          cwd: ws.cwd,
          setup,
          plugin,
          agentFile,
          rework: effect.rework,
          protection,
          startingPoints: effect.startingPoints,
          ...(placed?.ok === true && { vm: placed.vm }),
        });
      })(),
    );
  }

  /**
   * A change reviewer's brief plus the change as a diff against the ticket branch, at most
   * 64 KiB (ADR-0021 §3). Sent to the agent, never stored or logged.
   */
  async function changeReviewerPrompt(
    live: LiveRun,
    reviewerId: string,
    brief: string,
  ): Promise<string> {
    const helperId = live.state.agents.find((a) => a.id === reviewerId)?.reviewsAgentRunId;
    if (helperId === undefined) return brief;
    const change = await loop.changeDiff(live, helperId, REVIEWER_DIFF_MAX_BYTES);
    if (change === null || change.diff.trim() === '') {
      return `${brief}\n\nNo diff could be read for this change; read the files in your folder.`;
    }
    const cut = change.truncated ? ' (cut at 64 KiB; read the rest in your folder)' : '';
    return `${brief}\n\nThe change, as a diff against the ticket branch${cut}:\n\n${change.diff}`;
  }

  /**
   * The run's skills plugin for this agent (ADR-0019 §4), copied from the project's checkout.
   * Never rejects: a skill that cannot be copied is left out and counted, and the agent starts
   * without it.
   */
  async function pluginFor(
    live: LiveRun,
    projectRoot: string,
    effect: Extract<EngineEffect, { type: 'start-agent' }>,
    inVm = false,
  ): Promise<{ path: string; skills: readonly string[] } | undefined> {
    const wanted = effect.skills ?? [];
    if (wanted.length === 0) return undefined;
    const runId = live.state.run.id;
    try {
      // ADR-0043: a VM project's plugin goes in its VM folder, where the VM can read it.
      let into: SkillsPluginTarget | undefined;
      if (inVm) {
        const folder = await deps.workspaces.vmRunFolder(live.state.run.projectId, runId);
        if (folder === undefined) {
          throw new WorkspaceError('invalid-workspace', 'The project has no VM folder');
        }
        into = { dir: folder.path, stage: folder.stage, place: folder.place };
      }
      const built = await skillsPlugins.build({
        runId,
        projectRoot,
        skills: wanted,
        ...(into !== undefined && { into }),
      });
      if (built.refused.length > 0) {
        counters.diagnostics['skill-unavailable'] =
          (counters.diagnostics['skill-unavailable'] ?? 0) + built.refused.length;
        logger.log('warn', 'project skill unavailable', {
          runId,
          agentRunId: effect.agentRunId,
          count: built.refused.length,
        });
      }
      if (built.skills.length === 0) return undefined;
      return { path: built.path, skills: built.skills.map(pluginSkillName) };
    } catch (error) {
      countDiagnostic('skills-plugin-failed');
      logger.log('warn', 'skills plugin failed', {
        runId,
        agentRunId: effect.agentRunId,
        ...errorFields(error),
      });
      return undefined;
    }
  }

  /**
   * The stage's project agent file for this agent (ADR-0019 §6), read from the owner's project
   * checkout. Never rejects: a missing, unsafe, oversize or unparsable file is counted and logged
   * by reason (never its contents), and the agent starts without a profile.
   */
  async function agentFileFor(
    live: LiveRun,
    projectRoot: string,
    effect: { agentRunId: string; agent?: string },
  ): Promise<{ profile: AgentProfile; model: string | null } | undefined> {
    const name = effect.agent;
    if (name === undefined) return undefined;
    const runId = live.state.run.id;
    try {
      const read = await agentProfiles.read(projectRoot, name);
      if (read.ok) return { profile: read.profile, model: read.model };
      countDiagnostic('agent-file-unavailable');
      logger.log('warn', 'project agent file unavailable', {
        runId,
        agentRunId: effect.agentRunId,
        // A slug (`SkillNameSchema`) from the owner's workflow, not free text.
        agentFile: name,
        problem: read.problem,
      });
      return undefined;
    } catch (error) {
      countDiagnostic('agent-file-unavailable');
      logger.log('warn', 'project agent file unavailable', {
        runId,
        agentRunId: effect.agentRunId,
        problem: 'unreadable',
        ...errorFields(error),
      });
      return undefined;
    }
  }

  /** What the engine needs to know about a run's follow-up chat (ADR-0020). */
  function followUpFacts(live: LiveRun): FollowUpFacts {
    const lead = live.state.agents.find((a) => a.kind === 'lead');
    const link =
      lead === undefined
        ? undefined
        : store.repos.agentRunSessions
            .listForAgentRun(lead.id)
            // ADR-0031 §7: only a session of the lead's own provider can be resumed.
            .find((l) => l.provider === lead.provider && l.relation === 'primary');
    return {
      // ADR-0031 §7: a follow-up runs only on the lead's own provider.
      managed: deps.enabled && lead !== undefined && deps.adapters.has(lead.provider),
      leadSessionId: link?.providerSessionId ?? null,
      leadProcessActive:
        lead !== undefined && (live.handles.has(lead.id) || live.starting.has(lead.id)),
    };
  }

  function hasFollowUpTurn(live: LiveRun): boolean {
    return (live.state.followUp?.turn ?? null) !== null;
  }

  /** The scheduler key of the run's follow-up turn, which waits for a slot like an agent. */
  function followUpKey(live: LiveRun): string {
    return `follow-up:${live.state.run.id}`;
  }

  /** Ends the turn under way when it could not start at all: not a gone session. */
  function endFollowUp(live: LiveRun): void {
    const finished: ManagedAgentEvent = {
      type: 'finished',
      outcome: 'cancelled',
      reportedCostUsd: null,
    };
    defer(() => {
      if (hasFollowUpTurn(live)) apply(live, (s, c) => followUpEvent(s, finished, c));
    });
  }

  /** ADR-0043: a follow-up turn that could not be placed in its VM ends; the ticket says why. */
  function refuseFollowUpVm(live: LiveRun, agentRunId: string, reason: string): void {
    countDiagnostic('vm-unavailable');
    logger.log('warn', 'follow-up start failed', {
      runId: live.state.run.id,
      code: 'vm-unavailable',
    });
    releaseVm(agentRunId);
    appComment(live, `The lead's follow-up answer did not start: ${reason}`);
    endFollowUp(live);
  }

  /**
   * `start-follow-up` (ADR-0020): resumes the ended lead's saved session in the project root, where
   * the lead ran, with the lead's project context and stage agent file (whose tools only narrow
   * further), answers-only. No lead tools and no skills: the adapter gives it no control-plane
   * tool at all.
   */
  function startFollowUp(
    live: LiveRun,
    effect: Extract<EngineEffect, { type: 'start-follow-up' }>,
  ): void {
    const runId = live.state.run.id;
    const project = deps.repos.projects.getById(live.state.run.projectId);
    // ADR-0031 §7: the lead's own provider resumes its session; never another one.
    const adapter = deps.adapters.get(effect.provider);
    if (project === undefined || adapter === undefined) {
      logger.log('warn', 'follow-up start failed', {
        runId,
        code: adapter === undefined ? 'provider-unavailable' : 'unavailable',
        provider: effect.provider,
      });
      endFollowUp(live);
      return;
    }
    track(
      (async () => {
        const available = await checkAvailability(adapter);
        if (!available.ok) {
          logger.log('warn', 'follow-up start failed', {
            runId,
            code: 'provider-unavailable',
            provider: effect.provider,
          });
          endFollowUp(live);
          return;
        }
        const setup = await setupFor(live);
        const agentFile = await agentFileFor(live, project.rootPath, effect);
        // CX-3b: the follow-up turn is denied the same reads as the lead's own turns.
        const denied = adapter.capabilities.denyRead ? await loadDenyReadList() : null;
        const turn = live.state.followUp?.turn ?? null;
        if (closed || turn === null) return;
        if (turn.aborting) {
          endFollowUp(live);
          return;
        }
        // ADR-0043: a project with a VM answers in it too, in a fresh read checkout of the project
        // in its VM folder (always the same folder for this agent, so its session resumes).
        const inVm = projectUsesVm(project.id);
        let cwd = project.rootPath;
        if (inVm) {
          const checkout = await readCheckoutFor(live, project, effect.agentRunId);
          if ('reason' in checkout) {
            refuseFollowUpVm(live, effect.agentRunId, checkout.reason);
            return;
          }
          cwd = checkout.cwd;
        }
        const placed = await vmFor(live, effect.agentRunId, cwd, inVm);
        // Stopped, or the app closed, while the VM was being made.
        if (closed || (live.state.followUp?.turn ?? null) === null) {
          releaseVm(effect.agentRunId);
          return;
        }
        if (live.state.followUp?.turn?.aborting === true) {
          releaseVm(effect.agentRunId);
          endFollowUp(live);
          return;
        }
        if (placed !== undefined && !placed.ok) {
          refuseFollowUpVm(live, effect.agentRunId, placed.reason);
          return;
        }
        // ADR-0033 §2: what was held for the ended lead comes with this turn, oldest first.
        const held = mailbox.takeHeld(live, effect.agentRunId);
        const spec: ManagedAgentSpec = {
          agentRunId: effect.agentRunId,
          kind: 'lead',
          cwd,
          prompt: held.length === 0 ? effect.prompt : `${heldBlock(held)}\n\n${effect.prompt}`,
          model: resolveAgentModel({
            stage: effect.model,
            agentFile: agentFile?.model,
            project: setup.model,
            provider: effect.provider,
          }),
          followUp: { resumeSessionId: effect.resumeSessionId },
        };
        if (placed?.ok === true) spec.vm = placed.vm;
        if (setup.context.trim() !== '') spec.context = setup.context;
        const repoMap = repoMapFor(live);
        if (repoMap !== undefined) spec.repoMap = repoMap;
        // ADR-0034 §4: a follow-up turn's one control-plane tool is the read-only code map; the
        // handler refuses anything else, whatever the adapter offers.
        // Only for a provider that can offer tools (else the turn would be refused for it).
        const leadId = effect.agentRunId;
        if (adapter.capabilities.leadTools) {
          spec.leadTools = (name, toolInput) =>
            name === 'code_map'
              ? leadTool(live, leadId, name, toolInput)
              : Promise.reject(new Error(FOLLOW_UP_READ_ONLY_MESSAGE));
        }
        // ADR-0028 §1: the lead node's effort, as for its own turns.
        if (effect.effort !== undefined) spec.effort = effect.effort;
        if (agentFile !== undefined) spec.profile = agentFile.profile;
        if (denied === undefined) {
          logger.log('warn', 'follow-up start failed', { runId, code: 'deny-read' });
          releaseVm(effect.agentRunId);
          endFollowUp(live);
          return;
        }
        if (denied !== null) spec.denyRead = [...denied];
        const refusal = capabilityRefusal(spec, adapter.capabilities, effect.provider);
        if (refusal !== null) {
          countDiagnostic(`capability-refused-${refusal.code}`);
          logger.log('warn', 'follow-up start failed', { runId, code: refusal.code });
          releaseVm(effect.agentRunId);
          endFollowUp(live);
          return;
        }
        if (vmPlacementChanged(project.id, placed?.ok === true)) {
          refuseFollowUpVm(live, effect.agentRunId, VM_CHANGED_REASON);
          return;
        }
        // ADR-0044 §8 step 3: the turn takes a session slot like any other launch. A turn that
        // waits is not a task in flight (`idle` does not wait for it); a stop ends the wait.
        const begin = (slot: SessionSlot | null): void => {
          const waiting = live.state.followUp?.turn ?? null;
          if (slot === null || closed || waiting === null || waiting.aborting) {
            slot?.release();
            releaseVm(effect.agentRunId);
            if (!closed) endFollowUp(live);
            return;
          }
          let handle: ManagedAgentHandle;
          try {
            handle = adapter.start(spec, {
              requestPermission: () => {
                countDiagnostic('follow-up-tool-denied');
                logger.log('info', 'follow-up tool use denied', { runId });
                return Promise.resolve({ allow: false, message: FOLLOW_UP_READ_ONLY_MESSAGE });
              },
            });
          } catch (error) {
            logger.log('warn', 'follow-up start failed', { runId, ...errorFields(error) });
            releaseVm(effect.agentRunId);
            endSession(slot, effect.agentRunId);
            endFollowUp(live);
            return;
          }
          live.followUp = handle;
          logger.log('info', 'follow-up turn started', { runId, agentRunId: effect.agentRunId });
          const usage = {
            provider: effect.provider,
            cwd: spec.cwd,
            model: spec.model,
            inVm: spec.vm !== undefined,
          };
          const pumping = pumpFollowUp(live, handle, usage, effect.agentRunId, slot).catch(
            (error: unknown) => {
              logger.log('error', 'follow-up pump failed', errorFields(error));
            },
          );
          pumps.add(pumping);
          void pumping.finally(() => pumps.delete(pumping));
        };
        const ticket = sessions.acquire({
          class: 'root',
          key: followUpKey(live),
          group: runId,
        });
        if (ticket.slot !== undefined) {
          begin(ticket.slot);
        } else {
          countDiagnostic('session-slot-wait');
          ticket.granted.then(begin).catch((error: unknown) => {
            logger.log('error', 'follow-up start failed', { runId, ...errorFields(error) });
          });
        }
      })(),
    );
  }

  /**
   * The follow-up turn's events go to the engine's follow-up command, never to `agentEvent`: the
   * lead's agent record stays as it ended. A stream that ends without `finished` (or throws) ended
   * in an error, which before any answer means the resume failed (the session is gone).
   */
  async function pumpFollowUp(
    live: LiveRun,
    handle: ManagedAgentHandle,
    usage: UsageSource,
    agentRunId: string,
    slot: SessionSlot,
  ): Promise<void> {
    const runId = live.state.run.id;
    const record = usageRecorder(runId, usage);
    try {
      for await (const event of handle.events) {
        if (closed) break;
        record(event);
        const result = apply(live, (s, c) => followUpEvent(s, event, c));
        if (!result.ok) {
          logger.log('warn', 'follow-up event refused', { runId, code: result.refusal.code });
        }
      }
    } catch (error) {
      logger.log('warn', 'follow-up stream failed', { runId, ...errorFields(error) });
    }
    if (live.followUp === handle) {
      live.followUp = undefined;
      // ADR-0043: the turn is over; its VM process group and read checkout go.
      releaseVm(agentRunId);
    }
    endSession(slot, agentRunId);
    if (closed) return;
    if (hasFollowUpTurn(live)) {
      apply(live, (s, c) =>
        followUpEvent(s, { type: 'finished', outcome: 'error', reportedCostUsd: null }, c),
      );
    }
    logger.log('info', 'follow-up turn ended', {
      runId,
      sessionGone: live.state.followUp?.sessionGone === true,
    });
  }

  /**
   * ADR-0044 §8 step 4: one short, fresh, read-only session of the project's standing lead for a
   * run, inside the project's VM. The session borrows the run's lead identity (the engine agent id,
   * ADR-0044 §1) for its VM hold and read checkout, so one turn's late stop never reaches the next
   * (`vmFor` settles the earlier release first). Its events never reach the engine: only usage is
   * recorded, and nothing the lead says is kept (ADR-0009). Until the tool bridge exists (step 5)
   * it has no control tools, so a turn can only end as an interrupt.
   *
   * Every refusal releases the caller's slot at once; a session that started releases it after
   * its stop is confirmed (`endSession`).
   */
  async function startLeadTurn(input: LeadTurnStartInput): Promise<LeadTurnStart> {
    const { runId, slot } = input;
    let held = false;
    // The run counts as at work from here to the end of the session (or the refusal), so a
    // project is not removed under a turn that is still preparing its checkout or VM.
    leadTurnRuns.set(runId, (leadTurnRuns.get(runId) ?? 0) + 1);
    let counted = true;
    const leave = (): void => {
      if (!counted) return;
      counted = false;
      const left = (leadTurnRuns.get(runId) ?? 1) - 1;
      if (left <= 0) leadTurnRuns.delete(runId);
      else leadTurnRuns.set(runId, left);
    };
    const refuse = (code: string): LeadTurnStart => {
      leave();
      // Whatever was prepared for this turn goes with it; the slot frees once the VM is clear.
      if (held) {
        const leadId = leadOf(runId);
        if (leadId !== undefined) {
          releaseVm(leadId);
          endSession(slot, leadId);
          return { ok: false, reason: code };
        }
      }
      slot.release();
      return { ok: false, reason: code };
    };
    const leadOf = (id: string): string | undefined =>
      runs.get(id)?.state.agents.find((a) => a.kind === 'lead')?.id;
    // Anything below that throws instead of refusing would leak the run's count and a VM hold.
    try {
      if (closed) return refuse('closing');
      let live: LiveRun;
      try {
        live = get(runId);
      } catch {
        return refuse('run-gone');
      }
      const lead = live.state.agents.find((a) => a.kind === 'lead');
      const project = deps.repos.projects.getById(live.state.run.projectId);
      if (lead === undefined || project === undefined) return refuse('unavailable');
      const adapter = adapterOf(live, lead.id);
      if (adapter === undefined) return refuse('provider-unavailable');
      // The standing lead works in the project's VM only (ADR-0044 §6): never on the host.
      if (!projectUsesVm(project.id)) return refuse('no-vm');
      const available = await checkAvailability(adapter);
      if (!available.ok) return refuse('provider-unavailable');
      const setup = await setupFor(live);
      let node: { model: string | null; agent: string | null; effort?: AgentEffort | undefined };
      try {
        node = programOf(live.state).lead;
      } catch (error) {
        logger.log('warn', 'lead node unavailable', { runId, ...errorFields(error) });
        return refuse('unavailable');
      }
      const agentFile = await agentFileFor(live, project.rootPath, {
        agentRunId: lead.id,
        ...(node.agent !== null && { agent: node.agent }),
      });
      const denied = adapter.capabilities.denyRead ? await loadDenyReadList() : null;
      if (denied === undefined) return refuse('deny-read');
      if (closed) return refuse('closing');
      held = true;
      const checkout = await readCheckoutFor(live, project, lead.id);
      if ('reason' in checkout) return refuse('vm-unavailable');
      const placed = await vmFor(live, lead.id, checkout.cwd, true);
      if (placed === undefined || !placed.ok) return refuse('vm-unavailable');
      // The notices this brief carries, fixed now: one that arrives while the session starts is
      // for the next turn, and is not removed when this one yields.
      const toldUpTo = lastNoticeSeq(live.standingNotices);
      const spec: ManagedAgentSpec = {
        agentRunId: lead.id,
        kind: 'lead',
        cwd: checkout.cwd,
        // The turn's brief, and what the engine told the run's lead since an earlier turn yielded.
        prompt: `${input.prompt}${noticesBlock(live.standingNotices)}`,
        // The lead node's model settings, as for its own turns (the agent file's, then the project's).
        model: resolveAgentModel({
          stage: node.model ?? undefined,
          agentFile: agentFile?.model,
          project: setup.model,
          provider: adapter.provider,
        }),
        vm: placed.vm,
      };
      // ADR-0046 §6: the project's mode decides whether the turn is offered the autonomy tools.
      if (live.state.leadAutonomy !== undefined) spec.leadAutonomy = live.state.leadAutonomy;
      // ADR-0048 §3: the turn is offered `start_ticket`, in the form its project allows.
      if (input.startTickets !== undefined) spec.standingLeadStartTickets = input.startTickets;
      if (setup.context.trim() !== '') spec.context = setup.context;
      const repoMap = repoMapFor(live);
      if (repoMap !== undefined) spec.repoMap = repoMap;
      if (node.effort !== undefined) spec.effort = node.effort;
      if (agentFile !== undefined) spec.profile = agentFile.profile;
      if (denied !== null) spec.denyRead = [...denied];
      if (adapter.capabilities.leadTools) {
        // ADR-0044 §5: the standing lead's own tools, each call checked against this turn by the
        // bridge before the existing lead handler (or the question and yield) runs.
        const bridge = leadToolBridge();
        spec.standingLeadTools =
          bridge === undefined
            ? () => Promise.reject(new Error(LEAD_TURN_NO_TOOLS_MESSAGE))
            : bridge.handlerFor({
                projectId: input.projectId,
                runId,
                turnId: input.turnId,
                generation: input.generation,
              });
      }
      const refusal = capabilityRefusal(spec, adapter.capabilities, adapter.provider);
      if (refusal !== null) {
        countDiagnostic(`capability-refused-${refusal.code}`);
        return refuse('capability');
      }
      if (vmPlacementChanged(project.id, true) || closed) return refuse('vm-unavailable');
      let handle: ManagedAgentHandle;
      try {
        handle = adapter.start(spec, {
          requestPermission: () => {
            countDiagnostic('lead-turn-tool-denied');
            return Promise.resolve({ allow: false, message: LEAD_READ_ONLY_MESSAGE });
          },
        });
      } catch (error) {
        logger.log('warn', 'lead turn start failed', { runId, ...errorFields(error) });
        return refuse('start-failed');
      }
      // Told in this brief: dropped once the turn yields (a turn that does not keeps them).
      leadTurnNotices.set(input.turnId, { runId, upTo: toldUpTo });
      logger.log('info', 'lead turn session started', { runId, turnId: input.turnId });
      const usage = {
        provider: adapter.provider,
        cwd: spec.cwd,
        model: spec.model,
        inVm: true,
      };
      const ended = (async () => {
        try {
          const record = usageRecorder(runId, usage);
          for await (const event of handle.events) {
            if (closed) break;
            // The owner's view of the lead reads this turn's usage through its own session.
            if (event.type === 'started') noteTurnSession(input.turnId, adapter.provider, event);
            record(event);
          }
        } catch (error) {
          logger.log('warn', 'lead turn stream failed', { runId, ...errorFields(error) });
        } finally {
          // The turn is over: its VM process group and read checkout go, then its slot frees.
          // Each step runs even if an earlier one throws; the run's count is released last.
          leadTurnNotices.delete(input.turnId);
          try {
            releaseVm(lead.id);
          } finally {
            try {
              endSession(slot, lead.id);
            } finally {
              leave();
            }
          }
        }
      })().catch((error: unknown) => {
        logger.log('error', 'lead turn pump failed', errorFields(error));
      });
      pumps.add(ended);
      void ended.finally(() => pumps.delete(ended));
      return {
        ok: true,
        agentRunId: lead.id,
        ended,
        stop: () => handle.abort(),
      };
    } catch (error) {
      logger.log('warn', 'lead turn start failed', { runId, ...errorFields(error) });
      return refuse('start-failed');
    }
  }

  /** Notes the provider session of a lead turn. Never throws: a turn works without its usage view. */
  function noteTurnSession(
    turnId: string,
    provider: string,
    event: Extract<ManagedAgentEvent, { type: 'started' }>,
  ): void {
    try {
      deps.leadTurnTools?.repos.turns.recordSession(turnId, provider, event.providerSessionId);
    } catch (error) {
      countDiagnostic('lead-turn-session-not-noted');
      logger.log('warn', 'lead turn session not noted', { turnId, ...errorFields(error) });
    }
  }

  /** ADR-0022: the run's sandbox temp folder goes when the run ends. */
  function removeSandboxTemp(runId: string): void {
    track(
      fullAutoPaths.remove(runId).catch((error: unknown) => {
        logger.log('warn', 'sandbox temp folder removal failed', { runId, ...errorFields(error) });
      }),
    );
  }

  /**
   * ADR-0022, ADR-0023 §5: how a helper or tester is protected (`agentLaunchMode`): auto mode plus
   * the OS sandbox when its block runs Full auto in this run; the sandbox alone, in `default`,
   * when its block is configured as Full auto but a ticket or run tightened it. Undefined when
   * neither applies. Null when the sandbox paths could not be prepared: the agent then fails,
   * never unprotected.
   */
  async function protectionFor(
    live: LiveRun,
    agentRunId: string,
    ws: Workspace,
  ): Promise<AgentProtection | null | undefined> {
    const agent = live.state.agents.find((a) => a.id === agentRunId);
    if (agent === undefined || !hasReviewableChange(agent.kind)) return undefined;
    const launch = agentLaunchMode(live.state, agent);
    if (!launch.sandbox) return undefined;
    try {
      const paths = await fullAutoPaths.specFor(live.state.run.id);
      // F-1: the repository's git folders stay unwritable for the sandboxed helper; without
      // them the helper does not start (fail closed), as without its temp folder.
      const gitDirs = await deps.workspaces.gitDirs(ws);
      return { autoMode: launch.autoMode, paths: { ...paths, gitDirs } };
    } catch (error) {
      countDiagnostic('full-auto-unavailable');
      logger.log('warn', 'full auto sandbox folder failed', {
        runId: live.state.run.id,
        agentRunId,
        ...errorFields(error),
      });
      return null;
    }
  }

  /**
   * ADR-0043: whether the project runs its agents in a VM. An answer that cannot be read counts as
   * yes: the agent then goes through the VM steps and is refused there, never run on the host.
   */
  function projectUsesVm(projectId: string): boolean {
    const runtime = deps.vmRuntime;
    if (runtime === undefined) return false;
    try {
      return runtime.usesVm(projectId);
    } catch (error) {
      countDiagnostic('vm-unavailable');
      logger.log('warn', 'project vm unreadable', { projectId, ...errorFields(error) });
      return true;
    }
  }

  /**
   * ADR-0043: the VM an agent of a VM project runs in, for every role and every turn.
   * - Undefined: the project has no VM (`inVm` false); the agent runs as before.
   * - `{ ok: false }`: the agent does not start (`vm-unavailable`), never on the host instead.
   *   The reasons are the app's own sentences.
   * - `{ ok: true }`: the VM is running and the agent's own config folder is made; the agent holds
   *   it until it ends (`releaseVm`).
   * The provider is checked before anything is prepared, and the agent's folder must be inside the
   * project's VM folder (a folder made before the VM existed is not visible there).
   */
  async function vmFor(
    live: LiveRun,
    agentRunId: string,
    cwd: string,
    inVm: boolean,
  ): Promise<VmPlacement> {
    if (!inVm) return undefined;
    const runtime = deps.vmRuntime;
    if (runtime === undefined) {
      return { ok: false, reason: 'Project VMs are not set up in this app.' };
    }
    if (adapterOf(live, agentRunId)?.capabilities.projectVm !== true) {
      return { ok: false, reason: vmProviderLine(providerOf(live, agentRunId)) };
    }
    const projectId = live.state.run.projectId;
    const folder = deps.projectRootOf?.(projectId);
    if (folder === undefined || !isPathInside(folder, cwd)) {
      return { ok: false, reason: "The agent's folder is outside the project's VM folder." };
    }
    // The agent's earlier turn is stopped before this one starts: one turn's late stop never
    // reaches the next, and its cleanup never removes what this turn makes.
    await settleRelease(agentRunId, 'vm');
    // An earlier agent of the project that is not confirmed gone may still use the VM: nothing new
    // is prepared (this agent's own earlier turn included, whose stop was just asked again).
    if (stopUnconfirmedIn(projectId)) {
      retryUnconfirmed();
      return { ok: false, reason: STOP_UNCONFIRMED_REASON };
    }
    let result: Awaited<ReturnType<VmAgentRuntime['prepare']>>;
    try {
      result = await runtime.prepare({ projectId, agentRunId });
    } catch (error) {
      logger.log('warn', 'project vm prepare failed', {
        runId: live.state.run.id,
        agentRunId,
        ...errorFields(error),
      });
      return { ok: false, reason: "The project's VM could not be prepared." };
    }
    if (!result.ok) return result;
    // ADR-0043 §7: the policy hash the run's first agent started under, only when the VM's rules
    // matched the policy (a policy that was not enforced has no hash). A failure to record it
    // never stops the agent.
    if (typeof result.policySha256 === 'string') {
      try {
        store.repos.runs.setPolicySha256(live.state.run.id, result.policySha256);
      } catch (error) {
        logger.log('warn', 'run policy hash not recorded', {
          runId: live.state.run.id,
          ...errorFields(error),
        });
      }
    }
    // Registered as held before the start's lease on the VM ends: the VM is never unprotected.
    vms.set(agentRunId, { vm: result.vm, projectId, runId: live.state.run.id });
    result.release();
    return { ok: true, vm: result.vm };
  }

  /**
   * ADR-0043: waits for the agent's release in progress, and first starts one for a hold of its
   * earlier turn that nobody ended (`what`: the VM hold or the read checkout the caller is about
   * to replace; never the other, which the same turn may have just made).
   */
  async function settleRelease(agentRunId: string, what: 'vm' | 'read'): Promise<void> {
    if ((what === 'vm' ? vms : readCheckouts).has(agentRunId)) releaseVm(agentRunId, what);
    await releases.get(agentRunId);
  }

  /**
   * ADR-0043: the agent has ended (or never started), so its VM process group is stopped, once,
   * and then its read checkout is removed. Never throws; the next start replaces both. `only`
   * limits it to one of the two holds. The answer says whether the agent is confirmed gone
   * (`VmAgentRuntime.stop`); when it is not, the hold goes back, so the VM still counts as in
   * use, and a forced cancellation tries again.
   */
  function releaseAndConfirm(agentRunId: string, limitTo?: 'vm' | 'read'): Promise<boolean> {
    // An agent not confirmed gone keeps both holds: its checkout is never dropped under it.
    const only = unconfirmed.has(agentRunId) ? undefined : limitTo;
    const hold = only === 'read' ? undefined : vms.get(agentRunId);
    const read = only === 'vm' ? undefined : readCheckouts.get(agentRunId);
    if (hold !== undefined) vms.delete(agentRunId);
    if (read !== undefined) readCheckouts.delete(agentRunId);
    const earlier = releases.get(agentRunId);
    if (hold === undefined && read === undefined) return earlier ?? Promise.resolve(true);
    const runtime = deps.vmRuntime;
    const done = (async (): Promise<boolean> => {
      await earlier;
      let stopped = true;
      try {
        if (hold !== undefined && runtime !== undefined) {
          stopped = (await runtime.stop(hold.vm)).stopped;
        }
        // Files under an agent that may still run are left for the next start's cleanup.
        if (read !== undefined && stopped) {
          await deps.workspaces.dropReadCheckout({
            projectId: read.projectId,
            projectRoot: read.projectRoot,
            runId: agentRunId,
          });
        }
      } catch (error) {
        logger.log('warn', 'agent vm release failed', { agentRunId, ...errorFields(error) });
      }
      if (stopped) {
        unconfirmed.delete(agentRunId);
        // ADR-0044 §8 step 3: sessions of this agent whose stop was not confirmed count no more.
        for (const slot of slotsAwaitingStop.get(agentRunId) ?? []) freeSlot(slot);
        slotsAwaitingStop.delete(agentRunId);
      } else {
        countDiagnostic('vm-agent-not-stopped');
        logger.log('error', 'agent in its vm not confirmed stopped', { agentRunId });
        const projectId = hold?.projectId ?? read?.projectId;
        if (projectId !== undefined) unconfirmed.set(agentRunId, projectId);
        if (hold !== undefined && !vms.has(agentRunId)) vms.set(agentRunId, hold);
        if (read !== undefined && !readCheckouts.has(agentRunId))
          readCheckouts.set(agentRunId, read);
      }
      return stopped;
    })();
    releases.set(agentRunId, done);
    void done.finally(() => {
      if (releases.get(agentRunId) === done) releases.delete(agentRunId);
    });
    track(done);
    return done;
  }

  function releaseVm(agentRunId: string, only?: 'vm' | 'read'): void {
    void releaseAndConfirm(agentRunId, only);
  }

  /**
   * Whether an agent of the project was not confirmed stopped (ADR-0043): one of this service's,
   * or any turn the VM runtime knows of (the assistant's included: one registry per project).
   */
  function stopUnconfirmedIn(projectId: string): boolean {
    for (const id of unconfirmed.values()) if (id === projectId) return true;
    return deps.vmRuntime?.stopUnconfirmed(projectId) === true;
  }

  /**
   * Asks again for each agent not confirmed stopped, unless a release of it is under way. The
   * retry itself is the VM runtime's (`retryUnconfirmed`, ending in `sbx stop`); a release here
   * only learns its answer and then lets the holds go.
   */
  function retryUnconfirmed(): void {
    deps.vmRuntime?.retryUnconfirmed();
    for (const agentRunId of [...unconfirmed.keys()]) {
      if (releases.has(agentRunId)) continue;
      if (vms.has(agentRunId) || readCheckouts.has(agentRunId)) releaseVm(agentRunId);
      else unconfirmed.delete(agentRunId);
    }
  }

  /** Whether the project's VM placement is no longer what the agent was prepared for. */
  function vmPlacementChanged(projectId: string, preparedInVm: boolean): boolean {
    return projectUsesVm(projectId) !== preparedInVm;
  }

  /** ADR-0043: the agent could not be placed in its VM, so it runs nowhere. */
  function refuseVm(live: LiveRun, agentRunId: string, reason: string): void {
    countDiagnostic('vm-unavailable');
    refuseStart(live, agentRunId, 'vm-unavailable', 'vm-unavailable', reason);
  }

  /**
   * ADR-0043: a VM agent has no OS sandbox. A helper or tester whose block runs Full auto (or its
   * tightened form) still gets the permission mode of that setting (`applyVm`), with no host
   * paths: the VM is the boundary. Never null: nothing is prepared that could fail.
   */
  function vmProtectionFor(live: LiveRun, agentRunId: string): AgentProtection | undefined {
    const agent = live.state.agents.find((a) => a.id === agentRunId);
    if (agent === undefined || !hasReviewableChange(agent.kind)) return undefined;
    const launch = agentLaunchMode(live.state, agent);
    if (!launch.sandbox) return undefined;
    return { autoMode: launch.autoMode, paths: { tempDir: VM_TEMP_DIR, denyRead: [] } };
  }

  /**
   * ADR-0043: the commit a read-only role of a VM project reads: the merge commit once the ticket
   * branch is merged, else the branch's tip while it is open, else where the run's branch starts
   * (`runBaseCommit`, also for a discarded branch).
   */
  async function readCommitOf(live: LiveRun): Promise<string | null> {
    const recorded = store.loopRepos.ticketBranches.getByRun(live.state.run.id);
    // A merged branch's work is in the base branch at the merge commit: reading the run's base
    // commit instead would hide it from a follow-up question.
    if (recorded?.state === 'merged') return recorded.mergedCommit ?? recorded.headCommit;
    if (recorded?.state === 'open') return recorded.headCommit;
    return runBaseCommit(live);
  }

  /**
   * ADR-0043: a fresh read checkout of the project for one lead, planner, researcher or follow-up
   * turn, inside the project's VM folder (the VM cannot see the owner's checkout). One per agent
   * run, so a planner starting beside the running lead never refreshes the lead's folder. The
   * answer carries the app's sentence when it could not be made, or when an earlier agent of the
   * project is not confirmed stopped: the agent then does not start (`vm-unavailable`).
   */
  async function readCheckoutFor(
    live: LiveRun,
    project: { id: string; rootPath: string },
    agentRunId: string,
  ): Promise<{ cwd: string } | { reason: string }> {
    const runId = live.state.run.id;
    // The agent's earlier turn has released this folder before it is made again (the path is the
    // agent's own and stays the same, so a resumed session finds its transcripts by working dir).
    await settleRelease(agentRunId, 'read');
    if (stopUnconfirmedIn(project.id)) {
      retryUnconfirmed();
      return { reason: STOP_UNCONFIRMED_REASON };
    }
    try {
      const commit = await readCommitOf(live);
      if (commit === null) {
        countDiagnostic('read-checkout-unavailable');
        logger.log('warn', 'read checkout has no commit', { runId, agentRunId });
        return { reason: READ_CHECKOUT_REASON };
      }
      const checkout = await deps.workspaces.readCheckout({
        projectId: project.id,
        projectRoot: project.rootPath,
        runId: agentRunId,
        commit,
      });
      readCheckouts.set(agentRunId, {
        projectId: project.id,
        projectRoot: project.rootPath,
        runId,
      });
      return { cwd: checkout.cwd };
    } catch (error) {
      countDiagnostic('read-checkout-unavailable');
      logger.log('warn', 'read checkout failed', {
        runId,
        agentRunId,
        code: error instanceof WorkspaceError ? error.code : errorFields(error).errorName,
      });
      return { reason: READ_CHECKOUT_REASON };
    }
  }

  /** ADR-0043: the lead's, planner's and researcher's checkout could not be made. */
  const READ_CHECKOUT_REASON = "The project's files could not be prepared in its VM folder.";

  function removeSkillsPlugin(projectId: string, runId: string): void {
    track(
      // ADR-0026 §4: the lead's and planner's copies go with the run's other temporary files.
      rm(runAttachmentsDir(runId), { recursive: true, force: true })
        .then(() => skillsPlugins.remove(runId))
        // ADR-0043: a VM project keeps them in its VM folder (a no-op for any other project).
        .then(() => deps.workspaces.removeVmRunFolder(projectId, runId))
        .catch((error: unknown) => {
          logger.log('warn', 'skills plugin removal failed', { runId, ...errorFields(error) });
        }),
    );
  }

  /**
   * `create-review-checkout`: the reviewer's `start-agent`, which follows, waits for it. ADR-0021:
   * a change reviewer reads the sealed commit (`commit`), the final reviewer the ticket branch's
   * recorded tip (`ticketBranch`); neither, the project's HEAD (legacy runs).
   */
  function createReviewCheckout(
    live: LiveRun,
    effect: Extract<EngineEffect, { type: 'create-review-checkout' }>,
  ): void {
    const agentRunId = effect.agentRunId;
    const runId = live.state.run.id;
    const projectId = live.state.run.projectId;
    const project = deps.repos.projects.getById(projectId);
    let commit = effect.commit;
    if (commit === undefined && effect.ticketBranch !== undefined) {
      const row = store.loopRepos.ticketBranches.getByRun(runId);
      // Never fall back to main: a final review of the wrong code is worse than none.
      commit = row?.branch === effect.ticketBranch ? row.headCommit : 'missing';
    }
    const made: Promise<ReviewCheckout | null> =
      project === undefined
        ? Promise.resolve(null)
        : reviewCheckouts.create(project.rootPath, runId, agentRunId, commit, projectId).then(
            (checkout) => {
              activeCheckouts.set(agentRunId, { projectId, checkout });
              logger.log('info', 'review checkout created', { runId, agentRunId });
              return checkout;
            },
            (error: unknown) => {
              logger.log('warn', 'review checkout failed', {
                runId,
                agentRunId,
                code: error instanceof WorkspaceError ? error.code : errorFields(error).errorName,
              });
              return null;
            },
          );
    live.reviewCheckouts.set(agentRunId, made);
    track(made);
  }

  /** `remove-review-checkout`: after the reviewer's abort; waits for a checkout still being made. */
  function removeReviewCheckout(live: LiveRun, agentRunId: string): void {
    const runId = live.state.run.id;
    const made = live.reviewCheckouts.get(agentRunId);
    live.reviewCheckouts.delete(agentRunId);
    // Not made by this process (a restart): `start` removes every leftover checkout.
    if (made === undefined) return;
    track(
      (async () => {
        const checkout = await made;
        activeCheckouts.delete(agentRunId);
        if (checkout === null) return;
        try {
          await reviewCheckouts.remove(checkout);
          logger.log('info', 'review checkout removed', { runId, agentRunId });
        } catch (error) {
          logger.log('warn', 'review checkout removal failed', {
            runId,
            agentRunId,
            ...errorFields(error),
          });
        }
      })(),
    );
  }

  /**
   * ADR-0034 (CM-2): builds the map of the run's base commit in the background. A failure is a
   * diagnostic count and a log line with a short code, never a run failure.
   */
  function startCodeMap(live: LiveRun): void {
    const source = deps.codeMap;
    if (source === undefined) return;
    const runId = live.state.run.id;
    live.codeMap = startRunCodeMap({
      source,
      projectId: live.state.run.projectId,
      baseCommit: () => runBaseCommit(live),
      waitMs: deps.codeMapWaitMs ?? CODE_MAP_WAIT_MS,
      onFailure: (code) => {
        countDiagnostic('code-map-unavailable');
        logger.log('warn', 'run code map not built', { runId, code });
      },
    });
  }

  /**
   * The commit the run's ticket branch starts at: the recorded one once it exists, else where it
   * would start now (`checkTicketBranchPlan`), else the project's HEAD. Null when none resolves.
   */
  async function runBaseCommit(live: LiveRun): Promise<string | null> {
    const recorded = store.loopRepos.ticketBranches.getByRun(live.state.run.id);
    if (recorded !== undefined) return recorded.baseCommit;
    const project = deps.repos.projects.getById(live.state.run.projectId);
    if (project === undefined) return null;
    const key = ticketKeyOf(live.state);
    if (key !== null) {
      try {
        const plan = loop.planFor(live, key);
        return (await deps.workspaces.checkTicketBranchPlan(project.rootPath, plan)).commit;
      } catch {
        // A plan the manager refuses now is refused again at plan approval; the map uses HEAD.
      }
    }
    try {
      const head = await deps.git(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], {
        cwd: project.rootPath,
      });
      const commit = head.stdout.trim();
      return /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit) ? commit : null;
    } catch {
      return null;
    }
  }

  /** The commit whose map the run's agents use: the one built at run start, else the record's. */
  function runMapCommit(live: LiveRun): string | null {
    return (
      live.codeMap?.commit ??
      store.loopRepos.ticketBranches.getByRun(live.state.run.id)?.baseCommit ??
      null
    );
  }

  /** The repository map for an agent's context, when the run's map is ready. Never throws. */
  function repoMapFor(live: LiveRun): string | undefined {
    const source = deps.codeMap;
    if (source === undefined) return undefined;
    try {
      return repoMapText(source, live.state.run.projectId, runMapCommit(live), live);
    } catch (error) {
      countDiagnostic('code-map-unavailable');
      logger.log('warn', 'repository map unavailable', {
        runId: live.state.run.id,
        ...errorFields(error),
      });
      return undefined;
    }
  }

  /**
   * ADR-0034 §4 (CM-3): the prompt with the helper's starting points, rendered from the map of
   * the run's base commit (paths, names and counts; never file content). Without a ready map,
   * only the notes and the paths. Never throws: a failure leaves the plain paths.
   */
  function withStartingPoints(
    live: LiveRun,
    prompt: string,
    points: StartingPoints | undefined,
  ): string {
    if (points === undefined || isEmptyStartingPoints(points)) return prompt;
    let map: ReturnType<RunCodeMapSource['mapAt']>;
    const source = deps.codeMap;
    const commit = runMapCommit(live);
    if (source !== undefined && commit !== null) {
      try {
        map = source.mapAt(live.state.run.projectId, commit);
      } catch (error) {
        countDiagnostic('code-map-unavailable');
        logger.log('warn', 'starting points map unavailable', {
          runId: live.state.run.id,
          ...errorFields(error),
        });
      }
    }
    const section = renderStartingPoints(points, map);
    return section === '' ? prompt : `${prompt}\n\n${section}`;
  }

  /** ADR-0034 §4: the `code_map` answer, or a thrown refusal the adapter returns to the model. */
  function codeMapReply(live: LiveRun, input: unknown): string {
    const source = deps.codeMap;
    const commit = runMapCommit(live);
    if (source === undefined) return codeMapToolReply(NO_MAP_SOURCE, '', null, input);
    return codeMapToolReply(source, live.state.run.projectId, commit, input);
  }

  /** Read once per run, so every agent of the run gets the same context. Never rejects. */
  function setupFor(live: LiveRun): Promise<AgentSetup> {
    const read = hooks.agentSetup;
    if (read === undefined) return Promise.resolve(NO_SETUP);
    live.setup ??= read(live.state.run.projectId).catch((error: unknown) => {
      // Context helps the agents but is not required: they start without it, and it is counted.
      countDiagnostic('context-unavailable');
      logger.log('warn', 'agent context unavailable', {
        runId: live.state.run.id,
        ...errorFields(error),
      });
      return NO_SETUP;
    });
    return live.setup;
  }

  /** The run's ticket key (`WEB-12`), or null for a run without a ticket. */
  function ticketKeyOf(state: RunState): string | null {
    if (state.integration !== undefined) return state.integration.ticketKey;
    const ticketId = state.run.ticketId;
    if (ticketId === null) return null;
    return store.workspaceRepos.tickets.getById(ticketId)?.key ?? null;
  }

  /** ADR-0024 §1: the session title of an agent the app starts. */
  function sessionTitle(live: LiveRun, agentRunId: string): string | undefined {
    try {
      return agentName({ state: live.state, agentRunId, ticketKey: ticketKeyOf(live.state) })
        ?.title;
    } catch (error) {
      // A name is never worth a failed start: Claude Code titles the session as before.
      logger.log('warn', 'session title unavailable', {
        runId: live.state.run.id,
        agentRunId,
        ...errorFields(error),
      });
      return undefined;
    }
  }

  /** The agent's provider (`EngineAgent.provider`, fixed when it was created). */
  function providerOf(live: LiveRun, agentRunId: string): ManagedProviderId {
    return live.state.agents.find((a) => a.id === agentRunId)?.provider ?? 'claude-code';
  }

  /**
   * ADR-0031 §2: the adapter of the agent's own provider, or undefined when the server has none.
   * Never another provider's: the run would record one provider while a different one did the work.
   */
  function adapterOf(live: LiveRun, agentRunId: string): ManagedExecutionAdapter | undefined {
    return deps.adapters.get(providerOf(live, agentRunId));
  }

  function roleOf(live: LiveRun, agentRunId: string): string {
    return live.state.agents.find((a) => a.id === agentRunId)?.role ?? 'An agent';
  }

  /** An agent whose provider has no adapter in this server ends with `provider-unavailable`. */
  function refuseNoAdapter(live: LiveRun, agentRunId: string): void {
    const provider = providerOf(live, agentRunId);
    mailbox.discardQueued(live, agentRunId);
    countDiagnostic('provider-unavailable');
    logger.log('warn', 'agent provider has no adapter', {
      runId: live.state.run.id,
      agentRunId,
      provider,
    });
    endWithError(live, agentRunId, 'provider-unavailable');
    appComment(
      live,
      `${roleOf(live, agentRunId)} did not start: ${MANAGED_PROVIDER_NAMES[provider]} is not set up on this server.`,
    );
  }

  /**
   * CX-4: the agent ends without running (`failure`), and the ticket says why in one line of app
   * copy (the adapter's fixed availability sentence, or a capability refusal's line).
   */
  function refuseStart(
    live: LiveRun,
    agentRunId: string,
    failure: ManagedFailureCode,
    code: string,
    line: string,
  ): void {
    // ADR-0043: an agent refused after its VM was prepared never leaves its hold behind.
    releaseVm(agentRunId);
    mailbox.discardQueued(live, agentRunId);
    logger.log('warn', 'agent start failed', { runId: live.state.run.id, agentRunId, code });
    endWithError(live, agentRunId, failure);
    appComment(live, `${roleOf(live, agentRunId)} did not start: ${line}`);
  }

  /**
   * CX-4: the cached availability of a provider when it may be used without asking the adapter:
   * always for an adapter without `checkAvailable`; an `ok` for the server's lifetime; a failure
   * for `AVAILABILITY_RECHECK_MS`. Undefined: ask (`checkAvailability`).
   */
  function cachedAvailability(adapter: ManagedExecutionAdapter): Availability | undefined {
    if (adapter.checkAvailable === undefined) return { ok: true };
    const cached = availability.get(adapter.provider);
    if (cached === undefined) return undefined;
    if (cached.result.ok) return cached.result;
    const age = deps.now().getTime() - cached.checkedAt.getTime();
    return age < AVAILABILITY_RECHECK_MS ? cached.result : undefined;
  }

  /** CX-4: the provider's availability, asking the adapter when the cache cannot answer. */
  function checkAvailability(adapter: ManagedExecutionAdapter): Promise<Availability> {
    const cached = cachedAvailability(adapter);
    if (cached !== undefined) return Promise.resolve(cached);
    const provider = adapter.provider;
    const running = availabilityChecks.get(provider);
    if (running !== undefined) return running;
    const check = (async (): Promise<Availability> => {
      let result: Availability;
      try {
        result = (await adapter.checkAvailable?.()) ?? { ok: true };
      } catch (error) {
        logger.log('warn', 'managed provider check failed', { provider, ...errorFields(error) });
        result = { ok: false, reason: AVAILABILITY_CHECK_FAILED };
      }
      availability.set(provider, { result, checkedAt: deps.now() });
      // The provider id only: never the reason's text or anything about the account.
      if (result.ok) logger.log('info', 'managed provider available', { provider });
      else {
        countDiagnostic('provider-unavailable');
        logger.log('warn', 'managed provider unavailable', { provider });
      }
      return result;
    })().finally(() => availabilityChecks.delete(provider));
    availabilityChecks.set(provider, check);
    return check;
  }

  /**
   * Starts the agent once its provider is known to be available (CX-4): at once when the cache
   * says so, else after the check, holding its messages meanwhile (`starting`). An unavailable
   * provider ends the agent with `provider-unavailable` and the adapter's reason on the ticket.
   */
  function launch(live: LiveRun, input: LaunchInput): void {
    // ADR-0034 (CM-2): while the run's map is being built, a launch waits for it at most until
    // the run's wait window ends (15 s after the run started); then it goes on without it.
    const waiting = live.codeMap?.waiting ?? null;
    if (waiting === null) {
      launchAvailable(live, input);
      return;
    }
    const { agentRunId } = input;
    live.starting.add(agentRunId);
    track(
      waiting.then(() => {
        live.starting.delete(agentRunId);
        if (!stillStarting(live, agentRunId)) {
          releaseVm(agentRunId);
          return;
        }
        launchAvailable(live, input);
      }),
    );
  }

  function launchAvailable(live: LiveRun, input: LaunchInput): void {
    const { agentRunId } = input;
    const adapter = adapterOf(live, agentRunId);
    if (adapter === undefined) {
      refuseNoAdapter(live, agentRunId);
      return;
    }
    const refuse = (reason: string) =>
      refuseStart(live, agentRunId, 'provider-unavailable', 'provider-unavailable', reason);
    const cached = cachedAvailability(adapter);
    // CX-3b: an adapter that denies reads for every agent waits for the deny list once.
    const waitsForDenyList = adapter.capabilities.denyRead && denyReadList === undefined;
    if (cached !== undefined && (!cached.ok || !waitsForDenyList)) {
      if (cached.ok) admit(live, input, adapter);
      else refuse(cached.reason);
      return;
    }
    live.starting.add(agentRunId);
    track(
      (async () => {
        const result = cached ?? (await checkAvailability(adapter));
        if (result.ok && adapter.capabilities.denyRead) await loadDenyReadList();
        live.starting.delete(agentRunId);
        if (!stillStarting(live, agentRunId)) {
          releaseVm(agentRunId);
          return;
        }
        if (result.ok) admit(live, input, adapter);
        else refuse(result.reason);
      })(),
    );
  }

  /**
   * CX-3b: the deny-read list every agent of a `denyRead` adapter gets (`spec.denyRead`), the same
   * list Full auto uses (`fullAutoDenyRead`). Loaded once; a failure leaves it unset, so the agent
   * is refused (`launchOn`) and the next start tries again.
   */
  let denyReadList: readonly string[] | undefined;
  async function loadDenyReadList(): Promise<readonly string[] | undefined> {
    if (denyReadList !== undefined) return denyReadList;
    try {
      denyReadList = await fullAutoPaths.denyRead();
    } catch (error) {
      countDiagnostic('deny-read-unavailable');
      logger.log('warn', 'deny-read list failed', errorFields(error));
    }
    return denyReadList;
  }

  /**
   * ADR-0043: where the agent started, kept for the owner's page (`AgentRunDto.runsIn`). Written
   * on the managed `started` event, not when `adapter.start` returns a handle: a launch that
   * fails before the agent starts (the gateway, the spawn) stays unrecorded. A failed
   * write is counted and logged; the agent is not stopped for it.
   */
  function recordPlacement(agentRunId: string, runsIn: AgentRunsIn): void {
    try {
      store.repos.agentRuns.setRunsIn(agentRunId, runsIn);
    } catch (error) {
      countDiagnostic('runs-in-unrecorded');
      logger.log('warn', 'agent placement not recorded', { agentRunId, ...errorFields(error) });
    }
  }

  /**
   * ADR-0044 §8 step 3 and §9: only a run's lead is a root that may wait for a slot, `starting`,
   * behind older launches; every other agent of a run is a child and is admitted at once, so a
   * running run is never held back by the cap. A stop, a cancelled run or a closing app ends a
   * wait (`sessions.cancel`); a launch is never dropped otherwise. The VM and the folders were prepared before this, and stay held while it
   * waits, so a waiting launch is also an agent in use of its VM.
   */
  function admit(live: LiveRun, input: LaunchInput, adapter: ManagedExecutionAdapter): void {
    const { agentRunId } = input;
    const ticket = sessions.acquire({
      class: input.kind === 'lead' ? 'root' : 'child',
      key: agentRunId,
      group: live.state.run.id,
    });
    if (ticket.slot !== undefined) {
      startInSlot(live, input, adapter, ticket.slot);
      return;
    }
    countDiagnostic('session-slot-wait');
    live.starting.add(agentRunId);
    // Not `track`ed: a launch that waits for a slot is not work in flight (`idle` and `close` do
    // not wait for it); a stop or `close` ends the wait.
    ticket.granted
      .then((slot) => {
        live.starting.delete(agentRunId);
        // Also when cancelled: its queued messages go and a pending cancellation may finish.
        const starting = stillStarting(live, agentRunId);
        if (slot === null || !starting) {
          slot?.release();
          releaseVm(agentRunId);
          return;
        }
        startInSlot(live, input, adapter, slot);
      })
      .catch((error: unknown) => {
        logger.log('error', 'agent start failed', { agentRunId, ...errorFields(error) });
      });
  }

  function startInSlot(
    live: LiveRun,
    input: LaunchInput,
    adapter: ManagedExecutionAdapter,
    slot: SessionSlot,
  ): void {
    // A launch that does not reach `adapter.start` ends here; a started one holds its slot until
    // its stream ends (`pump`).
    if (!launchOn(live, input, adapter, slot)) endSession(slot, input.agentRunId);
  }

  /**
   * The session is over (or never started): its slot frees once its stop is confirmed (ADR-0043),
   * never earlier, so a VM agent that may still run keeps counting. Call after `releaseVm`, which
   * records the release this waits for.
   */
  function endSession(slot: SessionSlot, agentRunId: string): void {
    const gone = releases.get(agentRunId);
    if (gone === undefined) {
      freeSlot(slot);
      return;
    }
    void gone.then((stopped) => {
      if (stopped || !unconfirmed.has(agentRunId)) {
        freeSlot(slot);
        return;
      }
      const held = slotsAwaitingStop.get(agentRunId) ?? [];
      held.push(slot);
      slotsAwaitingStop.set(agentRunId, held);
    });
  }

  /** Frees a session slot; a release that throws is logged, never left to reject unhandled. */
  function freeSlot(slot: SessionSlot): void {
    try {
      slot.release();
    } catch (error) {
      logger.log('warn', 'session slot release failed', { key: slot.key, ...errorFields(error) });
    }
  }

  function launchOn(
    live: LiveRun,
    input: LaunchInput,
    adapter: ManagedExecutionAdapter,
    slot: SessionSlot,
  ): boolean {
    const runId = live.state.run.id;
    const { agentRunId, kind, setup } = input;
    const canStartHelpers = input.canStartHelpers === true;
    const provider = adapter.provider;
    const spec: ManagedAgentSpec = {
      agentRunId,
      kind,
      cwd: input.cwd,
      prompt: withStartingPoints(live, input.prompt, input.startingPoints),
      // ADR-0019 §6: the stage's model, else the agent file's, else the project's (Phase 4); an
      // inherited model of another provider is skipped (ADR-0031).
      model: resolveAgentModel({
        stage: input.model,
        agentFile: input.agentFile?.model,
        project: setup.model,
        provider,
      }),
    };
    if (setup.context.trim() !== '') spec.context = setup.context;
    const repoMap = repoMapFor(live);
    if (repoMap !== undefined) spec.repoMap = repoMap;
    // ADR-0028 §1: only when the node sets one (absent: the model's default).
    if (input.effort !== undefined) spec.effort = input.effort;
    // ADR-0024 §1: named when it starts, from app data only (ticket key and block label).
    const title = sessionTitle(live, agentRunId);
    if (title !== undefined) spec.title = title;
    // Every role has control tools: since ADR-0033 §3 every helper, the tester and every reviewer
    // can `ask_lead`, besides a ticket run's `report_work` (ADR-0026 §3). A refusal rejects the
    // promise; the adapter returns it to the model as a tool error. The engine scopes each caller's
    // calls (`leadToolCall`, `controlToolsFor`): a parent helper's to its own children, the
    // planner's to submit_plan, the reviewer's to post_review (and ask_lead), a helper's or
    // tester's to report_work and ask_lead (report_work only in a ticket run).
    spec.leadTools = (name, input) => leadTool(live, agentRunId, name, input);
    // ADR-0046 §3: the mode decides whether the lead is offered skip_block and repeat_loop.
    if (kind === 'lead' && live.state.leadAutonomy !== undefined) {
      spec.leadAutonomy = live.state.leadAutonomy;
    }
    // A rework turn never starts helpers (ADR-0021 §3).
    if (kind === 'worker' && canStartHelpers && input.rework === undefined) {
      spec.canStartHelpers = true;
    }
    if (input.rework !== undefined) spec.rework = { ...input.rework };
    if (input.reviewScope !== undefined) spec.reviewScope = input.reviewScope;
    if (input.readOnlyDirs !== undefined) spec.readOnlyDirs = input.readOnlyDirs;
    // ADR-0043: the VM, for every role; the capability check below refuses a provider without it.
    if (input.vm !== undefined) spec.vm = input.vm;
    if (input.plugin !== undefined) spec.skillPlugin = input.plugin;
    if (input.agentFile !== undefined) spec.profile = input.agentFile.profile;
    // ADR-0022, ADR-0023 §5: only helpers and the tester are protected; the adapter ignores it
    // for others. Full auto (auto mode plus the sandbox) or the sandbox alone, never both.
    const protection = input.protection;
    if (protection !== undefined && hasReviewableChange(kind)) {
      const paths: FullAutoSpec = {
        tempDir: protection.paths.tempDir,
        denyRead: [...protection.paths.denyRead],
        // F-1: the worktree's git folders, which sandboxed commands may not write.
        ...(protection.paths.gitDirs !== undefined && {
          gitDirs: [...protection.paths.gitDirs],
        }),
      };
      if (protection.autoMode) spec.fullAuto = paths;
      else spec.sandbox = paths;
    }
    // CX-3: the approval mode the gate decides by (`agentModeOf`, already tightened), for an
    // adapter whose provider enforces it itself (Codex).
    if (hasReviewableChange(kind)) {
      const mode = agentModeOf(live, agentRunId);
      if (mode !== undefined) spec.approvalMode = mode;
    }
    // CX-3b: a provider that can deny reads denies the Full auto list to every agent, whatever
    // its role or mode. Without the list the agent does not start (ADR-0022 fail closed).
    if (adapter.capabilities.denyRead) {
      if (denyReadList === undefined) {
        countDiagnostic('capability-refused-deny-read');
        refuseStart(
          live,
          agentRunId,
          'sandbox-unavailable',
          'deny-read',
          DENY_READ_UNAVAILABLE_LINE,
        );
        return false;
      }
      spec.denyRead = [...denyReadList];
    }
    // ADR-0031 §5: refuse what the provider cannot hold; strip only what merely helps.
    const refusal: CapabilityRefusal | null = capabilityRefusal(
      spec,
      adapter.capabilities,
      provider,
    );
    if (refusal !== null) {
      countDiagnostic(`capability-refused-${refusal.code}`);
      refuseStart(live, agentRunId, refusal.failure, refusal.code, refusal.line);
      return false;
    }
    if (dropsSkills(spec, adapter.capabilities)) {
      delete spec.skillPlugin;
      countDiagnostic('skills-not-loaded');
      logger.log('info', 'project skills not loaded', { runId, agentRunId, provider });
      // Once per agent run: a rework turn of the same helper says nothing new.
      if (input.rework === undefined)
        appComment(live, skillsIgnoredLine(roleOf(live, agentRunId), provider));
    }
    // ADR-0043: where the agent runs was decided before several awaits. A VM created (or removed)
    // meanwhile must not leave it on the host: it is refused instead.
    if (vmPlacementChanged(live.state.run.projectId, input.vm !== undefined)) {
      refuseVm(live, agentRunId, VM_CHANGED_REASON);
      return false;
    }
    let handle: ManagedAgentHandle;
    try {
      handle = adapter.start(spec, {
        requestPermission: (request) => askOwner(live, agentRunId, kind, request),
      });
    } catch (error) {
      logger.log('warn', 'agent start failed', { runId, agentRunId, ...errorFields(error) });
      releaseVm(agentRunId);
      endWithError(live, agentRunId);
      return false;
    }
    live.handles.set(agentRunId, handle);
    logger.log('info', 'agent started', { runId, agentRunId, kind });
    mailbox.started(live, agentRunId);
    const usage = { provider, cwd: spec.cwd, model: spec.model, inVm: spec.vm !== undefined };
    const pumping = pump(live, agentRunId, handle, usage, slot).catch((error: unknown) => {
      logger.log('error', 'agent pump failed', errorFields(error));
    });
    pumps.add(pumping);
    void pumping.finally(() => pumps.delete(pumping));
    return true;
  }

  /**
   * ADR-0032 §5: for a provider whose usage ACP does not read from files (Codex), records the
   * agent's session (on `started`) and each `usage` event through the ingestion pipeline. Never
   * throws: a failed write is counted and logged, and the run goes on (its budget still counts
   * the usage).
   */
  function usageRecorder(runId: string, source: UsageSource): (event: ManagedAgentEvent) => void {
    const ingest = deps.ingestManaged;
    if (ingest === undefined || (!SELF_RECORDED_USAGE.has(source.provider) && !source.inVm)) {
      return () => undefined;
    }
    let sessionId: string | null = null;
    let model = source.model;
    return (event) => {
      if (event.type !== 'started' && event.type !== 'usage') return;
      const observedAt = deps.now().toISOString();
      let events: NormalizedEvent[];
      if (event.type === 'started') {
        sessionId = event.providerSessionId;
        model = event.model ?? model;
        events = managedSessionEvents({
          provider: source.provider,
          providerSessionId: sessionId,
          observedAt,
          cwd: source.cwd,
          model,
        });
      } else {
        if (sessionId === null) {
          countDiagnostic('managed-usage-without-session');
          return;
        }
        events = [
          managedUsageEvent({
            provider: source.provider,
            providerSessionId: sessionId,
            observedAt,
            messageId: event.messageId,
            model,
            tokens: event.tokens,
          }),
        ];
      }
      try {
        ingest(events);
      } catch (error) {
        countDiagnostic('managed-usage-not-recorded');
        logger.log('error', 'managed usage not recorded', { runId, ...errorFields(error) });
      }
    };
  }

  async function pump(
    live: LiveRun,
    agentRunId: string,
    handle: ManagedAgentHandle,
    usage: UsageSource,
    slot: SessionSlot,
  ) {
    const runId = live.state.run.id;
    const record = usageRecorder(runId, usage);
    try {
      for await (const event of handle.events) {
        if (closed) break;
        // ADR-0043: the agent has really started (a returned handle may still fail before this).
        if (event.type === 'started') recordPlacement(agentRunId, usage.inVm ? 'vm' : 'host');
        record(event);
        const result = apply(live, (s, c) => agentEvent(s, agentRunId, event, c));
        if (!result.ok) {
          logger.log('warn', 'agent event refused', {
            runId,
            agentRunId,
            code: result.refusal.code,
          });
        }
        if (event.type === 'finished') warnOnCost(live, event.reportedCostUsd);
      }
    } catch (error) {
      logger.log('warn', 'agent stream failed', { runId, agentRunId, ...errorFields(error) });
    }
    // A rework turn's new process may already hold the slot; only drop this one.
    if (live.handles.get(agentRunId) === handle) {
      live.handles.delete(agentRunId);
      // ADR-0043: the turn is over; its VM process group and read checkout go. A rework turn
      // prepares its own again.
      releaseVm(agentRunId);
    }
    // ADR-0044 §8 step 3: this turn's slot, whichever turn holds the handle now.
    endSession(slot, agentRunId);
    if (closed) return;
    const agent = live.state.agents.find((a) => a.id === agentRunId);
    // ADR-0021: AWAITING_REVIEW is live but has no process: its turn already ended.
    if (agent !== undefined && isActiveAgentStatus(agent.status) && !live.handles.has(agentRunId)) {
      // The stream ended without a `finished` event: the agent is gone either way.
      apply(live, (s, c) =>
        agentEvent(s, agentRunId, { type: 'finished', outcome: 'error', reportedCostUsd: null }, c),
      );
    }
    maybeCompleteCancellation(live);
  }

  /**
   * ADR-0014: a soft warning when one agent's provider-reported cost passes the run's value. Per
   * agent only: costs of different agents are never added up. It never stops anything.
   */
  function warnOnCost(live: LiveRun, cost: number | null): void {
    const limit = live.state.run.budget.softCostUsdPerRun;
    if (cost === null || limit === null || !(cost > limit)) return;
    counters.costWarnings++;
    logger.log('warn', 'agent estimated cost above the warning', {
      runId: live.state.run.id,
      estimatedCostUsd: cost,
      warnAtUsd: limit,
    });
  }

  /** The approval bridge (ADR-0013 §4): engine → approval row → SSE → owner decision → resolve. */
  function askOwner(
    live: LiveRun,
    agentRunId: string,
    kind: RunAgentKind,
    request: PermissionRequest,
  ): Promise<PermissionDecision> {
    const runId = live.state.run.id;
    if (kind === 'lead') {
      // ADR-0013 §2: the lead runs read-only in the owner's tree; nothing to ask the owner.
      counters.leadToolUsesDenied++;
      logger.log('info', 'lead tool use denied', { runId, agentRunId, code: 'lead-read-only' });
      return Promise.resolve({ allow: false, message: LEAD_READ_ONLY_MESSAGE });
    }
    if (isReadOnlyRole(kind)) {
      // ADR-0019: the planner, the reviewer and the researcher (ADR-0037 §3) only read; their
      // tool uses are denied the same way.
      countDiagnostic('read-only-tool-denied');
      logger.log('info', 'read-only agent tool use denied', { runId, agentRunId, kind });
      return Promise.resolve({
        allow: false,
        message:
          kind === 'planner'
            ? PLANNER_READ_ONLY_MESSAGE
            : kind === 'researcher'
              ? RESEARCHER_READ_ONLY_MESSAGE
              : REVIEWER_READ_ONLY_MESSAGE,
      });
    }
    const target = allowlistTarget(request.toolName, toolInputOf(request));
    const readAllowlist = hooks.allowlist;
    // ADR-0022, ADR-0023 §5: for a helper or tester whose node runs Full auto in this run, nothing
    // waits for the owner. What still reaches the gate (an auto-mode escalation) runs only when the
    // Auto edits rules allow it, and is otherwise denied. Other agents of the run ask as usual.
    if (hasReviewableChange(kind) && agentModeOf(live, agentRunId) === 'full-auto') {
      return fullAutoGate(live, agentRunId, kind, request, target, readAllowlist);
    }
    if (target === null || readAllowlist === undefined) {
      return parkForOwner(live, agentRunId, request);
    }
    // The project allowlist may pre-approve it (ADR-0013 amendment): paths are resolved first.
    return (async () => {
      let verdict: AllowlistVerdict | undefined;
      try {
        verdict = await checkAllowlist(live, agentRunId, kind, target, readAllowlist);
      } catch (error) {
        // Fail closed: the owner is asked.
        logger.log('warn', 'allowlist check failed', { runId, agentRunId, ...errorFields(error) });
      }
      return parkForOwner(live, agentRunId, request, verdict);
    })();
  }

  async function fullAutoGate(
    live: LiveRun,
    agentRunId: string,
    kind: RunAgentKind,
    request: PermissionRequest,
    target: AllowlistTarget | null,
    readAllowlist: ControlWorkspaceHooks['allowlist'],
  ): Promise<PermissionDecision> {
    const runId = live.state.run.id;
    let verdict: AllowlistVerdict | undefined;
    if (target !== null && readAllowlist !== undefined) {
      try {
        verdict = await checkAllowlist(live, agentRunId, kind, target, readAllowlist);
      } catch (error) {
        logger.log('warn', 'allowlist check failed', { runId, agentRunId, ...errorFields(error) });
      }
    }
    // The agent's mode is Full auto, so the engine pre-approves an allowed verdict: never parked.
    if (verdict?.allowed === true) return parkForOwner(live, agentRunId, request, verdict);
    countDiagnostic('full-auto-denied');
    logger.log('info', 'full auto tool use denied', {
      runId,
      agentRunId,
      // A tool name, never its input.
      tool: request.toolName,
    });
    return { allow: false, message: FULL_AUTO_DENIED_MESSAGE };
  }

  async function checkAllowlist(
    live: LiveRun,
    agentRunId: string,
    agentKind: RunAgentKind,
    target: AllowlistTarget,
    readAllowlist: NonNullable<ControlWorkspaceHooks['allowlist']>,
  ): Promise<AllowlistVerdict | undefined> {
    // ADR-0021: a run with a snapshotted policy is judged by it, never by the live project setup;
    // ADR-0023 §5: with this agent's own mode for the run (its node's, tightened), never the lead's
    // or another node's. The engine checks the verdict against the same mode again.
    const policy = live.state.approvalPolicy;
    const mode = agentModeOf(live, agentRunId);
    const context = await readAllowlist(
      live.state.run.projectId,
      policy === undefined ? undefined : { ...policy, mode: mode ?? policy.mode },
    );
    if (context === null) return undefined;
    const row = store.repos.workspaces.getByAgentRun(agentRunId);
    const ws =
      row === undefined || row.state !== 'active' ? undefined : await workspaceFor(live, row);
    return allowlistVerdict({ target, context, workspace: ws ?? null, agentKind });
  }

  /**
   * The approval mode this agent runs with (`effectiveMode`): its node's mode for the run, or the
   * run's mode for an agent the program has no node for. Undefined for the lead, the planner and
   * reviewers (never covered by a mode) and for runs without an approval policy.
   */
  function agentModeOf(live: LiveRun, agentRunId: string): ProjectApprovals['mode'] | undefined {
    const agent = live.state.agents.find((a) => a.id === agentRunId);
    return agent === undefined ? undefined : effectiveMode(live.state, agent);
  }

  /**
   * Records the request with the engine: auto-approved when the allowlist allows it, otherwise an
   * approval the agent waits on until the owner (or the timeout) decides.
   */
  function parkForOwner(
    live: LiveRun,
    agentRunId: string,
    request: PermissionRequest,
    verdict?: AllowlistVerdict,
  ): Promise<PermissionDecision> {
    const runId = live.state.run.id;
    let result: Applied<{ id: string; status: string }>;
    try {
      result = apply(live, (s, c) =>
        requestPermission(
          s,
          // Named fields only: nothing else from the adapter's request reaches the engine state.
          {
            agentRunId,
            toolName: request.toolName,
            toolUseId: request.toolUseId,
            summary: request.summary,
          },
          c,
          verdict === undefined ? {} : { allowlist: verdict },
        ),
      );
    } catch (error) {
      logger.log('error', 'approval request failed', { runId, agentRunId, ...errorFields(error) });
      return Promise.resolve({ allow: false, message: 'The control plane could not record this.' });
    }
    if (!result.ok) {
      logger.log('info', 'approval refused', { runId, agentRunId, code: result.refusal.code });
      return Promise.resolve({ allow: false, message: result.refusal.message });
    }
    const approvalId = result.value.id;
    if (result.value.status === 'approved') {
      logger.log('info', 'approval allowed by the project allowlist', { runId, approvalId });
      return Promise.resolve({ allow: true });
    }
    return new Promise((resolve) => permissions.set(approvalId, resolve));
  }

  /**
   * Lead tool calls: the engine validates (ADR-0013); a refusal is returned to the model as an
   * error. ADR-0021: `view_change` gets the change's diff appended (at most 32 KiB in all, sent
   * and never stored); `merge_change` answers once the server's merge is done or blocked.
   * ADR-0033: `message_agent` and `ask_lead` answer with the message's delivery state;
   * `get_review_findings` gets the change's stored findings appended (refused when none are).
   */
  async function leadTool(
    live: LiveRun,
    agentRunId: string,
    name: string,
    input: unknown,
  ): Promise<string> {
    const runId = live.state.run.id;
    if (name === 'choose_playbook') return choosePlaybook(live, agentRunId, input);
    if (name === 'classify_ticket') return Promise.resolve(classifyTicket(live, agentRunId, input));
    const [result, sends] = mailbox.capture(() =>
      apply(live, (s, c) =>
        leadToolCall(
          s,
          { callerAgentRunId: agentRunId, name, input, registeredProjectIds: projectIds() },
          c,
        ),
      ),
    );
    if (!result.ok) {
      logger.log('info', 'lead tool refused', { runId, tool: name, code: result.refusal.code });
      throw new Error(result.refusal.message);
    }
    logger.log('info', 'lead tool called', { runId, tool: name });
    if (name === 'code_map') return codeMapReply(live, input);
    if (gitTools.handles(name)) {
      // ADR-0043: the engine checked the role and the input; the broker answers from the caller's
      // own view, and only for an agent that holds its project's VM. Nothing it read is logged.
      const hold = vms.get(agentRunId);
      try {
        return await gitTools.reply(
          runId,
          agentRunId,
          hold === undefined
            ? undefined
            : {
                runId: hold.runId,
                projectId: hold.projectId,
                generation: deps.vmRuntime?.generationOf(hold.vm),
              },
          name,
          input,
        );
      } catch (error) {
        logger.log('info', 'lead tool refused', { runId, tool: name, code: 'git-broker' });
        throw error;
      }
    }
    if (name === 'view_change') {
      const target = LeadToolInputs.view_change.safeParse(input);
      if (!target.success) return result.value;
      const change = await loop.changeDiff(live, target.data.agentId, VIEW_DIFF_MAX_BYTES);
      return viewChangeReply(result.value, change?.diff ?? null);
    }
    if (name === 'merge_change') {
      const target = LeadToolInputs.merge_change.safeParse(input);
      const merging = target.success ? live.merges.get(target.data.agentId) : undefined;
      if (merging === undefined) return result.value;
      return (await merging).reply;
    }
    if (name === 'message_agent' || name === 'ask_lead') {
      const sent = sends.find((r) => r.entry?.from === agentRunId);
      if (sent === undefined) return result.value;
      return `${result.value.replace(/\.$/, '')}: ${deliveryLine(sent)}`;
    }
    if (name === 'get_review_findings') {
      const target = LeadToolInputs.get_review_findings.safeParse(input);
      const findings = target.success ? storedFindings(live, target.data.agentId) : null;
      if (findings === null) {
        logger.log('info', 'lead tool refused', { runId, tool: name, code: 'no-findings' });
        throw new Error(
          'No review findings are stored for that change yet (no review agent has reviewed it). Use view_change to see the change.',
        );
      }
      return `${result.value}\n${findings}`;
    }
    return result.value;
  }

  /**
   * ADR-0046 §6.1: the standing lead's `choose_playbook`. The control plane resolves the name to
   * a graph (only a playbook the owner made selectable, with the lead's additions in an open
   * project); the engine then checks the hold, the mode, the floor and the compile, and replaces
   * the run's snapshot, records the decision and starts the agents in one transition. Every
   * refusal comes back to the model as a plain sentence; logs carry codes only.
   */
  function choosePlaybook(live: LiveRun, agentRunId: string, input: unknown): Promise<string> {
    const runId = live.state.run.id;
    const refuse = (code: string, message: string): never => {
      logger.log('info', 'lead tool refused', { runId, tool: 'choose_playbook', code });
      throw new Error(message);
    };
    const parsed = LeadToolInputs.choose_playbook.safeParse(input);
    if (!parsed.success) {
      return Promise.reject(
        new Error('choose_playbook is not valid: name a playbook and give a short reason.'),
      );
    }
    try {
      if (live.state.agents.find((a) => a.kind === 'lead')?.id !== agentRunId) {
        refuse('not-lead', 'Only the project lead chooses the playbook.');
      }
      const planner = holdPlanners.get(runId);
      if (live.state.hold === undefined || planner === undefined) {
        refuse(
          'no-hold',
          'The playbook can only be chosen while the run waits for the choice; that time is over.',
        );
      }
      const resolved = planner?.choose({
        by: 'lead',
        playbook: parsed.data.playbook,
        addBlocks: parsed.data.addBlocks,
      });
      if (resolved === undefined || !resolved.ok) {
        return refuse('refused', resolved?.message ?? 'The playbook could not be chosen.');
      }
      const result = apply(live, (s, c) =>
        chooseRunPlaybook(
          s,
          { by: 'lead', choice: resolved.choice, reason: parsed.data.reason },
          c,
        ),
      );
      if (!result.ok) return refuse(result.refusal.code, result.refusal.message);
      logger.log('info', 'lead tool called', { runId, tool: 'choose_playbook' });
      const added = resolved.choice.added ?? [];
      return Promise.resolve(
        `Playbook "${resolved.choice.playbook.name ?? 'Default workflow'}" chosen` +
          (added.length > 0
            ? ` with ${added.length} added block${added.length === 1 ? '' : 's'}`
            : '') +
          '. The run starts with it now.',
      );
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }

  /**
   * ADR-0046 §6.4, step F: the standing lead's `classify_ticket`. It works only while the run's
   * hold is open (so only for a standing lead of a guided or open project), only for the run's own
   * ticket, and only when the ticket's type source is `default` (the owner left the type open). The
   * ticket's type and its source `lead` are written first, under that same condition, and the
   * engine records the decision; if the engine refuses, the ticket is put back. The run's floor
   * playbook was fixed at Start (§4.4) and is not touched: the type informs the lead's
   * `choose_playbook` and the owner, nothing more. Logs carry codes only, never the reason.
   */
  function classifyTicket(live: LiveRun, agentRunId: string, input: unknown): string {
    const runId = live.state.run.id;
    const refuse = (code: string, message: string): never => {
      logger.log('info', 'lead tool refused', { runId, tool: 'classify_ticket', code });
      throw new Error(message);
    };
    const parsed = LeadToolInputs.classify_ticket.safeParse(input);
    if (!parsed.success) {
      return refuse(
        'invalid-input',
        'classify_ticket is not valid: name the ticket, a type (feature, bug, chore or harness) and a short reason.',
      );
    }
    if (live.state.agents.find((a) => a.kind === 'lead')?.id !== agentRunId) {
      return refuse('not-lead', "Only the project lead can propose the ticket's type.");
    }
    if (live.state.hold === undefined || !holdPlanners.has(runId)) {
      return refuse(
        'no-hold',
        "The ticket's type can only be proposed while the run waits for the choice of playbook; that time is over.",
      );
    }
    const ticketId = live.state.run.ticketId;
    const tickets = store.workspaceRepos.tickets;
    const ticket = ticketId === null ? undefined : tickets.getById(ticketId);
    if (ticket === undefined) return refuse('no-ticket', 'This run has no ticket.');
    const named = parsed.data.ticket.trim();
    if (named !== ticket.key && named !== ticket.id) {
      return refuse(
        'other-ticket',
        `This run's ticket is ${ticket.key}; you can only classify that one.`,
      );
    }
    if (ticket.typeSource !== 'default') {
      return refuse(
        'owner-type',
        ticket.typeSource === 'lead'
          ? 'The type of this ticket is already proposed; the owner keeps or changes it.'
          : "The owner set this ticket's type. You can propose a type only for a ticket whose type the owner left to you.",
      );
    }
    const { type, reason } = parsed.data;
    const written = tickets.setType(
      ticket.id,
      { type, typeSource: 'lead', typeReason: reason },
      'default',
    );
    if (written === undefined) {
      return refuse(
        'owner-type',
        "The owner set this ticket's type just now; it is not yours to change.",
      );
    }
    const result = apply(live, (s, c) => recordTicketType(s, { type, reason }, c));
    if (!result.ok) {
      // The engine's own check failed after the write: put the ticket back as it was.
      tickets.setType(ticket.id, { type: ticket.type, typeSource: 'default' }, 'lead');
      return refuse(result.refusal.code, result.refusal.message);
    }
    deps.publish({
      kind: 'tickets-changed',
      lastEventId: deps.repos.events.maxId() ?? 0,
      sessionIds: [],
      projectIds: [live.state.run.projectId],
      runIds: [runId],
      ticketIds: [ticket.id],
    });
    logger.log('info', 'lead tool called', { runId, tool: 'classify_ticket' });
    return `Ticket ${ticket.key} is proposed as a ${type}. The owner keeps or changes it; this run's playbook is not changed by it. Choose the playbook next.`;
  }

  /**
   * ADR-0044 §5: the host side of a standing lead's tools. The run's lead is the engine agent the
   * turn borrows (`startLeadTurn`); a ticket tool goes through today's `leadTool` for it.
   */
  let leadToolBridgeMade: LeadToolBridge | undefined;
  const leadToolBridge = (): LeadToolBridge | undefined => {
    const tools = deps.leadTurnTools;
    if (tools === undefined) return undefined;
    return (leadToolBridgeMade ??= createLeadToolBridge({
      repos: tools.repos,
      projectExists: (projectId) => deps.repos.projects.getById(projectId) !== undefined,
      runOf: (runId) => {
        const live = runs.get(runId);
        const leadId = live?.state.agents.find((a) => a.kind === 'lead')?.id;
        if (live === undefined || leadId === undefined) return undefined;
        return {
          projectId: live.state.run.projectId,
          ticketId: live.state.run.ticketId ?? null,
          leadAgentRunId: leadId,
        };
      },
      callTicketTool: (runId, leadAgentRunId, name, input) => {
        const live = runs.get(runId);
        if (live === undefined) return Promise.reject(new Error('The run is no longer available.'));
        if (SLOT_FREE_LEAD_TOOLS.has(name)) return leadTool(live, leadAgentRunId, name, input);
        // A tool that may make a run that waits for the owner work again needs a slot (no queue:
        // the lead is told, and decides again later).
        return withSlot(live, null, () =>
          leadTool(live, leadAgentRunId, name, input),
        ) as Promise<string>;
      },
      ...(tools.startTicket !== undefined && { startTicket: tools.startTicket }),
      onYielded: (turnId, generation) => {
        // ADR-0046 §12: the notices this turn's brief carried were handled.
        const told = leadTurnNotices.get(turnId);
        leadTurnNotices.delete(turnId);
        const kept = told === undefined ? undefined : runs.get(told.runId)?.standingNotices;
        if (told !== undefined && kept !== undefined) removeToldNotices(kept, told.upTo);
        tools.onYielded(turnId, generation);
      },
      count: (name, by = 1) => {
        counters.diagnostics[name] = (counters.diagnostics[name] ?? 0) + by;
      },
      logger,
    }));
  };

  /**
   * ADR-0033 §5: the latest review agent findings stored for a change (its round's row and the
   * findings comment, ADR-0021 §6), for the lead; null when none are stored. Sent, never logged.
   */
  function storedFindings(live: LiveRun, agentRunId: string): string | null {
    const rows = store.loopRepos.changeReviews
      .listForAgentRun(agentRunId)
      .filter(
        (r) => r.runId === live.state.run.id && r.reviewer === 'agent' && r.commentId !== null,
      );
    const latest = rows
      .map((r, i) => ({ r, i }))
      .sort((x, y) => x.r.round - y.r.round || x.i - y.i)
      .at(-1)?.r;
    if (latest === undefined || latest.commentId === null) return null;
    const comment = store.workspaceRepos.comments.getById(latest.commentId);
    if (comment === undefined) return null;
    const reviewer =
      latest.reviewerAgentRunId === null
        ? 'a review agent'
        : `${roleOf(live, latest.reviewerAgentRunId)} (agentId ${latest.reviewerAgentRunId})`;
    return [
      `Review round ${latest.round}, by ${reviewer}. Verdict: ${latest.verdict ?? 'none'}.`,
      `Findings:\n${comment.body}`,
    ].join('\n');
  }

  async function workspaceFor(live: LiveRun, row: WorkspaceRow): Promise<Workspace> {
    const known = live.workspaces.get(row.agentRunId);
    if (known !== undefined) return known;
    const project = deps.repos.projects.getById(row.projectId);
    const ws = await workspaceFromRow(row, project?.rootPath ?? null, deps.git);
    live.workspaces.set(row.agentRunId, ws);
    return ws;
  }

  function detail(live: LiveRun): RunDetailDto {
    const runId = live.state.run.id;
    const followUp = followUpView(live.state, followUpFacts(live));
    const dto = toRunDetail(live.state, {
      stored: store.repos.agentRuns.listForRun(runId),
      workspaces: store.repos.workspaces.listForRun(runId),
      messages: store.repos.messages.list(runId, { limit: MAX_PAGE_SIZE }),
      ...(followUp !== undefined && { followUp }),
    });
    // ADR-0033 §7: metadata only, the latest entries; absent while the run has none.
    if (live.mail.outbox.length > 0) dto.outbox = mailbox.outbox(live);
    // ADR-0021: absent for runs before it, so their detail is unchanged.
    const policy = live.state.approvalPolicy;
    if (policy !== undefined) dto.approvalMode = policy.mode;
    // ADR-0046 §2: absent for runs before playbooks, so their detail is unchanged.
    const playbook = store.repos.runs.getPlaybook(runId);
    if (playbook !== null && playbook !== undefined) dto.playbook = playbook;
    // ADR-0046 §3, §7, §9: the mode, the open hold and every decision, for the run page.
    if (live.state.leadAutonomy !== undefined) dto.leadAutonomy = live.state.leadAutonomy;
    if (live.state.decisions !== undefined && live.state.decisions.length > 0) {
      dto.decisions = [...live.state.decisions];
    }
    const hold = live.state.hold;
    // A finished run has no hold to show, whatever an old snapshot kept.
    if (hold !== undefined && !isTerminalRunStatus(live.state.run.status)) {
      dto.hold = {
        openedAt: hold.openedAt,
        expiresAt: new Date(Date.parse(hold.openedAt) + PLAYBOOK_HOLD_MS).toISOString(),
        ...(hold.recovered === true && { recovered: true as const }),
      };
    }
    const integration = live.state.integration;
    if (integration !== undefined) {
      const branch = store.loopRepos.ticketBranches.getByRun(runId);
      dto.ticketBranch = branch === undefined ? null : toTicketBranchDto(branch);
      const program = programOf(live.state);
      dto.changes = toChangeReviewDtos({
        agents: live.state.agents,
        reviews: store.loopRepos.changeReviews.listForRun(runId),
        checks: store.loopRepos.checkCommits.listForRun(runId),
        maxReworkRounds: integration.maxReworkRounds,
        // ADR-0023: each change's rounds come from its node's review route (the lead's, plus the
        // reviewer's on route c); a version 1 run's route carries its single limit.
        maxRoundsOf: (agentRunId) => {
          const agent = live.state.agents.find((a) => a.id === agentRunId);
          if (agent === undefined) return integration.maxReworkRounds;
          const route = reviewRouteOf(program, agent);
          return route.by === 'agent' && route.then === 'direct'
            ? route.leadRounds + route.reviewerRounds
            : route.leadRounds;
        },
      });
      dto.reviewer = integration.reviewer;
      dto.maxReworkRounds = integration.maxReworkRounds;
    }
    return dto;
  }

  function agentDto(live: LiveRun, agentRunId: string): AgentRunDto {
    const agent = live.state.agents.find((a) => a.id === agentRunId);
    if (agent === undefined) throw notFound(`Agent ${agentRunId} not found`);
    const stored = store.repos.agentRuns.getById(agentRunId);
    return toAgentDto(
      agent,
      stored?.sessionId ?? null,
      store.repos.workspaces.getByAgentRun(agentRunId),
      stored?.runsIn ?? null,
    );
  }

  /**
   * ADR-0026 §5: a change whose worktree was removed (merged or discarded), from its recorded
   * commits: the worktree's start (`baseCommit`) to its sealed head. Empty when either is not
   * recorded or git no longer has it. Computed per request, never stored.
   */
  async function recordedChange(
    live: LiveRun,
    row: WorkspaceRow,
  ): Promise<{
    files: ReviewDto['agents'][number]['files'];
    diff: string;
    diffTruncated: boolean;
  }> {
    const none = { files: [], diff: '', diffTruncated: false };
    const head = store.loopRepos.workspaceChanges.getByAgentRun(row.agentRunId)?.headCommit ?? null;
    const project = deps.repos.projects.getById(live.state.run.projectId);
    if (head === null || row.baseCommit === null || project === undefined) return none;
    try {
      const changes = await deps.workspaces.diffCommits(project.rootPath, row.baseCommit, head);
      return changes ?? none;
    } catch (error) {
      if (!(error instanceof WorkspaceError)) throw error;
      logger.log('warn', 'recorded change unavailable', {
        runId: live.state.run.id,
        agentRunId: row.agentRunId,
        code: error.code,
      });
      return none;
    }
  }

  async function review(runId: string): Promise<ReviewDto> {
    const live = get(runId);
    const agents: ReviewDto['agents'] = [];
    const tip = store.loopRepos.ticketBranches.getByRun(runId)?.headCommit;
    for (const agent of live.state.agents) {
      // Live helpers and testers are still changing their tree; they are reviewed once they stop.
      // ADR-0021: in a loop run, a change is listed once it is sealed, until it is decided.
      const state =
        agent.review ??
        (agent.change !== undefined && agent.change.headCommit !== null ? 'pending' : null);
      if (!hasReviewableChange(agent.kind) || state === null) continue;
      const row = store.repos.workspaces.getByAgentRun(agent.id);
      if (row === undefined) continue;
      const base = {
        agentRunId: agent.id,
        role: agent.role,
        branch: row.branch,
        baseBranch: row.baseBranch,
        state,
      };
      if (row.state === 'removed') {
        // ADR-0026 §5: a decided change's worktree is gone; its files come from the recorded
        // commits while git has them (empty otherwise, and for runs before the review loop).
        agents.push({ ...base, ...(await recordedChange(live, row)) });
        continue;
      }
      try {
        const ws = await workspaceFor(live, row);
        const sealed = agent.change !== undefined && agent.change.headCommit !== null;
        // A sealed change is shown against the current ticket tip: only what it adds.
        const changes =
          sealed && tip !== undefined
            ? await deps.workspaces.changeDiff(ws, tip)
            : await deps.workspaces.changes(ws);
        store.repos.workspaces.setReview(row.id, {
          reviewState: row.reviewState,
          changedFiles: changes.files.length,
        });
        agents.push({ ...base, ...changes });
      } catch (error) {
        if (!(error instanceof WorkspaceError)) throw error;
        logger.log('warn', 'review changes unavailable', {
          runId,
          agentRunId: agent.id,
          code: error.code,
        });
      }
    }
    return { runId, agents };
  }

  async function applyReview(
    runId: string,
    agentRunId: string,
    action: 'merge' | 'discard',
  ): Promise<'merged' | 'discarded' | 'no-changes'> {
    const live = get(runId);
    const check = checkReviewAction(live.state, agentRunId);
    if (check !== null) throw refusalError(check);
    if (reviewing.has(agentRunId)) {
      throw new HttpError(409, 'review_in_progress', 'This review is already being applied');
    }
    reviewing.add(agentRunId);
    try {
      const role = live.state.agents.find((a) => a.id === agentRunId)?.role;
      const row = store.repos.workspaces.getByAgentRun(agentRunId);
      let outcome: 'merged' | 'discarded' | 'no-changes' = 'no-changes';
      if (row !== undefined && row.state === 'active') {
        const ws = await workspaceFor(live, row);
        // Let the observation pipeline read the worker's transcript while its root still exists.
        await deps.flushIngestion?.().catch(() => undefined);
        if (action === 'merge') {
          const merged = await deps.workspaces.merge(ws, role === undefined ? {} : { role });
          outcome = merged.outcome;
        } else {
          outcome = 'discarded';
        }
        // Recorded before the worktree goes, so a crash in between never loses a merge.
        store.repos.workspaces.setReview(row.id, { reviewState: outcome });
        try {
          // After a merge the branch is in the base; the worktree and branch are released.
          await deps.workspaces.discard(ws);
          store.repos.workspaces.markRemoved(row.id);
          live.workspaces.delete(agentRunId);
        } catch (error) {
          logger.log('warn', 'workspace release failed', {
            runId,
            agentRunId,
            ...errorFields(error),
          });
        }
      } else if (row !== undefined && row.reviewState !== 'pending') {
        outcome = row.reviewState;
      }
      applyOrThrow(live, (s, c) => recordReview(s, agentRunId, outcome, c));
      logger.log('info', 'review recorded', { runId, agentRunId, outcome });
      return outcome;
    } catch (error) {
      if (error instanceof WorkspaceError) {
        logger.log('info', 'review refused', { runId, agentRunId, code: error.code });
        throw workspaceError(error);
      }
      throw error;
    } finally {
      reviewing.delete(agentRunId);
    }
  }

  function sweep(): void {
    if (closed) return;
    // ADR-0043: an agent not confirmed stopped is asked again, whatever run it belonged to.
    retryUnconfirmed();
    const now = deps.now();
    for (const live of runs.values()) {
      const runId = live.state.run.id;
      try {
        if (live.state.approvals.some((a) => isApprovalOverdue(a, now, approvalTimeoutMs))) {
          const result = apply(live, (s, c) => expireApprovals(s, c, approvalTimeoutMs));
          if (result.ok) logger.log('info', 'approvals expired', { runId, count: result.value });
        }
        const run = live.state.run;
        // ADR-0046 §7.4: a hold ends when the lead is off or no longer serves, or at its limit.
        if (live.state.hold !== undefined && live.state.hold.recovered !== true) {
          const closer =
            deps.standingLead?.serves(run.projectId) !== true
              ? 'lead-off'
              : isHoldOverdue(live.state, now, PLAYBOOK_HOLD_MS)
                ? 'timeout'
                : undefined;
          if (closer !== undefined) {
            const outcome = apply(live, (s, c) => closeHold(s, closer, c));
            logger.log('info', 'playbook hold closed', { runId, closer, ok: outcome.ok });
          }
        }
        // P-D: the time a run waits only for the owner's decision does not count.
        if (WORKING.includes(run.status) && isRunOverdue(live.state, now, runTimeoutMs)) {
          logger.log('warn', 'run timed out', { runId });
          apply(live, timeOutRun);
        }
        if (
          live.state.run.status === 'CANCELLING' &&
          live.cancellingSince !== null &&
          now.getTime() - live.cancellingSince >= cancelGraceMs
        ) {
          // The grace period is over: drop what is still running and finish the cancellation.
          for (const [agentRunId, handle] of [...live.handles]) {
            handle.abort();
            // ADR-0043: an agent in a VM is gone only when its stop is confirmed (its client
            // exited or the VM stopped). Until then its handle stays and the run keeps
            // cancelling; the next sweep tries again.
            // A release already under way (this sweep's retry of an unconfirmed stop, say) is the
            // one waited for; its answer ends the handle.
            const pending =
              releases.get(agentRunId) ??
              (vms.has(agentRunId) ? releaseAndConfirm(agentRunId) : undefined);
            if (pending !== undefined) {
              void pending.then((stopped) => {
                if (!stopped || live.handles.get(agentRunId) !== handle) return;
                live.handles.delete(agentRunId);
                maybeCompleteCancellation(live);
              });
              continue;
            }
            // The pump's own release is skipped once its handle is gone.
            releaseVm(agentRunId);
            live.handles.delete(agentRunId);
          }
          live.starting.clear();
          logger.log('warn', 'run cancellation forced', { runId });
          maybeCompleteCancellation(live);
        }
      } catch (error) {
        logger.log('error', 'control sweep failed', { runId, ...errorFields(error) });
      }
    }
  }

  // Restart (ADR-0013 §7): nothing is relaunched; live work becomes NEEDS_REVIEW.
  for (const run of store.repos.runs.listByStatus(NON_TERMINAL)) {
    const state = store.load(run.id);
    if (state === undefined) continue;
    const live = newLive(state);
    runs.set(run.id, live);
    const result = recoverAfterRestart(state, ctx());
    if (result.ok) {
      store.commit(state, result.state, []);
      live.state = result.state;
      live.cancellingSince = null;
      // ADR-0046 §7.5: a hold the restart closed leaves its decision on the ticket.
      decisionComments(state, result.state);
      // A run that was being stopped finishes stopping here (ADR-0013 §7): its facts-only
      // summary, unless it already has one (`endTrigger` is null for NEEDS_REVIEW).
      const ended = endTrigger(state, result.state);
      if (ended !== null) summaries.schedule(live, ended);
      logger.log('info', 'run recovered after restart', {
        runId: run.id,
        status: result.state.run.status,
      });
    }
    if (live.state.run.status === 'REVIEW') resolveEmptyReviews(live);
  }

  const runExists = (runId: string) => store.repos.runs.getById(runId) !== undefined;

  /**
   * ADR-0043: the recovery below discards an interrupted resolver's worktree. In a VM project whose
   * VM was not confirmed stopped at start-up (`vmSweep.sweepable`), an agent from before the crash
   * may still run in that folder, so nothing in it is removed. The worktree's record ends here, so
   * the folder is an orphan that the next start removes once the VM has stopped; the operation
   * itself still ends as interrupted.
   */
  function holdUnsweptResolverWorktrees(): void {
    const sweep = deps.vmSweep;
    if (sweep === undefined) return;
    for (const op of store.loopRepos.conflictResolutions.listActive()) {
      if (op.resolverAgentRunId === null) continue;
      try {
        if (!projectUsesVm(op.projectId) || sweep.sweepable(op.projectId)) continue;
        const row = store.repos.workspaces.getByAgentRun(op.resolverAgentRunId);
        if (row === undefined || row.state !== 'active') continue;
        store.repos.workspaces.markRemoved(row.id);
        countDiagnostic('vm-folder-not-swept');
        logger.log('warn', 'project vm not stopped; resolver worktree left for the next start', {
          projectId: op.projectId,
          runId: op.runId,
          agentRunId: op.resolverAgentRunId,
        });
      } catch (error) {
        logger.log('warn', 'resolver worktree hold failed', {
          operationId: op.id,
          ...errorFields(error),
        });
      }
    }
  }

  return {
    enabled: deps.enabled,
    csrfToken,
    attachmentFiles,

    activeRuns(projectId) {
      const active = new Map<string, RunStatus>();
      for (const run of store.repos.runs.listByStatus(NON_TERMINAL)) {
        if (run.projectId === projectId) active.set(run.id, run.status);
      }
      for (const live of runs.values()) {
        const run = live.state.run;
        if (run.projectId !== projectId) continue;
        const working =
          NON_TERMINAL.includes(run.status) ||
          live.handles.size > 0 ||
          live.starting.size > 0 ||
          live.followUp !== undefined ||
          live.merges.size > 0 ||
          leadTurnRuns.has(run.id);
        if (working) active.set(run.id, run.status);
      }
      for (const op of store.loopRepos.conflictResolutions.listActive()) {
        if (op.projectId !== projectId || active.has(op.runId)) continue;
        const status =
          runs.get(op.runId)?.state.run.status ?? store.repos.runs.getById(op.runId)?.status;
        if (status !== undefined) active.set(op.runId, status);
      }
      return [...active].map(([runId, status]) => ({ runId, status }));
    },

    forgetRuns(runIds) {
      for (const runId of runIds) runs.delete(runId);
    },

    async start() {
      // ADR-0043: a VM's agents can outlive a crash of the app; each project VM is stopped before
      // anything in its folder is removed, and a folder whose VM did not stop is left alone.
      try {
        await deps.vmSweep?.prepare();
      } catch (error) {
        logger.log('warn', 'project vms not stopped before cleanup', errorFields(error));
      }
      // No agent survives a restart: reviewers' checkouts and skills plugins are temporary
      // (ADR-0019). Removed even with managed agents off, since nothing can use them.
      try {
        // ADR-0036: a folder of a run whose row is gone (a removed project) is deleted with the
        // file system only: no git command on the owner's repository, no branch deleted.
        const checkouts = await reviewCheckouts.cleanupOrphans(runExists);
        const plugins = await skillsPlugins.cleanupAll();
        // ADR-0022: Full auto's per-run sandbox temp folders.
        const sandboxTemp = await fullAutoPaths.cleanupAll();
        // ADR-0021: temporary checkouts of ticket branch tips (checks, update from base).
        const tipCheckouts = await deps.workspaces.cleanupCheckouts(runExists);
        // ADR-0043: a VM project's read checkouts and run folders (attachment copies, skills
        // plugins) in its VM folder; no agent survives a restart, so none is needed.
        const readCheckoutsRemoved = await deps.workspaces.cleanupReadCheckouts();
        const vmRunFolders = await deps.workspaces.cleanupVmRunFolders();
        logger.log('info', 'temporary agent folders cleaned', {
          checkouts,
          plugins,
          tipCheckouts,
          sandboxTemp,
          readCheckouts: readCheckoutsRemoved,
          vmRunFolders,
        });
      } catch (error) {
        logger.log('warn', 'temporary agent folder cleanup failed', errorFields(error));
      }
      if (!deps.enabled) return;
      // ADR-0030: interrupted conflict resolutions end (never relaunched or republished), and
      // their resolvers' half-done worktrees are discarded before the orphan cleanup.
      holdUnsweptResolverWorktrees();
      await resolution.recover((runId) => runs.get(runId));
      // Worktrees the database still references stay, NEEDS_REVIEW ones included.
      const keep = store.repos.workspaces
        .listActive()
        .map((w) => ({ runId: w.runId, agentId: w.agentRunId }));
      try {
        const result = await deps.workspaces.cleanupOrphans(keep, runExists);
        logger.log('info', 'orphan worktrees cleaned', {
          removed: result.removed.length,
          kept: result.kept,
          failed: result.failed,
        });
      } catch (error) {
        logger.log('warn', 'orphan worktree cleanup failed', errorFields(error));
      }
      if (sweepIntervalMs !== null && sweepTimer === undefined) {
        sweepTimer = setInterval(sweep, sweepIntervalMs);
        sweepTimer.unref();
      }
    },

    async close() {
      closed = true;
      // A launch still waiting for a slot starts nothing (the next start recovers its agent). The
      // scheduler may be shared with the assistant, so only this service's waits end.
      for (const runId of runs.keys()) sessions.cancelGroup(runId);
      if (sweepTimer !== undefined) clearInterval(sweepTimer);
      for (const resolve of permissions.values()) {
        resolve({ allow: false, message: 'The control plane is shutting down.' });
      }
      permissions.clear();
      for (const live of runs.values()) {
        for (const handle of live.handles.values()) handle.abort();
        live.followUp?.abort();
      }
      // ADR-0043: no agent process outlives the app inside a VM (an agent that ignores abort
      // included); a start after this one is released by the start itself.
      for (const agentRunId of new Set([...vms.keys(), ...readCheckouts.keys()])) {
        releaseVm(agentRunId);
      }
      // An agent stream that ignores abort must not hold up shutdown past the grace period;
      // nothing it emits is recorded any more (`closed`).
      let timer: ReturnType<typeof setTimeout> | undefined;
      const grace = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, cancelGraceMs);
        timer.unref();
      });
      await Promise.race([Promise.allSettled([...pumps]), grace]);
      clearTimeout(timer);
      while (tasks.size > 0) await Promise.allSettled([...tasks]);
    },

    listRuns() {
      return store.repos.runs.list({ limit: 100 }).map(toRunSummary);
    },

    getRun(runId) {
      return detail(get(runId));
    },

    createRun(body) {
      const input = StartRunRequestSchema.parse(body);
      const project = deps.repos.projects.getById(input.projectId);
      const runId = newId();
      const title = (input.title ?? `Run in ${project?.name ?? 'project'}`).slice(0, 200);
      const result = createRun(
        {
          runId,
          leadAgentRunId: newId(),
          projectId: input.projectId,
          title,
          ...(input.budget !== undefined && { budget: input.budget }),
          registeredProjectIds: projectIds(),
        },
        ctx(),
      );
      if (!result.ok) throw refusalError(result.refusal);
      store.commit(null, result.state, []);
      const live = newLive(result.state);
      runs.set(runId, live);
      notify('runs-changed', live);
      logger.log('info', 'run created', { runId, projectId: input.projectId });
      return detail(live);
    },

    chat(runId, body) {
      const input = ChatRequestSchema.parse(body);
      const live = get(runId);
      if (leadHasEnded(live.state)) {
        // ADR-0020: the owner's message brings the ended lead back for one answers-only turn.
        const facts = followUpFacts(live);
        applyOrThrow(live, (s, c) => followUpChat(s, input.text, c, facts));
        logger.log('info', 'follow-up turn requested', { runId });
        const [stored] = store.repos.messages.list(runId, { limit: 1 });
        if (stored === undefined || stored.role !== 'owner') {
          throw new HttpError(500, 'internal_error', 'The message was not stored');
        }
        deps.standingLead?.ownerMessage(live.state.run, stored.id);
        return toChatMessageDto(stored, true);
      }
      applyOrThrow(live, (s, c) => ownerChat(s, input.text, c));
      // Stored in the same synchronous step, so the newest message is this one.
      const [stored] = store.repos.messages.list(runId, { limit: 1 });
      if (stored === undefined || stored.role !== 'owner') {
        throw new HttpError(500, 'internal_error', 'The message was not stored');
      }
      deps.standingLead?.ownerMessage(live.state.run, stored.id);
      return toChatMessageDto(stored);
    },

    decideApproval(approvalId, body) {
      const input = ApprovalDecisionRequestSchema.parse(body);
      const row = store.repos.approvals.getById(approvalId);
      if (row === undefined) {
        throw new HttpError(404, 'approval_not_found', `Approval ${approvalId} not found`);
      }
      const live = get(row.runId);
      applyOrThrow(live, (s, c) =>
        decideApproval(
          s,
          approvalId,
          input.decision,
          c,
          input.message === undefined ? {} : { message: input.message },
        ),
      );
      logger.log('info', 'approval decided', {
        runId: row.runId,
        approvalId,
        decision: input.decision,
      });
      const approval = live.state.approvals.find((a) => a.id === approvalId);
      if (approval === undefined) throw notFound(`Approval ${approvalId} not found`);
      return toApprovalDto(approval);
    },

    stopAgent(runId, agentRunId) {
      const live = get(runId);
      const agent = live.state.agents.find((a) => a.id === agentRunId);
      if (agent?.kind === 'lead' && leadHasEnded(live.state) && hasFollowUpTurn(live)) {
        // The owner's Stop on the ended lead ends its follow-up turn (ADR-0020).
        applyOrThrow(live, stopFollowUp);
        logger.log('info', 'follow-up turn stopped by owner', { runId });
        return agentDto(live, agentRunId);
      }
      applyOrThrow(live, (s, c) => stopAgent(s, agentRunId, c));
      logger.log('info', 'agent stopped by owner', { runId, agentRunId });
      return agentDto(live, agentRunId);
    },

    async messageAgent(runId, agentRunId, body) {
      const input = ChatRequestSchema.parse(body);
      const live = get(runId);
      const lead = live.state.agents.find((a) => a.kind === 'lead');
      if (lead === undefined) throw notFound(`Run ${runId} has no lead agent`);
      // A message wakes an idle worker: on a run that waits for the owner it takes a slot, as the
      // lead's own `message_agent` does (P5 verification, N2). It cannot wait: refused (409).
      const sent = await withSlot(live, null, () => {
        // The engine's `message_agent` checks apply unchanged (run active, worker live, budget).
        applyOrThrow(live, (s, c) =>
          leadToolCall(
            s,
            {
              callerAgentRunId: lead.id,
              name: 'message_agent',
              input: { agentId: agentRunId, text: input.text },
              registeredProjectIds: projectIds(),
            },
            c,
          ),
        );
        logger.log('info', 'agent messaged by owner', { runId, agentRunId });
        return agentDto(live, agentRunId);
      });
      // Only an action that can wait is ever answered as queued; this one cannot.
      if (isResumeQueued(sent)) throw new HttpError(409, 'no_slot', 'No slot is free.');
      return sent;
    },

    stopRun(runId) {
      const live = get(runId);
      applyOrThrow(live, cancelRun);
      logger.log('info', 'run stopped by owner', { runId });
      return summaryOf(live.state);
    },

    review,

    async reviewAction(runId, body) {
      const input = ReviewActionRequestSchema.parse(body);
      const live = get(runId);
      // Merging or discarding a change frees or keeps a slot, so it needs none (lead decision on
      // the P5 verification, N3). Only a rework makes the run work again.
      if (input.action !== 'rework') return reviewActionNow(runId, live, input);
      return withSlot(
        live,
        {
          type: 'review',
          agentRunId: input.agentRunId,
          action: input.action,
          ...(input.reason !== undefined && { reason: input.reason }),
          ...(input.comment !== undefined && { comment: input.comment }),
        },
        () => reviewActionNow(runId, live, input),
      );
    },

    async continueRun(runId) {
      const live = get(runId);
      return withSlot(live, { type: 'continue' }, () => {
        applyOrThrow(live, continueStages);
        logger.log('info', 'stages continued by owner', { runId });
        return detail(live);
      });
    },

    async decidePlan(runId, planId, decision, comment) {
      const live = get(runId);
      const action: ProjectLeadResumeAction = {
        type: 'plan',
        planId,
        decision,
        ...(comment !== undefined && { comment }),
      };
      return withSlot(live, action, () => {
        const plan = applyOrThrow(live, (s, c) => decidePlan(s, planId, decision, c, comment));
        logger.log('info', 'plan decided by owner', { runId, planId, decision });
        return plan;
      });
    },

    async decidePlanOption(runId, decision, input) {
      const live = get(runId);
      const action: ProjectLeadResumeAction = {
        type: 'plan-option',
        decision,
        ...(input.planOptionId !== undefined && { planOptionId: input.planOptionId }),
        ...(input.comment !== undefined && { comment: input.comment }),
      };
      return withSlot(live, action, () => {
        const option = applyOrThrow(live, (s, c) => decidePlanOption(s, decision, c, input));
        logger.log('info', 'plan option decided by owner', {
          runId,
          planOptionId: option?.id ?? null,
          decision,
        });
        return option;
      });
    },

    createTicketRun(input) {
      const { runId, standing, guided, autonomy, holds, result } = buildTicketRun(input);
      const inTransaction = input.inTransaction;
      commit(
        null,
        result.state,
        result.effects,
        inTransaction === undefined && !standing && input.playbook === undefined && !guided
          ? undefined
          : () => {
              inTransaction?.(runId);
              if (standing) store.repos.runs.setLeadMode(runId, 'standing');
              // ADR-0046 §2: the playbook's id, its name as it is now, and who picked it.
              if (input.playbook !== undefined) store.repos.runs.setPlaybook(runId, input.playbook);
              // ADR-0046 §3: the mode the run started under, for good.
              if (autonomy !== undefined && guided)
                store.repos.runs.setLeadAutonomy(runId, autonomy);
            },
      );
      const live = newLive(result.state);
      runs.set(runId, live);
      const planner = input.holdPlanner;
      if (holds && planner !== undefined) holdPlanners.set(runId, planner);
      startCodeMap(live);
      notify('runs-changed', live);
      perform(live, result.effects);
      afterCommit(null, live.state);
      logger.log('info', 'ticket run created', { runId, projectId: input.projectId });
      return detail(live);
    },

    checkTicketRun(input) {
      buildTicketRun(input);
    },

    startWithPlaybook(runId, body) {
      const live = get(runId);
      const input = StartWithPlaybookRequestSchema.parse(body);
      const planner = holdPlanners.get(runId);
      if (live.state.hold === undefined || planner === undefined) {
        throw new HttpError(
          409,
          'no_playbook_hold',
          'The run is not waiting for a playbook choice. It has started.',
        );
      }
      if (input.playbookId === planner.originalId) {
        applyOrThrow(live, (s, c) => closeHold(s, 'owner', c));
      } else {
        const resolved = planner.choose({ by: 'owner', playbook: input.playbookId });
        if (!resolved.ok) {
          throw new HttpError(
            resolved.unknown === true ? 404 : 409,
            resolved.unknown === true ? 'playbook_not_found' : 'playbook_cannot_run',
            resolved.message,
          );
        }
        applyOrThrow(live, (s, c) =>
          chooseRunPlaybook(s, { by: 'owner', choice: resolved.choice, reason: '' }, c),
        );
      }
      logger.log('info', 'run started with a playbook by the owner', { runId });
      return detail(live);
    },

    autonomyBrief(runId) {
      const state = runs.get(runId)?.state;
      if (state?.leadAutonomy === undefined) return undefined;
      const planner = holdPlanners.get(runId);
      const hold = state.hold;
      const ticketFacts = ticketOfRun(state);
      return autonomyBrief({
        mode: state.leadAutonomy,
        ...(hold !== undefined &&
          planner !== undefined && {
            hold: {
              fallback:
                store.repos.runs.getPlaybook(runId)?.name ??
                'the playbook the run was created with',
              expiresAt: new Date(Date.parse(hold.openedAt) + PLAYBOOK_HOLD_MS).toISOString(),
              playbooks: planner.playbooks(),
              ...(ticketFacts !== undefined && { ticket: ticketFacts }),
            },
          }),
        decisions: state.decisions ?? [],
      });
    },

    runDecisions(runId) {
      get(runId);
      return { decisions: store.redesignRepos.runDecisions.list(runId) };
    },

    runWorkflow(runId) {
      const state = get(runId).state;
      const dto = deriveRunWorkflow(state);
      if (state.integration === undefined || dto.review !== undefined) return dto;
      const changes = state.agents.flatMap((a) => (a.change === undefined ? [] : [a.change]));
      return { ...dto, review: reviewCounts(changes) };
    },

    runWorkflowGraph(runId) {
      const state = get(runId).state;
      return { runId, graph: runGraphV3Of(state), ...deriveRunWorkflowGraph(state) };
    },

    ticketBranch(runId) {
      const live = get(runId);
      // ADR-0030: a project that delegated conflict resolution updates a moved target by itself.
      resolution.maybeAutoStart(live);
      return loop.ticketBranchReview(live);
    },

    conflictResolution(runId) {
      return resolution.view(get(runId));
    },

    startConflictResolution(runId) {
      const live = get(runId);
      // A resolver agent works: on a run that waits for the owner it needs a slot (no queue).
      return withSlot(live, null, () => resolution.startByOwner(live)) as ReturnType<
        typeof resolution.startByOwner
      >;
    },

    cancelConflictResolution(runId) {
      return resolution.cancel(get(runId));
    },

    promoteConflictResolution(runId, body) {
      return resolution.promote(get(runId), body);
    },

    async ticketBranchAction(runId, body) {
      const live = get(runId);
      await loop.ticketBranchAction(live, body, {
        ownerComment: (text) => {
          // The owner's own words (ADR-0016, ADR-0021 §6), kept on the ticket.
          const ticketId = live.state.run.ticketId;
          if (ticketId === null) return;
          try {
            store.workspaceRepos.comments.insert({
              ticketId,
              runId,
              author: 'owner',
              body: text.slice(0, 8000),
              kind: 'comment',
            });
          } catch (error) {
            logger.log('error', 'owner comment not stored', { runId, ...errorFields(error) });
          }
        },
        // ADR-0024 §3: the merge line, app data only (branch names and a commit id).
        appComment: (text) => appComment(live, text),
      });
      // ADR-0030: a merge moved a target; other tickets of the project waiting on it may update
      // themselves when their project delegated it.
      if (live.state.run.status === 'COMPLETED') {
        for (const other of runs.values()) {
          if (other === live || other.state.run.projectId !== live.state.run.projectId) continue;
          if (other.state.run.status === 'REVIEW') resolution.maybeAutoStart(other);
        }
      }
      return loop.ticketBranchReview(live);
    },

    async resetTicketBranch(runId, body) {
      const live = get(runId);
      await loop.resetTicketBranch(live, body);
      return loop.ticketBranchReview(live);
    },

    openPullRequest(runId, body, ticket) {
      return loop.openPullRequest(get(runId), body, ticket);
    },

    refreshPullRequest(runId) {
      return loop.refreshPullRequest(get(runId));
    },

    peek(runId) {
      return runs.get(runId)?.state;
    },

    async agentWorkspace(runId, agentRunId) {
      const row = store.repos.workspaces.getByAgentRun(agentRunId);
      if (row === undefined || row.runId !== runId || row.state !== 'active') return undefined;
      return workspaceFor(get(runId), row);
    },

    extraRoots() {
      const roots = store.repos.workspaces
        .listActive()
        .map((w) => ({ projectId: w.projectId, rootPath: w.worktreePath }));
      // A reviewer's session is the project's too, while its checkout exists.
      for (const { projectId, checkout } of activeCheckouts.values()) {
        roots.push({ projectId, rootPath: checkout.path });
      }
      // ADR-0043: the lead, planner, researcher, follow-up and assistant of a VM project read a
      // checkout in `<vm folder>/read`; their sessions are the project's too.
      if (deps.projectRootOf !== undefined) {
        for (const project of deps.repos.projects.list()) {
          const folder = deps.projectRootOf(project.id);
          if (folder !== undefined)
            roots.push({ projectId: project.id, rootPath: join(folder, 'read') });
        }
      }
      return roots;
    },

    vmInUse(projectId) {
      for (const hold of vms.values()) if (hold.projectId === projectId) return true;
      for (const live of runs.values()) {
        if (live.state.run.projectId !== projectId) continue;
        if (live.handles.size > 0 || live.starting.size > 0 || live.followUp !== undefined) {
          return true;
        }
      }
      return false;
    },

    isManagedPath(cwd) {
      return worktreesDirs.some((dir) => isPathInside(dir, cwd));
    },

    startLeadTurn,

    sweep,

    countDiagnostic,

    async idle() {
      for (let i = 0; i < 50; i++) {
        await new Promise((resolve) => setImmediate(resolve));
        if (tasks.size === 0) {
          await new Promise((resolve) => setImmediate(resolve));
          if (tasks.size === 0) return;
        }
        await Promise.allSettled([...tasks]);
      }
    },

    counters: () => ({ ...counters, diagnostics: { ...counters.diagnostics } }),

    checkProvider(provider) {
      const adapter = deps.adapters.get(provider);
      if (adapter === undefined) {
        return Promise.resolve({
          ok: false,
          reason: 'This provider is not set up on this server.',
        });
      }
      return checkAvailability(adapter);
    },

    providerAvailability() {
      return [...deps.adapters.values()].map((adapter) => {
        if (adapter.checkAvailable === undefined) {
          return { provider: adapter.provider, available: true, reason: null, checkedAt: null };
        }
        const cached = availability.get(adapter.provider);
        if (cached === undefined) {
          return { provider: adapter.provider, available: null, reason: null, checkedAt: null };
        }
        return {
          provider: adapter.provider,
          available: cached.result.ok,
          reason: cached.result.ok ? null : cached.result.reason.slice(0, 300),
          checkedAt: cached.checkedAt.toISOString(),
        };
      });
    },
  };
}
