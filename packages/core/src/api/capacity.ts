import { z } from 'zod';
import { IsoTimestampSchema } from '../domain/time.js';
import {
  CapacityBackendSchema,
  CapacityBoundSchema,
  CapacityHoldSchema,
  CapacityInUseSchema,
  ConcurrentTicketsSettingSchema,
  HostFactsSchema,
} from '../workspace/capacity.js';
import {
  InternalIdSchema,
  ProjectLeadAdmittedBySchema,
  ProjectLeadResumeStateSchema,
  ProjectLeadStartRequestOriginSchema,
  ProjectLeadStartRequestStateSchema,
  START_REQUEST_REASON_MAX_CHARS,
} from '../workspace/project-lead.js';
import { TicketKeySchema } from '../workspace/workspace.js';

/**
 * ADR-0048 §1 to §3: the HTTP contract of the machine's capacity and a project's start queue.
 * Facts and counts only: no ticket text beyond its key and title, which the owner wrote.
 */

const count = z.number().int().nonnegative();

/**
 * `GET /api/capacity?projectId=` (the capacity for that project's backend), or the Lead page's
 * view of it. The memory and disk numbers are the host facts the server measured.
 */
export const CapacityDtoSchema = z.strictObject({
  backend: CapacityBackendSchema,
  /** The machine's ceiling, and the bound that gave it (`memory`, `cores`, `disk` or `max`). */
  ceiling: count,
  machineBound: CapacityBoundSchema,
  /** The project's own cap (its VM, its setting); null when neither applies. */
  projectCap: count.nullable(),
  slots: count,
  /** Tickets holding a slot on the whole machine, in total and by backend. */
  usedOnMachine: count,
  inUse: CapacityInUseSchema,
  /** Of those, this project's. */
  usedInProject: count,
  /**
   * Starts open to this project now. Owner actions waiting to resume a run (`resumesWaiting`) come
   * first: `free` is what is left for a new start after them.
   */
  free: count,
  /** Owner actions waiting for a slot to resume their run, on the whole machine. */
  resumesWaiting: count,
  /** What limits `free` now: the project's bound when it is the tighter one. */
  bound: CapacityBoundSchema,
  hold: CapacityHoldSchema.nullable(),
  setting: ConcurrentTicketsSettingSchema,
  /** e.g. "3 of 4 slots in use: 16 GB memory, 8 cores, Docker". */
  summary: z.string().min(1).max(300),
  /** The host facts as measured, without their time (that is `measuredAt`). */
  facts: HostFactsSchema.omit({ measuredAt: true }),
  measuredAt: IsoTimestampSchema,
});
export type CapacityDto = z.infer<typeof CapacityDtoSchema>;

/** One start request in the queue view. */
export const StartRequestDtoSchema = z.strictObject({
  id: InternalIdSchema,
  ticketId: InternalIdSchema,
  ticketKey: TicketKeySchema,
  ticketTitle: z.string().min(1).max(200),
  state: ProjectLeadStartRequestStateSchema,
  origin: ProjectLeadStartRequestOriginSchema,
  runId: InternalIdSchema.nullable(),
  admittedBy: ProjectLeadAdmittedBySchema.nullable(),
  reason: z.string().max(START_REQUEST_REASON_MAX_CHARS).nullable(),
  createdAt: IsoTimestampSchema,
});
export type StartRequestDto = z.infer<typeof StartRequestDtoSchema>;

/**
 * An owner action waiting for a slot to resume its run (lead decision on the P5 review, finding 1):
 * what it is, in words the app wrote, and on which ticket.
 */
export const ResumeRequestDtoSchema = z.strictObject({
  id: InternalIdSchema,
  runId: InternalIdSchema,
  ticketId: InternalIdSchema,
  ticketKey: TicketKeySchema,
  ticketTitle: z.string().min(1).max(200),
  action: z.enum(['plan', 'plan-option', 'review', 'continue']),
  /** e.g. "Approve the plan", "Send the change back for rework". */
  summary: z.string().min(1).max(200),
  state: ProjectLeadResumeStateSchema,
  reason: z.string().max(START_REQUEST_REASON_MAX_CHARS).nullable(),
  createdAt: IsoTimestampSchema,
});
export type ResumeRequestDto = z.infer<typeof ResumeRequestDtoSchema>;

/** `GET /api/projects/:id/lead/queue`: the waiting requests, oldest first, and the capacity. */
export const LeadQueueDtoSchema = z.strictObject({
  projectId: InternalIdSchema,
  /** Owner actions waiting to resume a run; they take a freed slot before any start request. */
  resumes: z.array(ResumeRequestDtoSchema),
  queued: z.array(StartRequestDtoSchema),
  /** Requests admitted whose run still holds a slot or waits for the owner. */
  admitted: z.array(StartRequestDtoSchema),
  capacity: CapacityDtoSchema,
});
export type LeadQueueDto = z.infer<typeof LeadQueueDtoSchema>;

/**
 * `POST /api/tickets/:id/start` with the lead on answers `202` with this: the request was queued,
 * not started (ADR-0048 §1).
 */
export const StartQueuedDtoSchema = z.strictObject({
  queued: z.literal(true),
  request: StartRequestDtoSchema,
  capacity: CapacityDtoSchema,
});
export type StartQueuedDto = z.infer<typeof StartQueuedDtoSchema>;

/**
 * An owner action on a run that waits for the owner (approve a plan, rework, continue) answers
 * `202` with this when no slot is free: it was kept, ahead of new starts, and the app carries it
 * out when a slot frees. Nothing changed on the run yet.
 */
export const ResumeQueuedDtoSchema = z.strictObject({
  queued: z.literal(true),
  resume: ResumeRequestDtoSchema,
  capacity: CapacityDtoSchema,
});
export type ResumeQueuedDto = z.infer<typeof ResumeQueuedDtoSchema>;
