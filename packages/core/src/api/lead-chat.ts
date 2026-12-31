import { z } from 'zod';
import { ManagedProviderIdSchema } from '../domain/provider.js';
import { IsoTimestampSchema } from '../domain/time.js';
import { MAX_AGENT_BYTES, MAX_SKILL_BYTES, SkillNameSchema } from '../workspace/workflow.js';
import { AgentEffortSchema } from '../workspace/workflow-graph.js';
import { PlaybookIdSchema, PlaybookNameSchema } from '../workspace/playbook.js';
import { InternalIdSchema } from '../workspace/project-lead.js';
import { TicketKeySchema } from '../workspace/workspace.js';
import { AttachmentMimeTypeSchema, AttachmentNameSchema } from '../workspace/ticket-activity.js';
import { WORKFLOW_PROPOSAL_SUMMARY_MAX_CHARS } from '../orchestration/lead-chat-tools.js';

/**
 * ADR-0047: the API of the project lead's chat, one per project, held in the server's memory only.
 * It is the project assistant's API (ADR-0035) under the lead: the session, the messages, Approve
 * and Auto, and the skill and agent proposals are as they were; the board lines, the Start card
 * and the workflow proposal are new. Nothing here is stored: no chat text, no proposal, no card
 * (ADR-0009). Routes live under `/api/projects/:projectId/lead/chat`; the assistant's
 * `/api/projects/:projectId/assistant` routes stay as aliases in 0.7.0 (removed in 0.8.0), and
 * `./assistant.ts` keeps the old names.
 */

/**
 * Approve: the owner applies each proposal. Auto: the app writes a skill or agent proposal at once
 * (ADR-0035 §5). A workflow proposal always waits for Approve, in either mode (ADR-0047 §6).
 */
export const LeadChatModeSchema = z.enum(['approve', 'auto']);
export type LeadChatMode = z.infer<typeof LeadChatModeSchema>;

/** Longest owner message, in characters. */
export const MAX_LEAD_CHAT_MESSAGE = 8000;
/** Soft cap of one session, in budget tokens (ADR-0014's measure); the session ends on reaching it. */
export const LEAD_CHAT_BUDGET_TOKENS = 300_000;
/** A session with no message and no agent event for this long ends. */
export const LEAD_CHAT_IDLE_MS = 30 * 60 * 1000;
/** Most bytes of one tool answer given to the chat; longer answers are cut with a note. */
export const LEAD_CHAT_TOOL_ANSWER_BYTES = 8 * 1024;

/**
 * POST `…/session`: starts a chat, replacing the project's current one. Changing the provider,
 * model or effort starts a new chat (ADR-0035 §2). `model` null: `sonnet` for Claude Code, the
 * provider's default for Codex.
 */
export const LeadChatStartRequestSchema = z.object({
  provider: ManagedProviderIdSchema.default('claude-code'),
  model: z.string().trim().min(1).max(100).nullable().default(null),
  effort: AgentEffortSchema.default('medium'),
  mode: LeadChatModeSchema.default('approve'),
});
export type LeadChatStartRequest = z.infer<typeof LeadChatStartRequestSchema>;

/**
 * - `starting`: the agent is being launched;
 * - `ready`: waiting for the owner (no message sent yet, or the reply arrived);
 * - `working`: a message is being answered;
 * - `ended`: the owner ended it, it was replaced, it was idle or reached its budget;
 * - `failed`: the agent could not start or stopped with an error (`failure`).
 */
export const LeadChatSessionStatusSchema = z.enum([
  'starting',
  'ready',
  'working',
  'ended',
  'failed',
]);
export type LeadChatSessionStatus = z.infer<typeof LeadChatSessionStatusSchema>;

const count = z.number().int().nonnegative();

export const LeadChatSessionDtoSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  provider: ManagedProviderIdSchema,
  /** The model the agent runs: the request's, else the provider's default (null: Codex's own). */
  model: z.string().min(1).nullable(),
  effort: AgentEffortSchema,
  mode: LeadChatModeSchema,
  status: LeadChatSessionStatusSchema,
  /** A short owner-facing sentence when `status` is `failed`; null otherwise. */
  failure: z.string().min(1).max(300).nullable(),
  /** Budget tokens used so far and the session's soft cap (`LEAD_CHAT_BUDGET_TOKENS`). */
  budget: z.object({ used: count, limit: count }),
  startedAt: IsoTimestampSchema,
});
export type LeadChatSessionDto = z.infer<typeof LeadChatSessionDtoSchema>;

