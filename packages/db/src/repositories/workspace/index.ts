import type { AcpDatabase } from '../../database.js';
import { createContext, type RepositoryOptions } from '../../internal/context.js';
import { createAttachmentsRepository, type AttachmentsRepository } from './attachments.js';
import { createCheckRunsRepository, type CheckRunsRepository } from './check-runs.js';
import { createTicketCommentsRepository, type TicketCommentsRepository } from './comments.js';
import { createTicketPlansRepository, type TicketPlansRepository } from './plans.js';
import {
  createTicketPlanOptionsRepository,
  type TicketPlanOptionsRepository,
} from './plan-options.js';
import {
  createProjectExecutionRepository,
  type ProjectExecutionRepository,
} from './project-execution.js';
import { createProjectPolicyRepository, type ProjectPolicyRepository } from './project-policy.js';
import {
  createProjectPolicyApplyRepository,
  type ProjectPolicyApplyRepository,
} from './project-policy-apply.js';
import { createProjectVmRepository, type ProjectVmRepository } from './project-vm.js';
import { createProjectSetupRepository, type ProjectSetupRepository } from './project-setup.js';
import { createProjectIntakeRepository, type ProjectIntakeRepository } from './project-intake.js';
import { createTicketSourcesRepository, type TicketSourcesRepository } from './ticket-sources.js';
import { createTicketsRepository, type TicketsRepository } from './tickets.js';

/** Phase 4 Agent Workspace persistence (migration 0003). */
export interface WorkspaceRepositories {
  projectSetup: ProjectSetupRepository;
  /** ADR-0041 (migration 0017): where setup steps and checks run; the owner's setting only. */
  projectExecution: ProjectExecutionRepository;
  /** ADR-0043 (migration 0018): a project's Docker Sandboxes VM, as the owner asked for it. */
  projectVm: ProjectVmRepository;
  /** ADR-0043 §7 (migration 0019): a project's saved policy; not applied to any VM. */
  projectPolicy: ProjectPolicyRepository;
  /** ADR-0043 §6 (migration 0021): what applying the policy to the VM left, and the rules ACP added. */
  projectPolicyApply: ProjectPolicyApplyRepository;
  tickets: TicketsRepository;
  plans: TicketPlansRepository;
  /** ADR-0037 §4 (migration 0016): several planners' plan options. */
  planOptions: TicketPlanOptionsRepository;
  comments: TicketCommentsRepository;
  checkRuns: CheckRunsRepository;
  /** ADR-0026 (migration 0009): the owner's attachments. */
  attachments: AttachmentsRepository;
  /** ADR-0048 §5 (migration 0030): the GitHub issue a ticket came from or was linked to. */
  ticketSources: TicketSourcesRepository;
  /** ADR-0048 §6 (migration 0030): a project's intake settings (read by the intake timer, P10). */
  projectIntake: ProjectIntakeRepository;
}

/**
 * Builds the workspace repositories over one connection. Calls that must be atomic (the ticket
 * number, a new plan version superseding the proposed one) open their own transaction; wrap
 * multi-step writes (for example a ticket status change plus its new run) in `withTransaction`.
 */
export function createWorkspaceRepositories(
  db: AcpDatabase,
  options: RepositoryOptions = {},
): WorkspaceRepositories {
  const ctx = createContext(db, options);
  return {
    projectSetup: createProjectSetupRepository(ctx),
    projectExecution: createProjectExecutionRepository(ctx),
    projectVm: createProjectVmRepository(ctx),
    projectPolicy: createProjectPolicyRepository(ctx),
    projectPolicyApply: createProjectPolicyApplyRepository(ctx),
    tickets: createTicketsRepository(ctx),
    plans: createTicketPlansRepository(ctx),
    planOptions: createTicketPlanOptionsRepository(ctx),
    comments: createTicketCommentsRepository(ctx),
    checkRuns: createCheckRunsRepository(ctx),
    attachments: createAttachmentsRepository(ctx),
    ticketSources: createTicketSourcesRepository(ctx),
    projectIntake: createProjectIntakeRepository(ctx),
  };
}

export type { ProjectSetupInput, ProjectSetupRepository } from './project-setup.js';
export type { ProjectIntakeRepository, StoredIntake } from './project-intake.js';
export type {
  TicketSourceInsert,
  TicketSourceRecord,
  TicketSourcesRepository,
} from './ticket-sources.js';
export type { ProjectExecutionRepository, StoredExecutionSettings } from './project-execution.js';
export { policySha256 } from './project-policy.js';
export { MAX_POLICY_APPLY_ERROR_LENGTH } from './project-policy-apply.js';
export type {
  PendingRuleRecord,
  PolicyApplyRecord,
  PolicyRuleRecord,
  ProjectPolicyApplyRepository,
} from './project-policy-apply.js';
export type { ProjectPolicyRepository, StoredProjectPolicy } from './project-policy.js';
export { MAX_PROJECT_VM_ERROR_LENGTH } from './project-vm.js';
export type { ProjectVmInsertInput, ProjectVmRecord, ProjectVmRepository } from './project-vm.js';
export type {
  TicketInsertInput,
  TicketListOptions,
  TicketStatusUpdate,
  TicketsRepository,
  TicketUpdate,
} from './tickets.js';
export type { TicketPlanDecision, TicketPlanInsertInput, TicketPlansRepository } from './plans.js';
export type {
  TicketPlanOptionDecision,
  TicketPlanOptionInsertInput,
  TicketPlanOptionsRepository,
} from './plan-options.js';
export type {
  AgentNoteInput,
  StoredTicketComment,
  TicketCommentAuthor,
  TicketCommentInsertInput,
  TicketCommentsRepository,
} from './comments.js';
export type { AttachmentInsertInput, AttachmentsRepository } from './attachments.js';
export type {
  CheckRunInsertInput,
  CheckRunListOptions,
  CheckRunsRepository,
} from './check-runs.js';
