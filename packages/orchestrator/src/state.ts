import type {
  AgentEffort,
  AgentMessageKind,
  RunAgentKind,
  AgentRun,
  CheckSelection,
  HelperOutcomeKind,
  ManagedProviderId,
  VerificationAssessmentInput,
  AllowRule,
  ApprovalKindSchema,
  ApprovalStatus,
  ChangeDecider,
  ChangeDecision,
  ChangeReviewerKind,
  ChangeReviewerMode,
  ChangeState,
  ChangeVerdict,
  FailedTest,
  FailureContext,
  FailureEvent,
  LeadAutonomy,
  RunDecision,
  RunPlaybook,
  WorkflowGraphV3,
  OrchestrationRun,
  PermissionDecision,
  ProjectApprovals,
  ProjectWorkflow,
  ReviewScope,
  ReviewState,
  CompileContext,
  StartingPoints,
  TestResultStatus,
  TicketPlan,
  ToolUseCounts,
  AnyWorkflowGraph,
  WorkflowNodeId,
} from '@acp/core';
import type { z } from 'zod';
import type { Refusal } from './errors.js';
import type { UsageLedger } from './budget.js';

export type ApprovalKind = z.infer<typeof ApprovalKindSchema>;

/**
 * An agent as the engine tracks it: the persisted `AgentRun` plus the bookkeeping the panel needs
 * (`AgentRunDto.budget.limit`, `latestActivity`, `review`). Holds no conversation content
 * (ADR-0009/0015): `task` is the owner-facing task text, `latestActivity` is content-free.
 */
export interface EngineAgent extends AgentRun {
  /**
   * ADR-0031: the provider running this agent, fixed when it is created (`nodeProvider`): its
   * node's, else the project's default, else Claude Code (every agent before ADR-0031). Its
   * sessions, follow-ups and usage belong to this provider.
   */
  provider: ManagedProviderId;
  /** Soft cap in budget tokens (ADR-0014); starts at the run's `maxTokensPerAgent`, owner may raise. */
  budgetLimit: number;
  /** Latest content-free activity line from the adapter, redacted and capped at 200 characters. */
  latestActivity: string | null;
  /**
   * ADR-0034 (CM-2): this agent's tool calls by category (`tool-use` events), content-free.
   * Absent until the first one; persisted in `agent_runs.tool_counts`.
   */
  toolCounts?: ToolUseCounts;
  /** Null for the lead and for live workers; `pending` once a worker ends, until the owner decides. */
  review: ReviewState | null;
  /** Provider-reported cost of this agent's query; always an estimate, never summed. */
  reportedCostUsd: number | null;
  /**
   * Depth 2: a parent helper whose own query ended successfully while its helpers still work. It
   * stays RUNNING (its subtree is still working) until the last descendant ends, then SUCCEEDED.
   * Its process has ended, so nothing can be sent to it. Absent/false for everyone else.
   */
  awaitingHelpers?: boolean;
  /**
   * The workflow node this agent works for (ADR-0019, ADR-0023: a node id of the run's graph), set
   * for every agent of a ticket run. A version 1 run's graph keeps the old stage ids: `plan`
   * (planner), `orchestrate` (lead), `helpers` (workers), `review` (change reviewers),
   * `code-review` (final reviewer), `unit-tests` (tester). A helper of a helper belongs to its
   * parent's node. Absent for Phase 3 control-panel runs (`agent_runs.stage` null). When the lead
   * also plans, `deriveRunWorkflow` shows it on `plan` too.
   */
  stage?: WorkflowNodeId;
  /** Reviewer only: how many findings it posted with `post_review` (a count, never the text). */
  reviewPosts?: number;
  /**
   * The review loop (ADR-0021): this helper's or tester's change, from the moment its turn ends.
   * Absent for runs without the loop, for agents with no change, and while a helper works its
   * first turn.
   */
  change?: EngineChange;
  /**
   * A change reviewer (kind `reviewer`, stage `review`, ADR-0021 §3): the helper or tester whose
   * change it reviews. Absent for the final code reviewer (stage `code-review`).
   */
  reviewsAgentRunId?: string;
  /**
   * ADR-0030: this worker is the resolver of a conflict-resolution operation. It edits content in
   * a worktree the server prepared with the target merged in (conflicts left in place); its turn
   * never enters the review loop: the server seals the merge and the operation goes on. In memory
   * with the live run; after a restart the server marks it from the operation's record.
   */
  resolution?: { operationId: string };
  /**
   * ADR-0030 §5: the outcome the helper reported with `report_work` this turn, and its note. The
   * lead is told it when the change is sealed. In memory with the live run.
   */
  reportedOutcome?: { kind: HelperOutcomeKind; note: string };
  /**
   * ADR-0033 §3: `ask_lead` questions this agent asked that its parent has not answered yet (a
   * `message_agent` from the parent answers them all). Absent means none. In memory with the run.
   */
  openQuestions?: number;
  /**
   * ADR-0034 §4 (CM-3): the files and notes this helper started from (its `start_agent` call's,
   * else its plan step's). A rework turn in a fresh session gets them again; a resumed session
   * has them already. In memory with the live run.
   */
  startingPoints?: StartingPoints;
  /**
   * ADR-0037 §2: the agents whose output note (findings, plan, review, work note) this agent was
   * given through a research or custom arrow, in its brief or as a notice, so none is sent twice
   * (`handoffs.ts`). In memory with the live run; absent until the first.
   */
  receivedFrom?: readonly string[];
}

