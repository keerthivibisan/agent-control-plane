import { z } from 'zod';
import { AbsolutePathSchema } from '../domain/project.js';
import { IsoTimestampSchema } from '../domain/time.js';
import { ManagedProviderIdSchema } from '../domain/provider.js';
import { RunStatusSchema } from '../orchestration/orchestration.js';
import { TokenCountsSchema } from '../usage/usage.js';
import { PolicyApplyStateSchema, ProjectPolicyV1Schema } from '../execution/project-policy.js';
import { ProjectVmSettingsSchema, ProjectVmStatusSchema } from '../execution/project-vm.js';
import { ChangeReviewerModeSchema, ReworkRoundsSchema } from '../workspace/workflow.js';
import { TicketCommentKindSchema } from '../workspace/ticket-activity.js';
import { TicketPlanOptionSchema } from '../workspace/plan-options.js';
import { PlaybookIdSchema } from '../workspace/playbook.js';
import { LeadAutonomySchema } from '../workspace/lead-autonomy.js';
import { ConcurrentTicketsSettingSchema } from '../workspace/capacity.js';
import { AttachmentDtoSchema } from './activity.js';
import { ProjectAutomationSchema } from '../workspace/conflict-resolution.js';
import {
  BranchStrategySchema,
  TicketBranchPrefsPatchSchema,
  TicketBranchPrefsSchema,
} from '../workspace/branching.js';
import {
  ApprovalModeSchema,
  CheckRunSchema,
  SetupRunSchema,
  HarnessStatusSchema,
  ProjectAgentSetupSchema,
  ProjectAllowlistSchema,
  ProjectApprovalsSchema,
  ProjectKeySchema,
  RepoRelativePathSchema,
  TicketCommentSchema,
  TicketLabelSchema,
  TicketPlanSchema,
  TicketPrioritySchema,
  TicketRunOptionsSchema,
  TicketSchema,
  TicketStageSchema,
  TicketTypeSchema,
  HARD_MAX_DEPTH,
  HARD_MAX_HELPERS,
  MAX_CONTEXT_FILES,
} from '../workspace/workspace.js';
import { ProjectDtoSchema, ReportedCostUsdDtoSchema } from './dto.js';
import { RunDetailDtoSchema, RunSummaryDtoSchema } from './orchestration.js';

/**
 * HTTP contracts for the Phase 4 Agent Workspace (docs/history/phase-4/README.md §6.3). Mutations
 * need the `X-ACP-CSRF` header (ADR-0013).
 */

const count = z.number().int().nonnegative();

export const ProjectAgentSetupDtoSchema = ProjectAgentSetupSchema;
export type ProjectAgentSetupDto = z.infer<typeof ProjectAgentSetupDtoSchema>;
export const HarnessStatusDtoSchema = HarnessStatusSchema;
export type HarnessStatusDto = z.infer<typeof HarnessStatusDtoSchema>;
/**
 * ADR-0045: the owner's switch for the dependency cache of setup steps (docker backend only).
 * `PUT /api/projects/:id/execution/dependency-cache`; the answer is the fresh harness status.
 */
export const DependencyCacheRequestSchema = z.strictObject({ enabled: z.boolean() });
export type DependencyCacheRequest = z.infer<typeof DependencyCacheRequestSchema>;
export const CheckRunDtoSchema = CheckRunSchema;
export type CheckRunDto = z.infer<typeof CheckRunDtoSchema>;
export const SetupRunDtoSchema = SetupRunSchema;
export type SetupRunDto = z.infer<typeof SetupRunDtoSchema>;
export const TicketDtoSchema = TicketSchema.extend({ stage: TicketStageSchema });
export type TicketDto = z.infer<typeof TicketDtoSchema>;
/**
 * ADR-0026: `kind` says which tab the comment belongs on (derived by the server for older rows), and
 * `attachments` are the files attached to it. Both absent from servers before 0.3.0.
 */
export const TicketCommentDtoSchema = TicketCommentSchema.extend({
  kind: TicketCommentKindSchema.optional(),
  /** For an agent's note: the agent run that wrote it, so the page can name the agent. */
  agentRunId: z.string().min(1).nullable().optional(),
  attachments: z.array(AttachmentDtoSchema).optional(),
});
export type TicketCommentDto = z.infer<typeof TicketCommentDtoSchema>;
export const TicketPlanDtoSchema = TicketPlanSchema;
export type TicketPlanDto = z.infer<typeof TicketPlanDtoSchema>;
/**
 * ADR-0037 §4: a plan option of a run with two or more planners. The chosen one is also in `plans`
 * as the run's plan, exactly like a single planner's plan.
 */
