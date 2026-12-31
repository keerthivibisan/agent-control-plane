import { z } from 'zod';
import { IsoTimestampSchema } from '../domain/time.js';
import type { WorkflowGraphV3 } from './workflow-graph.js';
import { deriveRoles } from './graph/v3/roles.js';
import { TicketRunOptionsSchema, TicketStatusSchema } from './workspace.js';

/**
 * ADR-0044 (proposed): the standing project lead. These are the contracts of its stored state: the
 * lead's notes and questions, the events it is told about, its turns, and the one tool a turn ends
 * with. Nothing here launches or schedules anything; the first pull request stores and shows state
 * only.
 *
 * The notes and questions are an exception to "no conversation content stored" (ADR-0009), and a
 * narrow one: short, owner-visible text, capped here and again in the database, that the owner can
 * read, edit and delete. Never a transcript, a reasoning step or a raw tool result.
 */

// --- Caps. The database enforces the same numbers (migration 0023); a test keeps them in step. ---

/** All notes of a project together, in UTF-8 bytes. The owner decision of 2026-12-24. */
export const PROJECT_LEAD_MAX_NOTES_BYTES = 8 * 1024;
export const PROJECT_LEAD_MAX_NOTES = 40;
/** One note, in characters. A note longer than this is two notes. */
export const PROJECT_LEAD_NOTE_MAX_CHARS = 1000;
export const PROJECT_LEAD_QUESTION_MAX_CHARS = 1000;
export const PROJECT_LEAD_ANSWER_MAX_CHARS = 2000;
/** Open questions a project keeps at once; a new one beyond this is refused, not dropped. */
export const PROJECT_LEAD_MAX_OPEN_QUESTIONS = 20;
/** Answered and cancelled questions a project keeps; the oldest beyond this are removed. */
export const PROJECT_LEAD_MAX_CLOSED_QUESTIONS = 50;
/** Turns a lead keeps on record (ended ones); the oldest beyond this are removed. */
export const PROJECT_LEAD_KEPT_TURNS = 200;
/** Notes one `yield_lead` call may change. */
export const PROJECT_LEAD_MAX_NOTE_UPDATES = 10;
/** Events one turn may claim. A bounded batch keeps a turn short and its context small. */
export const PROJECT_LEAD_MAX_BATCH_EVENTS = 20;
/** Events one `yield_lead` call may mark handled. */
export const PROJECT_LEAD_MAX_HANDLED_IDS = PROJECT_LEAD_MAX_BATCH_EVENTS;
/** An event that was claimed and released this many times is `blocked`, not retried for ever. */
export const PROJECT_LEAD_MAX_EVENT_ATTEMPTS = 3;
/** ADR-0044 §6: a turn that has not yielded after this long is interrupted. */
export const PROJECT_LEAD_TURN_TIMEOUT_MS = 5 * 60 * 1000;
/** Source references on one note. */
export const PROJECT_LEAD_MAX_NOTE_SOURCES = 5;

/** An internal row id (`crypto.randomUUID()` or a test id): the one shape for every id ACP makes. */
export const InternalIdSchema = z.string().min(1).max(128);
const IdSchema = InternalIdSchema;

/** UTF-8 size of a text, the unit of the notes cap. Pure; no `Buffer` so core stays DOM-free. */
export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    bytes += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
  }
  return bytes;
}

/** A control character other than a line break or a tab (and DEL). Plain code points, no regex. */
function hasControlCharacters(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    if ((c < 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d) || c === 0x7f) return true;
  }
  return false;
}

/**
 * Text the owner can read in a list: not blank, no control characters other than a line break or a
 * tab (a control character in a note is never useful and is how terminal escapes travel).
 */
function boundedText(max: number) {
  return z
    .string()
    .max(max)
    .refine((s) => s.trim().length > 0, 'must not be empty')
    .refine((s) => !hasControlCharacters(s), 'has control characters');
}

// --- Notes ---

/** Where a note came from: ids of rows the owner can open. Never a path, a quote or a command. */
export const ProjectLeadNoteSourceSchema = z.strictObject({
  ticketId: IdSchema.optional(),
  runId: IdSchema.optional(),
  commentId: IdSchema.optional(),
});
export type ProjectLeadNoteSource = z.infer<typeof ProjectLeadNoteSourceSchema>;

export const ProjectLeadNoteSourcesSchema = z
  .array(ProjectLeadNoteSourceSchema)
  .max(PROJECT_LEAD_MAX_NOTE_SOURCES);

export const ProjectLeadNoteAuthorSchema = z.enum(['lead', 'owner']);
export type ProjectLeadNoteAuthor = z.infer<typeof ProjectLeadNoteAuthorSchema>;

export const ProjectLeadNoteTextSchema = boundedText(PROJECT_LEAD_NOTE_MAX_CHARS);