/** ADR-0037 §5: one change reviewer of a review fan-out and what it gave. */
export interface FanOutReview {
  nodeId: WorkflowNodeId;
  agentRunId: string;
  verdict: ChangeVerdict | null;
  /** Its findings as submitted (redacted, capped); null without a verdict. */
  findings: string | null;
}
// A review whose verdict is null and whose agent is no longer live ended without a verdict ("no
// verdict"); the lead is told so with the other verdicts.

/**
 * ADR-0037 §5: a change reviewed by several change reviewers. The decision waits for every one:
 * each submits its review or ends without one ("no verdict"). In memory with the live run.
 */
export interface EngineFanOut {
  /** Reviewer nodes not started yet (no helper slot was free), in route order. */
  pending: readonly WorkflowNodeId[];
  reviews: readonly FanOutReview[];
}

/**
 * ADR-0037 §4: one planner's plan in a run with two or more planners. Every planner submits one;
 * the owner approves one option, which becomes the run's plan (`RunState.plans`); the others are
 * kept as `not-chosen`. In memory with the live run (AR-4 stores the drafts).
 */
export interface PlanOption {
  id: string;
  /** The planner that submitted it, and its node. */
  agentRunId: string;
  nodeId: WorkflowNodeId;
  /** The planner node's label (owner text from the graph). */
  label: string;
  summary: string;
  steps: TicketPlan['steps'];
  plannedHelpers: number;
  /** The helper node each step resolved to (ADR-0023 §7), when the graph has named helpers. */
  stepHelpers?: readonly WorkflowNodeId[];
  /** `superseded`: the owner asked every planner for changes, or the planner submitted again. */
  status: 'proposed' | 'chosen' | 'not-chosen' | 'superseded';
  createdAt: string;
}

/**
 * One helper's (or the tester's) change in the review loop (ADR-0021 §3). Holds no diff and no
 * conversation text: commits, counts, states and file names only. `state`, `round` and
 * `headCommit` are persisted (`managed_workspaces`); the rest lives with the live run, since a
 * restart puts every undecided change in `needs-owner` (ADR-0013 §7).
 */
/** ADR-0038 §1: what one tester reported with `report_test_results`, redacted. */
export interface EngineTestResults {
  status: TestResultStatus;
  failed: readonly FailedTest[];
  summary: string;
  /** The tester's turn when it reported (`testTurnOf`): one report per turn. */
  turn: number;
}

/**
 * ADR-0038 §4 (FR-5): one fix the engine started along a When arrow (`failure-router.ts`). In
 * memory with the live run, like the other engine notes; the rendered failure context is the
 * same quoted data the lead got (test names and messages, check output tails, review findings,
 * file names), never conversation content.
 */
export interface EngineFix {
  id: string;
  event: FailureEvent;
  /** The block where the failure happened, or null for a merge conflict at the ticket merge. */
  sourceNodeId: string | null;
  /** The route's rounds key (`failureRounds`): the When arrow and the failure's lineage. */
  roundsKey: string;
  /**
   * The failure's lineage: the first failing change's agent id (or `ticket`). A fixer's own later
   * failures keep it, so a chain of new fixers never gets fresh rounds (FR-7).
   */
  lineage: string;
  /** The agent whose change failed, when the failure is about one. */
  changeAgentId?: string;
  /** The agent doing the fix: the change's own helper (`rework`) or a new helper (`new`). */
  fixerAgentRunId: string;
  targetNodeId: string;
  mode: 'rework' | 'new';
  round: number;
  maxRounds: number;
  /** `running` until the lead moves it (`reroute_fix`): `rerouted` or `taken-over`. */
  status: 'running' | 'rerouted' | 'taken-over';
  /** The lead already moved this round's fix to a helper once (`reroute_fix`; FR-7 bound). */
  moved?: true;
  /** The fixer was found as the author (a route or a move to Author): the live graph's Author block. */
  viaAuthor?: true;
  /** The rendered failure context (quoted data), for a reroute. */
  context: string;
  /** The one known author's block and role at the failure, for a reroute to `author`. */
  soleAuthor?: { nodeId: string; role: string };
  /** The When arrow's label and purpose (owner text), when it has them. */
  label?: string;
  purpose?: string;
  /**
   * ADR-0038 §4 (amended 2026-11-14): the tester node that runs again once the fixer's change is
   * merged (the failure was that tester's, and the arrow's retest is on); absent: no retest.
   */
  retestNodeId?: string;
  /** The tester started for that retest (its failures keep this fix's lineage and rounds). */
  retestAgentRunId?: string;
}

