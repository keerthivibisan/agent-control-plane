/**
 * Synthetic, test-only lead chat DTOs (ADR-0047): the session, the board lines, a Start card and
 * workflow proposals. Every builder parses its output with the @acp/core/api schema, so a fixture
 * that drifts from the contract fails loudly. Names, tickets and sentences are invented. Never
 * import this from src/.
 */
import {
  LeadChatBoardActionDtoSchema,
  LeadChatProposalDtoSchema,
  LeadChatSessionDtoSchema,
  LeadChatStartCardDtoSchema,
  LeadQueueDtoSchema,
  WorkflowProposalDtoSchema,
  type CapacityDto,
  type LeadChatBoardActionDto,
  type LeadChatProposalDto,
  type LeadChatSessionDto,
  type LeadChatStartCardDto,
  type LeadQueueDto,
  type WorkflowDiff,
  type WorkflowProposalDto,
} from '@acp/core/api';

export const CHAT_PROJECT = 'p-assist';
const AT = '2026-12-31T09:00:00.000Z';

export function session(over: Partial<LeadChatSessionDto> = {}): LeadChatSessionDto {
  return LeadChatSessionDtoSchema.parse({
    id: 's-1',
    projectId: CHAT_PROJECT,
    provider: 'claude-code',
    model: 'sonnet',
    effort: 'medium',
    mode: 'approve',
    status: 'ready',
    failure: null,
    budget: { used: 12_000, limit: 300_000 },
    startedAt: AT,
    ...over,
  });
}

export function proposal(over: Partial<LeadChatProposalDto> = {}): LeadChatProposalDto {
  return LeadChatProposalDtoSchema.parse({
    id: 'pr-1',
    kind: 'skill',
    slug: 'api-tests',
    path: '.claude/skills/api-tests/SKILL.md',
    content: '---\nname: api-tests\n---\nRun the API tests.\n',
    replace: false,
    state: 'pending',
    problem: null,
    ...over,
  });
}

export function boardAction(over: Partial<LeadChatBoardActionDto> = {}): LeadChatBoardActionDto {
  return LeadChatBoardActionDtoSchema.parse({
    kind: 'created',
    ticketKey: 'WEB-14',
    summary: 'Created WEB-14: Export tickets as CSV',
    ...over,
  });
}

export function startCard(over: Partial<LeadChatStartCardDto> = {}): LeadChatStartCardDto {
  return LeadChatStartCardDtoSchema.parse({
    id: 'card-1',
    ticketKey: 'WEB-27',
    playbookId: 'pb-bugfix',
    playbookName: 'Bug fix',
    capacity: '2 of 4 slots in use: 16 GB memory, 8 cores, Docker',
    state: 'pending',
    requestId: null,
    runId: null,
    problem: null,
    ...over,
  });
}

const EMPTY_DIFF: WorkflowDiff = {
  playbook: [],
  blocks: { added: [], removed: [], changed: [] },
  arrows: { added: [], removed: [] },
  limits: [],
  flowBefore: [],
  flowAfter: [],
  weakensFloor: [],
};

/** A change with something of each kind and nothing that weakens the floor. */
export const SAFE_DIFF: WorkflowDiff = {
  ...EMPTY_DIFF,
  playbook: [{ field: 'ticketTypes', before: 'Features, Bugs, Chores', after: 'Features, Bugs' }],
  blocks: {
    added: [{ id: 'b-sec', label: 'Security reviewer (review)' }],
    removed: [],
    changed: [
      {
        id: 'b-test',
        label: 'Tester',
        fields: [
          { field: 'required', before: 'Optional', after: 'Required' },
          { field: 'runsFor', before: 'Bugs', after: 'Bugs and features' },
        ],
      },
      {
        id: 'b-impl',
        label: 'Implementer',
        fields: [{ field: 'model', before: 'sonnet', after: 'opus' }],
      },
    ],
  },
  arrows: {
    added: [
      'Planner sends the plan to Security reviewer',
      'Security reviewer sends findings back to Implementer when it finds a problem',
    ],
    removed: [],
  },
  limits: [{ field: 'Review rounds', before: '3', after: '2' }],
  flowBefore: [
    'The planner writes the plan and you approve it.',
    'The implementer builds the change.',
    'The reviewer checks it and may send it back.',
    'The tester runs the tests on bugs.',
  ],
  flowAfter: [
    'The planner writes the plan and you approve it.',
    'The implementer builds the change.',
    'The security reviewer checks it and may send it back.',
    'The reviewer checks it and may send it back.',
    'The tester runs the tests on bugs and features.',
  ],
};

