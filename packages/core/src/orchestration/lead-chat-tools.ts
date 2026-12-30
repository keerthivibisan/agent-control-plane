import { z } from 'zod';
import {
  PROJECT_LEAD_MAX_NOTE_UPDATES,
  PROJECT_LEAD_MAX_OPEN_QUESTIONS,
  PROJECT_LEAD_QUESTION_MAX_CHARS,
  ProjectLeadNoteUpdateSchema,
  ProjectLeadQuestionTextSchema,
} from '../workspace/project-lead.js';
import {
  PlaybookDescriptionSchema,
  PlaybookNameSchema,
  PlaybookTicketTypesSchema,
} from '../workspace/playbook.js';
import { TicketTypeSchema } from '../workspace/ticket-type.js';
import { WorkflowGraphV3Schema } from '../workspace/workflow-graph.js';
import {
  TicketKeySchema,
  TicketLabelSchema,
  TicketPrioritySchema,
  TicketSchema,
} from '../workspace/workspace.js';
import { LeadToolInputs, type LeadToolName } from './orchestration.js';
import type { ManagedAgentSpec } from '../adapters/managed.js';

/**
 * ADR-0047: the tools of the project lead's chat. The chat is the project assistant of ADR-0035
 * grown into the lead's conversation: it keeps the assistant's tools (`ticket_status`,
 * `project_info`, `propose_skill`, `propose_agent`, `code_map`) and gains the board tools, the
 * notes, and workflow proposals. Pure and provider-neutral: the Claude adapter's MCP server and the
 * Codex adapter's dynamic tools offer the same set from here, and the server answers every call
 * with the board's own rules (ADR-0047 §4). The model's text never grants anything.
 *
 * A chat is not a turn (ADR-0047 §2): none of these tools names a run, and none of a run's tools
 * (`message_agent`, `merge_change`, `yield_lead`, ...) is here. `ask_owner` here is the chat's
 * durable question with no run; it is neither the review loop's `ask_owner` nor the standing
 * turn's, and only this set's schema applies to it.
 *
 * The set is offered only to an `assistant` agent whose spec carries `leadChatTools`; without
 * that handler the assistant keeps exactly the tools of ADR-0035.
 */

/** Most tickets one chat session may create (ADR-0047 §4); the server counts and refuses the 21st. */
export const LEAD_CHAT_MAX_TICKETS_PER_SESSION = 20;
/** Most tickets the chat may create in one project per day (ADR-0047 §4). */
export const LEAD_CHAT_MAX_TICKETS_PER_DAY = 50;
/** Longest chat comment on a ticket, in characters (ADR-0047 §4). */
export const LEAD_CHAT_COMMENT_MAX_CHARS = 4000;
/** Most comments the chat may add to one ticket in one session (ADR-0047 §4). */
export const LEAD_CHAT_MAX_COMMENTS_PER_TICKET = 10;
/**
 * The most a `view_playbook` answer may be, in UTF-8 bytes: the Workflow page's own body limit for
 * a graph (256 KiB), so any graph the owner could save can be read whole. Larger: refused.
 */
export const LEAD_CHAT_PLAYBOOK_ANSWER_BYTES = 256 * 1024;
/** Longest summary of a workflow proposal, for the owner (ADR-0047 §6). */
export const WORKFLOW_PROPOSAL_SUMMARY_MAX_CHARS = 300;

/** The columns a chat may move a ticket between. Never `ACTIVE`, `DONE` or `CANCELLED`. */
export const LeadChatMoveTargetSchema = z.enum(['BACKLOG', 'READY']);
export type LeadChatMoveTarget = z.infer<typeof LeadChatMoveTargetSchema>;

const LabelsSchema = z.array(TicketLabelSchema).max(10);
const PlaybookRefSchema = z.string().trim().min(1).max(100);

/**
 * The chat's own tools, by name. Each input is strict: an unknown field is refused, so nothing
 * the owner did not see can ride along (ADR-0047 §6: no autonomy mode, `selectableByLead`, default
 * playbook or capacity setting in a proposal).
 */