export const TicketPlanOptionDtoSchema = TicketPlanOptionSchema;
export type TicketPlanOptionDto = z.infer<typeof TicketPlanOptionDtoSchema>;

/** A board card: the ticket plus what its current run is doing. */
export const TicketCardDtoSchema = TicketDtoSchema.extend({
  /** Helpers currently working (not counting the lead). */
  activeHelpers: count,
  /** Budget tokens used by the current run's agents (ADR-0014), or null with no run. */
  budgetTokensUsed: count.nullable(),
  /** Pending approvals and plan reviews waiting for the owner. */
  needsYou: count,
  /** Latest provider-reported cost of the current run, never summed across runs (estimated). */
  latestEstimatedCost: ReportedCostUsdDtoSchema.nullable(),
  lastActivityAt: IsoTimestampSchema.nullable(),
  lastRunOutcome: z.enum(['failed', 'stopped']).nullable(),
});
export type TicketCardDto = z.infer<typeof TicketCardDtoSchema>;

export const BoardDtoSchema = z.object({
  project: ProjectDtoSchema,
  projectKey: ProjectKeySchema,
  harness: HarnessStatusDtoSchema,
  stats: z.object({
    /** Last 7 days, by token type; never added into one number. */
    tokensLast7Days: TokenCountsSchema,
    runningRuns: count,
    needsYou: count,
  }),
  columns: z.array(z.object({ stage: TicketStageSchema, tickets: z.array(TicketCardDtoSchema) })),
});
export type BoardDto = z.infer<typeof BoardDtoSchema>;

export const TicketDetailDtoSchema = z.object({
  ticket: TicketDtoSchema,
  /** All runs of the ticket, newest first. */
  runs: z.array(RunSummaryDtoSchema),
  currentRun: RunDetailDtoSchema.nullable(),
  plans: z.array(TicketPlanDtoSchema),
  /**
   * ADR-0037 §4: the current run's plan options, oldest first (empty with one planner or none).
   * While the run is in PLAN_REVIEW the `proposed` ones wait for the owner to approve one. Absent
   * from servers before it.
   */
  planOptions: z.array(TicketPlanOptionDtoSchema).optional(),
  comments: z.array(TicketCommentDtoSchema),
  checks: z.array(CheckRunDtoSchema),
  /** ADR-0027: the current run's setup runs, oldest first. Absent from servers before it. */
  setupRuns: z.array(SetupRunDtoSchema).optional(),
});
export type TicketDetailDto = z.infer<typeof TicketDetailDtoSchema>;

/** Files offered in the context picker (repo-relative, with size). */
export const ContextCandidateDtoSchema = z.object({
  path: RepoRelativePathSchema,
  sizeBytes: count,
  suggested: z.boolean(),
});
export type ContextCandidateDto = z.infer<typeof ContextCandidateDtoSchema>;

// ---------------------------------------------------------------- requests

export const CreateRepoProjectRequestSchema = z.object({
  parentDir: AbsolutePathSchema,
  name: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/, 'letters, digits, dots, dashes and underscores'),
  readme: z.string().max(20_000).optional(),
});
export const UpdateProjectSetupRequestSchema = z.object({
  projectKey: ProjectKeySchema,
  maxConcurrentHelpers: z.number().int().min(1).max(HARD_MAX_HELPERS),
  maxDepth: z.number().int().min(1).max(HARD_MAX_DEPTH),
  defaultBudgetTokensPerAgent: z.number().int().positive(),
  model: z.string().min(1).max(100).nullable(),
  /**
   * The legacy pre-approved actions (before ADR-0021). Optional since RL-V: a client that sends
   * `approvals` leaves it out and the stored value is kept; a setup saved without either keeps
   * what it had.
   */
  allowlist: ProjectAllowlistSchema.optional(),
  /** ADR-0021. Absent: the stored approvals are kept (or, for an older setup, still none). */
  approvals: ProjectApprovalsSchema.optional(),
  contextFiles: z.array(RepoRelativePathSchema).max(MAX_CONTEXT_FILES),
  /** ADR-0025. Absent: the stored strategy is kept; `null` removes it (the behaviour before it). */
  branching: BranchStrategySchema.nullable().optional(),
  /** ADR-0027 §2. Absent: the stored switch is kept (off when never set). */
  setupNetwork: z.boolean().optional(),
  /** ADR-0030. Absent: the stored policy is kept; `null` resets it to `DEFAULT_AUTOMATION`. */
  automation: ProjectAutomationSchema.nullable().optional(),
  /** ADR-0031. Absent: the stored default provider is kept; `null` removes it (Claude Code). */
  provider: ManagedProviderIdSchema.nullable().optional(),
  /** ADR-0046 §3. Absent: the stored mode is kept; `null` resets it to `strict`. */
  leadAutonomy: LeadAutonomySchema.nullable().optional(),
  /** ADR-0048 §2. Absent: the stored cap is kept; `null` resets it to `auto`. */
  concurrentTickets: ConcurrentTicketsSettingSchema.nullable().optional(),
});
/**
 * POST `/api/tickets/:id/start` body (ADR-0021 §1, §3). Each field overrides the ticket's own
 * option and the project's setting for this run only (RL-H: run > ticket > project); the run
 * snapshots the result. An empty or missing body uses the ticket's options, else the project's.
 */
