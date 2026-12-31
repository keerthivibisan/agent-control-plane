import {
  AttachmentNameSchema,
  HARNESS_TICKET_TEMPLATE,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS_PER_TICKET,
  RunStatusSchema,
  TICKET_STAGES,
  WorkflowGraphInvalidError,
  approvalsOf,
  compactRunOptions,
  compileWorkflow,
  resolveRunOptions,
  ticketStage,
  tightenMode,
  specialiseForTicket,
  validateWorkflowGraphV3,
  type Attachment,
  type CheckRun,
  type SetupRun,
  type CompileContext,
  type ProjectAgentSetup,
  type RunBudget,
  type RunStatus,
  type Ticket,
  type TicketBranchPrefs,
  type TicketBranchPrefsPatch,
  type TicketRunOptions,
  type TicketStage,
  type TicketStatus,
  type TicketType,
  type TokenCounts,
  type WorkflowGraphV3,
  type WorkflowProgram,
} from '@acp/core';
import {
  ConnectRepositoryRequestSchema,
  CreateBranchRequestSchema,
  CreateRepoProjectRequestSchema,
  CreateRepositoryRequestSchema,
  CreateTicketRequestSchema,
  DependencyCacheRequestSchema,
  MoveTicketRequestSchema,
  PlanDecisionRequestSchema,
  StartTicketRequestSchema,
  TicketCommentRequestSchema,
  UpdateProjectSetupRequestSchema,
  UpdateTicketRequestSchema,
  type BoardDto,
  type ContextCandidateDto,
  type HarnessStatusDto,
  type ProjectDto,
  type RunDetailDto,
  type StreamNoticeDto,
  type TicketCardDto,
  type CodeHostStatusDto,
  type ProjectBranchesDto,
  type TicketBranchDto,
  type AttachmentDto,
  type TicketActivityDto,
  type TicketCommentDto,
  type TicketDetailDto,
  type TicketDto,
  type TicketRunOptionsPatch,
  type TicketTotalsDto,
  type ResumeQueuedDto,
  type StartQueuedDto,
  type StartTicketRequest,
} from '@acp/core/api';
import {
  MAX_PAGE_SIZE,
  createOrchestrationRepositories,
  createRedesignRepositories,
  createHarnessRepositories,
  createReviewLoopRepositories,
  createWorkspaceRepositories,
  type AcpDatabase,
  type OrchestrationRepositories,
  type Queries,
  type Repositories,
  type StoredRunSnapshot,
  type WorkspaceRepositories,
  withTransaction,
} from '@acp/db';
import {
  deriveRunWorkflow,
  isActiveAgentStatus,
  runSettingsFromSetup,
  ticketResearcherPrompt,
  ticketRunPrompts,
  type RunLimits,
  type RunState,
} from '@acp/orchestrator';
import { CodeHostError, codeHostHttpError, type CodeHostService } from '../code-host/index.js';
import { managedDisabled, workspaceError } from '../control/errors.js';
import { toRunSummary } from '../control/mappers.js';
import { createRunStore, withPlanDeciders, type RunStore } from '../control/store.js';
import { countsAsHelper } from '../control/roles.js';
import {
  isResumeQueued,
  type ControlService,
  type ControlWorkspaceHooks,
} from '../control/service.js';
import type { StandingLead } from '../lead/standing-lead.js';
import type { AdmissionGuard, StartQueue } from '../lead/start-queue.js';
import { HttpError, notFound } from '../errors.js';
import { HarnessError, listContextCandidates } from '../harness/index.js';
import { errorFields, type Logger } from '../logger.js';
import type { ProjectsService } from '../services/projects.js';
import {
  WorkspaceError,
  ticketBranchPlan,
  type GitRunner,
  type WorkspaceManager,
} from '../workspace/index.js';
import type { CheckService } from './checks.js';
import { buildTicketActivity } from './activity.js';
import { attachmentDbError, toAttachmentDto, toCommentDto, toCommentDtos } from './comments.js';
import { allowedMimeType, contentMatches, sha256Of } from '../attachments/content.js';
import { createRepository } from './create-repo.js';
import { dbConflict, harnessError } from './errors.js';
import type { ProjectHarness } from './harness.js';
import { ensureSetup, legacyAllowlistOf } from './setup.js';
import { projectRunDefaults } from '../workflow/graph.js';
import { createHoldPlanner, HoldRefusal } from '../workflow/hold-planner.js';
import { resolveRunWorkflow } from '../workflow/resolve.js';
import { createTicketTokens } from '../tokens/service.js';
import {
  createTicketBranchActions,
  type TicketBranchCodeHost,
  type TicketBranchContext,
} from './ticket-branch-actions.js';
import { buildTicketTotals } from './ticket-totals.js';

/** What `POST /api/tickets/:id/attachments` received (ADR-0026 §4). */
export interface AttachmentUpload {
  /** The request's `Content-Type`: the declared type, checked against the allowlist. */
  contentType: string | undefined;
  /** `X-Attachment-Name`, URI-encoded. */
  name: string | undefined;
  /** `?commentId=`: attach to this comment of the ticket. */
  commentId: string | undefined;
  bytes: Uint8Array;
}

/** The decoded `X-Attachment-Name`, or a 400. */
export function attachmentName(header: string | undefined): string {
  let decoded: string | undefined;
  try {
    decoded = header === undefined ? undefined : decodeURIComponent(header);
  } catch {
    decoded = undefined;
  }
  const parsed = AttachmentNameSchema.safeParse(decoded);
  if (!parsed.success) {
    throw new HttpError(
      400,
      'invalid_attachment_name',
      'X-Attachment-Name must be a plain file name (URI-encoded, no folders)',
    );
  }
  return parsed.data;
}

/**
 * The project's workflow graph cannot run (ADR-0023 §3): the run is not created. The message is
 * plain; the Workflow page shows the issues.
 */
export function workflowCannotRun(errors: number, first: string): HttpError {
  const count = `${errors} problem${errors === 1 ? '' : 's'}`;
  return new HttpError(
    409,
    'workflow_invalid',
    `The project’s workflow cannot run: it has ${count}. ${first} Fix it on the Workflow page.`.replace(
      /\s+/g,
      ' ',
    ),
  );
}

/**
 * The Agent Workspace board (P4-D; README §4, §6, ADR-0016/0017): projects created from the UI,
 * their agent setup, harness and context files, and tickets worked by plan-first runs.
 *
 * Tickets and runs are joined here, never invented: a ticket's column comes from `ticketStage()`
 * over its stored status and its current run; the run itself is the Phase 3 engine's, driven by
 * the control service. Owner text (titles, descriptions, comments) is stored per ADR-0016.
 */