export interface EngineChange {
  state: ChangeState;
  /** Rework rounds used so far; also the current review round (0 = the first review). */
  round: number;
  /** This round's review-agent verdict: advice for the lead, never a gate. */
  verdict: ChangeVerdict | null;
  /** Who reviews this round: a review agent, the lead, or the owner; null until assigned. */
  reviewer: ChangeReviewerKind | null;
  /** This round's review agent; null when the lead or owner reviews, or none was assigned. */
  reviewerAgentRunId: string | null;
  /** The sealed commit; null before sealing (or for a stopped helper's unsealed work). */
  headCommit: string | null;
  changedFiles: number | null;
  /**
   * ADR-0038 §2: the repository paths the sealed change touches (at most `MAX_CHANGE_FILES`), as
   * the server reported them with the seal; the failure context matches failing files against
   * them to name the likely authors. Absent before the seal, or when the server sent none. In
   * memory with the live run.
   */
  files?: readonly string[];
  /** When the change became `ready`: reviewers take the oldest first. */
  readyAt: string | null;
  /** The required harness checks on the change, as the server last reported them. */
  checks: 'pending' | 'passed' | 'failed' | null;
  /** Files that conflicted with the ticket branch on the last merge attempt. */
  conflictFiles: readonly string[];
  /** A `merge-change` effect is out and the server has not reported back yet. */
  merging: boolean;
  /** The helper's last turn ended with an error; its change still goes through the loop. */
  turnFailed: boolean;
  /**
   * ADR-0023 §4, review route "direct": how many of `round` were sent back by the change reviewer
   * itself (the rest by the lead or the owner). Absent means none. In memory with the live run,
   * like `verdict`.
   */
  reviewerRounds?: number;
  /**
   * ADR-0027 §5: the result of the Checks block on this change's sealed commit, while the block
   * runs (`pending`) and after it. Absent when the change's node flows into no block (every graph
   * from before ADR-0027) and after each new seal until the block starts. A `pending` change waits
   * in `ready` and gets no reviewer.
   */
  blockChecks?: 'pending' | 'passed' | 'failed';
  /**
   * ADR-0027 §5, "back to the helper": how often the change's Checks block sent it back for
   * rework. Counted against the block's `maxRounds`, apart from the review's rounds (`round` is
   * not raised: the change has not been reviewed yet). Absent means none. In memory with the run.
   */
  checkRounds?: number;
  /**
   * F-1: why the change could not be saved. `branch-changed`: the helper switched its folder to
   * another branch, so the app could not seal it. Only a discard (by the lead or the owner) or a
   * question to the owner is left; merging and rework are refused. F-2: any other failed seal
   * (`invalid-workspace`: the folder is gone or holds committed files the app never saves;
   * `not-saved`: another failure) waits for the owner (`needs-owner`), and the lead may discard
   * it too; the lead may never merge or rework it. Absent otherwise. In memory with the live run
   * (after a restart the change is `needs-owner`, like every undecided one).
   */
  sealFailure?: 'branch-changed' | 'invalid-workspace' | 'not-saved';
  /**
   * F-2: merges of this change that failed in a row for a git reason (`failed`); at
   * `MAX_FAILED_MERGES` the change goes to the owner. Absent means none. In memory with the run.
   */
  failedMerges?: number;
  /**
   * ADR-0037 §5: the round's review fan-out, when the change's route has two or more change
   * reviewers. `reviewerAgentRunId` is then the first of them. Absent otherwise.
   */
  fanOut?: EngineFanOut;
}

/**
 * The review loop's run settings (ADR-0021), snapshotted when the run is created. When a run has
 * none it follows the legacy flow: the owner reviews and merges each change into the base branch.
 */
export interface RunIntegration {
  /** Who reviews each change before the lead decides. */
  reviewer: ChangeReviewerMode;
  /** Rework rounds the lead may ask for per change (the owner may grant more). */
  maxReworkRounds: number;
  /** The lead called `request_review`: every change was decided; no new helper starts. */
  handedOver: boolean;
  /** The ticket's key (`WEB-12`), for `create-ticket-branch`. */
  ticketKey: string;
  /** The ticket branch the server created (`acp/WEB-12`); null until `ticketBranchCreated`. */
  ticketBranch: string | null;
}

/** An owner decision request (ADR-0013 §4, ADR-0014). The summary is redacted, ≤ 200 characters. */
export interface EngineApproval {
  id: string;
  runId: string;
  agentRunId: string;
  kind: ApprovalKind;
  /** The tool for `tool-use`; null for `budget-raise`. */
  toolName: string | null;
  toolUseId: string | null;
  summary: string;
  status: ApprovalStatus;
  requestedAt: string;
  decidedAt: string | null;
  /**
   * Who decided (ApprovalDto.decidedBy, ADR-0013 amendment): the owner, the project allowlist, or
   * the timeout. Null while pending and when the engine closed it because the agent or run stopped.
   * Optional so Phase 3 rows loaded without it stay valid.
   */
  decidedBy?: ApprovalDecider | null;
  /**
   * The rule that approved it without asking (ADR-0021 §1): set on approvals decided by
   * `allowlist` in runs with an approval policy. Absent otherwise.
   */
  allowRule?: AllowRule | null;
}

export type ApprovalDecider = 'owner' | 'allowlist' | 'timeout';

/**
 * Per-run agent-tree limits (ADR-0013 amendment), taken from the project's agent setup when the
 * run is created and validated against `HARD_MAX_HELPERS` / `HARD_MAX_DEPTH`.
 */
export interface RunLimits {
  /** Live helpers (workers at any depth) allowed at once in the run. */
  maxConcurrentHelpers: number;
  /** Deepest helper allowed: 1 = only the lead starts helpers; 2 = helpers may start helpers. */
  maxDepth: number;
}