export const StartTicketRequestSchema = z.object({
  approvalMode: ApprovalModeSchema.optional(),
  reviewer: ChangeReviewerModeSchema.optional(),
  maxReworkRounds: ReworkRoundsSchema.optional(),
  /**
   * ADR-0046 §2: the playbook this run follows. Absent: the one mapped to the ticket's type, else
   * the project's default. A named one is the owner's choice (`playbook_source` `owner`); an
   * unknown one is a 404.
   */
  playbookId: PlaybookIdSchema.optional(),
});
export type StartTicketRequest = z.infer<typeof StartTicketRequestSchema>;
export const CreateTicketRequestSchema = z.object({
  title: z.string().trim().min(1).max(200),
  description: z.string().max(20_000).default(''),
  /**
   * ADR-0046 §6.4: absent means the owner left the type open ("Let the lead decide"): the server
   * stores `feature` and marks the type's source `default`. A given type is the owner's. There is
   * no default value here, so the two cases stay apart.
   */
  type: TicketTypeSchema.optional(),
  priority: TicketPrioritySchema.default('medium'),
  labels: z.array(TicketLabelSchema).max(10).default([]),
  /** RL-H: the ticket's own run options; absent (or an absent field) follows the project. */
  runOptions: TicketRunOptionsSchema.optional(),
  /** ADR-0025: the ticket's own branch name and target branch; absent follows the project. */
  branch: TicketBranchPrefsSchema.optional(),
});
/**
 * A change to a ticket's run options (RL-H): a value sets that option for the ticket, `null` puts
 * it back to "Project default", and an absent field is unchanged.
 */
export const TicketRunOptionsPatchSchema = z.object({
  approvalMode: ApprovalModeSchema.nullable().optional(),
  reviewer: ChangeReviewerModeSchema.nullable().optional(),
  maxReworkRounds: ReworkRoundsSchema.nullable().optional(),
});
export type TicketRunOptionsPatch = z.infer<typeof TicketRunOptionsPatchSchema>;
export const UpdateTicketRequestSchema = z
  .object({
    title: z.string().trim().min(1).max(200),
    description: z.string().max(20_000),
    type: TicketTypeSchema,
    priority: TicketPrioritySchema,
    labels: z.array(TicketLabelSchema).max(10),
    /** RL-H: see `TicketRunOptionsPatchSchema`; `null` puts every option back to the project's. */
    runOptions: TicketRunOptionsPatchSchema.nullable(),
    /** ADR-0025: see `TicketBranchPrefsPatchSchema`; `null` puts both back to the project's. */
    branch: TicketBranchPrefsPatchSchema.nullable(),
  })
  .partial();
export const MoveTicketRequestSchema = z.object({
  status: z.enum(['BACKLOG', 'READY', 'CANCELLED']),
});
export const TicketCommentRequestSchema = z.object({
  body: z.string().trim().min(1).max(8000),
  /** ADR-0026: attachments uploaded first (`POST …/attachments`), now attached to this comment. */
  attachmentIds: z.array(z.string().min(1)).max(10).optional(),
  /**
   * What the owner's text is (ADR-0026 §1, owner decision 2026-10-22): `comment` (the default) is
   * for the Comments tab; `review` is a review sent from Files changed, shown on Conversation as
   * "You reviewed".
   */
  kind: z.enum(['comment', 'review']).optional(),
});
export const PlanDecisionRequestSchema = z
  .object({
    decision: z.enum(['approve', 'request-changes']),
    comment: z.string().trim().min(1).max(8000).optional(),
    /**
     * ADR-0037 §4: with several planners, the plan option to approve (required when two or more
     * wait). Without plan options it must be absent.
     */
    planOptionId: z.string().min(1).optional(),
  })
  .refine((r) => r.decision !== 'request-changes' || r.comment !== undefined, {
    message: 'say what should change',
    path: ['comment'],
  });

/**
 * ADR-0036: a run that keeps a project from being removed (it has not ended). The ticket fields are
 * null for a control-panel run without a ticket.
 */
