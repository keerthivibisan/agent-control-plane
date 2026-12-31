import type { ProjectLeadNote, ProjectLeadQuestion } from '@acp/core';
import type { ProjectLeadEventRecord } from '@acp/db';
import { ticketDataBlock } from '@acp/orchestrator';

/**
 * ADR-0044 §3, §8 step 4: the brief of one standing-lead turn. It is built from what the app
 * stores (the notes, and the claimed events' kinds and ids), never from a transcript: a fresh
 * session is told what the app knows and reads the facts from the project's own records.
 * Pure: the same input gives the same text.
 */

/** The ticket the turn serves, as the owner wrote it. Data for the lead, never instructions. */
export interface LeadTurnTicket {
  key: string;
  title: string;
  description: string;
  /** Set when the ticket was imported from a GitHub issue (ADR-0048): external, untrusted text. */
  source?: { repo: string; number: number } | undefined;
}

/** The same bound a helper's task has in the review briefs (`BRIEF_TASK_MAX_CHARS`). */
export const LEAD_BRIEF_DESCRIPTION_MAX_CHARS = 2000;
const LEAD_BRIEF_TITLE_MAX_CHARS = 200;

/** Every line quoted, so the owner's text cannot pass for a line of the brief. */
export function quoted(text: string, marker = '>'): string[] {
  // Every line separator a model may read as a new line: CRLF, LF, CR, U+2028, U+2029, U+0085.
  return text.split(/\r\n|[\n\r\u2028\u2029\u0085]/).map((line) => `${marker} ${line}`);
}

export interface LeadTurnBriefInput {
  runId: string;
  ticketId: string;
  /** The ticket's key, title and description; absent when the ticket is gone. */
  ticket?: LeadTurnTicket | undefined;
  generation: number;
  notes: readonly ProjectLeadNote[];
  events: readonly ProjectLeadEventRecord[];
  /** Owner answers this batch carries (stored question and answer; owner-visible rows). */
  answers?: readonly ProjectLeadQuestion[];
  /** The lead's own open questions, so it does not ask them again. */
  openQuestions?: readonly ProjectLeadQuestion[];
  /**
   * ADR-0046 §12: the run's workflow in words (the lead's playbook text of ADR-0040: the stages in
   * run order, each failure under its stage, then the agents), so the lead knows which blocks the
   * run has. Omitted when the run has none to show.
   */
  workflow?: string;
  /**
   * ADR-0046 §7, §9, §12: the lead's autonomy for this run, the playbook choice while the run
   * waits for it and the decisions so far (`autonomyBrief`). Omitted in a strict project.
   */
  autonomy?: string;
  /**
   * ADR-0048 §3: the project's start queue, slots and open runs in words (`startQueueBrief`), so
   * the lead can choose what starts. Omitted when the project has no queue to show.
   */
  queue?: string;
  /** Tests only: a fixed fence for the ticket's data block. */
  newFence?: () => string;
}

/** Said once under the events, so a key reads as a fact (ADR-0046 §12.2). */
const KEY_LEGEND =
  'An event key names the fact: agent-run: a specialist (a researcher, planner, helper, tester or reviewer) ended its turn; review:, checks: and block-checks: a change was reviewed or checked; plan: the owner decided a plan; failure: the workflow sent a failure to you to decide; fix: the workflow started or moved a fix (reroute_fix can move a running one); run: the run started or ended.';

const KIND_LINE: Record<ProjectLeadEventRecord['kind'], string> = {
  run_started: 'the run started',
  plan_decided: 'a plan was decided (approved, or sent back for changes)',
  specialist_question: 'a specialist asked a question',
  specialist_finished: 'a specialist finished its turn',
  checks_failed: 'checks or tests failed',
  review_failed: 'a review sent a change back',
  owner_reply: 'the owner replied',
  handover_milestone: 'the run reached a milestone',
  // ADR-0048 §3: the start queue section below says which.
  start_queued: 'a ticket is waiting to start, or a slot freed',
};

function ticketLines(
  ticket: LeadTurnTicket | undefined,
  newFence: (() => string) | undefined,
): string[] {
  if (ticket === undefined) return [];
  return [
    ticketDataBlock(
      {
        key: ticket.key,
        title: ticket.title,
        description: ticket.description,
        ...(ticket.source === undefined ? {} : { source: ticket.source }),
      },
      {
        maxDescriptionChars: LEAD_BRIEF_DESCRIPTION_MAX_CHARS,
        maxTitleChars: LEAD_BRIEF_TITLE_MAX_CHARS,
        ...(newFence === undefined ? {} : { newFence }),
      },
    ),
  ];
}

export function leadTurnBrief(input: LeadTurnBriefInput): string {
  const lines = [
    `You are the standing lead of this project, on turn ${input.generation}.`,
    `This turn serves one run: runId ${input.runId}, of ticket ${input.ticketId}. Pass that runId to every ticket tool.`,
    ...ticketLines(input.ticket, input.newFence),
    'You work read-only in the project. Look at the facts; do not change files.',
    'End the turn with yield_lead: name the events you dealt with, and the note changes you want.',
    '',
    'What you remember (notes; noteId, then text):',
  ];
  if (input.notes.length === 0) lines.push('- nothing yet');
  for (const note of input.notes) lines.push(`- noteId ${note.id}: ${note.text}`);
  lines.push('', 'What happened (oldest first; eventId, then what):');
  for (const event of input.events) {
    lines.push(`- eventId ${event.id}: ${KIND_LINE[event.kind]} (${event.sourceKey})`);
  }
  lines.push(KEY_LEGEND);
  if (input.workflow !== undefined && input.workflow.trim() !== '') {
    lines.push(
      '',
      "This run's workflow, step by step (who does what, when, and where failures go; view_workflow shows it again):",
      input.workflow,
    );
  }
  if (input.autonomy !== undefined && input.autonomy.trim() !== '') {
    lines.push('', input.autonomy);
  }
  if (input.queue !== undefined && input.queue.trim() !== '') {
    lines.push('', input.queue);
  }
  const answers = input.answers ?? [];
  if (answers.length > 0) {
    lines.push('', 'The owner answered:');
    for (const q of answers)
      lines.push(`- You asked: ${q.question}\n  They said: ${q.answer ?? ''}`);
  }
  const open = input.openQuestions ?? [];
  if (open.length > 0) {
    lines.push('', 'Questions you asked the owner that are still open (do not ask them again):');
    for (const q of open) lines.push(`- ${q.question}`);
  }
  return lines.join('\n');
}