export const ProjectLeadNoteSchema = z.strictObject({
  id: IdSchema,
  text: ProjectLeadNoteTextSchema,
  author: ProjectLeadNoteAuthorSchema,
  sources: ProjectLeadNoteSourcesSchema,
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
});
export type ProjectLeadNote = z.infer<typeof ProjectLeadNoteSchema>;

// --- Events ---

/**
 * What wakes the lead. Only these: each is a fact the app already recorded, not a message from an
 * agent's free text. `owner_reply` is the owner answering a question (or telling the lead to
 * continue).
 */
export const PROJECT_LEAD_EVENT_KINDS = [
  'run_started',
  'plan_decided',
  'specialist_question',
  'specialist_finished',
  'checks_failed',
  'review_failed',
  'owner_reply',
  'handover_milestone',
  // ADR-0048 §3: a start request was queued, or a slot freed while requests wait. Project-scoped.
  'start_queued',
] as const;
export const ProjectLeadEventKindSchema = z.enum(PROJECT_LEAD_EVENT_KINDS);
export type ProjectLeadEventKind = z.infer<typeof ProjectLeadEventKindSchema>;

/**
 * `queued` waits for a turn; `claimed` belongs to a turn that has not ended; `handled` was named in
 * an accepted yield; `dropped` is a duplicate or superseded notification the lead need not see;
 * `blocked` failed its attempts and waits for the owner.
 */
export const PROJECT_LEAD_EVENT_STATES = [
  'queued',
  'claimed',
  'handled',
  'dropped',
  'blocked',
] as const;
export const ProjectLeadEventStateSchema = z.enum(PROJECT_LEAD_EVENT_STATES);
export type ProjectLeadEventState = z.infer<typeof ProjectLeadEventStateSchema>;

/**
 * A stable key for the thing that happened, for example `plan:<planId>:decided` or
 * `agent-run:<id>:finished`. The same key recorded twice is one event (at-least-once delivery,
 * exactly-once recording).
 */
export const ProjectLeadSourceKeySchema = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9:._\-/]+$/, 'must be a plain key');

// --- Turns ---

/**
 * A turn's state, separate from the run's outcome (ADR-0044 §3). `ready`: events claimed, no
 * session yet. `running`: a session works. `yielding`: the session called `yield_lead` and the app
 * is applying it. `yielded`: the turn ended well. `interrupted`: it ended without an accepted
 * yield (an exit, an error, the timeout, a restart).
 */
export const PROJECT_LEAD_TURN_STATES = [
  'ready',
  'running',
  'yielding',
  'yielded',
  'interrupted',
] as const;
export const ProjectLeadTurnStateSchema = z.enum(PROJECT_LEAD_TURN_STATES);
export type ProjectLeadTurnState = z.infer<typeof ProjectLeadTurnStateSchema>;

/** A turn in one of these states is the lead's one active turn. */
export const PROJECT_LEAD_ACTIVE_TURN_STATES = ['ready', 'running', 'yielding'] as const;

export function isActiveLeadTurn(state: ProjectLeadTurnState): boolean {
  return (PROJECT_LEAD_ACTIVE_TURN_STATES as readonly string[]).includes(state);
}

/** What the owner sees for the lead as a whole. */
export const PROJECT_LEAD_STATES = ['idle', 'ready', 'running', 'yielding', 'interrupted'] as const;
export const ProjectLeadStateSchema = z.enum(PROJECT_LEAD_STATES);
export type ProjectLeadState = z.infer<typeof ProjectLeadStateSchema>;

/**
 * The lead's display state from its latest turn: no turn, or one that yielded, is `idle`. An
 * interrupted turn stays `interrupted` until the owner continues, which is how a restart is
 * visible. Pure.
 */
export function leadStateOf(latestTurn: ProjectLeadTurnState | null): ProjectLeadState {
  if (latestTurn === null || latestTurn === 'yielded') return 'idle';
  return latestTurn;
}

// --- Questions ---

export const ProjectLeadQuestionStateSchema = z.enum(['open', 'resolved', 'cancelled']);
export type ProjectLeadQuestionState = z.infer<typeof ProjectLeadQuestionStateSchema>;

export const ProjectLeadQuestionRecipientSchema = z.enum(['owner', 'lead']);
export type ProjectLeadQuestionRecipient = z.infer<typeof ProjectLeadQuestionRecipientSchema>;

/** Whether the answer reached the agent that asked. `undeliverable`: that agent has ended. */
export const ProjectLeadQuestionDeliverySchema = z.enum(['pending', 'delivered', 'undeliverable']);
export type ProjectLeadQuestionDelivery = z.infer<typeof ProjectLeadQuestionDeliverySchema>;

