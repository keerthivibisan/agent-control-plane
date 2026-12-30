import type { AcpDatabase } from '../../database.js';
import { createContext, type RepositoryOptions } from '../../internal/context.js';
import { createProjectLeadEventsRepository, type ProjectLeadEventsRepository } from './events.js';
import { createProjectLeadsRepository, type ProjectLeadsRepository } from './leads.js';
import { createProjectLeadNotesRepository, type ProjectLeadNotesRepository } from './notes.js';
import {
  createProjectLeadQuestionsRepository,
  type ProjectLeadQuestionsRepository,
} from './questions.js';
import {
  createProjectLeadStartRequestsRepository,
  type ProjectLeadStartRequestsRepository,
} from './start-requests.js';
import {
  createProjectLeadResumesRepository,
  type ProjectLeadResumesRepository,
} from './resumes.js';
import { createProjectLeadTurnsRepository, type ProjectLeadTurnsRepository } from './turns.js';

/**
 * The standing project lead's stored state (migration 0023, ADR-0044 proposed). Every method keys
 * on the lead's id; `leads.ensure(projectId)` gives it. Nothing here schedules or launches a
 * session: these are the rows and the transactions a later scheduler will use.
 */
export interface ProjectLeadRepositories {
  leads: ProjectLeadsRepository;
  notes: ProjectLeadNotesRepository;
  events: ProjectLeadEventsRepository;
  turns: ProjectLeadTurnsRepository;
  questions: ProjectLeadQuestionsRepository;
  startRequests: ProjectLeadStartRequestsRepository;
  /** Owner actions waiting for a slot to resume their run (migration 0029). */
  resumes: ProjectLeadResumesRepository;
}

export function createProjectLeadRepositories(
  db: AcpDatabase,
  options: RepositoryOptions = {},
): ProjectLeadRepositories {
  const ctx = createContext(db, options);
  const notes = createProjectLeadNotesRepository(ctx);
  return {
    leads: createProjectLeadsRepository(ctx),
    notes,
    events: createProjectLeadEventsRepository(ctx),
    turns: createProjectLeadTurnsRepository(ctx, notes),
    questions: createProjectLeadQuestionsRepository(ctx),
    startRequests: createProjectLeadStartRequestsRepository(ctx),
    resumes: createProjectLeadResumesRepository(ctx),
  };
}

export type { ProjectLeadRecord, ProjectLeadsRepository } from './leads.js';
export type {
  ProjectLeadNoteInput,
  ProjectLeadNotesApplied,
  ProjectLeadNotesRepository,
  ProjectLeadNotesUsage,
} from './notes.js';
export type {
  ProjectLeadEventCounts,
  ProjectLeadEventInput,
  ProjectLeadEventRecord,
  ProjectLeadEventsRepository,
} from './events.js';
export type {
  ProjectLeadClaim,
  ProjectLeadClaimRefusal,
  ProjectLeadTurnRecord,
  ProjectLeadTurnsRepository,
  ProjectLeadYielded,
} from './turns.js';
export type { ProjectLeadQuestionInput, ProjectLeadQuestionsRepository } from './questions.js';
export type {
  ProjectLeadStartRequestRecord,
  ProjectLeadStartRequestsRepository,
} from './start-requests.js';

export type { ProjectLeadResumeRecord, ProjectLeadResumesRepository } from './resumes.js';

export { LEAD_OFF_REASON } from './turns.js';