export interface BoardService {
  createRepoProject(body: unknown): Promise<ProjectDto>;
  getSetup(projectId: string): Promise<ProjectAgentSetup>;
  putSetup(projectId: string, body: unknown): ProjectAgentSetup;
  harnessStatus(projectId: string): Promise<HarnessStatusDto>;
  /**
   * ADR-0045: switches the dependency cache of setup steps on or off. Only for a project on the
   * docker backend (`not_docker`, 409, otherwise); the owner's action, never the manifest's.
   */
  setDependencyCache(projectId: string, body: unknown): Promise<HarnessStatusDto>;
  runMainChecks(projectId: string): Promise<CheckRun[]>;
  /** Past "Run checks now" results on the main branch, newest first (R-E's history). */
  mainCheckHistory(projectId: string, limit?: number): CheckRun[];
  /** ADR-0027: the setup runs before "Run checks now" on main, newest first. */
  mainSetupHistory(projectId: string, limit?: number): SetupRun[];
  createHarnessTicket(projectId: string): Promise<TicketDto>;
  contextCandidates(projectId: string): Promise<ContextCandidateDto[]>;
  board(projectId: string): Promise<BoardDto>;
  listTickets(projectId: string): TicketCardDto[];
  /**
   * `author` `lead` (ADR-0047 §4): the project lead's chat made it. The ticket is the same, in
   * `BACKLOG`; a type the chat gives is only a proposal (source `lead`, the floor ignores it until
   * the owner keeps it), and a note by author `lead` records who made it.
   */
  createTicket(projectId: string, body: unknown, author?: 'owner' | 'lead'): Promise<TicketDto>;
  /**
   * ADR-0047 §4: the tickets the chat made in this project since `sinceIso`, for its daily cap and
   * its duplicate check. Found by the marker note `createTicket` wrote (author `lead`, kind `note`,
   * no run), not by its words, so a restart does not reset it. Titles stay inside the server.
   */
  leadCreatedSince(
    projectId: string,
    sinceIso: string,
  ): { id: string; key: string; title: string; status: TicketStatus }[];
  /** Whether the chat made the ticket (it carries the marker note); false for the owner's own. */
  isLeadCreated(ticketId: string): boolean;
  /**
   * ADR-0047 §4: the card of one ticket of this project, by key or id, without building the whole
   * board; undefined when there is none (a ticket of another project is none).
   */
  ticketCardOf(projectId: string, ref: { key: string } | { id: string }): TicketCardDto | undefined;
  /**
   * ADR-0047 §4: a change the chat makes to a Backlog or Ready ticket, with a one-line system note
   * (author `lead`, "Changed by the lead: ...", no ticket text) written in the same transaction, so
   * the ticket always shows it. An edit of the title or description is refused (409
   * `owner_ticket`) unless the chat made the ticket; the owner's own text is never rewritten.
   */
  leadChangeTicket(
    ticketId: string,
    change:
      | { edit: { title?: string; description?: string; labels?: string[] } }
      | { move: 'BACKLOG' | 'READY' },
  ): void;
  /**
   * The checks of a Start that do not make a run (managed runs on, the ticket Ready with no run
   * open, its branch plan), for an Approve that queues a start request instead. Throws what
   * `startTicket` would; changes nothing.
   */
  checkStartable(ticketId: string): Promise<void>;
  ticket(ticketId: string): TicketDetailDto;
  updateTicket(ticketId: string, body: unknown): TicketDetailDto;
  /**
   * ADR-0046 §6.4: the owner keeps the type the lead proposed (its source becomes `owner`).
   * `409 no_type_proposal` when the ticket has none.
   */
  confirmTicketType(ticketId: string): TicketDetailDto;
  moveTicket(ticketId: string, body: unknown): TicketDto;
  /**
   * `body`: `StartTicketRequest` (ADR-0021 per-run overrides); empty uses the project's. With the
   * standing lead serving the project the ticket is queued instead (ADR-0048 §1): the answer is
   * the queued request (`StartQueuedDto`, `202`), and nothing starts until it is admitted.
   */
  startTicket(ticketId: string, body?: unknown): Promise<TicketDetailDto | StartQueuedDto>;
  /**
   * ADR-0048 §1: makes the run of an admitted start request, exactly as a Start does, with the
   * guard called in the run's transaction (the capacity's last check, then the request's record).
   */
  admitRun(
    input: { ticketId: string; options: TicketRunOptions },
    guard: AdmissionGuard,
  ): Promise<{ runId: string }>;
  /**
   * The ticket of one open run of this project that the standing lead serves, or null (the Lead
   * page's "working on"). Since ADR-0048 a project may have several; this names the oldest.
   */
  standingTicketOf(projectId: string): string | null;
  addComment(ticketId: string, body: unknown): TicketCommentDto;
  /** ADR-0047 §4: a comment by author `lead` (the chat's `comment_ticket`); the chat checks the caps. */
  addLeadComment(ticketId: string, text: string): TicketCommentDto;
  /** ADR-0026 §1: the Conversation tab's timeline, built from records. */
  activity(ticketId: string): TicketActivityDto;
  /**
   * ADR-0026 §4: stores one attachment of the owner's on the ticket (or one of its comments) after
   * checking its type, name, size and content.
   */
  uploadAttachment(ticketId: string, input: AttachmentUpload): Promise<AttachmentDto>;
  listAttachments(ticketId: string): AttachmentDto[];
  /** The stored row and the file to serve. */
  attachmentContent(id: string): { attachment: Attachment; path: string };
  deleteAttachment(id: string): Promise<void>;
  /**
   * With no slot free for a run that waits for the owner (ADR-0048 §2), the decision waits in the
   * start queue, ahead of new starts, and this answers it as queued; nothing changed yet.
   */
  decidePlan(
    ticketId: string,
    planId: string,
    body: unknown,
  ): Promise<TicketDetailDto | ResumeQueuedDto>;
  /**
   * ADR-0037 §4: the owner's decision on the plan options of the ticket's current run (several
   * planners): approve one (`planOptionId`, required when two or more wait) or ask every planner
   * for changes (`PlanDecisionRequest`).
   */
  decidePlanOption(ticketId: string, body: unknown): Promise<TicketDetailDto | ResumeQueuedDto>;
  runChecks(runId: string): CheckRun[];
  runAgentChecks(runId: string, agentRunId: string): Promise<CheckRun[]>;
  /** ADR-0025: what the app can do with the project's `origin` (`gh` by exit code only). */
  codeHostStatus(projectId: string): Promise<CodeHostStatusDto>;
  /** ADR-0025 §7: creates the repository on GitHub and sets it as `origin` (the owner's click). */
  createCodeHostRepository(projectId: string, body: unknown): Promise<CodeHostStatusDto>;
  /** ADR-0025 §7: sets an existing GitHub repository as `origin` (the owner's click). */
  connectCodeHostRepository(projectId: string, body: unknown): Promise<CodeHostStatusDto>;
  /** ADR-0025 §8: the project's local branches, read from git now (no fetch). */
  projectBranches(projectId: string): Promise<ProjectBranchesDto>;
  /** ADR-0025 §8: creates (and, if asked, pushes) a local branch on the owner's click. */
  createProjectBranch(projectId: string, body: unknown): Promise<ProjectBranchesDto>;
  /** ADR-0025 §4: Push & open PR for the ticket's current run's ticket branch. */
  openPullRequest(ticketId: string, body: unknown): Promise<TicketBranchDto>;
  /** ADR-0025: reads the pull request's state now (the owner's view or Refresh). */
  refreshPullRequest(ticketId: string): Promise<TicketBranchDto>;
  /** ADR-0025 §9: merges the open pull request on GitHub (the owner's click), then reads it. */
  mergePullRequest(ticketId: string, body: unknown): Promise<TicketBranchDto>;
  /** ADR-0025 §9: deletes the finished ticket branch on origin and in the project. */
  deleteTicketBranch(ticketId: string, body: unknown): Promise<TicketBranchDto>;
  /** v0.3.0 T-A: how long the ticket took and its tokens (no cost). */
  ticketTotals(ticketId: string): TicketTotalsDto;
  /** What the control service calls back into (ticket status, notices, checks, merge record). */
  controlHooks(): ControlWorkspaceHooks;
}

export interface BoardServiceDeps {
  db: AcpDatabase;
  repos: Repositories;
  queries: Queries;
  projects: ProjectsService;
  control: ControlService;
  harness: ProjectHarness;
  checks: CheckService;
  git: GitRunner;
  now: () => Date;
  publish: (notice: StreamNoticeDto) => void;
  logger: Logger;
  /**
   * ADR-0025: checks a ticket's branch plan (its target and source exist locally, its name is not
   * a long-lived branch) before the run starts. Omitted in tests that do not use git.
   */
  ticketBranches?: Pick<WorkspaceManager, 'checkTicketBranchPlan'>;
  /** ADR-0025: the code host status; omitted, its route answers `code_host_unavailable`. */
  codeHost?: Pick<
    CodeHostService,
    'status' | 'createRepository' | 'connectRepository' | 'branches' | 'createBranch'
  > &
    TicketBranchCodeHost;
  /**
   * Tests only: start ticket runs without the review loop, as runs started before ADR-0021 did, so
   * the legacy flow those runs keep stays covered. Production never sets it.
   */
  legacyTicketRuns?: boolean;
  /**
   * ADR-0044: whether a run made now is the standing lead's, and whether a stored run is. Omitted
   * (dispatch off), every ticket starts as before and `standingTicketOf` is always null.
   */
  standingLead?: Pick<StandingLead, 'serves' | 'isStanding'>;
  /**
   * ADR-0048: the start queue, made after the board (it starts runs through `admitRun`). Absent,
   * or answering undefined, a Start makes the run at once as before.
   */
  startQueue?: () => Pick<StartQueue, 'enqueue' | 'ownerGuard'> | undefined;
}

/**
 * The note the chat's `create_ticket` leaves. The count and the owner-ticket rule go by its
 * structure (author `lead`, kind `note`, no run), never by this text, so rewording it is safe.
 */
const LEAD_CREATED_NOTE = 'Created by the project lead in its chat.';

/** Whether this comment is the chat's creation marker (structure only; see `LEAD_CREATED_NOTE`). */
function isLeadCreatedMarker(c: { author: string; kind: string | null; runId: string | null }) {
  return c.author === 'lead' && c.kind === 'note' && c.runId === null;
}

/** Who set the ticket's type (ADR-0046 §6.4, ADR-0047 §4). */
function typeSourceFor(
  type: TicketType | undefined,
  author: 'owner' | 'lead',
): 'default' | 'lead' | 'owner' {
  if (type === undefined) return 'default';
  return author === 'lead' ? 'lead' : 'owner';
}

/** Run states in which the ticket's run still works or waits for the owner (not terminal). */
const TERMINAL_RUN: ReadonlySet<RunStatus> = new Set(['COMPLETED', 'FAILED', 'CANCELLED']);
const RUNNING_RUN: ReadonlySet<RunStatus> = new Set([
  'QUEUED',
  'PLANNING',
  'PLAN_REVIEW',
  'RUNNING',
  'BLOCKED',
  'CANCELLING',
]);
const STOPPED_RUN: ReadonlySet<RunStatus> = new Set(['CANCELLED', 'CANCELLING']);
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/** What a card and a stage need from a ticket's current run. */
interface RunView {
  status: RunStatus;
  pendingApprovals: number;
  helpersLive: number;
  budgetTokensUsed: number;
  /** The lead agent's own provider-reported cost, when known (estimated; never summed). */
  leadCostUsd: number | null;
  updatedAt: string;
}

/**
 * A ticket's run options after an update (RL-H): a value sets the option, `null` puts it back to
 * the project default, an absent field is kept; `null` for the whole patch clears every option.
 */
export function patchRunOptions(
  current: TicketRunOptions | undefined,
  patch: TicketRunOptionsPatch | null,
): TicketRunOptions {
  if (patch === null) return {};
  return compactRunOptions({
    approvalMode:
      patch.approvalMode === null ? undefined : (patch.approvalMode ?? current?.approvalMode),
    reviewer: patch.reviewer === null ? undefined : (patch.reviewer ?? current?.reviewer),
    maxReworkRounds:
      patch.maxReworkRounds === null
        ? undefined
        : (patch.maxReworkRounds ?? current?.maxReworkRounds),
  });
}

/**
 * A ticket's branch settings after an update (ADR-0025, §10 for `from`): a value sets the field,
 * `null` puts it back to the project's, an absent field is kept; `null` for the whole patch clears
 * them all.
 */
