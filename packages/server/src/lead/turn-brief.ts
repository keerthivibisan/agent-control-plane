import type { ProjectLeadNote } from '@acp/core';
import type { ProjectLeadEventRecord } from '@acp/db';

/**
 * ADR-0044 §3, §8 step 4: the brief of one standing-lead turn. It is built from what the app
 * stores (the notes, and the claimed events' kinds and ids), never from a transcript: a fresh
 * session is told what the app knows and reads the facts from the project's own records.
 * Pure: the same input gives the same text.
 */

export interface LeadTurnBriefInput {
  runId: string;
  ticketId: string;
  generation: number;
  notes: readonly ProjectLeadNote[];
  events: readonly ProjectLeadEventRecord[];
}

const KIND_LINE: Record<ProjectLeadEventRecord['kind'], string> = {
  run_started: 'the run started',
  plan_decided: 'a plan was decided',
  specialist_question: 'a specialist asked a question',
  specialist_finished: 'a specialist finished its turn',
  checks_failed: 'checks failed',
  review_failed: 'a review sent a change back',
  owner_reply: 'the owner replied',
  handover_milestone: 'the run reached a milestone',
};

export function leadTurnBrief(input: LeadTurnBriefInput): string {
  const lines = [
    `You are the standing lead of this project, on turn ${input.generation}.`,
    `This turn serves one run: ${input.runId}, of ticket ${input.ticketId}.`,
    'You work read-only in the project. Look at the facts; do not change files.',
    '',
    'What you remember (notes):',
  ];
  if (input.notes.length === 0) lines.push('- nothing yet');
  for (const note of input.notes) lines.push(`- ${note.text}`);
  lines.push('', 'What happened (oldest first):');
  for (const event of input.events) {
    lines.push(`- #${event.sequence} ${KIND_LINE[event.kind]} (${event.sourceKey})`);
  }
  return lines.join('\n');
}