export const LeadChatOwnToolInputs = {
  /** A ticket in `BACKLOG`. No type: the type source is `default`, for the lead to classify. */
  create_ticket: z.strictObject({
    title: TicketSchema.shape.title,
    type: TicketTypeSchema.optional(),
    description: TicketSchema.shape.description.optional(),
    labels: LabelsSchema.optional(),
    priority: TicketPrioritySchema.optional(),
  }),
  /** Only a ticket in `BACKLOG` or `READY` with no open run; never an owner-set type. */
  update_ticket: z
    .strictObject({
      ticketKey: TicketKeySchema,
      title: TicketSchema.shape.title.optional(),
      description: TicketSchema.shape.description.optional(),
      labels: LabelsSchema.optional(),
    })
    .refine(
      (v) => v.title !== undefined || v.description !== undefined || v.labels !== undefined,
      'change at least one of title, description or labels',
    ),
  move_ticket: z.strictObject({ ticketKey: TicketKeySchema, to: LeadChatMoveTargetSchema }),
  /** A comment with author `lead`. */
  comment_ticket: z.strictObject({
    ticketKey: TicketKeySchema,
    text: z.string().trim().min(1).max(LEAD_CHAT_COMMENT_MAX_CHARS),
  }),
  /** A durable question with no run, for an answer after the chat has ended (ADR-0044 §2 caps). */
  ask_owner: z.strictObject({
    question: ProjectLeadQuestionTextSchema,
    ticketKey: TicketKeySchema.optional(),
  }),
  /** Shows a Start card; it starts nothing. The owner's Approve makes the start request. */
  queue_ticket: z.strictObject({
    ticketKey: TicketKeySchema,
    playbook: PlaybookRefSchema.optional(),
  }),
  /**
   * Reads one playbook as `propose_workflow_change` needs it: its complete version 3 graph as JSON,
   * with its name, description, ticket types and `updatedAt`. Answered whole (at most
   * `LEAD_CHAT_PLAYBOOK_ANSWER_BYTES`) or refused, never cut.
   */
  view_playbook: z.strictObject({ playbook: PlaybookRefSchema }),
  /** The `noteUpdates` of `yield_lead`, with the same caps. */
  update_notes: z.strictObject({
    noteUpdates: z.array(ProjectLeadNoteUpdateSchema).min(1).max(PROJECT_LEAD_MAX_NOTE_UPDATES),
  }),
  /**
   * A complete version 3 graph for one playbook (`playbook`: its id or name), or for a new one
   * (`playbook: null`, with `name`). Saved only on the owner's Approve, through the playbook
   * service; the server validates it as the Workflow page does.
   */
  propose_workflow_change: z
    .strictObject({
      playbook: PlaybookRefSchema.nullable(),
      graph: WorkflowGraphV3Schema,
      name: PlaybookNameSchema.optional(),
      description: PlaybookDescriptionSchema.optional(),
      ticketTypes: PlaybookTicketTypesSchema.optional(),
      summary: z.string().trim().min(1).max(WORKFLOW_PROPOSAL_SUMMARY_MAX_CHARS),
    })
    .refine((v) => v.playbook !== null || v.name !== undefined, {
      path: ['name'],
      message: 'a new playbook needs a name',
    }),
} as const;
export type LeadChatOwnToolName = keyof typeof LeadChatOwnToolInputs;
export const LEAD_CHAT_OWN_TOOL_NAMES = Object.keys(LeadChatOwnToolInputs) as LeadChatOwnToolName[];

/**
 * The assistant's tools (ADR-0035 §3) that the chat keeps, with their own schemas. Listed here,
 * not taken from `ASSISTANT_TOOL_NAMES`, so the chat set and `LeadChatToolInputs` cannot drift: a
 * test checks that the two lists are equal, and a new assistant tool fails it until it is added
 * here with its schema.
 */
export const LEAD_CHAT_ASSISTANT_TOOL_NAMES = [
  'ticket_status',
  'project_info',
  'propose_skill',
  'propose_agent',
  'code_map',
] as const satisfies readonly LeadToolName[];
export type LeadChatAssistantToolName = (typeof LEAD_CHAT_ASSISTANT_TOOL_NAMES)[number];

/** Every tool of the chat: the assistant's first, then its own. */
export const LEAD_CHAT_TOOL_NAMES: readonly LeadChatToolName[] = [
  ...LEAD_CHAT_ASSISTANT_TOOL_NAMES,
  ...LEAD_CHAT_OWN_TOOL_NAMES,
];
export type LeadChatToolName = LeadChatAssistantToolName | LeadChatOwnToolName;

/**
 * The chat's tools for an agent's spec: the whole set for an `assistant` agent whose spec carries
 * `leadChatTools`, nothing otherwise. Both adapters call this, so they cannot disagree.
 */
export function leadChatToolsOf(
  spec: Pick<ManagedAgentSpec, 'kind' | 'leadChatTools'>,
): readonly LeadChatToolName[] {
  return spec.kind === 'assistant' && spec.leadChatTools !== undefined ? LEAD_CHAT_TOOL_NAMES : [];
}