/** A change that removes a Checks block and makes the tester optional: needs the second confirmation. */
export const WEAKENING_DIFF: WorkflowDiff = {
  ...EMPTY_DIFF,
  blocks: {
    added: [],
    removed: [{ id: 'b-checks', label: 'Checks (harness)' }],
    changed: [
      {
        id: 'b-test',
        label: 'Tester',
        fields: [{ field: 'required', before: 'Required', after: 'Optional' }],
      },
    ],
  },
  arrows: { added: [], removed: ['Implementer sends the change to Checks'] },
  flowBefore: [
    'The implementer builds the change.',
    'The project’s checks run.',
    'The tester runs the tests.',
  ],
  flowAfter: ['The implementer builds the change.', 'The tester runs the tests when it can.'],
  weakensFloor: [
    {
      kind: 'checks-removed',
      words: 'The project’s checks would no longer run on this playbook’s tickets.',
    },
    {
      kind: 'made-optional',
      words: 'The tester becomes optional, so a run can finish without it.',
    },
  ],
};

export function workflowProposal(over: Partial<WorkflowProposalDto> = {}): WorkflowProposalDto {
  return WorkflowProposalDtoSchema.parse({
    id: 'wf-1',
    playbookId: 'pb-default',
    playbookName: 'Default',
    summary:
      'Adds a security reviewer for changes that touch sign-in, makes the tester required for bugs and features, and lowers the review rounds to two.',
    diff: SAFE_DIFF,
    baseUpdatedAt: AT,
    state: 'pending',
    problem: null,
    ...over,
  });
}

export function capacity(over: Partial<CapacityDto> = {}): CapacityDto {
  return {
    backend: 'docker',
    ceiling: 4,
    machineBound: 'memory',
    projectCap: null,
    slots: 4,
    usedOnMachine: 3,
    inUse: { host: 0, docker: 3, vm: 0 },
    usedInProject: 3,
    free: 1,
    resumesWaiting: 0,
    bound: 'memory',
    hold: null,
    setting: 'auto',
    summary: '3 of 4 slots in use: 16 GB memory, 8 cores, Docker',
    facts: {
      totalMemoryBytes: 17_179_869_184,
      availableMemoryBytes: 6_442_450_944,
      cpuCount: 8,
      cpuSpeedMhz: 3200,
      load1: 1.2,
      freeDiskBytes: 200_000_000_000,
    },
    measuredAt: AT,
    ...over,
  };
}

export function leadQueue(queued = 2, cap: Partial<CapacityDto> = {}): LeadQueueDto {
  const request = (n: number) => ({
    id: `req-${n}`,
    ticketId: `t-${n}`,
    ticketKey: `WEB-${30 + n}`,
    ticketTitle: `Queued ticket ${n}`,
    state: 'queued' as const,
    origin: 'chat' as const,
    runId: null,
    admittedBy: null,
    reason: null,
    createdAt: AT,
  });
  return LeadQueueDtoSchema.parse({
    projectId: CHAT_PROJECT,
    resumes: [],
    queued: Array.from({ length: queued }, (_, n) => request(n + 1)),
    admitted: [],
    capacity: capacity(cap),
  });
}