export const ProjectLeadQuestionTextSchema = boundedText(PROJECT_LEAD_QUESTION_MAX_CHARS);
export const ProjectLeadAnswerTextSchema = boundedText(PROJECT_LEAD_ANSWER_MAX_CHARS);

export const ProjectLeadQuestionSchema = z.strictObject({
  id: IdSchema,
  ticketId: IdSchema.nullable(),
  runId: IdSchema.nullable(),
  /** The agent run that asked, when the app knows it. */
  askedByAgentRunId: IdSchema.nullable(),
  recipient: ProjectLeadQuestionRecipientSchema,
  question: ProjectLeadQuestionTextSchema,
  state: ProjectLeadQuestionStateSchema,
  answer: ProjectLeadAnswerTextSchema.nullable(),
  delivery: ProjectLeadQuestionDeliverySchema,
  createdAt: IsoTimestampSchema,
  answeredAt: IsoTimestampSchema.nullable(),
});
export type ProjectLeadQuestion = z.infer<typeof ProjectLeadQuestionSchema>;

// --- The tools ---

/**
 * ADR-0044 §5: every ticket tool of the lead names its run. A lead that serves one project over
 * many runs cannot rely on "the current run" any more, and a call without a run id is refused
 * before it reaches a handler.
 */
export const ProjectLeadToolEnvelopeSchema = z.strictObject({ runId: IdSchema });
export type ProjectLeadToolEnvelope = z.infer<typeof ProjectLeadToolEnvelopeSchema>;

/** One change to the lead's notes, inside `yield_lead`. */
export const ProjectLeadNoteUpdateSchema = z.discriminatedUnion('op', [
  z.strictObject({
    op: z.literal('add'),
    text: ProjectLeadNoteTextSchema,
    sources: ProjectLeadNoteSourcesSchema.default([]),
  }),
  z.strictObject({
    op: z.literal('replace'),
    noteId: IdSchema,
    text: ProjectLeadNoteTextSchema,
  }),
  z.strictObject({ op: z.literal('remove'), noteId: IdSchema }),
]);
export type ProjectLeadNoteUpdate = z.infer<typeof ProjectLeadNoteUpdateSchema>;

/**
 * `yield_lead`: the lead ends its turn. It names its run, the events it dealt with, and the note
 * changes it wants kept. It closes the turn, never the run: a yield is not a run outcome.
 */
export const YieldLeadInputSchema = z.strictObject({
  runId: IdSchema,
  handledEventIds: z
    .array(IdSchema)
    .max(PROJECT_LEAD_MAX_HANDLED_IDS)
    .refine((ids) => new Set(ids).size === ids.length, 'lists an event twice'),
  noteUpdates: z.array(ProjectLeadNoteUpdateSchema).max(PROJECT_LEAD_MAX_NOTE_UPDATES).default([]),
});
export type YieldLeadInput = z.infer<typeof YieldLeadInputSchema>;

// --- Start requests ---

/**
 * A request to run a ticket. With the lead on, requests wait here in order; the lead admits them
 * within the machine's capacity, several at once (ADR-0048 §1 to §3, which replaces the one
 * admitted ticket of ADR-0044 §4). A ticket waiting for the owner's review holds no slot.
 */
export const ProjectLeadStartRequestStateSchema = z.enum([
  'queued',
  'admitted',
  'finished',
  'discarded',
  'cancelled',
]);
export type ProjectLeadStartRequestState = z.infer<typeof ProjectLeadStartRequestStateSchema>;

export const ProjectLeadStartRequestOptionsSchema = TicketRunOptionsSchema;

/**
 * ADR-0048 §1, §3, §6: who made a start request. `board`: the owner's Start click; `chat`: the
 * owner's Approve of a Start card (ADR-0047 §5); `intake`: auto-queue, the owner's standing consent;
 * `lead`: the lead's `start_ticket` by `ticketId`, only when the project's approval mode is
 * `full-auto` (`leadMayStartReadyTickets`).
 */
export const ProjectLeadStartRequestOriginSchema = z.enum(['board', 'chat', 'intake', 'lead']);
export type ProjectLeadStartRequestOrigin = z.infer<typeof ProjectLeadStartRequestOriginSchema>;

/**
 * Who admitted a request: the lead's `start_ticket`, the engine's fallback after
 * `START_DECISION_MS`, or the owner starting it directly while the lead is off.
 */
export const ProjectLeadAdmittedBySchema = z.enum(['lead', 'fallback', 'owner']);
export type ProjectLeadAdmittedBy = z.infer<typeof ProjectLeadAdmittedBySchema>;

/** ADR-0048 §3: a queued request with a free slot is admitted by the engine after this long. */
export const START_DECISION_MS = 10 * 60 * 1000;

/** The longest reason on a start request (the lead's, or the app's own), in characters. */
export const START_REQUEST_REASON_MAX_CHARS = 300;