export function isLeadChatTool(name: string): name is LeadChatToolName {
  return (LEAD_CHAT_TOOL_NAMES as readonly string[]).includes(name);
}

export function isLeadChatOwnTool(name: string): name is LeadChatOwnToolName {
  return (LEAD_CHAT_OWN_TOOL_NAMES as readonly string[]).includes(name);
}

/** The input schema of each chat tool: the assistant's from `LeadToolInputs`, the rest from here. */
export const LeadChatToolInputs = {
  ticket_status: LeadToolInputs.ticket_status,
  project_info: LeadToolInputs.project_info,
  propose_skill: LeadToolInputs.propose_skill,
  propose_agent: LeadToolInputs.propose_agent,
  code_map: LeadToolInputs.code_map,
  ...LeadChatOwnToolInputs,
} as const satisfies Record<LeadChatToolName, z.ZodType>;

/**
 * Executes one chat tool call; returns text for the model. The server checks every call.
 *
 * The handler must parse `input` with `LeadChatToolInputs[name]` itself. The adapters offer the
 * schemas' shapes only: the Claude SDK rebuilds a plain object from `.shape`, and JSON Schema
 * cannot carry a refinement, so `update_ticket`'s "at least one field" and
 * `propose_workflow_change`'s "a new playbook needs a name" reach the handler unchecked.
 */
export type LeadChatToolHandler = (name: LeadChatToolName, input: unknown) => Promise<string>;

/**
 * What the model is told about the chat's own tools, in one place for both adapters. The
 * assistant's tools keep the adapters' own words (`LeadToolName` descriptions).
 */
export const LEAD_CHAT_OWN_TOOL_DESCRIPTIONS: Readonly<Record<LeadChatOwnToolName, string>> = {
  create_ticket: `Create a ticket in the Backlog: a title, and optionally a type (feature, bug, chore or harness), a description, labels (up to 10) and a priority. Leave the type out when the owner did not say it; you can propose one later. At most ${LEAD_CHAT_MAX_TICKETS_PER_SESSION} tickets per chat and ${LEAD_CHAT_MAX_TICKETS_PER_DAY} per day. It starts nothing.`,
  update_ticket:
    'Change the title, description or labels of a ticket in Backlog or Ready that has no open run. Refused for a ticket that is running or done.',
  move_ticket:
    'Move a ticket between Backlog and Ready. Nothing else: a run moves a ticket forward, and only the owner finishes or cancels one.',
  comment_ticket: `Add a comment to a ticket as the lead, at most ${LEAD_CHAT_COMMENT_MAX_CHARS} characters. At most ${LEAD_CHAT_MAX_COMMENTS_PER_TICKET} per ticket in one chat.`,
  ask_owner: `Leave the owner a question that stays after this chat ends (at most ${PROJECT_LEAD_QUESTION_MAX_CHARS} characters, optionally about one ticket). At most ${PROJECT_LEAD_MAX_OPEN_QUESTIONS} questions are open at once. Ask in the chat itself when the owner is here.`,
  queue_ticket:
    "Offer to start a ticket: the owner sees a Start card with the playbook and the capacity, and the ticket is queued only when they approve it. It starts nothing by itself. Optional playbook: a playbook's name or id.",
  view_playbook: `Read one playbook (its name or id) as propose_workflow_change needs it: the complete version 3 graph as JSON, its name, description, ticket types and when it was last saved. Answered whole, at most ${LEAD_CHAT_PLAYBOOK_ANSWER_BYTES / 1024} KiB, or refused; never cut.`,
  update_notes: `Change your notes, the memory later turns read: at most ${PROJECT_LEAD_MAX_NOTE_UPDATES} changes ({op:"add",text,sources?}, {op:"replace",noteId,text} or {op:"remove",noteId}). Notes are visible to the owner. Write short, plain facts and decisions, never secrets, quotes or file contents.`,
  propose_workflow_change: `Propose a change to one playbook: its name or id (or null and a name for a new one), the complete version 3 graph as view_playbook shows it (read it first and change only what the owner asked), and a summary of at most ${WORKFLOW_PROPOSAL_SUMMARY_MAX_CHARS} characters. The owner sees the change as a before and after diff and saves it with Approve; nothing is saved before that. An invalid graph is refused with the reason. You cannot change the autonomy mode, which playbooks the lead may choose, the default playbook or the capacity.`,
};