export function patchBranchPrefs(
  current: TicketBranchPrefs | undefined,
  patch: TicketBranchPrefsPatch | null,
): TicketBranchPrefs {
  if (patch === null) return {};
  const name = patch.name === null ? undefined : (patch.name ?? current?.name);
  const target = patch.target === null ? undefined : (patch.target ?? current?.target);
  const from = patch.from === null ? undefined : (patch.from ?? current?.from);
  return {
    ...(name !== undefined && { name }),
    ...(target !== undefined && { target }),
    ...(from !== undefined && { from }),
  };
}

export function createBoardService(deps: BoardServiceDeps): BoardService {
  const { logger } = deps;
  const ws: WorkspaceRepositories = createWorkspaceRepositories(deps.db, { now: deps.now });
  const orch: OrchestrationRepositories = createOrchestrationRepositories(deps.db, {
    now: deps.now,
  });
  const redesign = createRedesignRepositories(deps.db, { now: deps.now });
  const loop = createReviewLoopRepositories(deps.db, { now: deps.now });
  /** ADR-0027: setup runs (migration 0010). */
  const harnessRepos = createHarnessRepositories(deps.db, { now: deps.now });
  /** Reads run states for the activity timeline (made on first use). */
  let runStore: RunStore | undefined;

  // ------------------------------------------------------------------ helpers

  /** ADR-0025 §9 (G-G): merging the pull request and deleting the ticket branch. */
  const branchActions = createTicketBranchActions({
    refreshPullRequest: (runId) => deps.control.refreshPullRequest(runId),
    peek: (runId) => deps.control.peek(runId),
    branchOf: (runId) => loop.ticketBranches.getByRun(runId),
    logger,
  });
  /** v0.3.0 T-A: the Tokens page's `byTicket` numbers for one ticket. */
  const ticketTokens = createTicketTokens(deps.db);

  async function branchContext(ticket: Ticket, runId: string): Promise<TicketBranchContext> {
    const p = project(ticket.projectId);
    const setup = await setupFor(ticket.projectId).catch(() => undefined);
    return { runId, projectRoot: p.rootPath, strategy: setup?.branching };
  }

  /** The DTO with `localExists` and `headOnOrigin` from local refs, when a code host is wired. */
  async function present(ticket: Ticket, dto: TicketBranchDto): Promise<TicketBranchDto> {
    if (deps.codeHost === undefined) return dto;
    return branchActions.present(deps.codeHost, project(ticket.projectId).rootPath, dto);
  }

  function project(projectId: string) {
    const p = deps.repos.projects.getById(projectId);
    if (p === undefined) throw notFound(`Project ${projectId} not found`);
    return p;
  }

  function requireCodeHost(): NonNullable<BoardServiceDeps['codeHost']> {
    if (deps.codeHost === undefined) {
      throw new HttpError(404, 'code_host_unavailable', 'Code hosting is not available here');
    }
    return deps.codeHost;
  }

  /** A code host call with its refusals as the `ErrorDto` (codes and the app's own words). */
  async function codeHostCall<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (error) {
      if (error instanceof CodeHostError) throw codeHostHttpError(error);
      throw error;
    }
  }

  /** The ticket with its own run options (RL-H, 0007) and branch settings (ADR-0025, 0008). */
  function ticketOrThrow(ticketId: string): Ticket {
    const t = ws.tickets.getById(ticketId);
    if (t === undefined) throw notFound(`Ticket ${ticketId} not found`);
    return withRunOptions(t);
  }

  function withRunOptions(
    ticket: Ticket,
    options: TicketRunOptions | undefined = loop.ticketRunOptions.get(ticket.id),
    branch: TicketBranchPrefs | undefined = loop.ticketBranchPrefs.get(ticket.id),
  ): Ticket {
    return loop.ticketBranchPrefs.withPrefs(
      loop.ticketRunOptions.withOptions(ticket, options),
      branch,
    );
  }

  /** The project's tickets, each with its own run options and branch settings, in number order. */
  function ticketsOf(projectId: string): Ticket[] {
    const options = loop.ticketRunOptions.listForProject(projectId);
    const branches = loop.ticketBranchPrefs.listForProject(projectId);
    return ws.tickets
      .listForProject(projectId)
      .map((t) => withRunOptions(t, options.get(t.id), branches.get(t.id)));
  }

  async function setupFor(projectId: string): Promise<ProjectAgentSetup> {
    const existing = ws.projectSetup.get(projectId);
    if (existing !== undefined) return existing;
    const p = project(projectId);
    const harness = await deps.harness.status(p);
    return ensureSetup(ws, p, {
      harnessExists: harness.state === 'ready' || harness.state === 'partial',
    });
  }

  function notice(
    kind: StreamNoticeDto['kind'],
    ids: { projectId: string; ticketId?: string; runId?: string | null },
  ): void {
    deps.publish({
      kind,
      lastEventId: deps.repos.events.maxId() ?? 0,
      sessionIds: [],
      projectIds: [ids.projectId],
      ...(ids.runId !== undefined && ids.runId !== null && { runIds: [ids.runId] }),
      ...(ids.ticketId !== undefined && { ticketIds: [ids.ticketId] }),
    });
  }

  function viewOfState(state: RunState): RunView {
    const lead = state.agents.find((a) => a.kind === 'lead');
    return {
      status: state.run.status,
      pendingApprovals: state.approvals.filter((a) => a.status === 'pending').length,
      // ADR-0019: the reviewer and the tester count as helpers; ADR-0021: one waiting for its
      // change to be decided has no process.
      helpersLive: state.agents.filter(
        (a) => countsAsHelper(a.kind) && isActiveAgentStatus(a.status),
      ).length,
      budgetTokensUsed: state.agents.reduce((sum, a) => sum + a.budgetTokensUsed, 0),
      leadCostUsd: lead?.reportedCostUsd ?? null,
      updatedAt: state.run.updatedAt,
    };
  }

  /** From the live engine state when this process holds it, else from the database. */
  function runView(runId: string | null): RunView | null {
    if (runId === null) return null;
    const live = deps.control.peek(runId);
    if (live !== undefined) return viewOfState(live);
    const run = orch.runs.getById(runId);
    if (run === undefined) return null;
    const agents = orch.agentRuns.listForRun(runId);
    return {
      status: run.status,
      pendingApprovals: orch.approvals.listForRun(runId).filter((a) => a.status === 'pending')
        .length,
      helpersLive: agents.filter((a) => countsAsHelper(a.kind) && isActiveAgentStatus(a.status))
        .length,
      budgetTokensUsed: agents.reduce((sum, a) => sum + a.budgetTokensUsed, 0),
      // Reported costs are kept in memory only; after a restart they are unavailable.
      leadCostUsd: null,
      updatedAt: run.updatedAt,
    };
  }

  function stageOf(ticket: Ticket, run: RunView | null): TicketStage {
    return ticketStage({
      ticket,
      run: run === null ? null : { status: run.status, pendingApprovals: run.pendingApprovals },
    });
  }

  function toTicketDto(ticket: Ticket, run = runView(ticket.currentRunId)): TicketDto {
    // A ticket read here carries its own settings already; one from a status write gets them now.
    const full =
      ticket.runOptions === undefined || ticket.branch === undefined
        ? withRunOptions(ticket)
        : ticket;
    return { ...full, stage: stageOf(ticket, run) };
  }

  function toCard(ticket: Ticket): TicketCardDto {
    const run = runView(ticket.currentRunId);
    return {
      ...toTicketDto(ticket, run),
      activeHelpers: run?.helpersLive ?? 0,
      budgetTokensUsed: run === null ? null : run.budgetTokensUsed,
      needsYou: run === null ? 0 : run.pendingApprovals + (run.status === 'PLAN_REVIEW' ? 1 : 0),
      latestEstimatedCost:
        run === null
          ? null
          : run.leadCostUsd === null
            ? { provenance: 'unavailable', value: null }
            : { provenance: 'estimated', value: run.leadCostUsd },
      lastActivityAt: run?.updatedAt ?? null,
      lastRunOutcome:
        run === null
          ? null
          : run.status === 'FAILED'
            ? 'failed'
            : STOPPED_RUN.has(run.status)
              ? 'stopped'
              : null,
    };
  }

  /**
   * The ticket's plans, with `decidedBy: 'auto'` on each one a Full auto run approved
   * automatically (ADR-0022, from that run's snapshot).
   */
  function plansWithDeciders(ticketId: string): TicketDetailDto['plans'] {
    const plans = ws.plans.listForTicket(ticketId);
    const snapshots = new Map<string, Pick<StoredRunSnapshot, 'autoApprovedPlanId'> | null>();
    for (const runId of new Set(plans.map((p) => p.runId))) {
      snapshots.set(runId, redesign.runAudit.getRunSnapshot(runId));
    }
    return plans.flatMap((p) => withPlanDeciders([p], snapshots.get(p.runId) ?? null));
  }

  function detail(ticketId: string): TicketDetailDto {
    const ticket = ticketOrThrow(ticketId);
    const runs = orch.runs.list({ ticketId, limit: MAX_PAGE_SIZE }).map(toRunSummary);
    let currentRun: TicketDetailDto['currentRun'] = null;
    if (ticket.currentRunId !== null) {
      try {
        currentRun = deps.control.getRun(ticket.currentRunId);
      } catch (error) {
        if (!(error instanceof HttpError && error.status === 404)) throw error;
      }
    }
    return {
      ticket: toTicketDto(ticket),
      runs,
      currentRun,
      plans: plansWithDeciders(ticketId),
      // ADR-0037 §4: the current run's plan options (several planners).
      planOptions:
        ticket.currentRunId === null ? [] : ws.planOptions.listForRun(ticket.currentRunId),
      // ADR-0026: each with its kind (derived for older comments) and attachments.
      comments: toCommentDtos(
        ws.comments.listForTicket(ticketId),
        ws.attachments.listForTicket(ticketId),
      ),
      // With each result's commit (ADR-0021), so a change card shows only its own commit's.
      checks: ticket.currentRunId === null ? [] : loop.checkCommits.listForRun(ticket.currentRunId),
      // ADR-0027: the current run's setup runs (agents' worktrees and check checkouts).
      setupRuns:
        ticket.currentRunId === null ? [] : harnessRepos.setupRuns.listForRun(ticket.currentRunId),
    };
  }

  function tokensLast7Days(projectId: string): TokenCounts {
    const from = new Date(deps.now().getTime() - WEEK_MS).toISOString();
    const group = deps.queries
      .usageSummary('project', { projectId, from })
      .find((g) => g.key === projectId);
    // No records: every category is unavailable (null), never 0.
    return (
      group?.totals.tokens ?? { input: null, output: null, cacheCreation: null, cacheRead: null }
    );
  }

  function isRunOpen(ticket: Ticket): boolean {
    if (ticket.currentRunId === null) return false;
    const run = runView(ticket.currentRunId);
    return run !== null && !TERMINAL_RUN.has(run.status);
  }

  /**
   * The open run the standing lead serves in this project, whatever its ticket's column: a ticket
   * that was cancelled leaves its run open until the stop is confirmed, and the lead is still on
   * it (ADR-0044 step 6). Read from the runs table, not from the tickets.
   */
  function standingRun(projectId: string): { runId: string; ticketId: string | null } | undefined {
    const standing = deps.standingLead;
    if (standing === undefined) return undefined;
    const open = RunStatusSchema.options.filter((status) => !TERMINAL_RUN.has(status));
    const run = orch.runs
      .listByStatus(open)
      .find((r) => r.projectId === projectId && standing.isStanding(r.id));
    return run === undefined ? undefined : { runId: run.id, ticketId: run.ticketId };
  }

  /**
   * A Start (ADR-0021, ADR-0023, ADR-0046): the shared body of a Start and of an admitted start
   * request (ADR-0048 §1): every check, then the run. `guard`, when given, runs in the run's
   * transaction. With `mode` `check` it stops before making the run, so a
   * Start with the lead on answers the same 4xx before it queues (P5 review, finding 3); the
   * admission later runs it again in full, as the facts may have changed.
   */
  async function startNow(
    ticket: Ticket,
    options: StartTicketRequest,
    guard: AdmissionGuard | undefined,
    mode: 'check',
  ): Promise<undefined>;
  async function startNow(
    ticket: Ticket,
    options: StartTicketRequest,
    guard: AdmissionGuard | undefined,
  ): Promise<RunDetailDto>;
  async function startNow(
    ticket: Ticket,
    options: StartTicketRequest,
    guard: AdmissionGuard | undefined,
    mode?: 'check',
  ): Promise<RunDetailDto | undefined> {
    const ticketId = ticket.id;
    // ADR-0048: an imported ticket's brief says where its text came from (from the stored link).
    const briefTicket = <T extends { id: string }>(t: T) => {
      const source = ws.ticketSources.getByTicket(t.id);
      return {
        ...t,
        source: source === undefined ? null : { repo: source.repo, number: source.number },
      };
    };
    const setup = await setupFor(ticket.projectId);
    if (deps.legacyTicketRuns !== true) await checkBranchPlan(ticket, setup);
    const { limits, budget } = runSettingsFromSetup(setup);
    // Snapshotted with the run: later project changes never reach it (ADR-0021 §1).
    const projectApprovals = approvalsOf(setup);
    // ADR-0023, ADR-0046 §2: the playbook this run follows (the owner's pick, else the one its
    // ticket's type maps to, else the default; with no playbook saved yet, the workflow
    // computed from the project's mode as before), snapshotted with the run.
    // ADR-0046 §6.4: a type the owner did not set (left open, or only proposed by the lead and
    // not yet kept) does not count: the floor is the default playbook and every block runs,
    // exactly as for an untyped ticket. Keep or Change makes it the owner's, and from then on it
    // counts at the next Start.
    const floorType = ticket.typeSource === 'owner' ? ticket.type : undefined;
    const { workflow, playbook } = resolveRunWorkflow(redesign, {
      projectId: ticket.projectId,
      ticketType: floorType,
      projectMode: projectApprovals.mode,
      requestedId: options.playbookId,
    });
    const legacy = deps.legacyTicketRuns === true;
    const runOptions = compactRunOptions(options);
    // RL-H: the one-run override wins over the ticket's own options, which win over the
    // project's settings, for the reviewer and the rounds. The command allowlist is always the
    // project's.
    const effective = resolveRunOptions(
      projectRunDefaults(workflow, projectApprovals.mode),
      ticket.runOptions,
      runOptions,
    );
    const reviewLoop = {
      ticketKey: ticket.key,
      reviewer: effective.options.reviewer,
      maxReworkRounds: effective.options.maxReworkRounds,
    };
    let run: RunDetailDto;
    let skippedBlocks: string[] = [];
    const v1 = workflow.v1;
    if (legacy && v1 !== undefined) {
      // Tests only: a version 1 project's legacy run stays exactly as before ADR-0021.
      const prompts = ticketRunPrompts(briefTicket(ticket), limits, v1, { fullAuto: false });
      if (mode === 'check') {
        // The engine's own refusals too, with nothing written (P5 review, finding 3).
        deps.control.checkTicketRun({
          ...runBase(ticket, prompts, limits, budget),
          workflow: v1,
          playbook,
        });
        return undefined;
      }
      checkUnchanged(ticket);
      // The checks above awaited: the capacity is checked again in the run's own commit.
      run = deps.control.createTicketRun({
        ...runBase(ticket, prompts, limits, budget, guard),
        workflow: v1,
        playbook,
      });
    } else {
      // ADR-0023 §5, refinements 5 and 7: the ticket's and the run's modes are ceilings (each
      // only when set) that can only tighten a node; the reviewer and rounds overrides apply
      // only when the ticket or the run sets them.
      const approvalCeilings = [ticket.runOptions?.approvalMode, runOptions.approvalMode].filter(
        (m) => m !== undefined,
      );
      const graphContext: CompileContext = {
        projectMode: projectApprovals.mode,
        approvalCeilings,
        maxConcurrentHelpers: limits.maxConcurrentHelpers,
        // ADR-0031: agent nodes without a provider take the project's default.
        ...(setup.provider !== undefined && { projectProvider: setup.provider }),
        ...(effective.source.reviewer !== 'project' && { reviewer: effective.options.reviewer }),
        ...(effective.source.maxReworkRounds !== 'project' && {
          maxReworkRounds: effective.options.maxReworkRounds,
        }),
      };
      // The run's own mode: the project's, tightened. The engine falls back to it for an agent
      // it cannot map to a node, so that fallback is never looser than the ceilings.
      const approvals = {
        mode: tightenMode(null, projectApprovals.mode, ...approvalCeilings).mode,
        commands: projectApprovals.commands,
      };
      /**
       * One playbook's graph made ready for this ticket: ADR-0039, the run follows the graph its
       * ticket's type runs (blocks set to other ticket types are left out before validation, so
       * the engine and the live graph never see them), then the compile and the briefs.
       * `compose` is the lead's Open-mode additions (ADR-0046 §8), applied after that.
       */
      const prepareGraph = (
        stored: WorkflowGraphV3,
        compose: (g: WorkflowGraphV3) => WorkflowGraphV3 = (g) => g,
      ) => {
        const specialised = specialiseForTicket(stored, floorType);
        const graph = compose(specialised.graph);
        const program = runnableProgram(stored, graph, graphContext, setup);
        const prompts = {
          ...ticketRunPrompts(
            briefTicket(ticket),
            limits,
            { plannerMode: program.planner === null ? 'lead' : 'separate' },
            // ADR-0022, ADR-0023 §6: the briefs say so when the plan gate approves at once.
            { fullAuto: program.planAutoApprove },
          ),
          // ADR-0037 §3: the ticket part of every researcher's brief; the engine adds the rest.
          ...(program.researchers.length > 0 && {
            researcherPrompt: ticketResearcherPrompt(briefTicket(ticket)),
          }),
        };
        return { forTicket: { ...specialised, graph }, prompts };
      };
      const base = prepareGraph(workflow.graph);
      const forTicket = base.forTicket;
      skippedBlocks = forTicket.skipped.map((n) => n.id);
      const prompts = base.prompts;
      // ADR-0046 §3: the project's lead autonomy, snapshotted with the run. Strict (the default
      // of every project) stores nothing and changes nothing.
      const autonomy = setup.leadAutonomy ?? 'strict';
      // ADR-0046 §7: what lets the standing lead choose the playbook while the run waits.
      const holdPlanner =
        autonomy === 'strict' || options.playbookId !== undefined
          ? undefined
          : createHoldPlanner({
              playbooks: () => redesign.playbooks.list(ticket.projectId),
              autonomy,
              projectMode: projectApprovals.mode,
              originalId: playbook.id,
              prepare: (chosen, chosenGraph, compose) => {
                const made = (() => {
                  try {
                    return prepareGraph(chosenGraph, compose);
                  } catch (error) {
                    if (error instanceof HttpError && error.code === 'workflow_invalid') {
                      throw new HoldRefusal(error.message);
                    }
                    throw error;
                  }
                })();
                return {
                  playbook: chosen,
                  graph: made.forTicket.graph,
                  graphContext,
                  ticket: {
                    ticketId: ticket.id,
                    leadPrompt: made.prompts.leadPrompt,
                    ...(made.prompts.plannerPrompt !== undefined && {
                      plannerPrompt: made.prompts.plannerPrompt,
                    }),
                    ...(made.prompts.researcherPrompt !== undefined && {
                      researcherPrompt: made.prompts.researcherPrompt,
                    }),
                  },
                };
              },
            });
      const input = {
        // A version 1 project's runs keep its workflow too, for the version 1 live view.
        ...(workflow.v1 !== undefined && { workflow: workflow.v1 }),
        graph: forTicket.graph,
        graphContext,
        playbook,
        ...(!legacy && { reviewLoop, approvals }),
        ...(autonomy !== 'strict' && { leadAutonomy: autonomy }),
        ...(holdPlanner !== undefined && { holdPlanner }),
      };
      if (mode === 'check') {
        // The engine's own refusals too (the lead's provider among them), with nothing written
        // (P5 review, finding 3): a Start that will be queued answers them before it queues.
        deps.control.checkTicketRun({ ...runBase(ticket, prompts, limits, budget), ...input });
        return undefined;
      }
      checkUnchanged(ticket);
      // The checks above awaited: the capacity is checked again in the run's own commit.
      run = deps.control.createTicketRun({
        ...runBase(ticket, prompts, limits, budget, guard),
        ...input,
      });
    }
    notice('tickets-changed', { projectId: ticket.projectId, ticketId, runId: run.id });
    logger.log('info', 'ticket started', {
      ticketId,
      runId: run.id,
      approvalMode: legacy ? null : (run.approvalMode ?? null),
      reviewer: legacy ? null : reviewLoop.reviewer,
      // Where each came from (run, ticket or project, RL-H): enum words only, no free text.
      approvalModeFrom: legacy ? null : effective.source.approvalMode,
      reviewerFrom: legacy ? null : effective.source.reviewer,
      maxReworkRoundsFrom: legacy ? null : effective.source.maxReworkRounds,
      // ADR-0039: the ids of the blocks this ticket's type skips (ids, never labels).
      skippedBlocks: skippedBlocks.join(' '),
      workflow: workflow.stored,
      // ADR-0046: which playbook and who picked it (an id and an enum word, never the name).
      playbookId: playbook.id,
      playbookSource: playbook.source,
    });
    return run;
  }

  /** A ticket as the start queue sees it. */
  function queueTicketOf(ticket: Ticket) {
    return {
      id: ticket.id,
      projectId: ticket.projectId,
      key: ticket.key,
      title: ticket.title,
      status: ticket.status,
    };
  }

  // ------------------------------------------------------------------ run start (ADR-0023)

  /**
   * Validates the stored workflow as the editor and the PUT do, then compiles the graph the
   * ticket's type runs with the run's context; any error refuses the start with 409
   * `workflow_invalid` before the run is created. The stored workflow is the one validated: the
   * run graph has no `ticketTypes` left (ADR-0039), so the per-type rule sees nothing there.
   */
  function runnableProgram(
    stored: WorkflowGraphV3,
    graph: WorkflowGraphV3,
    context: CompileContext,
    setup: ProjectAgentSetup,
  ): WorkflowProgram {
    const issues = validateWorkflowGraphV3(stored, {
      maxConcurrentHelpers: setup.maxConcurrentHelpers,
      projectMode: context.projectMode,
      // ADR-0031: a Codex node in Full auto is refused here too (CX-4), before the run exists.
      ...(context.projectProvider !== undefined && { projectProvider: context.projectProvider }),
    });
    const errors = issues.filter((i) => i.severity === 'error');
    if (errors.length > 0) throw workflowCannotRun(errors.length, errors[0]?.message ?? '');
    try {
      return compileWorkflow(graph, context);
    } catch (error) {
      if (error instanceof WorkflowGraphInvalidError) {
        throw workflowCannotRun(error.issues.length, error.issues[0]?.message ?? '');
      }
      throw error;
    }
  }

  /** What every ticket run gets, whichever workflow it follows. */
  function runBase(
    ticket: Ticket,
    prompts: { leadPrompt: string; plannerPrompt?: string; researcherPrompt?: string },
    limits: RunLimits,
    budget: RunBudget,
    guard?: AdmissionGuard,
  ) {
    return {
      projectId: ticket.projectId,
      ticketId: ticket.id,
      title: `${ticket.key} ${ticket.title}`,
      leadPrompt: prompts.leadPrompt,
      ...(prompts.plannerPrompt !== undefined && { plannerPrompt: prompts.plannerPrompt }),
      ...(prompts.researcherPrompt !== undefined && {
        researcherPrompt: prompts.researcherPrompt,
      }),
      limits,
      budget,
      /**
       * In the run's own commit, after its row and before any effect: the admission's guard
       * (ADR-0048 §1; it checks the slot again, the new run left out) and the ticket's link. Two
       * admissions that both passed their early checks are serialised here, so they cannot pass
       * the ceiling, and a refusal or a failing record rolls the run back with nothing left.
       */
      inTransaction: (runId: string) => {
        guard?.before(runId);
        ws.tickets.setStatus(ticket.id, 'ACTIVE', { from: [ticket.status], currentRunId: runId });
        guard?.after(runId);
      },
    };
  }

  /**
   * ADR-0025: a ticket whose branch has a target or a source (§10; its own or the strategy's) or
   * its own name is checked before the run starts, so a missing target or source is refused now
   * (`target_branch_missing`, `source_branch_missing`), not at plan approval. A ticket with none
   * keeps the behaviour before ADR-0025 (checked at plan approval).
   */
  async function checkBranchPlan(ticket: Ticket, setup: ProjectAgentSetup): Promise<void> {
    const plan = ticketBranchPlan(setup.branching, ticket);
    if (deps.ticketBranches === undefined) return;
    if (plan.target === null && plan.source === null && ticket.branch?.name === undefined) return;
    try {
      await deps.ticketBranches.checkTicketBranchPlan(project(ticket.projectId).rootPath, plan);
    } catch (error) {
      if (error instanceof WorkspaceError) throw workspaceError(error);
      throw error;
    }
  }

  /** The ticket's current run, for its ticket branch (ADR-0021 §4, ADR-0025). */
  function currentRunOf(ticket: Ticket): string {
    if (!deps.control.enabled) throw managedDisabled();
    if (ticket.currentRunId === null) {
      throw new HttpError(409, 'no_ticket_branch', 'The ticket has no run with a ticket branch');
    }
    return ticket.currentRunId;
  }

  /** Re-read: the ticket may have moved while the setup was read. */
  function checkUnchanged(ticket: Ticket): void {
    const fresh = ticketOrThrow(ticket.id);
    if (fresh.status !== ticket.status || fresh.currentRunId !== ticket.currentRunId) {
      throw new HttpError(409, 'conflict', 'The ticket changed meanwhile; reload and try again');
    }
  }

  // ------------------------------------------------------------------ control hooks

  /** The run's stage states and reviewer posts, compared to see a stage change (ADR-0019). */
  function stageSignature(state: RunState): string {
    const stages = deriveRunWorkflow(state)
      .stages.map((st) => `${st.stage}:${st.state}:${st.agentRunIds.join('+')}`)
      .join();
    const posts = state.agents.map((a) => a.reviewPosts ?? 0).join();
    return `${stages}|${posts}`;
  }

  /** An agent's change began waiting for review in this transition. */
  function newlyPending(prev: RunState, next: RunState): boolean {
    const before = new Set(prev.agents.filter((a) => a.review === 'pending').map((a) => a.id));
    return next.agents.some((a) => a.review === 'pending' && !before.has(a.id));
  }

  const hooks: ControlWorkspaceHooks = {
    inCommit(prev, next) {
      // README §6.2: a COMPLETED run makes its ticket DONE (same transaction as the run).
      const ticketId = next.run.ticketId;
      if (ticketId === null || prev === null) return;
      if (prev.run.status === next.run.status || next.run.status !== 'COMPLETED') return;
      const ticket = ws.tickets.getById(ticketId);
      if (ticket?.status === 'ACTIVE' && ticket.currentRunId === next.run.id) {
        ws.tickets.setStatus(ticketId, 'DONE', { from: ['ACTIVE'] });
      }
    },

    afterCommit(prev, next) {
      const ticketId = next.run.ticketId;
      const runId = next.run.id;
      const status = next.run.status;
      const changed = prev === null || prev.run.status !== status;
      if (changed && status === 'REVIEW' && ticketId !== null) {
        // ADR-0021: a loop run's owner merges the ticket branch, so its tip is what gets checked
        // (a temporary detached checkout); a legacy run checks each helper's worktree.
        const tip =
          next.integration === undefined ? undefined : loop.ticketBranches.getByRun(runId);
        if (next.integration === undefined) deps.checks.runOnReview(runId);
        else if (tip !== undefined && tip.state === 'open') {
          // The ticket branch's checks (ADR-0027 §5: required and the branch block's selection);
          // those that already passed on this tip (the branch block ran there) are not rerun.
          deps.checks.startOnCommit(
            runId,
            null,
            tip.headCommit,
            () => {
              notice('tickets-changed', { projectId: next.run.projectId, ticketId, runId });
            },
            undefined,
            { skipPassed: true },
          );
        }
      }
      if (changed && (status === 'CANCELLING' || status === 'CANCELLED' || status === 'FAILED')) {
        deps.checks.abortRun(runId);
      }
      if (ticketId === null) return;
      const plansChanged =
        prev === null ||
        (prev.plans ?? []).map((p) => `${p.id}:${p.status}`).join() !==
          (next.plans ?? []).map((p) => `${p.id}:${p.status}`).join();
      const pending = (s: RunState) => s.approvals.filter((a) => a.status === 'pending').length;
      // ADR-0019: a stage's live state (the ticket page's graph) or a reviewer's post changed.
      const stagesChanged = prev === null || stageSignature(prev) !== stageSignature(next);
      if (
        changed ||
        plansChanged ||
        stagesChanged ||
        (prev !== null && pending(prev) !== pending(next))
      ) {
        notice('tickets-changed', { projectId: next.run.projectId, ticketId, runId });
      }
      // The tester's change waits for review while the run is already REVIEW: check it too.
      if (!changed && status === 'REVIEW' && prev !== null && newlyPending(prev, next)) {
        deps.checks.runOnReview(runId);
      }
    },

    agentSetup: (projectId) => deps.harness.agentSetup(projectId),
    allowlist: (projectId, policy) => deps.harness.allowlist(projectId, policy),
    reviewGate: (runId, agentRunId) => deps.checks.gate(runId, agentRunId),
    commitChecks: {
      gate: (runId, agentRunId, commit, spec) =>
        deps.checks.gateForCommit(runId, agentRunId, commit, spec),
      start: (runId, agentRunId, commit, onFinished, spec, options) =>
        deps.checks.startOnCommit(runId, agentRunId, commit, onFinished, spec, options),
    },
    setupWorktree: (input) => deps.checks.setupWorktree(input),
    // ADR-0030: the trusted harness file (the project's own checkout) for the policy gate.
    readManifest: async (projectId) => {
      const p = deps.repos.projects.getById(projectId);
      return p === undefined ? null : ((await deps.harness.read(p))?.manifest ?? null);
    },

    mergedAnyway({ runId, role, reason, failedChecks }) {
      // The owner's reason is their own text (ADR-0016): kept on the ticket, for the record.
      const ticketId = deps.control.peek(runId)?.run.ticketId ?? null;
      if (ticketId === null) return;
      const body =
        `Merged ${role}'s changes although required checks did not pass ` +
        `(${failedChecks.join(', ')}). Reason: ${reason}`;
      // ADR-0026: a decision note (Conversation), not a comment for the Comments tab.
      ws.comments.insert({
        ticketId,
        runId,
        author: 'owner',
        body: body.slice(0, 8000),
        kind: 'note',
      });
      const t = ws.tickets.getById(ticketId);
      if (t !== undefined) notice('tickets-changed', { projectId: t.projectId, ticketId, runId });
    },
  };

  // ------------------------------------------------------------------ service

  const service: BoardService = {
    async createRepoProject(body) {
      const input = CreateRepoProjectRequestSchema.parse(body);
      const rootPath = await createRepository(
        {
          parentDir: input.parentDir,
          name: input.name,
          ...(input.readme !== undefined && { readme: input.readme }),
        },
        deps.git,
      );
      logger.log('info', 'repository created', {});
      const created = await deps.projects.register({ name: input.name, rootPath });
      // A new repository has no harness yet: checks are not pre-approved until one exists.
      ensureSetup(ws, { id: created.id, name: created.name }, { harnessExists: false });
      return created;
    },

    getSetup: setupFor,

    putSetup(projectId, body) {
      project(projectId);
      const input = UpdateProjectSetupRequestSchema.parse(body);
      // ADR-0021: a request without `approvals` keeps the stored ones (an older client, or the
      // settings form that does not edit them); a setup that never had any keeps none.
      const stored = ws.projectSetup.get(projectId);
      const approvals = input.approvals ?? stored?.approvals;
      // RL-V: `allowlist` is optional. Runs started before ADR-0021 still read it live, so a
      // request that sets only `approvals` keeps it in step with the mode (what the web sent
      // before); a request with neither keeps the stored one.
      const allowlist =
        input.allowlist ??
        (input.approvals !== undefined
          ? legacyAllowlistOf(input.approvals)
          : (stored?.allowlist ?? { editInOwnWorktree: false, runHarnessChecks: false }));
      // ADR-0025: an absent strategy keeps the stored one; `null` removes it.
      const {
        branching: branchingInput,
        setupNetwork: networkInput,
        automation: automationInput,
        provider: providerInput,
        leadAutonomy: autonomyInput,
        concurrentTickets: capInput,
        ...rest
      } = input;
      const branching =
        branchingInput === undefined ? stored?.branching : (branchingInput ?? undefined);
      // ADR-0027 §2: an absent switch keeps the stored one (off when never set).
      const setupNetwork = networkInput ?? stored?.setupNetwork;
      // ADR-0030: an absent policy keeps the stored one; `null` resets it to the defaults.
      const automation =
        automationInput === undefined ? stored?.automation : (automationInput ?? undefined);
      // ADR-0031: an absent default provider keeps the stored one; `null` removes it (Claude Code).
      const provider =
        providerInput === undefined ? stored?.provider : (providerInput ?? undefined);
      // ADR-0046 §3: an absent mode keeps the stored one; `null` sets it back to strict. Only this
      // owner route writes it: a creation path, the assistant and the lead never do.
      const leadAutonomy =
        autonomyInput === undefined ? stored?.leadAutonomy : (autonomyInput ?? undefined);
      // ADR-0048 §2: the owner's cap on tickets at once. Absent keeps the stored one; `null` and
      // `auto` mean auto (stored as nothing). Only this owner route writes it; no lead tool does.
      const capValue = capInput === undefined ? stored?.concurrentTickets : (capInput ?? undefined);
      const concurrentTickets = capValue === 'auto' ? undefined : capValue;
      try {
        const saved = ws.projectSetup.upsert({
          projectId,
          planFirst: true,
          ...rest,
          allowlist,
          ...(approvals !== undefined && { approvals }),
          ...(branching !== undefined && { branching }),
          ...(setupNetwork !== undefined && { setupNetwork }),
          ...(automation !== undefined && { automation }),
          ...(provider !== undefined && { provider }),
          ...(leadAutonomy !== undefined && { leadAutonomy }),
          ...(concurrentTickets !== undefined && { concurrentTickets }),
        });
        notice('projects-changed', { projectId });
        return saved;
      } catch (error) {
        throw dbConflict(error, 'Another project already uses this project key') ?? error;
      }
    },

    mainSetupHistory: (projectId, limit = 50) => deps.checks.mainSetupHistory(projectId, limit),

    mainCheckHistory(projectId, limit = 50) {
      project(projectId); // 404 for an unknown project
      return ws.checkRuns.listForProjectMain(projectId, { limit });
    },

    async harnessStatus(projectId) {
      return deps.harness.status(project(projectId), { fresh: true });
    },

    async setDependencyCache(projectId, body) {
      const found = project(projectId);
      const input = DependencyCacheRequestSchema.parse(body);
      const current = ws.projectExecution.get(projectId).settings;
      if (current.backend !== 'docker') {
        throw new HttpError(
          409,
          'not_docker',
          'The dependency cache is only for projects that run their setup steps in Docker',
        );
      }
      ws.projectExecution.upsert(projectId, { ...current, cacheDeps: input.enabled });
      return deps.harness.status(found, { fresh: true });
    },

    runMainChecks: (projectId) => deps.checks.runOnMain(projectId),

    async createHarnessTicket(projectId) {
      await setupFor(projectId);
      const t = HARNESS_TICKET_TEMPLATE;
      const ticket = ws.tickets.insert({
        projectId,
        title: t.title,
        description: t.description,
        type: t.type,
        priority: t.priority,
        labels: [...t.labels],
      });
      notice('tickets-changed', { projectId, ticketId: ticket.id });
      return toTicketDto(ticket);
    },

    async contextCandidates(projectId) {
      const p = project(projectId);
      try {
        return await listContextCandidates(p.rootPath, { git: deps.git });
      } catch (error) {
        if (error instanceof HarnessError) throw harnessError(error);
        throw error;
      }
    },

    async board(projectId) {
      const dto = deps.projects.get(projectId);
      const setup = await setupFor(projectId);
      const harness = await deps.harness.status(project(projectId));
      const cards = ticketsOf(projectId).map(toCard);
      const columns = TICKET_STAGES.map((stage) => ({
        stage,
        tickets: cards.filter((c) => c.stage === stage),
      }));
      const runningRuns = cards.filter((c) => {
        const run = runView(c.currentRunId);
        return c.status === 'ACTIVE' && run !== null && RUNNING_RUN.has(run.status);
      }).length;
      return {
        project: dto,
        projectKey: setup.projectKey,
        harness,
        stats: {
          tokensLast7Days: tokensLast7Days(projectId),
          runningRuns,
          needsYou: cards.reduce((n, c) => n + c.needsYou, 0),
        },
        columns,
      };
    },

    listTickets(projectId) {
      project(projectId);
      return ticketsOf(projectId).map(toCard);
    },

    async createTicket(projectId, body, author = 'owner') {
      project(projectId);
      const input = CreateTicketRequestSchema.parse(body);
      await setupFor(projectId);
      // RL-H, ADR-0025: the ticket, its own run options and branch settings are stored together.
      // ADR-0046 §6.4: no type means the owner left it to the lead: `feature` is stored, with the
      // source `default`, so only then may the lead propose another. A given type is the owner's;
      // one the chat gives is the lead's proposal (ADR-0047 §4), not the owner's.
      const { type, ...rest } = input;
      const ticket = withTransaction(deps.db, () => {
        const made = loop.ticketBranchPrefs.insert({
          projectId,
          ...rest,
          ...(type !== undefined && { type }),
          typeSource: typeSourceFor(type, author),
        });
        if (author === 'lead') {
          ws.comments.insert({
            ticketId: made.id,
            author: 'lead',
            body: LEAD_CREATED_NOTE,
            kind: 'note',
          });
        }
        return made;
      });
      notice('tickets-changed', { projectId, ticketId: ticket.id });
      return toTicketDto(ticket);
    },

    leadCreatedSince(projectId, sinceIso) {
      project(projectId);
      return ticketsOf(projectId)
        .filter(
          (t) =>
            t.createdAt >= sinceIso && ws.comments.listForTicket(t.id).some(isLeadCreatedMarker),
        )
        .map((t) => ({ id: t.id, key: t.key, title: t.title, status: t.status }));
    },

    isLeadCreated(ticketId) {
      ticketOrThrow(ticketId);
      return ws.comments.listForTicket(ticketId).some(isLeadCreatedMarker);
    },

    ticketCardOf(projectId, ref) {
      project(projectId);
      const found = ticketsOf(projectId).find((t) =>
        'key' in ref ? t.key === ref.key : t.id === ref.id,
      );
      return found === undefined ? undefined : toCard(found);
    },

    leadChangeTicket(ticketId, change) {
      const ticket = ticketOrThrow(ticketId);
      if (
        'edit' in change &&
        (change.edit.title !== undefined || change.edit.description !== undefined) &&
        !ws.comments.listForTicket(ticketId).some(isLeadCreatedMarker)
      ) {
        throw new HttpError(
          409,
          'owner_ticket',
          `${ticket.key} was not made by the chat, so the chat cannot rewrite its title or description. Add a comment instead.`,
        );
      }
      withTransaction(deps.db, () => {
        let line: string;
        if ('edit' in change) {
          const { title, description, labels } = change.edit;
          service.updateTicket(ticketId, {
            ...(title !== undefined && { title }),
            ...(description !== undefined && { description }),
            ...(labels !== undefined && { labels }),
          });
          const fields = [
            title !== undefined && 'title',
            description !== undefined && 'description',
            labels !== undefined && 'labels',
          ].filter((f): f is string => f !== false);
          line = `Changed by the lead: ${fields.join(', ')}.`;
        } else {
          service.moveTicket(ticketId, { status: change.move });
          line = `Changed by the lead: moved to ${change.move === 'READY' ? 'Ready' : 'Backlog'}.`;
        }
        ws.comments.insert({ ticketId, author: 'lead', body: line, kind: 'system' });
      });
      notice('tickets-changed', { projectId: ticket.projectId, ticketId });
    },

    async checkStartable(ticketId) {
      const ticket = ticketOrThrow(ticketId);
      if (!deps.control.enabled) throw managedDisabled();
      if (ticket.status === 'BACKLOG') {
        throw new HttpError(409, 'ticket_not_ready', 'Move the ticket to Ready before starting it');
      }
      if (ticket.status === 'ACTIVE' && isRunOpen(ticket)) {
        throw new HttpError(409, 'run_in_progress', 'The ticket already has a run in progress');
      }
      // Every check of the board's own Start that makes no run: the workflow, the branch plan.
      await startNow(ticket, {}, undefined, 'check');
    },

    ticket: detail,

    updateTicket(ticketId, body) {
      const current = ticketOrThrow(ticketId);
      const input = UpdateTicketRequestSchema.parse(body);
      withTransaction(deps.db, () => {
        ws.tickets.update(ticketId, {
          ...(input.title !== undefined && { title: input.title }),
          ...(input.description !== undefined && { description: input.description }),
          // The owner's own change of the type: its source is `owner` from now on (§6.4). An
          // unchanged type is not a change (Keep is `confirmTicketType`), except on a type left
          // open: there the owner sets the type, even to the one that is stored. A run that has started
          // keeps its playbook; the new type applies to the next run.
          ...(input.type !== undefined &&
            (input.type !== current.type || current.typeSource === 'default') && {
              type: input.type,
            }),
          ...(input.priority !== undefined && { priority: input.priority }),
          ...(input.labels !== undefined && { labels: input.labels }),
        });
        // RL-H: only future runs see the change; a started run keeps its snapshot.
        if (input.runOptions !== undefined) {
          loop.ticketRunOptions.set(
            ticketId,
            patchRunOptions(current.runOptions, input.runOptions),
          );
        }
        // ADR-0025: only branches made later see the change; an existing ticket branch keeps its
        // name, target and source.
        if (input.branch !== undefined) {
          loop.ticketBranchPrefs.set(ticketId, patchBranchPrefs(current.branch, input.branch));
        }
      });
      notice('tickets-changed', { projectId: current.projectId, ticketId });
      return detail(ticketId);
    },

    confirmTicketType(ticketId) {
      const current = ticketOrThrow(ticketId);
      if (current.typeSource !== 'lead') {
        throw new HttpError(
          409,
          'no_type_proposal',
          'The lead has not proposed a type for this ticket, so there is nothing to keep.',
        );
      }
      const kept = ws.tickets.setType(
        ticketId,
        { type: current.type, typeSource: 'owner' },
        'lead',
      );
      if (kept === undefined) {
        throw new HttpError(
          409,
          'no_type_proposal',
          'The type of this ticket changed; look at the ticket again.',
        );
      }
      notice('tickets-changed', { projectId: current.projectId, ticketId });
      return detail(ticketId);
    },

    moveTicket(ticketId, body) {
      const ticket = ticketOrThrow(ticketId);
      const { status } = MoveTicketRequestSchema.parse(body);
      if (ticket.status === status) return toTicketDto(ticket);
      if (ticket.status === 'DONE') {
        throw new HttpError(
          409,
          'ticket_done',
          'A done ticket stays done; re-run it to work on it again',
        );
      }
      if (status === 'CANCELLED') {
        if (isRunOpen(ticket) && ticket.currentRunId !== null) {
          if (!deps.control.enabled) throw managedDisabled();
          // Cancelling a ticket stops its run (Stop all), deepest agents first.
          deps.control.stopRun(ticket.currentRunId);
        }
      } else if (isRunOpen(ticket)) {
        throw new HttpError(
          409,
          'run_in_progress',
          'The ticket has a run in progress; stop it first',
        );
      }
      let moved: Ticket | undefined;
      try {
        moved = ws.tickets.setStatus(ticketId, status, { from: [ticket.status] });
      } catch (error) {
        throw dbConflict(error, 'The ticket changed meanwhile; reload and try again') ?? error;
      }
      if (moved === undefined) throw notFound(`Ticket ${ticketId} not found`);
      notice('tickets-changed', {
        projectId: ticket.projectId,
        ticketId,
        runId: ticket.currentRunId,
      });
      return toTicketDto(moved);
    },

    standingTicketOf(projectId) {
      return standingRun(projectId)?.ticketId ?? null;
    },

    async startTicket(ticketId, body) {
      // ADR-0021 §1, §3: per-run overrides; an empty or missing body uses the project's settings.
      const options = StartTicketRequestSchema.parse(body ?? {});
      const ticket = ticketOrThrow(ticketId);
      if (!deps.control.enabled) throw managedDisabled();
      if (ticket.status === 'BACKLOG') {
        throw new HttpError(409, 'ticket_not_ready', 'Move the ticket to Ready before starting it');
      }
      if (ticket.status === 'ACTIVE' && isRunOpen(ticket)) {
        throw new HttpError(409, 'run_in_progress', 'The ticket already has a run in progress');
      }
      // ADR-0048 §1: with the standing lead serving the project, a Start queues the ticket; the
      // lead (or the fallback) admits it within the capacity.
      const queue = deps.startQueue?.();
      if (queue !== undefined && deps.standingLead?.serves(ticket.projectId) === true) {
        if (options.playbookId !== undefined) {
          // A start request keeps the run options only (ProjectLeadStartRequestOptionsSchema).
          throw new HttpError(
            409,
            'playbook_not_queued',
            'With the project lead on, a ticket waits in the start queue, and the queue cannot keep a chosen playbook yet. Start it without choosing one, or switch the lead off to start it now.',
          );
        }
        // Every check of a Start first, so the owner hears why it cannot run before it waits.
        await startNow(ticket, options, undefined, 'check');
        return queue.enqueue(queueTicketOf(ticket), compactRunOptions(options), 'board');
      }
      await startNow(ticket, options, queue?.ownerGuard(queueTicketOf(ticket)));
      return detail(ticketId);
    },

    async admitRun(input, guard) {
      const ticket = ticketOrThrow(input.ticketId);
      if (!deps.control.enabled) throw managedDisabled();
      if (ticket.status === 'ACTIVE' && isRunOpen(ticket)) {
        throw new HttpError(409, 'run_in_progress', 'The ticket already has a run in progress');
      }
      const run = await startNow(ticket, input.options, guard);
      return { runId: run.id };
    },

    addComment(ticketId, body) {
      const ticket = ticketOrThrow(ticketId);
      const input = TicketCommentRequestSchema.parse(body);
      // ADR-0026 §4: files uploaded first are attached with the comment, all or none.
      const ids = input.attachmentIds ?? [];
      let added;
      try {
        added = withTransaction(deps.db, () => {
          const stored = ws.comments.insert({
            ticketId,
            author: 'owner',
            body: input.body,
            kind: input.kind ?? 'comment',
          });
          return {
            comment: stored,
            attachments:
              ids.length === 0 ? [] : ws.attachments.attachToComment(ticketId, stored.id, ids),
          };
        });
      } catch (error) {
        throw attachmentDbError(error) ?? error;
      }
      const { comment, attachments } = added;
      notice('tickets-changed', { projectId: ticket.projectId, ticketId });
      return toCommentDto(comment, attachments);
    },

    addLeadComment(ticketId, text) {
      const ticket = ticketOrThrow(ticketId);
      const input = TicketCommentRequestSchema.parse({ body: text });
      const comment = ws.comments.insert({
        ticketId,
        author: 'lead',
        body: input.body,
        kind: 'comment',
      });
      notice('tickets-changed', { projectId: ticket.projectId, ticketId });
      return toCommentDto(comment, []);
    },

    activity(ticketId) {
      const ticket = ticketOrThrow(ticketId);
      runStore ??= createRunStore({ db: deps.db, now: deps.now });
      const store = runStore;
      const runs = orch.runs
        .list({ ticketId, limit: MAX_PAGE_SIZE })
        .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0))
        .map((run) => {
          let state: RunState | undefined;
          try {
            state = deps.control.peek(run.id) ?? store.load(run.id);
          } catch (error) {
            // A run the engine cannot rebuild still shows, with role words for its agents.
            logger.log('warn', 'activity: run state unavailable', {
              runId: run.id,
              ...errorFields(error),
            });
          }
          return {
            run,
            state,
            reviews: loop.changeReviews.listForRun(run.id),
            branch: loop.ticketBranches.getByRun(run.id),
            workspaces: orch.workspaces.listForRun(run.id),
          };
        });
      return buildTicketActivity({
        ticketId,
        ticketKey: ticket.key,
        runs,
        plans: plansWithDeciders(ticketId),
        comments: ws.comments.listForTicket(ticketId),
      });
    },

    async uploadAttachment(ticketId, input) {
      const ticket = ticketOrThrow(ticketId);
      const mimeType = allowedMimeType(input.contentType);
      if (mimeType === null) {
        throw new HttpError(
          415,
          'attachment_type_not_allowed',
          'This file type cannot be attached (images, text, Markdown, CSV, JSON, PDF, zip or gzip)',
        );
      }
      const name = attachmentName(input.name);
      const bytes = input.bytes;
      if (bytes.byteLength === 0) throw new HttpError(400, 'empty_attachment', 'The file is empty');
      if (bytes.byteLength > MAX_ATTACHMENT_BYTES) {
        throw new HttpError(413, 'payload_too_large', 'Request body is too large');
      }
      if (!contentMatches(mimeType, bytes)) {
        throw new HttpError(
          415,
          'attachment_content_mismatch',
          `The file's content is not ${mimeType}`,
        );
      }
      if (ws.attachments.countForTicket(ticketId) >= MAX_ATTACHMENTS_PER_TICKET) {
        throw new HttpError(
          409,
          'attachment_conflict',
          `A ticket has at most ${MAX_ATTACHMENTS_PER_TICKET} attachments`,
        );
      }
      const commentId = input.commentId ?? null;
      if (commentId !== null && ws.comments.getById(commentId)?.ticketId !== ticketId) {
        throw new HttpError(404, 'comment_not_found', 'No such comment on this ticket');
      }
      const sha256 = sha256Of(bytes);
      const files = deps.control.attachmentFiles;
      await files.put(sha256, bytes);
      let stored: Attachment;
      try {
        stored = ws.attachments.insert({
          ticketId,
          commentId,
          name,
          mimeType,
          sizeBytes: bytes.byteLength,
          sha256,
        });
      } catch (error) {
        if (ws.attachments.countBySha256(sha256) === 0) await files.remove(sha256);
        throw attachmentDbError(error) ?? error;
      }
      // Sizes and types only: never the name or the content.
      logger.log('info', 'attachment stored', { ticketId, sizeBytes: stored.sizeBytes });
      notice('tickets-changed', { projectId: ticket.projectId, ticketId });
      return toAttachmentDto(stored);
    },

    listAttachments(ticketId) {
      ticketOrThrow(ticketId);
      return ws.attachments.listForTicket(ticketId).map(toAttachmentDto);
    },

    attachmentContent(id) {
      const attachment = ws.attachments.getById(id);
      if (attachment === undefined) {
        throw new HttpError(404, 'attachment_not_found', `Attachment ${id} not found`);
      }
      return { attachment, path: deps.control.attachmentFiles.pathOf(attachment.sha256) };
    },

    async deleteAttachment(id) {
      const removed = ws.attachments.delete(id);
      if (removed === undefined) {
        throw new HttpError(404, 'attachment_not_found', `Attachment ${id} not found`);
      }
      // Content-addressed: the file goes once no row points at it.
      if (ws.attachments.countBySha256(removed.sha256) === 0) {
        await deps.control.attachmentFiles.remove(removed.sha256);
      }
      const ticket = ws.tickets.getById(removed.ticketId);
      if (ticket !== undefined) {
        notice('tickets-changed', { projectId: ticket.projectId, ticketId: ticket.id });
      }
    },

    async decidePlan(ticketId, planId, body) {
      const ticket = ticketOrThrow(ticketId);
      const input = PlanDecisionRequestSchema.parse(body);
      const plan = ws.plans.getById(planId);
      if (plan === undefined || plan.ticketId !== ticketId) {
        throw new HttpError(404, 'plan_not_found', `Plan ${planId} not found on this ticket`);
      }
      if (input.planOptionId !== undefined) {
        throw new HttpError(
          400,
          'invalid_input',
          'A plan option is decided on the ticket’s plan options, not on a plan',
        );
      }
      if (!deps.control.enabled) throw managedDisabled();
      const decided = await deps.control.decidePlan(
        plan.runId,
        planId,
        input.decision,
        input.comment,
      );
      // No slot: kept ahead of new starts; its comment is stored when it is carried out.
      if (isResumeQueued(decided)) return decided;
      // The engine only sends the comment to the lead; it is kept on the ticket (ADR-0016).
      if (input.comment !== undefined) {
        ws.comments.insert({
          ticketId,
          planId,
          author: 'owner',
          body: input.comment,
          kind: 'comment',
        });
      }
      notice('tickets-changed', { projectId: ticket.projectId, ticketId, runId: plan.runId });
      return detail(ticketId);
    },

    async decidePlanOption(ticketId, body) {
      const ticket = ticketOrThrow(ticketId);
      const input = PlanDecisionRequestSchema.parse(body);
      const runId = ticket.currentRunId;
      if (runId === null || ws.planOptions.listForRun(runId).length === 0) {
        throw new HttpError(409, 'plan_not_pending', 'No plan options are waiting on this ticket');
      }
      if (!deps.control.enabled) throw managedDisabled();
      const decided = await deps.control.decidePlanOption(runId, input.decision, {
        ...(input.planOptionId !== undefined && { planOptionId: input.planOptionId }),
        ...(input.comment !== undefined && { comment: input.comment }),
      });
      if (isResumeQueued(decided)) return decided;
      // As for a single plan, the engine only sends the comment; it is kept on the ticket.
      if (input.comment !== undefined) {
        ws.comments.insert({
          ticketId,
          runId,
          planId: null,
          author: 'owner',
          body: input.comment,
          kind: 'comment',
        });
      }
      notice('tickets-changed', { projectId: ticket.projectId, ticketId, runId });
      return detail(ticketId);
    },

    runChecks(runId) {
      if (orch.runs.getById(runId) === undefined) throw notFound(`Run ${runId} not found`);
      return loop.checkCommits.listForRun(runId);
    },

    runAgentChecks: (runId, agentRunId) => deps.checks.runForAgent(runId, agentRunId),

    async codeHostStatus(projectId) {
      const p = project(projectId);
      return requireCodeHost().status(p.rootPath);
    },

    async createCodeHostRepository(projectId, body) {
      const p = project(projectId);
      const host = requireCodeHost();
      const input = CreateRepositoryRequestSchema.parse(body);
      return codeHostCall(() => host.createRepository(p.rootPath, input));
    },

    async connectCodeHostRepository(projectId, body) {
      const p = project(projectId);
      const host = requireCodeHost();
      const { repository } = ConnectRepositoryRequestSchema.parse(body);
      return codeHostCall(() => host.connectRepository(p.rootPath, repository));
    },

    async projectBranches(projectId) {
      const p = project(projectId);
      const host = requireCodeHost();
      return codeHostCall(() => host.branches(p.rootPath));
    },

    async createProjectBranch(projectId, body) {
      const p = project(projectId);
      const host = requireCodeHost();
      const input = CreateBranchRequestSchema.parse(body);
      return codeHostCall(() => host.createBranch(p.rootPath, input));
    },

    async openPullRequest(ticketId, body) {
      const ticket = ticketOrThrow(ticketId);
      const runId = currentRunOf(ticket);
      const dto = await deps.control.openPullRequest(runId, body, ticket);
      notice('tickets-changed', { projectId: ticket.projectId, ticketId, runId });
      return present(ticket, dto);
    },

    async refreshPullRequest(ticketId) {
      const ticket = ticketOrThrow(ticketId);
      const runId = currentRunOf(ticket);
      const dto = await deps.control.refreshPullRequest(runId);
      notice('tickets-changed', { projectId: ticket.projectId, ticketId, runId });
      return present(ticket, dto);
    },

    async mergePullRequest(ticketId, body) {
      const ticket = ticketOrThrow(ticketId);
      const runId = currentRunOf(ticket);
      const host = requireCodeHost();
      try {
        return await branchActions.merge(host, await branchContext(ticket, runId), body);
      } finally {
        // Also after a refusal: GitHub may have merged it, and Refresh shows what happened.
        notice('tickets-changed', { projectId: ticket.projectId, ticketId, runId });
      }
    },

    async deleteTicketBranch(ticketId, body) {
      const ticket = ticketOrThrow(ticketId);
      const runId = currentRunOf(ticket);
      const host = requireCodeHost();
      try {
        return await branchActions.remove(host, await branchContext(ticket, runId), body);
      } finally {
        notice('tickets-changed', { projectId: ticket.projectId, ticketId, runId });
      }
    },

    ticketTotals(ticketId) {
      const ticket = ticketOrThrow(ticketId);
      const usage = ticketTokens(ticket.projectId, ticket.id);
      if (usage === undefined) throw notFound(`Project ${ticket.projectId} not found`);
      return buildTicketTotals({
        ticket,
        runs: orch.runs.list({ ticketId, limit: MAX_PAGE_SIZE }),
        usage,
        now: deps.now(),
      });
    },

    controlHooks: () => hooks,
  };
  return service;
}