/** One start request, as the queue lists it. No ticket text: the ids and the app's facts. */
export const ProjectLeadStartRequestSchema = z.strictObject({
  id: IdSchema,
  ticketId: IdSchema,
  state: ProjectLeadStartRequestStateSchema,
  origin: ProjectLeadStartRequestOriginSchema,
  options: ProjectLeadStartRequestOptionsSchema,
  /**
   * The ticket's column when the request was made. Before admitting it, the engine compares it
   * with the ticket's column now: a ticket moved since (ADR-0048 §3) is not started.
   */
  queuedFromColumn: TicketStatusSchema,
  /** Set once the request is admitted: the run it made. */
  runId: IdSchema.nullable(),
  admittedBy: ProjectLeadAdmittedBySchema.nullable(),
  reason: z.string().max(START_REQUEST_REASON_MAX_CHARS).nullable(),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
});
export type ProjectLeadStartRequest = z.infer<typeof ProjectLeadStartRequestSchema>;

/**
 * ADR-0048 §2 (lead decision on the P5 review, finding 1): an owner action that would make a run
 * that waits for the owner work again takes a slot through the same admission check as a start.
 * With no slot free it waits here, ahead of every start request, and the app carries it out, as
 * the owner asked, when a slot frees. Only the actions the app can carry out later are kept; the
 * owner's words are the ones they gave (they are also kept on the ticket, ADR-0016).
 */
export const ProjectLeadResumeActionSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('plan'),
    planId: IdSchema,
    decision: z.enum(['approve', 'request-changes']),
    comment: z.string().trim().min(1).max(8000).optional(),
  }),
  z.strictObject({
    type: z.literal('plan-option'),
    decision: z.enum(['approve', 'request-changes']),
    planOptionId: IdSchema.optional(),
    comment: z.string().trim().min(1).max(8000).optional(),
  }),
  z.strictObject({
    type: z.literal('review'),
    agentRunId: IdSchema,
    action: z.enum(['merge', 'discard', 'merge-anyway', 'rework']),
    reason: z.string().trim().min(1).max(500).optional(),
    comment: z.string().trim().min(1).max(4000).optional(),
  }),
  z.strictObject({ type: z.literal('continue') }),
]);
export type ProjectLeadResumeAction = z.infer<typeof ProjectLeadResumeActionSchema>;
export type ProjectLeadResumeActionType = ProjectLeadResumeAction['type'];

/** `resumed`: carried out; `cancelled`: the owner, or the run's end, or a refusal, ended it. */
export const ProjectLeadResumeStateSchema = z.enum(['queued', 'resumed', 'cancelled']);
export type ProjectLeadResumeState = z.infer<typeof ProjectLeadResumeStateSchema>;

/** One waiting owner action. */
export const ProjectLeadResumeRequestSchema = z.strictObject({
  id: IdSchema,
  runId: IdSchema,
  ticketId: IdSchema,
  action: ProjectLeadResumeActionSchema,
  state: ProjectLeadResumeStateSchema,
  reason: z.string().max(START_REQUEST_REASON_MAX_CHARS).nullable(),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
});
export type ProjectLeadResumeRequest = z.infer<typeof ProjectLeadResumeRequestSchema>;

// --- The workflows the lead supports ---

/**
 * Why a workflow is a graph the standing lead cannot serve, in sentences the owner can act on
 * (ADR-0044 §7, as amended by ADR-0046 §12). An empty list means supported. The standing lead
 * serves any workflow the engine can run: researchers, several planners or none, several helper
 * blocks, When arrows, the Author block, final reviewers and testers. Only a true impossibility
 * is listed: the workflow has no lead block (or more than one), or an Agent block has no single
 * role from its arrows, so no tool call could be checked against a role. Pure; reads the arrows
 * the same way the engine does.
 */
export function projectLeadFlowIssues(
  graph: Pick<WorkflowGraphV3, 'nodes' | 'edges'>,
): readonly string[] {
  const issues: string[] = [];
  const roles = deriveRoles(graph);
  let leads = 0;
  for (const node of graph.nodes) {
    if (node.type === 'lead') {
      leads += 1;
      continue;
    }
    if (node.type !== 'agent') continue;
    const result = roles.get(node.id);
    if (result === undefined || !result.ok) {
      issues.push(`"${node.label}" has no single role from its arrows.`);
    }
  }
  if (leads === 0) issues.push('The workflow has no lead block; the standing lead needs one.');
  else if (leads > 1) {
    issues.push('The workflow has more than one lead block; the standing lead serves one.');
  }
  return issues;
}

/** The sentence an owner reads when enabling is refused for a workflow. */
export function projectLeadFlowRefusal(issues: readonly string[]): string {
  const first = issues[0];
  return first === undefined
    ? ''
    : `This project's workflow is one the project lead cannot serve. ${first}`;
}