/** Most files one chat message may carry (the same as one comment's). */
export const MAX_LEAD_CHAT_MESSAGE_ATTACHMENTS = 10;
/** Most files one chat may hold in all, so a long chat cannot fill the data folder. */
export const MAX_LEAD_CHAT_ATTACHMENTS = 30;

/**
 * A file the owner attached to the chat (ADR-0047 §1, "attachments as on the board"): uploaded
 * before the message with `POST …/session/attachments` (same types, size and content checks as a
 * ticket's attachments), then named by id in the message. It lives with the chat: ending the chat
 * deletes it.
 */
export const LeadChatAttachmentDtoSchema = z.object({
  id: InternalIdSchema,
  name: AttachmentNameSchema,
  mimeType: AttachmentMimeTypeSchema,
  sizeBytes: count,
});
export type LeadChatAttachmentDto = z.infer<typeof LeadChatAttachmentDtoSchema>;

/** POST `…/session/messages`. */
export const LeadChatMessageRequestSchema = z.object({
  text: z.string().trim().min(1).max(MAX_LEAD_CHAT_MESSAGE),
  /** Files uploaded to this chat, to give the lead with the message. */
  attachmentIds: z.array(InternalIdSchema).max(MAX_LEAD_CHAT_MESSAGE_ATTACHMENTS).optional(),
});
export type LeadChatMessageRequest = z.infer<typeof LeadChatMessageRequestSchema>;

/** POST `…/session/mode`: switches Approve and Auto without restarting the chat. */
export const LeadChatModeRequestSchema = z.object({ mode: LeadChatModeSchema });
export type LeadChatModeRequest = z.infer<typeof LeadChatModeRequestSchema>;

/**
 * - `pending`: shown to the owner, waiting for Apply or Discard (Approve mode);
 * - `applied`: the owner applied it and it was written;
 * - `discarded`: the owner discarded it;
 * - `written`: written at once (Auto mode);
 * - `failed`: the write was refused (`problem`).
 */
export const LeadChatProposalStateSchema = z.enum([
  'pending',
  'applied',
  'discarded',
  'written',
  'failed',
]);
export type LeadChatProposalState = z.infer<typeof LeadChatProposalStateSchema>;

export const LeadChatProposalKindSchema = z.enum(['skill', 'agent']);
export type LeadChatProposalKind = z.infer<typeof LeadChatProposalKindSchema>;

/** A skill or agent definition proposal (ADR-0035 §5), unchanged. */
export const LeadChatProposalDtoSchema = z.object({
  id: z.string().min(1),
  kind: LeadChatProposalKindSchema,
  slug: SkillNameSchema,
  /** Exactly `.claude/skills/<slug>/SKILL.md` or `.claude/agents/<slug>.md` (ADR-0018). */
  path: z
    .string()
    .regex(
      /^\.claude\/(skills\/[a-z0-9][a-z0-9-]{0,63}\/SKILL|agents\/[a-z0-9][a-z0-9-]{0,63})\.md$/,
    ),
  /** The file as the app writes it, for the panel's preview. */
  content: z.string().min(1).max(Math.max(MAX_SKILL_BYTES, MAX_AGENT_BYTES)),
  /** True when it replaces an existing file; the panel shows it as a replacement. */
  replace: z.boolean(),
  state: LeadChatProposalStateSchema,
  /** Why a write was refused, as a plain sentence; null otherwise. */
  problem: z.string().min(1).max(500).nullable(),
});
export type LeadChatProposalDto = z.infer<typeof LeadChatProposalDtoSchema>;

/** Why a session ended (`ended` event). */
export const LeadChatEndReasonSchema = z.enum([
  'owner',
  'replaced',
  'idle',
  'budget',
  'finished',
  'failed',
  'server-stop',
]);
export type LeadChatEndReason = z.infer<typeof LeadChatEndReasonSchema>;

// --- Board lines and the Start card (ADR-0047 §4, §5) ---