/**
 * Everything the engine decides over for one run. Plain data: the server persists it (or the parts
 * P3-C stores) before carrying out any effect (orchestration-lifecycle §1).
 *
 * The usage ledger is only needed while agents are live; after a restart live agents become
 * NEEDS_REVIEW, so the server may keep it in memory and start from `EMPTY_LEDGER`.
 */
export interface RunState {
  run: OrchestrationRun;
  agents: readonly EngineAgent[];
  approvals: readonly EngineApproval[];
  ledger: UsageLedger;
  /**
   * Limits for this run. Absent means the Phase 3 defaults (`MAX_CONCURRENT_CHILD_AGENTS` helpers,
   * depth `MAX_DELEGATION_DEPTH`), so runs loaded without them keep the M1 behaviour.
   */
  limits?: RunLimits;
  /**
   * Plan versions of a ticket run (ADR-0016), oldest first. Owner-facing text, stored per
   * ADR-0016. Absent or empty for Phase 3 runs.
   */
  plans?: readonly TicketPlan[];
  /**
   * The project's workflow, snapshotted when the run was created (ADR-0019). Absent means the
   * Phase 4 flow, which `defaultProjectWorkflow()` also gives: one lead plans and orchestrates, and
   * no code-review or unit-tests stage runs.
   */
  workflow?: ProjectWorkflow;
  /**
   * Separate planner mode: the lead's brief (ticket and instructions), kept until the owner
   * approves a plan; the lead then starts with this brief plus the approved plan. In memory only,
   * like the ledger; owner text only (ADR-0016).
   */
  leadBrief?: string;
  /**
   * Set by `recoverAfterRestart` when a restart interrupted this run and the workflow has a
   * code-review or unit-tests stage: no new stage starts until the owner's `continueStages`
   * (nothing relaunches automatically, ADR-0013 §7). Keep it with the live run.
   */
  stagesHeld?: boolean;
  /**
   * The chat with the lead after it ended (ADR-0020). In memory only, like the ledger: a restart
   * forgets it, so an interrupted turn just ends and a gone session is found again on the next try.
   * Absent until the owner's first follow-up message.
   */
  followUp?: FollowUpState;
  /**
   * The review loop (ADR-0021), snapshotted at creation. Absent: the legacy flow, unchanged.
   */
  integration?: RunIntegration;
  /**
   * Loop runs (RL-F): the lead was told that every change is decided and it should hand over.
   * Cleared when a helper or reviewer works again or a change is undecided, so the next such
   * point tells it once more. In memory only, like the ledger: after a restart the lead is gone.
   */
  handoverPrompted?: boolean;
  /**
   * Loop runs (P-D, v0.3.1): time the run spent waiting only for the owner's decision on a change
   * (`waitsOnlyForOwner`). The run timeout (ADR-0013 §3) does not count it. In memory only, like
   * the ledger: after a restart the run is NEEDS_REVIEW and never times out again.
   */
  ownerWait?: OwnerWait;
  /**
   * The run's approval mode and command allowlist (ADR-0021 §1), snapshotted at creation; the
   * engine re-checks each pre-approval against it. Absent: the legacy project allowlist.
   */
  approvalPolicy?: ProjectApprovals;
  /**
   * The workflow graph the run follows (ADR-0023), snapshotted at creation with the context it is
   * compiled with. Absent: a version 1 run, which compiles its `workflow` migrated
   * (`programOf`). The program itself is never stored. Version 2 or 3 (ADR-0037): `programOf`
   * compiles either, so a run keeps the version it started with.
   */
  graph?: AnyWorkflowGraph;
  /** The context `graph` compiles with (project mode, ticket and run ceilings, overrides). */
  graphContext?: CompileContext;
  /**
   * ADR-0023 §7: the helper node each step of a submitted plan resolved to, by plan id, in step
   * order. Used for the lead's brief of the approved plan. In memory with the live run.
   */
  planStepHelpers?: Readonly<Record<string, readonly WorkflowNodeId[]>>;
  /**
   * ADR-0037 §3: each researcher's findings note (`report_findings`), by agent run id, redacted
   * and capped. Kept for the agents it researches for (AR-3 routes it to them); stored as a ticket
   * comment of kind `research` by the server. In memory with the live run; one note per researcher.
   */
  findingsByAgent?: Readonly<Record<string, string>>;
  /**
   * ADR-0038 §1: each tester's latest structured test results (`report_test_results`), by agent
   * run id, redacted. Kept for the failure context (FR-2); stored as ticket comments of kind
   * `test-results` by the server. In memory with the live run; one report per tester turn.
   */
  testResultsByAgent?: Readonly<Record<string, EngineTestResults>>;
  /**
   * ADR-0037 §2: the output note of agents whose node hands off along a custom arrow (a planner's
   * plan, a change reviewer's verdict and findings, a final reviewer's posts, a helper's or
   * tester's `report_work` note), redacted and capped. Researchers' notes stay in
   * `findingsByAgent`. In memory with the live run.
   */
  outputNotes?: Readonly<Record<string, string>>;
  /**
   * ADR-0037 §2: the first message of an agent the engine created but holds (QUEUED) until the
   * agents it waits for finished: a planner, or the lead when it plans, behind its researchers
   * and custom arrows. By agent run id; removed when the agent starts. In memory; owner text only
   * (the ticket brief).
   */
  pendingBriefs?: Readonly<Record<string, string>>;
  /**
   * ADR-0037 §3: the ticket part of a researcher's brief (`ticketResearcherPrompt`), kept for the
   * run's researchers, engine-started or started by the lead. In memory; owner text only.
   */
  researchBrief?: string;
  /**
   * ADR-0037 §4: the plan options of a run with two or more planners, oldest first. The owner
   * approves one (`decidePlanOption`); it becomes the run's approved plan in `plans`. In memory
   * with the live run (AR-4 stores the drafts).
   */
  planOptions?: readonly PlanOption[];
  /**
   * ADR-0038 §4 (FR-5): the fixes started along When arrows, oldest first. In memory with the live
   * run; after a restart the lead decides every failure again.
   */
  fixes?: readonly EngineFix[];
  /**
   * ADR-0038 §4 (FR-5): fix rounds used per When arrow and failure lineage (`EngineFix.roundsKey`).
   * In memory with the live run.
   */
  failureRounds?: Readonly<Record<string, number>>;
  /**
   * ADR-0046 §3: the lead autonomy mode the run started under (`strict` is stored as absent, like
   * every run before it). Fixed for the run; only `guided` and `open` give the lead choices.
   */
  leadAutonomy?: LeadAutonomy;
  /**
   * ADR-0046 §7: the open playbook hold of a run made for the standing lead in a guided or open
   * project. While it is set no agent has started and the run is PLANNING. In memory with the live
   * run, apart from `openedAt` (stored with the run snapshot); after a restart no hold survives.
   */
  hold?: RunHold;
  /**
   * ADR-0046 §9: the run's decisions, oldest first; the engine numbers them. The server stores
   * each new one in the transaction that stores the state. Never replayed.
   */
  decisions?: readonly RunDecision[];
  /**
   * ADR-0046 §6: the playbook the run follows now, when a decision replaced the one recorded at
   * Start (the server stores it in the same transaction). Absent: the recorded one stands.
   */
  playbook?: RunPlaybook;
  /**
   * ADR-0046 §6.3: the last failure routed along each When arrow, by arrow id, for `repeat_loop`.
   * In memory with the live run: after a restart there is none, so a When arrow cannot be
   * repeated until it routes a failure again.
   */
  lastFailures?: Readonly<Record<string, RecordedFailure>>;
}

