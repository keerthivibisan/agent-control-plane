import type { ProjectLeadNote, ProjectLeadQuestion } from '@acp/core';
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
  /** Owner answers this batch carries (stored question and answer; owner-visible rows). */
  answers?: readonly ProjectLeadQuestion[];
  /** The lead's own open questions, so it does not ask them again. */
  openQuestions?: readonly ProjectLeadQuestion[];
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
    `This turn serves one run: runId ${input.runId}, of ticket ${input.ticketId}. Pass that runId to every ticket tool.`,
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
