import { z } from 'zod';
import { IsoTimestampSchema } from '../domain/time.js';
import { UsageTotalsDtoSchema } from './dto.js';
import {
  ProjectLeadAnswerTextSchema,
  ProjectLeadNoteSchema,
  ProjectLeadNoteTextSchema,
  ProjectLeadQuestionSchema,
  ProjectLeadStateSchema,
  ProjectLeadTurnStateSchema,
} from '../workspace/project-lead.js';

/**
 * ADR-0044 (proposed): the HTTP contract of the standing project lead. `dispatch` says whether this
 * server starts lead sessions at all: `enabled` on a live server (a project's lead is still off
 * until its owner switches it on), `disabled` where nothing can start one (demo mode, and servers
 * composed with the flag off). With `disabled`, switching a lead on stores the setting and nothing
 * more.
 */

/** `PUT /api/projects/:id/lead/settings`. Owner only, with the CSRF header. */
export const PutProjectLeadSettingsRequestSchema = z.strictObject({ enabled: z.boolean() });
export type PutProjectLeadSettingsRequest = z.infer<typeof PutProjectLeadSettingsRequestSchema>;

/** `PUT /api/projects/:id/lead/notes/:noteId`: the owner edits a note's text. */
export const PutProjectLeadNoteRequestSchema = z.strictObject({ text: ProjectLeadNoteTextSchema });
export type PutProjectLeadNoteRequest = z.infer<typeof PutProjectLeadNoteRequestSchema>;

/**
 * `POST /api/projects/:id/lead/questions/:questionId/answer`: the owner answers an open question.
 * The answer is stored with the question, an `owner_reply` event is recorded and the lead wakes.
 */
export const PostProjectLeadAnswerRequestSchema = z.strictObject({
  answer: ProjectLeadAnswerTextSchema,
});
export type PostProjectLeadAnswerRequest = z.infer<typeof PostProjectLeadAnswerRequestSchema>;

/** The owner's Continue (`POST /api/projects/:id/lead/continue`) takes no body. */

/** The most turns one view lists (newest first). */
export const PROJECT_LEAD_VIEW_TURNS = 20;

/** One turn of the lead, with no content: ids, a state, times and the tokens its session used. */
export const ProjectLeadTurnDtoSchema = z.strictObject({
  id: z.string().min(1),
  state: ProjectLeadTurnStateSchema,
  /** 1, 2, 3 ... per lead. */
  generation: z.number().int().min(1),
  runId: z.string().min(1).nullable(),
  startedAt: IsoTimestampSchema,
  endedAt: IsoTimestampSchema.nullable(),
  /** The app's own short reason for an interrupted turn, never a provider's text. */
  interruptReason: z.string().max(200).nullable(),
  /**
   * Tokens the turn's own session used, as observed by the usage pipeline. `null` when no session
   * of this turn is known (it never started, or it was stored before the app noted sessions): the
   * usage is unavailable, never 0. A category inside is `null` when the provider did not report it.
   */
  usage: UsageTotalsDtoSchema.nullable(),
});
export type ProjectLeadTurnDto = z.infer<typeof ProjectLeadTurnDtoSchema>;

/** Counts the owner can read at a glance; no event content. */
export const ProjectLeadQueueDtoSchema = z.strictObject({
  queuedEvents: z.number().int().min(0),
  claimedEvents: z.number().int().min(0),
  blockedEvents: z.number().int().min(0),
  /** Tickets waiting in the start queue to be admitted (ADR-0048 §1). */
  queuedTickets: z.number().int().min(0),
  /**
   * A ticket the lead is working: the oldest open run made for the standing lead, or null. Since
   * ADR-0048 several may run at once; the start queue (`GET /api/projects/:id/lead/queue`) lists
   * them all.
   */
  admittedTicketId: z.string().min(1).nullable(),
});
export type ProjectLeadQueueDto = z.infer<typeof ProjectLeadQueueDtoSchema>;

/** `GET /api/projects/:id/lead`. */
export const ProjectLeadDtoSchema = z.strictObject({
  projectId: z.string().min(1),
  enabled: z.boolean(),
  dispatch: z.enum(['disabled', 'enabled']),
  state: ProjectLeadStateSchema,
  /**
   * After a restart no lead session survives. The lead then waits for the owner's Continue before
   * it works again (ADR-0044 §6); `true` shows the Continue button.
   */
  needsContinue: z.boolean(),
  /** Why the project's workflow is not supported, in plain sentences; empty when it is. */
  flowIssues: z.array(z.string().max(300)).max(20),
  /** Whether the project has a VM; the lead is for VM projects only. */
  hasVm: z.boolean(),
  notes: z.array(ProjectLeadNoteSchema),
  notesBytes: z.number().int().min(0),
  notesMaxBytes: z.number().int().positive(),
  openQuestions: z.array(ProjectLeadQuestionSchema),
  queue: ProjectLeadQueueDtoSchema,
  latestTurn: ProjectLeadTurnDtoSchema.nullable(),
  /** The newest turns, newest first, at most `PROJECT_LEAD_VIEW_TURNS`. */
  turns: z.array(ProjectLeadTurnDtoSchema).max(PROJECT_LEAD_VIEW_TURNS),
});
export type ProjectLeadDto = z.infer<typeof ProjectLeadDtoSchema>;