/** What `repeat_loop` needs of one routed failure (ADR-0046 §6.3). */
export interface RecordedFailure {
  context: FailureContext;
  sourceNodeId: WorkflowNodeId | null;
  /** The agent whose change failed, when the failure was about one. */
  changeAgentId: string | null;
  lineage: string;
  headline: string;
  decideLine: string;
}

/**
 * ADR-0046 §7: why the run has not started its agents. `ticket` is what `createRun` was given
 * (the briefs), kept to start the run when the hold closes; `floor` is the graph the run's own
 * playbook gave, which a chosen playbook may not be weaker than (§4.4).
 */
export interface RunHold {
  openedAt: string;
  /**
   * A restart ended the wait (§7.5): the lead's choice is no longer possible and no limit runs.
   * The run keeps its playbook and waits for the owner's Continue, which starts it (`continueStages`).
   */
  recovered?: true;
  floor: WorkflowGraphV3;
  ticket: {
    ticketId: string;
    leadPrompt: string;
    plannerPrompt?: string;
    researcherPrompt?: string;
  };
}

/** `RunState.ownerWait`: the run's waits for the owner so far. */
export interface OwnerWait {
  /** When the current wait began (UTC ISO), or null while the run is not waiting. */
  since: string | null;
  /** The length of the waits that already ended, in milliseconds. */
  totalMs: number;
}

/** Follow-up turns of an ended lead (ADR-0020). One turn at a time per run. */
export interface FollowUpState {
  /** A resume failed (ADR-0020 §5): the saved conversation is gone, so no turn starts any more. */
  sessionGone: boolean;
  /** The turn under way, or null between turns. */
  turn: FollowUpTurn | null;
}

export interface FollowUpTurn {
  /** The lead's linked provider session the turn resumes (never forked). */
  resumeSessionId: string;
  /** Budget tokens this turn may use (ADR-0014 measure), from the run's per-agent budget. */
  budgetLimit: number;
  /**
   * This turn's own usage, deduplicated by message id like every ledger. Kept apart from the run's
   * ledger so the lead's own budget (stored with the agent) never changes after it ended.
   */
  ledger: UsageLedger;
  budgetTokensUsed: number;
  /** The session answered (usage or a reply arrived): the resume worked. */
  resumed: boolean;
  /** The turn was asked to stop (budget, Stop, Stop all); its `finished` is still to come. */
  aborting: boolean;
}

/** Injected so the engine stays pure and testable (AGENTS.md §6). */
export interface EngineContext {
  now: Date;
  /** Ids for new agents and approvals; the server passes `crypto.randomUUID`. */
  newId: () => string;
}

/**
 * What the server must do after persisting the new state, in this order. The engine never performs
 * I/O itself. Effects carry ids and engine-generated text only, except `send-to-agent`/`start-agent`
 * (the owner's chat, a lead's message or task for a worker), `chat-message` (ADR-0015) and the
 * owner-facing notes kept as ticket comments (`review-comment`, `change-comment`,
 * `handover-summary`, `agent-note`, `record-findings`).
 */
