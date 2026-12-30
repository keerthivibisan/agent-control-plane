/**
 * @acp/orchestrator — the Phase 3 engine (docs/orchestration-lifecycle.md §0, ADR-0012..0015),
 * extended for Phase 4 (ADR-0016, ADR-0013 amendment): plan-first ticket runs, per-run limits,
 * depth 2 and the project allowlist; for the redesign (ADR-0019): workflow stages, the separate
 * planner, and the post-merge reviewer and tester; and for ADR-0021: approval modes, the review
 * loop (seal, review, rework, decide) and the ticket branch the owner merges once.
 * Pure functions over plain data: the server persists the returned state, then carries out the
 * returned effects in order. The model plans; this package decides (ADR-0013).
 */
export * from './errors.js';
export * from './transitions.js';
export * from './budget.js';
export * from './policy.js';
export * from './limits.js';
export * from './tree.js';
export * from './allowlist.js';
export {
  FULL_AUTO_LEAD_LINE,
  FULL_AUTO_PLAN_LINE,
  PLAN_BRANCH_LINE,
  HANDOVER_NOTE_LINE,
  LEAD_ROLE,
  approvedPlan,
  decidePlan,
  decidePlanOption,
  isFullAuto,
  pendingPlan,
  plannedHelpers,
  ticketLeadPrompt,
  ticketOrchestratorPrompt,
  ticketPlannerPrompt,
  ticketResearcherPrompt,
  ticketRunPrompts,
} from './plan.js';
export type { PlanDecision, PromptOptions, TicketBriefFields } from './plan.js';
export { randomFence, ticketDataBlock } from './ticket-text.js';
export type { TicketBlockOptions, TicketTextFields } from './ticket-text.js';
export { branchCommandIn, PLAN_BRANCH_REFUSAL, planBranchCommand } from './plan-branch-check.js';
export type * from './state.js';
export { chooseRunPlaybook, closeHold, isHoldOverdue, recordTicketType } from './autonomy.js';
export type { PlaybookChoice } from './autonomy.js';
export { SUMMARY_MAX_CHARS, cleanSummary, formatTokens } from './draft.js';
export {
  FULL_AUTO_FAILURE_ACTIVITY,
  REWORK_NEW_SESSION_ACTIVITY,
  agentEvent,
  HANDOVER_NOTE_MAX_CHARS,
  cancelRun,
  cleanHandoverNote,
  completeCancellation,
  createRun,
  decideApproval,
  expireApprovals,
  fullAutoFailureNote,
  isApprovalOverdue,
  isRunOverdue,
  isRunPastDeadline,
  ownerChat,
  recordReview,
  recoverAfterRestart,
  requestPermission,
  requestReview,
  runWorkingMs,
  SERVED_BY_PROJECT_LEAD_ACTIVITY,
  serveLeadByProjectLead,
  stopAgent,
  continueStages,
  timeOutRun,
} from './commands.js';
export type {
  ApprovalDecisionOptions,
  CreateRunInput,
  RequestPermissionOptions,
  RequestReviewOptions,
} from './commands.js';
export {
  FOLLOW_UP_PREFACE,
  followUpBudgetTokens,
  followUpChat,
  followUpEvent,
  followUpPrompt,
  followUpView,
  leadHasEnded,
  stopFollowUp,
} from './follow-up.js';
export type { FollowUpFacts } from './follow-up.js';
export { CHILD_MANAGEMENT_TOOLS, controlToolsFor, leadToolCall } from './lead-tools.js';
export { cleanReviewBody } from './review-tool.js';
export {
  AGENT_NOTE_LINE,
  BRANCH_RULE_LINE,
  cleanAgentNote,
  helperBrief,
  withAgentNoteLine,
} from './agent-note.js';
export { noChangeLine } from './change-commands.js';
export { reportWork } from './report-tool.js';
export { cleanFindings, reportFindings } from './findings-tool.js';
export { reportTestResults, testResultsText, testTurnOf } from './test-results-tool.js';
export {
  FAILURE_DATA_NOTE,
  MAX_CHANGE_FILES,
  authorCandidates,
  checksFailedContext,
  mergeConflictContext,
  renderFailureContext,
  reviewReworkContext,
  testsFailedContext,
} from './failure-context.js';
export {
  HANDOFF_DATA_LINE,
  MAX_OUTPUT_NOTE_CHARS,
  agentsOfNode,
  heldByHandoff,
  incomingArrows,
  isHandoffDone,
  leadStartedResearchers,
  outputNoteOf,
  planningNodeIds,
  prePlanResearchers,
  researcherBriefLines,
  researcherForStart,
} from './handoffs.js';
export type { IncomingArrow, ResearcherResolution } from './handoffs.js';
export { isMultiPlanner, multiPlannerLine, proposedOptions } from './plan-options.js';
export {
  RESOLVER_ROLE,
  abandonResolver,
  resolverBrief,
  resolverLine,
  resolverSealed,
  startResolver,
  type ResolverSealOutcome,
  type StartResolverInput,
} from './resolution.js';
export {
  beginChangeMerge,
  branchChangedLine,
  changeNotSavedLine,
  MAX_FAILED_MERGES,
  changeMergeBlocked,
  changeSealed,
  checkChangeAction,
  checksFinished,
  checkTicketBranchAction,
  recordChangeDecision,
  recordTicketBranchDecision,
  requestTicketChanges,
  ticketBranchCreated,
} from './change-commands.js';
export type { MergeBlocked, SealFailure } from './change-commands.js';
export { checkStepAttempts, stepAttemptLimit, stepAttempts } from './step-attempts.js';
export { planStepStartingPoints, startingPointsOf } from './starting-points.js';
export {
  CHECK_FAILURE_TAIL_MAX_BYTES,
  agentSetupFailed,
  changeChecksFinished,
  failureDetails,
} from './check-blocks.js';
export type { ChangeChecksResult, FailedCheck, SetupFailure } from './check-blocks.js';
export { TESTER_FAILURE_LINE } from './check-blocks.js';
export { reopenForFix, startAuthorFix } from './fix-turn.js';
export {
  YOUR_WORKFLOW_HEADING,
  helperBriefLines,
  withWorkflowSection,
  workflowWords,
} from './briefs.js';
export { findFix, isRunningFix, rerouteFix, routeFailure, whenRouteFor } from './failure-router.js';
export type { FailureInput, RerouteInput, RouteOutcome } from './failure-router.js';
export {
  VIEW_CHANGE_MAX_BYTES,
  activeHelperCount,
  changeSummary,
  isFinalChangeState,
  leadRoundLimit,
  leadRoundsUsed,
  undecidedChanges,
  viewChangeReply,
  waitsOnlyForOwner,
} from './loop.js';
export type { ChangeAction, DecisionInput } from './loop.js';
export { deriveRunWorkflow, deriveRunWorkflowGraph } from './run-workflow.js';
export {
  agentLaunchMode,
  agentNodeId,
  changeCheckBlockOf,
  editingNodeOf,
  effectiveMode,
  hasMergeChecks,
  helperNodeLines,
  helperNodeOf,
  programFullAuto,
  programNode,
  programOf,
  resolveHelper,
  reviewRouteOf,
  runGraphOf,
  runGraphV3Of,
  RunGraphVersionError,
  researcherNode,
  testerNodeOf,
} from './program.js';
export type { AgentLaunchMode, HelperResolution, ProgramView } from './program.js';
export {
  MAX_REVIEW_POSTS,
  REVIEW_POST_MAX_CHARS,
  ROLE_STAGE,
  SKILLS_PLUGIN_NAME,
  TESTER_TASK,
  TEST_RESULTS_LINE,
  changeReviewerBrief,
  changeReviewerLaunchFields,
  finalStageRole,
  hasFinalStages,
  isChangeReviewer,
  isStageAgent,
  launchFieldsFor,
  nextStage,
  planningAgent,
  pluginSkillName,
  nodeProvider,
  resolveAgentModel,
  resolveAgentProvider,
  reviewerBrief,
  skillLine,
  skillsFor,
  stageAgentFor,
  stageModelFor,
  stageOf,
  testerBrief,
} from './stages.js';
export type { PostMergeStage } from './stages.js';
export type { LeadToolCall } from './lead-tools.js';
