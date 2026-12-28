/**
 * Synthetic, test-only standing project lead responses (ADR-0044). Every builder parses its output
 * with the @acp/core/api schema, so a fixture that drifts from the contract fails loudly. Ids,
 * questions and notes are invented. Never import this from src/.
 */
import {
  ProjectLeadDtoSchema,
  ProjectLeadTurnDtoSchema,
  type ProjectLeadDto,
  type ProjectLeadTurnDto,
} from '@acp/core/api';
import { PROJECT_ID } from './project-setup';

export const LEAD_AT = '2026-12-26T09:00:00.000Z';

/** A lead that is off, in a project with a VM, on a server that dispatches. `over` changes a field. */
export function lead(over: Partial<ProjectLeadDto> = {}): ProjectLeadDto {
  return ProjectLeadDtoSchema.parse({
    projectId: PROJECT_ID,
    enabled: false,
    dispatch: 'enabled',
    state: 'idle',
    needsContinue: false,
    flowIssues: [],
    hasVm: true,
    notes: [],
    notesBytes: 0,
    notesMaxBytes: 8192,
    openQuestions: [],
    queue: {
      queuedEvents: 0,
      claimedEvents: 0,
      blockedEvents: 0,
      queuedTickets: 0,
      admittedTicketId: null,
    },
    latestTurn: null,
    turns: [],
    ...over,
  });
}

/** A lead that is on. */
export function leadOn(over: Partial<ProjectLeadDto> = {}): ProjectLeadDto {
  return lead({ enabled: true, ...over });
}

export function turn(over: Partial<ProjectLeadTurnDto> = {}): ProjectLeadTurnDto {
  return ProjectLeadTurnDtoSchema.parse({
    id: 'turn-1',
    state: 'yielded',
    generation: 1,
    runId: 'run-1',
    startedAt: LEAD_AT,
    endedAt: LEAD_AT,
    interruptReason: null,
    usage: null,
    ...over,
  });
}

export function usage(
  tokens: {
    input: number | null;
    output: number | null;
    cacheCreation: number | null;
    cacheRead: number | null;
  },
  recordCount = 2,
) {
  return {
    tokens,
    recordCount,
    recordsWithUnavailable: { input: 0, output: 0, cacheCreation: 0, cacheRead: 0 },
    provenance: 'derived' as const,
  };
}

export const question = (over: Partial<ProjectLeadDto['openQuestions'][number]> = {}) => ({
  id: 'q-1',
  ticketId: 'ticket-1',
  runId: 'run-1',
  askedByAgentRunId: null,
  recipient: 'owner' as const,
  question: 'Should dark mode follow the system setting?',
  state: 'open' as const,
  answer: null,
  delivery: 'pending' as const,
  createdAt: LEAD_AT,
  answeredAt: null,
  ...over,
});

export const note = (over: Partial<ProjectLeadDto['notes'][number]> = {}) => ({
  id: 'n-1',
  text: 'The app keeps its colors in one theme file.',
  author: 'lead' as const,
  sources: [],
  createdAt: LEAD_AT,
  updatedAt: LEAD_AT,
  ...over,
});