/** What a board tool did, shown as one line with a link ("Created ABC-14"). App words only. */
export const LeadChatBoardActionKindSchema = z.enum([
  'created',
  'updated',
  'moved',
  'commented',
  'asked',
  'notes-changed',
]);
export type LeadChatBoardActionKind = z.infer<typeof LeadChatBoardActionKindSchema>;

export const LeadChatBoardActionDtoSchema = z.strictObject({
  kind: LeadChatBoardActionKindSchema,
  /** The ticket it touched; null for a question with no ticket and for notes. */
  ticketKey: TicketKeySchema.nullable(),
  /** The line the panel shows, in the app's own words. */
  summary: z.string().min(1).max(300),
});
export type LeadChatBoardActionDto = z.infer<typeof LeadChatBoardActionDtoSchema>;

/**
 * - `pending`: waiting for the owner's Approve or Discard;
 * - `queued`: approved with the standing lead on: the start request was made (`requestId`);
 * - `started`: approved with the lead off: a plain Start, and the run began (`runId`);
 * - `discarded`: the owner discarded it;
 * - `failed`: the start was refused (`problem`).
 */
export const LeadChatStartCardStateSchema = z.enum([
  'pending',
  'queued',
  'started',
  'discarded',
  'failed',
]);
export type LeadChatStartCardState = z.infer<typeof LeadChatStartCardStateSchema>;

/** `queue_ticket`'s card: starts nothing until the owner approves it (ADR-0047 §5). */
export const LeadChatStartCardDtoSchema = z.strictObject({
  id: InternalIdSchema,
  ticketKey: TicketKeySchema,
  /** The playbook that would apply; null when the default applies. */
  playbookId: PlaybookIdSchema.nullable(),
  playbookName: PlaybookNameSchema.nullable(),
  /** The capacity in words when the card was made (`TicketCapacity.summary`). */
  capacity: z.string().min(1).max(300).nullable(),
  state: LeadChatStartCardStateSchema,
  /** The start request Approve made (`queued`), for the queue's entry and its Cancel. */
  requestId: InternalIdSchema.nullable(),
  /** The run a lead-off Approve started (`started`). */
  runId: InternalIdSchema.nullable(),
  problem: z.string().min(1).max(500).nullable(),
});
export type LeadChatStartCardDto = z.infer<typeof LeadChatStartCardDtoSchema>;

// --- Workflow proposals (ADR-0047 §6) ---

const words = z.string().min(1).max(500);

/** One field of a block that changed. Values are the app's words for them, never free text. */
export const WorkflowDiffFieldSchema = z.strictObject({
  /** e.g. `role`, `provider`, `model`, `effort`, `runsFor`, `required`, `label`. */
  field: z.string().min(1).max(40),
  before: z.string().max(300).nullable(),
  after: z.string().max(300).nullable(),
});
export type WorkflowDiffField = z.infer<typeof WorkflowDiffFieldSchema>;

export const WorkflowDiffBlockSchema = z.strictObject({
  id: z.string().min(1).max(100),
  label: z.string().min(1).max(200),
});

/** Why a change weakens the owner's floor (ADR-0046 §4.4); each needs the second confirmation. */
export const WorkflowFloorWeakeningKindSchema = z.enum([
  'required-block-removed',
  'checks-removed',
  'author-removed',
  'gate-removed',
  'made-optional',
  'approval-loosened',
]);
export type WorkflowFloorWeakeningKind = z.infer<typeof WorkflowFloorWeakeningKindSchema>;

/** The before and after of one playbook's graph, as `diffWorkflowGraphs` computes it (P4). */
export const WorkflowDiffSchema = z.strictObject({
  /**
   * The playbook's own fields that changed: `name`, `description` and `ticketTypes` ("Runs for"),
   * so a proposal that changes only them still shows what Approve would save.
   */
  playbook: z.array(WorkflowDiffFieldSchema),
  blocks: z.strictObject({
    added: z.array(WorkflowDiffBlockSchema),
    removed: z.array(WorkflowDiffBlockSchema),
    changed: z.array(WorkflowDiffBlockSchema.extend({ fields: z.array(WorkflowDiffFieldSchema) })),
  }),
  /** Arrows as sentences (ADR-0040's words). */
  arrows: z.strictObject({ added: z.array(words), removed: z.array(words) }),
  /** Round caps and other limits that changed. */
  limits: z.array(WorkflowDiffFieldSchema),
  /** "Flow in words" (ADR-0040) before and after: empty before for a new playbook. */
  flowBefore: z.array(words),
  flowAfter: z.array(words),
  weakensFloor: z.array(z.strictObject({ kind: WorkflowFloorWeakeningKindSchema, words })),
});
export type WorkflowDiff = z.infer<typeof WorkflowDiffSchema>;

