import type { AcpDatabase } from '../../database.js';
import { createContext, type RepositoryOptions } from '../../internal/context.js';
import { createRunAuditRepository, type RunAuditRepository } from './run-audit.js';
import { createRunDecisionRepository, type RunDecisionRepository } from './run-decisions.js';
import { createPlaybookRepository, type PlaybookRepository } from './playbooks.js';
import { createProjectWorkflowRepository, type ProjectWorkflowRepository } from './workflow.js';

/** Project workspace redesign persistence (migration 0004). */
export interface RedesignRepositories {
  workflow: ProjectWorkflowRepository;
  /** Named workflows per project (ADR-0046, migration 0026). */
  playbooks: PlaybookRepository;
  runAudit: RunAuditRepository;
  /** The decisions of a run (ADR-0046 step D, migration 0027). */
  runDecisions: RunDecisionRepository;
}

export function createRedesignRepositories(
  db: AcpDatabase,
  options: RepositoryOptions = {},
): RedesignRepositories {
  const ctx = createContext(db, options);
  return {
    workflow: createProjectWorkflowRepository(ctx),
    playbooks: createPlaybookRepository(ctx),
    runAudit: createRunAuditRepository(ctx),
    runDecisions: createRunDecisionRepository(ctx),
  };
}

export { WorkflowStoredAsGraphError } from './workflow.js';
export type { RunDecisionRepository } from './run-decisions.js';
export { PlaybookConflictError } from './playbooks.js';
export type {
  PlaybookConflictReason,
  PlaybookCreateInput,
  PlaybookPatch,
  PlaybookRepository,
} from './playbooks.js';
export type {
  ProjectWorkflowInput,
  ProjectWorkflowRepository,
  StoredProjectWorkflow,
} from './workflow.js';
export { APPROVAL_DECIDERS, StoredRunLimitsSchema, StoredRunSnapshotParser } from './run-audit.js';
export type {
  ApprovalDecider,
  RunAuditRepository,
  StoredRunIntegration,
  StoredRunLimits,
  StoredRunSnapshot,
} from './run-audit.js';
