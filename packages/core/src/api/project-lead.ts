import { z } from 'zod';
import { IsoTimestampSchema } from '../domain/time.js';
import {
  ProjectLeadAnswerTextSchema,
  ProjectLeadNoteSchema,
  ProjectLeadNoteTextSchema,
  ProjectLeadQuestionSchema,
  ProjectLeadStateSchema,
  ProjectLeadTurnStateSchema,
} from '../workspace/project-lead.js';

/**
 * ADR-0044 (proposed): the HTTP contract of the standing project lead. In this first slice the app
 * stores and shows the lead's state; nothing launches a lead session, so turning the lead on has no
 * effect on a run yet. `dispatch` says so in every response, and is the one field that changes when
 * dispatch exists.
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

/** The turn the lead last had, with no content: ids, a state and times. */
export const ProjectLeadTurnDtoSchema = z.strictObject({
  id: z.string().min(1),
  state: ProjectLeadTurnStateSchema,
  runId: z.string().min(1).nullable(),
  startedAt: IsoTimestampSchema,
  endedAt: IsoTimestampSchema.nullable(),
  /** The app's own short reason for an interrupted turn, never a provider's text. */
  interruptReason: z.string().max(200).nullable(),
});
export type ProjectLeadTurnDto = z.infer<typeof ProjectLeadTurnDtoSchema>;

/** Counts the owner can read at a glance; no event content. */
export const ProjectLeadQueueDtoSchema = z.strictObject({
  queuedEvents: z.number().int().min(0),
  claimedEvents: z.number().int().min(0),
  blockedEvents: z.number().int().min(0),
  /** Tickets waiting to be admitted, in order. */
  queuedTickets: z.number().int().min(0),
  /** The one ticket the lead admitted and the owner has not finished or discarded, if any. */
  admittedTicketId: z.string().min(1).nullable(),
});
export type ProjectLeadQueueDto = z.infer<typeof ProjectLeadQueueDtoSchema>;

/** `GET /api/projects/:id/lead`. */
export const ProjectLeadDtoSchema = z.strictObject({
  projectId: z.string().min(1),
  enabled: z.boolean(),
  /** `disabled`: this version never starts a lead session. */
  dispatch: z.literal('disabled'),
  state: ProjectLeadStateSchema,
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
});
export type ProjectLeadDto = z.infer<typeof ProjectLeadDtoSchema>;