export type EngineEffect =
  | {
      type: 'start-agent';
      agentRunId: string;
      kind: RunAgentKind;
      role: string;
      /** First user message: the owner's first chat message or the ticket brief (lead), or the task (worker). */
      prompt: string;
      /**
       * Set (true) only for a worker that may start helpers of its own (depth 2, ADR-0013
       * amendment); the server then gives it the child-management tools (`ManagedAgentSpec`).
       */
      canStartHelpers?: boolean;
      /**
       * The stage's model from the run's workflow (ADR-0019), present only when the stage sets
       * one. Absent: the stage's agent file's model, else the project's default model, as in
       * Phase 4 (`resolveAgentModel`).
       */
      model?: string;
      /**
       * The project skills mapped to this agent's stages (bare names, ADR-0019 §4 as amended),
       * present only when a stage maps one. The server copies them into the run's skills plugin
       * and sets `ManagedAgentSpec.skillPlugin = { path, skills: skills.map(pluginSkillName) }`.
       * The prompt already names each as `acp-skills:<name>`.
       */
      skills?: string[];
      /**
       * The project agent file (`.claude/agents/<name>.md`) of this agent's stage (ADR-0019 §6),
       * present only when the stage names one. The server reads it from the project checkout and
       * sets `ManagedAgentSpec.profile`; its `model` applies only when `model` above is absent
       * (`resolveAgentModel`). A missing or unsafe file never blocks the start.
       */
      agent?: string;
      /**
       * ADR-0028 §1: the node's reasoning effort, present only when its block sets one (absent:
       * the model's default). Rework turns of the node carry it too. The server copies it into
       * `ManagedAgentSpec.effort`.
       */
      effort?: AgentEffort;
      /**
       * ADR-0031: the node's provider (already resolved against the project's default), present
       * only when the node or the project sets one. Absent: Claude Code. Equal to the agent's
       * `EngineAgent.provider`; the server starts the agent with that provider's adapter.
       */
      provider?: ManagedProviderId;
      /**
       * A rework turn (ADR-0021 §3): the helper works again in its own worktree on the comments in
       * `prompt`, resuming `resumeSessionId` (null: a fresh session). Never with `canStartHelpers`.
       */
      rework?: { resumeSessionId: string | null };
      /** A reviewer: `change` (one helper's change, `submit_review`) or `final` (`post_review`). */
      reviewScope?: ReviewScope;
      /**
       * Review loop (ADR-0021 §4): create the worker's or tester's worktree from the tip of this
       * ticket branch instead of the project's base branch.
       */
      fromBranch?: string;
      /**
       * ADR-0030: a resolver. The server starts it in the operation's prepared worktree (the
       * ticket tip with the target merged in, conflicts left) instead of creating one.
       */
      resolution?: { operationId: string };
      /**
       * ADR-0023 §5, runs with a graph only (version 1 runs keep the run-level Full auto, which
       * `agentLaunchMode` also answers): true when this helper or tester runs in Claude Code's
       * auto mode, because its node's mode for this run is Full auto.
       */
      autoMode?: boolean;
      /**
       * ADR-0023 §5, runs with a graph only: true when this helper's or tester's commands run in
       * the operating-system sandbox. Set for a node configured as Full auto even when the ticket
       * or run tightened its mode: tightening never removes a protection.
       */
      sandbox?: boolean;
      /**
       * ADR-0034 §4 (CM-3): a helper's starting points (the lead's files and notes). The server
       * renders them with the run's code map (`renderStartingPoints`) and adds them to `prompt`.
       * Absent when there are none, and on a rework turn that resumes its session (it has them).
       */
      startingPoints?: StartingPoints;
    }
  /**
   * Before a reviewer's `start-agent` (ADR-0019): create a temporary detached checkout and start
   * the reviewer in it, read-only.
   * - neither field: the project's main branch (the "Run checks now" mechanism, ADR-0017);
   * - `commit` and `reviewsAgentRunId` (ADR-0021 change reviewer): the sealed commit of that
   *   helper's change; the server appends the change's diff (at most 64 KiB, sent, never stored)
   *   to the reviewer's brief;
   * - `ticketBranch` (ADR-0021 final reviewer): the ticket branch's tip.
   */
  | {
      type: 'create-review-checkout';
      agentRunId: string;
      commit?: string;
      reviewsAgentRunId?: string;
      ticketBranch?: string;
    }
  /** The reviewer ended (or a restart found it interrupted): remove its temporary checkout. */
  | { type: 'remove-review-checkout'; agentRunId: string }
  /**
   * Store a reviewer finding as a ticket comment (author `reviewer`, ADR-0019; ADR-0016's stored
   * scope). `body` is the reviewer's plain text, redacted and capped to the comment limit.
   */
  | {
      type: 'review-comment';
      agentRunId: string;
      body: string;
      /** A change reviewer's findings (ADR-0021): whose change, which round, and the verdict. */
      changeOf?: string;
      round?: number;
      verdict?: ChangeVerdict;
    }
  /**
   * Review loop (ADR-0021 §3): the helper's (or tester's) turn ended; commit its worktree, then
   * report with `changeSealed`.
   */
  | { type: 'seal-change'; agentRunId: string }
  /**
   * Plan approval in a review-loop run (ADR-0021 §4): create `acp/<KEY>` (or `-r<n>`) from the
   * base branch tip, then report the name with `ticketBranchCreated`. Always before any helper.
   */
  | { type: 'create-ticket-branch'; ticketKey: string }
  /**
   * Merge the change into the ticket branch (seal, integrate, require the checks on that commit,
   * advance by compare-and-swap), then report with `recordChangeDecision` or `changeMergeBlocked`.
   * `anyway`: the owner's merge past a failed required check.
   */
  | { type: 'merge-change'; agentRunId: string; by: ChangeDecider; anyway: boolean }
  /** The change was discarded: remove the helper's worktree (idempotent). */
  | { type: 'discard-change'; agentRunId: string }
  /**
   * ADR-0027 §5: the change's Checks block. Run `checksForBlock(manifest, select)` on `commit` (the
   * sealed change) in the helper's own worktree, store each result with place `change` and
   * `blockNodeId`, then report with `changeChecksFinished`. The change's review waits for it.
   */
  | {
      type: 'run-change-checks';
      agentRunId: string;
      commit: string;
      blockNodeId: WorkflowNodeId;
      select: CheckSelection;
    }
  /**
   * ADR-0027 §5: the final chain reached the Checks block on the ticket branch (after its
   * `afterStages` final stages). Run the required checks and the block's selection on the ticket
   * branch's recorded tip in a fresh checkout (setup first), with place `branch`. Nothing waits for
   * the result: the owner's merge gate reads it (and runs the checks again on a newer tip).
   */
  | { type: 'run-branch-checks'; blockNodeId: WorkflowNodeId; select: CheckSelection }
  /**
   * The `change_reviews` row for (agentRunId, round), emitted whenever it changes: the reviewer is
   * assigned, the verdict arrives, or the round is decided. Upsert by (agentRunId, round).
   */
  | {
      type: 'change-round';
      agentRunId: string;
      round: number;
      reviewer: ChangeReviewerKind;
      reviewerAgentRunId: string | null;
      verdict: ChangeVerdict | null;
      decision: ChangeDecision | null;
      decidedBy: ChangeDecider | null;
      /**
       * ADR-0037 §5: a review fan-out's started reviewers, each with its own verdict, in start
       * order. Each gets its own row of the round (upsert by (agentRunId, round, reviewer's
       * agentRunId)); `verdict` above is then the combined one and is not stored on any reviewer's
       * row, and the decision gets a row of its own. Absent for a single reviewer.
       */
      reviewers?: readonly { agentRunId: string; verdict: ChangeVerdict | null }[];
    }
  /**
   * The lead's or owner's note on a change (rework comments, discard reason, question for the
   * owner), stored as a ticket comment by that author and linked to the round's row (ADR-0021 §6).
   */
  | {
      type: 'change-comment';
      agentRunId: string;
      round: number;
      author: 'lead' | 'owner';
      kind: 'rework' | 'discard' | 'ask-owner';
      body: string;
    }
  /**
   * Text for an agent's process. `message` marks lead/agent messaging (ADR-0033): the server
   * records its metadata in the run's outbox (never the text), holds it while the recipient cannot
   * take input, and reports its delivery state. Without `message`: plain input (owner chat, the
   * resume after a raise), sent or queued as before.
   */
  | {
      type: 'send-to-agent';
      agentRunId: string;
      text: string;
      message?: { from: string; kind: AgentMessageKind };
    }
  /** Stop the current turn but keep the session (budget cap reached). */
  | { type: 'interrupt-agent'; agentRunId: string }
  /** End the agent's query. Cancellation emits workers first, then the lead. */
  | { type: 'abort-agent'; agentRunId: string }
  | { type: 'approval-requested'; approvalId: string }
  /** Resolve the adapter's pending `requestPermission` promise. */
  | { type: 'resolve-permission'; approvalId: string; decision: PermissionDecision }
  /** Store and publish a chat line (ADR-0015). Only owner text and the lead's replies. */
  | { type: 'chat-message'; role: 'owner' | 'lead'; text: string }
  /** The agent's session started: link it, under the agent's provider (ADR-0031). */
  | {
      type: 'link-session';
      agentRunId: string;
      provider: ManagedProviderId;
      providerSessionId: string;
    }
  /**
   * A follow-up turn of the ended lead (ADR-0020): resume its saved session `resumeSessionId` in
   * the project root, answers-only (read-only tools, no control tools), for this one message.
   * `prompt` is the app's preface plus the owner's message. `model`, `agent` and `effort` are the
   * lead's stage model, agent file and effort, as for its `start-agent` (no skills: answers only).
   */
  | {
      type: 'start-follow-up';
      agentRunId: string;
      /** The lead's provider: a session is resumed only by its own provider (ADR-0031 §7). */
      provider: ManagedProviderId;
      resumeSessionId: string;
      prompt: string;
      model?: string;
      agent?: string;
      /** ADR-0028 §1: the lead node's effort, when its block sets one. */
      effort?: AgentEffort;
    }
  /** End the follow-up turn under way (budget reached, the owner's Stop, Stop all). */
  | { type: 'abort-follow-up'; agentRunId: string }
  /**
   * ADR-0024 §3: the lead handed a review-loop run over (`request_review`). The server composes
   * the run summary comment (author `app`) from its own records, then adds `note`: the lead's
   * `request_review.summary`, redacted and capped at 1,500 characters, or null without one.
   * Legacy runs never emit it (their facts summary follows the run's move to REVIEW).
   */
  | { type: 'handover-summary'; note: string | null }
  /**
   * ADR-0026 §3: a helper's or tester's `report_work` note, redacted and capped at
   * `MAX_AGENT_NOTE_CHARS`. Stored with the transition as the agent run's one ticket comment of
   * kind `agent-note` (a later note replaces it).
   */
  | { type: 'agent-note'; agentRunId: string; body: string }
  /**
   * ADR-0037 §3: a researcher's `report_findings` note, redacted and capped at
   * `MAX_RESEARCH_FINDINGS_CHARS`. Stored with the transition as ticket comments of kind `research`
   * with the agent run (owner-facing findings, like a reviewer's, ADR-0021 §6).
   */
  | { type: 'record-findings'; agentRunId: string; ticketId: string; runId: string; text: string }
  /**
   * ADR-0038 §1: a tester's `report_test_results`, redacted, as the comment text (status line,
   * summary, failing tests). Stored with the transition as ticket comments of kind `test-results`
   * with the agent run (split into parts when longer than a comment body).
   */
  | {
      type: 'record-test-results';
      agentRunId: string;
      ticketId: string;
      runId: string;
      status: TestResultStatus;
      text: string;
    }
  /**
   * ADR-0030 §5: the helper's reported outcome (and a resolver's assessment). The server records it
   * on the agent's conflict-resolution operation when it has one; nothing else is stored.
   */
  /**
   * ADR-0038 §4 (FR-5): a failure went along a When arrow. `fix-started`: `fixerAgentRunId` is
   * fixing it (round `round` of `maxRounds`); `rerouted`: the lead moved the fix to
   * `fixerAgentRunId` (or took it over: none); `to-lead`: the failure went to the lead (`reason`).
   * Metadata only: the server writes a one-line app comment from its own records and the node
   * labels; no failure text.
   */
  | {
      type: 'failure-routed';
      kind: 'fix-started' | 'rerouted' | 'to-lead';
      event: FailureEvent;
      fixId: string | null;
      fixerAgentRunId: string | null;
      /** The fixer's node, or null for the lead. */
      targetNodeId: string | null;
      sourceNodeId: string | null;
      round: number | null;
      maxRounds: number | null;
      reason: 'target-lead' | 'rounds-used' | 'blocked' | 'author-unclear' | null;
    }
  | {
      type: 'helper-outcome';
      agentRunId: string;
      outcome: HelperOutcomeKind;
      assessment?: VerificationAssessmentInput;
    }
  /**
   * ADR-0030: a resolver's turn ended; commit the merge in its worktree (the server's own commit,
   * never the agent's), check it, then report with `resolverSealed`.
   */
  | { type: 'seal-resolution'; agentRunId: string; operationId: string }
  /** ADR-0030: a resolver ended without a sealed result (stopped, failed or cancelled). */
  | { type: 'resolver-ended'; agentRunId: string; operationId: string }
  /** A new plan version waits for the owner (run → PLAN_REVIEW). The plan is in `state.plans`. */
  | { type: 'plan-submitted'; planId: string }
  /** The owner approved a plan (run → RUNNING) or asked for changes (run → PLANNING). */
  | { type: 'plan-decided'; planId: string; status: 'approved' | 'changes-requested' }
  /**
   * ADR-0037 §4 (two or more planners): a planner submitted a plan option; it is in
   * `state.planOptions`. AR-4 stores the drafts; the run stays PLANNING until every planner
   * submitted or ended.
   */
  | { type: 'plan-option-submitted'; planOptionId: string }
  /** ADR-0037 §4: every planner submitted or ended: the options wait for the owner (PLAN_REVIEW). */
  | { type: 'plan-options-ready'; planOptionIds: readonly string[] }
  /**
   * ADR-0037 §4: the owner chose one option (`chosen`; its plan is `planId` in `state.plans`, with
   * a `plan-decided` effect too) and the other proposed options are `notChosen`; or asked every
   * planner for changes (`changes-requested`; the proposed options are superseded).
   */
  | {
      type: 'plan-option-decided';
      status: 'chosen' | 'changes-requested';
      planOptionId: string | null;
      planId: string | null;
      notChosen: readonly string[];
    }
  /** Usage passed the soft cap; report how far (ADR-0014). */
  | { type: 'budget-overshoot'; agentRunId: string; used: number; limit: number; overshoot: number }
  /** Content-free diagnostics: count them, never log the payload. */
  | {
      type: 'diagnostic';
      code:
        | 'worker-text-dropped'
        | 'invalid-usage'
        | 'event-after-end'
        | 'follow-up-session-changed'
        | 'follow-up-over-budget'
        /** ADR-0022: a Full auto agent ended because auto mode or the sandbox was unavailable. */
        | 'full-auto-unavailable'
        /** P-D: a rework turn could not resume the helper's session and started a new one. */
        | 'rework-session-replaced'
        | 'invalid-tool-use';
      agentRunId: string;
    };

export type EngineResult<T = undefined> =
  | { ok: true; state: RunState; effects: readonly EngineEffect[]; value: T }
  | { ok: false; refusal: Refusal };