export const ProjectRemovalActiveRunDtoSchema = z.object({
  runId: z.string().min(1),
  ticketId: z.string().min(1).nullable(),
  ticketKey: z.string().min(1).nullable(),
  ticketTitle: z.string().nullable(),
  status: RunStatusSchema,
});
export type ProjectRemovalActiveRunDto = z.infer<typeof ProjectRemovalActiveRunDtoSchema>;

/** Why removal is refused right now: a run has not ended, or a check or setup is running. */
export const ProjectRemovalBusyReasonSchema = z.enum(['active-runs', 'checks-running']);
export type ProjectRemovalBusyReason = z.infer<typeof ProjectRemovalBusyReasonSchema>;

/**
 * ADR-0036: `GET /api/projects/:id/removal`, what removing the project from ACP deletes. The
 * folder, its git repository, branches, sessions and usage are always kept, so they are not
 * counted. `busy` true: `DELETE /api/projects/:id` answers 409 `project_busy`.
 */
export const ProjectRemovalPreviewDtoSchema = z.object({
  projectId: z.string().min(1),
  name: z.string().min(1),
  rootPath: AbsolutePathSchema,
  tickets: count,
  runs: count,
  attachments: count,
  activeRuns: z.array(ProjectRemovalActiveRunDtoSchema),
  busy: z.boolean(),
  busyReason: ProjectRemovalBusyReasonSchema.optional(),
  /** False when the project folder was moved or deleted: removal clears ACP's records only. */
  folderExists: z.boolean(),
});
export type ProjectRemovalPreviewDto = z.infer<typeof ProjectRemovalPreviewDtoSchema>;

/**
 * ADR-0043 (proposed): a project's VM as the owner's page shows it. `sbx` says whether Docker
 * Sandboxes can be asked at all; `busy` is true while a create, start, stop or remove is running.
 * `lastError` is the app's own sentence, never sbx's output.
 */
export const ProjectVmDtoSchema = z.object({
  projectId: z.string().min(1),
  name: z.string().min(1),
  status: ProjectVmStatusSchema,
  memoryMiB: z.number().int().positive().nullable(),
  createdAt: IsoTimestampSchema.nullable(),
  lastError: z.string().max(500).nullable(),
  busy: z.boolean(),
  sbx: z.object({
    available: z.boolean(),
    version: z.string().max(100).nullable(),
    problem: z.string().max(500).nullable(),
  }),
});
export type ProjectVmDto = z.infer<typeof ProjectVmDtoSchema>;

/** `POST /api/projects/:id/vm`: create the project's VM; the memory defaults to 3 GiB. */
export const CreateProjectVmRequestSchema = ProjectVmSettingsSchema.partial().strict();
export type CreateProjectVmRequest = z.infer<typeof CreateProjectVmRequestSchema>;

/**
 * `GET /api/projects/:id/policy` (ADR-0043 §7): the stored policy, its SHA-256 (hex, of
 * `canonicalPolicyJson`), and how it stands against the project's VM.
 */
export const ProjectPolicyDtoSchema = z.object({
  projectId: z.string().min(1),
  policy: ProjectPolicyV1Schema,
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  /** Null while the project still uses the default policy (never saved). */
  updatedAt: IsoTimestampSchema.nullable(),
  applied: z.object({
    state: PolicyApplyStateSchema,
    lastError: z.string().max(500).nullable(),
  }),
});
export type ProjectPolicyDto = z.infer<typeof ProjectPolicyDtoSchema>;

/**
 * `PUT /api/projects/:id/policy` (CSRF). `expectedSha256` is the `sha256` of the policy the editor
 * started from (the `sha256` of the default policy while the project never saved one). When the
 * stored policy has changed since, nothing is written and the answer is 409 `policy_changed`
 * with the stored policy (`PolicyChangedDtoSchema`), so two editors cannot overwrite each other.
 * While the project has an active run, a change that widens the egress allowlist is refused with
 * 409 `policy_widening_during_run`; a change that only tightens is saved, and it is applied to
 * the VM at once only when the machine's global `sbx` policy is deny-all (otherwise the answer's
 * `applied.state` is `unenforced`).
 */
export const PutProjectPolicyRequestSchema = z
  .object({ policy: ProjectPolicyV1Schema, expectedSha256: z.string().regex(/^[0-9a-f]{64}$/) })
  .strict();
export type PutProjectPolicyRequest = z.infer<typeof PutProjectPolicyRequestSchema>;

/** The 409 body of a `PUT` whose `expectedSha256` is stale: the error and the stored policy. */
export const PolicyChangedDtoSchema = z.object({
  error: z.object({
    code: z.literal('policy_changed'),
    message: z.string().min(1),
    requestId: z.string().min(1),
  }),
  current: ProjectPolicyDtoSchema,
});
export type PolicyChangedDto = z.infer<typeof PolicyChangedDtoSchema>;