/**
 * - `pending`: waiting for Approve or Discard;
 * - `applied`: the owner approved it and the playbook service saved it;
 * - `discarded`: the owner discarded it;
 * - `stale`: the playbook changed since the proposal, so nothing was saved;
 * - `failed`: the save was refused (`problem`).
 */
export const WorkflowProposalStateSchema = z.enum([
  'pending',
  'applied',
  'discarded',
  'stale',
  'failed',
]);
export type WorkflowProposalState = z.infer<typeof WorkflowProposalStateSchema>;

export const WorkflowProposalDtoSchema = z.strictObject({
  id: InternalIdSchema,
  /** The playbook it changes; null for a new playbook. */
  playbookId: PlaybookIdSchema.nullable(),
  playbookName: PlaybookNameSchema,
  summary: z.string().min(1).max(WORKFLOW_PROPOSAL_SUMMARY_MAX_CHARS),
  diff: WorkflowDiffSchema,
  /** The playbook's `updatedAt` when proposed; Approve saves only if it is unchanged. Null: new. */
  baseUpdatedAt: IsoTimestampSchema.nullable(),
  state: WorkflowProposalStateSchema,
  problem: z.string().min(1).max(500).nullable(),
});
export type WorkflowProposalDto = z.infer<typeof WorkflowProposalDtoSchema>;

/**
 * POST `…/proposals/:id/apply` body for a workflow proposal. `confirmWeakening` must be true when
 * the diff lists a floor weakening (the card's second confirmation); refused otherwise.
 */
export const ApplyWorkflowProposalRequestSchema = z.strictObject({
  confirmWeakening: z.boolean().optional(),
});
export type ApplyWorkflowProposalRequest = z.infer<typeof ApplyWorkflowProposalRequestSchema>;

/**
 * One event of `GET …/stream` (server-sent events, unnamed `data:` frames with an `id:`, as
 * `/api/events/stream`). A fresh connection first gets `status` (null: no session) and every
 * pending proposal and card; a reconnect with `Last-Event-ID` inside the current session gets the
 * events it missed instead. No history outlives the session.
 * - `text`: one complete text block of the reply (`full`); the adapters emit whole blocks;
 * - `activity`: a content-free line (e.g. "Read src/app.ts", "Checked the tickets");
 * - `proposal`: a new or changed skill or agent proposal, with its content for the preview;
 * - `board`: what a board tool did (ADR-0047 §4);
 * - `start-card`: a new or changed Start card (ADR-0047 §5);
 * - `workflow-proposal`: a new or changed workflow proposal (ADR-0047 §6).
 */
export const LeadChatStreamEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('status'), session: LeadChatSessionDtoSchema.nullable() }),
  z.object({ type: z.literal('text'), full: z.string().min(1) }),
  z.object({ type: z.literal('activity'), summary: z.string().min(1).max(300) }),
  z.object({ type: z.literal('proposal'), proposal: LeadChatProposalDtoSchema }),
  z.strictObject({ type: z.literal('board'), action: LeadChatBoardActionDtoSchema }),
  z.strictObject({ type: z.literal('start-card'), card: LeadChatStartCardDtoSchema }),
  z.strictObject({ type: z.literal('workflow-proposal'), proposal: WorkflowProposalDtoSchema }),
  z.object({ type: z.literal('error'), message: z.string().min(1).max(300) }),
  z.object({
    type: z.literal('ended'),
    reason: LeadChatEndReasonSchema,
    message: z.string().min(1).max(300),
  }),
]);
export type LeadChatStreamEvent = z.infer<typeof LeadChatStreamEventSchema>;
