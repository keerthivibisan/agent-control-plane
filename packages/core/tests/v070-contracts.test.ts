// Synthetic data only: the 0.7.0 contracts of ADR-0047 (the lead's chat) and ADR-0048 (concurrent
// tickets, capacity, ticket sources and intake). Pure schemas and functions; nothing runs.
import { describe, expect, it } from 'vitest';
import {
  ProjectLeadResumeActionSchema,
  HOLD_RELEASE_LOAD_RATIO,
  MIN_HOLD_MS,
  ASSISTANT_TOOL_NAMES,
  ConcurrentTicketsSettingSchema,
  DISK_RESERVE_BYTES,
  HostFactsSchema,
  IntakeSettingsSchema,
  LEAD_CHAT_ASSISTANT_TOOL_NAMES,
  LEAD_CHAT_PLAYBOOK_ANSWER_BYTES,
  LEAD_CHAT_OWN_TOOL_DESCRIPTIONS,
  LEAD_CHAT_OWN_TOOL_NAMES,
  LEAD_CHAT_TOOL_NAMES,
  LEAD_ROLE_TOOL_NAMES,
  LEAD_TOOL_NAMES,
  LeadChatToolInputs,
  PROJECT_LEAD_EVENT_KINDS,
  ProjectAgentSetupSchema,
  ProjectLeadStartRequestSchema,
  RUN_MEMORY_BYTES,
  STANDING_LEAD_TOOL_NAMES,
  START_TICKET_READY_DESCRIPTION,
  StandingLeadToolInputs,
  StartTicketInputSchema,
  StartTicketQueuedInputSchema,
  TicketSourceSchema,
  GitHubRepoNameSchema,
  NO_TICKETS_IN_USE,
  isLeadChatTool,
  leadMayStartReadyTickets,
  standingLeadOwnToolDescriptionOf,
  standingLeadToolInputOf,
  startTicketModeFor,
  leadChatToolsOf,
  standingLeadToolsFor,
  standingLeadToolsOf,
  ticketCapacity,
  workflowTemplateV3,
  type CapacityInUse,
  type HostFacts,
} from '../src/index.js';
import {
  ApplyWorkflowProposalRequestSchema,
  AssistantSessionDtoSchema,
  AssistantStreamEventSchema,
  CapacityDtoSchema,
  GitHubIssueDtoSchema,
  GitHubIssueListDtoSchema,
  ImportIssuesRequestSchema,
  ImportIssuesResultDtoSchema,
  LeadChatBoardActionDtoSchema,
  LeadChatStartCardDtoSchema,
  LeadChatSessionDtoSchema,
  LeadChatStreamEventSchema,
  PutIntakeRequestSchema,
  ResumeQueuedDtoSchema,
  ResumeRequestDtoSchema,
  UpdateProjectSetupRequestSchema,
  WorkflowProposalDtoSchema,
  type WorkflowDiff,
} from '../src/api/index.js';

const GIB = 1024 ** 3;
const NOW = '2026-12-30T12:00:00.000Z';

describe('the lead chat tools (ADR-0047 §4, §6)', () => {
  it('are the assistant’s tools and the chat’s own, none of them a run lead’s', () => {
    expect([...LEAD_CHAT_TOOL_NAMES]).toEqual([
      ...ASSISTANT_TOOL_NAMES,
      ...LEAD_CHAT_OWN_TOOL_NAMES,
    ]);
    expect([...LEAD_CHAT_OWN_TOOL_NAMES]).toEqual([
      'create_ticket',
      'update_ticket',
      'move_ticket',
      'comment_ticket',
      'ask_owner',
      'queue_ticket',
      'view_playbook',
      'update_notes',
      'propose_workflow_change',
    ]);
    // The assistant's part is listed literally in the chat contract (review of P1, finding 9): a
    // new assistant tool fails here until it is added there with its schema.
    expect([...LEAD_CHAT_ASSISTANT_TOOL_NAMES]).toEqual([...ASSISTANT_TOOL_NAMES]);
    for (const name of LEAD_CHAT_TOOL_NAMES) {
      expect(LeadChatToolInputs[name], name).toBeDefined();
      // A run's own lead is never offered a board tool (its set is unchanged by ADR-0047). The
      // review loop's `ask_owner` shares only the name: its schema is another (below).
      if (!(ASSISTANT_TOOL_NAMES as readonly string[]).includes(name) && name !== 'ask_owner') {
        expect(LEAD_ROLE_TOOL_NAMES as readonly string[]).not.toContain(name);
      }
    }
    for (const name of LEAD_CHAT_OWN_TOOL_NAMES) {
      expect(LEAD_CHAT_OWN_TOOL_DESCRIPTIONS[name].length, name).toBeGreaterThan(20);
    }
    // No run tool, and no tool that starts anything by itself.
    for (const name of ['merge_change', 'message_agent', 'yield_lead', 'start_ticket']) {
      expect(isLeadChatTool(name), name).toBe(false);
    }
    // The chat's `ask_owner` is not the review loop's: a question, no agentId.
    expect(LEAD_TOOL_NAMES).toContain('ask_owner');
    expect(Object.keys(LeadChatToolInputs.ask_owner.shape)).toEqual(['question', 'ticketKey']);
  });

  it('are offered only to an assistant whose spec carries the chat handler', () => {
    const handler = () => Promise.resolve('');
    expect(leadChatToolsOf({ kind: 'assistant', leadChatTools: handler })).toEqual(
      LEAD_CHAT_TOOL_NAMES,
    );
    expect(leadChatToolsOf({ kind: 'assistant' })).toEqual([]);
    expect(leadChatToolsOf({ kind: 'lead', leadChatTools: handler })).toEqual([]);
  });

  it('create a Backlog ticket with the board’s limits, and refuse unknown fields', () => {
    const create = LeadChatToolInputs.create_ticket;
    expect(create.safeParse({ title: 'Add login' }).success).toBe(true);
    expect(
      create.safeParse({ title: 'Add login', type: 'bug', labels: ['auth'], priority: 'high' })
        .success,
    ).toBe(true);
    expect(create.safeParse({ title: '' }).success).toBe(false);
    expect(create.safeParse({ title: 'x'.repeat(201) }).success).toBe(false);
    expect(create.safeParse({ title: 'x', labels: Array(11).fill('a') }).success).toBe(false);
    expect(create.safeParse({ title: 'x', status: 'ACTIVE' }).success).toBe(false);
    expect(create.safeParse({ title: 'x', type: 'epic' }).success).toBe(false);
  });

  it('move only between Backlog and Ready, and update at least one field', () => {
    const move = LeadChatToolInputs.move_ticket;
    expect(move.safeParse({ ticketKey: 'ABC-1', to: 'READY' }).success).toBe(true);
    for (const to of ['ACTIVE', 'DONE', 'CANCELLED']) {
      expect(move.safeParse({ ticketKey: 'ABC-1', to }).success, to).toBe(false);
    }
    expect(move.safeParse({ ticketKey: 'abc-1', to: 'READY' }).success).toBe(false);
    const update = LeadChatToolInputs.update_ticket;
    expect(update.safeParse({ ticketKey: 'ABC-1' }).success).toBe(false);
    expect(update.safeParse({ ticketKey: 'ABC-1', title: 'New' }).success).toBe(true);
    expect(update.safeParse({ ticketKey: 'ABC-1', type: 'bug' }).success).toBe(false);
  });

  it('cap comments, questions and note changes', () => {
    const comment = LeadChatToolInputs.comment_ticket;
    expect(comment.safeParse({ ticketKey: 'ABC-1', text: 'x'.repeat(4000) }).success).toBe(true);
    expect(comment.safeParse({ ticketKey: 'ABC-1', text: 'x'.repeat(4001) }).success).toBe(false);
    const ask = LeadChatToolInputs.ask_owner;
    expect(ask.safeParse({ question: 'Which database?' }).success).toBe(true);
    expect(ask.safeParse({ question: 'x'.repeat(1001) }).success).toBe(false);
    expect(ask.safeParse({ question: 'Hi\u001b[31m' }).success).toBe(false);
    expect(ask.safeParse({ question: 'Hi', runId: 'r' }).success).toBe(false);
    const notes = LeadChatToolInputs.update_notes;
    const add = { op: 'add', text: 'We use Postgres.' };
    expect(notes.safeParse({ noteUpdates: [add] }).success).toBe(true);
    expect(notes.safeParse({ noteUpdates: [] }).success).toBe(false);
    expect(notes.safeParse({ noteUpdates: Array(11).fill(add) }).success).toBe(false);
  });

  it('queue a ticket without starting it: a key and an optional playbook only', () => {
    const queue = LeadChatToolInputs.queue_ticket;
    expect(queue.safeParse({ ticketKey: 'ABC-1' }).success).toBe(true);
    expect(queue.safeParse({ ticketKey: 'ABC-1', playbook: 'Bug fix' }).success).toBe(true);
    expect(queue.safeParse({ ticketKey: 'ABC-1', approve: true }).success).toBe(false);
  });

  it('read one playbook whole, by name or id, before proposing a change to it', () => {
    const view = LeadChatToolInputs.view_playbook;
    expect(view.safeParse({ playbook: 'Bug fix' }).success).toBe(true);
    expect(view.safeParse({}).success).toBe(false);
    expect(view.safeParse({ playbook: 'Bug fix', runId: 'r' }).success).toBe(false);
    // Any graph the Workflow page accepts (a 256 KiB body) can be read whole.
    expect(LEAD_CHAT_PLAYBOOK_ANSWER_BYTES).toBe(256 * 1024);
    expect(LEAD_CHAT_OWN_TOOL_DESCRIPTIONS.view_playbook).toContain('never cut');
    expect(LEAD_CHAT_OWN_TOOL_DESCRIPTIONS.propose_workflow_change).toContain('view_playbook');
  });

  it('propose a whole graph with a summary, never the lead’s own authority', () => {
    const propose = LeadChatToolInputs.propose_workflow_change;
    const graph = workflowTemplateV3('reviewer-helper-loop');
    const base = { playbook: 'Default workflow', graph, summary: 'Add a tester.' };
    expect(propose.safeParse(base).success).toBe(true);
    expect(propose.safeParse({ ...base, playbook: null }).success).toBe(false);
    expect(propose.safeParse({ ...base, playbook: null, name: 'Careful' }).success).toBe(true);
    expect(propose.safeParse({ ...base, summary: 'x'.repeat(301) }).success).toBe(false);
    for (const field of ['selectableByLead', 'leadAutonomy', 'default', 'concurrentTickets']) {
      expect(propose.safeParse({ ...base, [field]: true }).success, field).toBe(false);
    }
    expect(propose.safeParse({ ...base, graph: { ...graph, version: 2 } }).success).toBe(false);
  });
});

describe('start_ticket (ADR-0048 §3)', () => {
  it('takes only a queued request in its default form: no ticketId at all', () => {
    const start = StandingLeadToolInputs.start_ticket;
    expect(start).toBe(StartTicketQueuedInputSchema);
    expect(Object.keys(start.shape)).toEqual(['requestId', 'reason']);
    expect(start.safeParse({ requestId: 'req-1', reason: 'Oldest first.' }).success).toBe(true);
    expect(start.safeParse({ ticketId: 't-1', reason: 'x' }).success).toBe(false);
    expect(start.safeParse({ requestId: 'r', ticketId: 't', reason: 'x' }).success).toBe(false);
    expect(start.safeParse({ requestId: 'r' }).success).toBe(false);
    expect(start.safeParse({ requestId: 'r', reason: 'x', runId: 'run-1' }).success).toBe(false);
    for (const mode of [undefined, 'queued'] as const) {
      expect(standingLeadToolInputOf('start_ticket', mode)).toBe(StartTicketQueuedInputSchema);
      const words = standingLeadOwnToolDescriptionOf('start_ticket', mode);
      expect(words).not.toContain('ticketId');
    }
  });

  it('takes a queued request or a READY ticket in Full auto, never both or neither', () => {
    const start = standingLeadToolInputOf('start_ticket', 'queued-or-ready');
    expect(start).toBe(StartTicketInputSchema);
    expect(start.safeParse({ requestId: 'req-1', reason: 'Oldest first.' }).success).toBe(true);
    expect(start.safeParse({ ticketId: 't-1', reason: 'Full auto picks it.' }).success).toBe(true);
    expect(start.safeParse({ requestId: 'r', ticketId: 't', reason: 'x' }).success).toBe(false);
    expect(start.safeParse({ reason: 'x' }).success).toBe(false);
    expect(standingLeadOwnToolDescriptionOf('start_ticket', 'queued-or-ready')).toBe(
      START_TICKET_READY_DESCRIPTION,
    );
    expect(START_TICKET_READY_DESCRIPTION).toContain('ticketId');
  });

  it('is gated by the project’s approval mode full-auto, not by the lead’s autonomy', () => {
    const legacy = { allowlist: { editInOwnWorktree: true, runHarnessChecks: true } };
    const setup = (mode: 'manual' | 'auto-edits' | 'auto' | 'full-auto') => ({
      ...legacy,
      approvals: { mode, commands: [] },
    });
    expect(leadMayStartReadyTickets(setup('full-auto'))).toBe(true);
    for (const mode of ['manual', 'auto-edits', 'auto'] as const) {
      expect(leadMayStartReadyTickets(setup(mode)), mode).toBe(false);
      expect(startTicketModeFor(setup(mode))).toBe('queued');
    }
    // A setup from before ADR-0021 is never Full auto.
    expect(leadMayStartReadyTickets(legacy)).toBe(false);
    expect(startTicketModeFor(setup('full-auto'))).toBe('queued-or-ready');
  });

  it('is offered only when the spec names a mode', () => {
    expect(STANDING_LEAD_TOOL_NAMES).toContain('start_ticket');
    for (const autonomy of [undefined, 'strict', 'guided', 'open'] as const) {
      expect(standingLeadToolsFor(autonomy)).not.toContain('start_ticket');
      expect(standingLeadToolsOf({ leadAutonomy: autonomy })).toEqual(
        standingLeadToolsFor(autonomy),
      );
      for (const mode of ['queued', 'queued-or-ready'] as const) {
        expect(
          standingLeadToolsOf({ leadAutonomy: autonomy, standingLeadStartTickets: mode }),
        ).toEqual([...standingLeadToolsFor(autonomy), 'start_ticket']);
      }
    }
  });
});

describe('the start queue and its event (ADR-0048 §1)', () => {
  it('has a start_queued event kind and a start request record', () => {
    expect(PROJECT_LEAD_EVENT_KINDS).toContain('start_queued');
    const request = {
      id: 'req-1',
      ticketId: 't-1',
      state: 'queued',
      origin: 'chat',
      options: {},
      queuedFromColumn: 'READY',
      runId: null,
      admittedBy: null,
      reason: null,
      createdAt: NOW,
      updatedAt: NOW,
    };
    expect(ProjectLeadStartRequestSchema.parse(request)).toEqual(request);
    expect(ProjectLeadStartRequestSchema.safeParse({ ...request, origin: 'agent' }).success).toBe(
      false,
    );
    expect(ProjectLeadStartRequestSchema.safeParse({ ...request, text: 'x' }).success).toBe(false);
    const { queuedFromColumn: _column, ...withoutColumn } = request;
    expect(ProjectLeadStartRequestSchema.safeParse(withoutColumn).success).toBe(false);
  });
});

function facts(over: Partial<HostFacts> = {}): HostFacts {
  return HostFactsSchema.parse({
    totalMemoryBytes: 16 * GIB,
    availableMemoryBytes: 8 * GIB,
    cpuCount: 8,
    cpuSpeedMhz: null,
    load1: 1,
    freeDiskBytes: 200 * GIB,
    measuredAt: NOW,
    ...over,
  });
}

function inUse(over: Partial<CapacityInUse> = {}): CapacityInUse {
  return { ...NO_TICKETS_IN_USE, ...over };
}

/** Nothing in use anywhere. */
const IDLE = { inUse: NO_TICKETS_IN_USE, usedInProject: 0 };

describe('ticketCapacity (ADR-0048 §2)', () => {
  it('gives 1 on 8 GiB with 4 cores in a project VM', () => {
    const c = ticketCapacity({
      facts: facts({ totalMemoryBytes: 8 * GIB, availableMemoryBytes: 5 * GIB, cpuCount: 4 }),
      backend: 'vm',
      vmMemoryBytes: 3 * GIB,
      setting: 'auto',
      ...IDLE,
    });
    expect(c).toMatchObject({ ceiling: 1, slots: 1, free: 1, bound: 'memory', hold: null });
    expect(c).toMatchObject({ machineBound: 'memory', projectCap: 1 });
    expect(c.summary).toBe(
      "0 of 1 slot in use: 8 GB memory, 4 cores, project VM. This project: 0 of 1 (the project VM's size).",
    );
  });

  it('gives 4 on 16 GiB with 8 cores and Docker', () => {
    const c = ticketCapacity({
      facts: facts(),
      backend: 'docker',
      setting: 'auto',
      inUse: inUse({ docker: 3 }),
      usedInProject: 3,
    });
    expect(c).toMatchObject({ ceiling: 4, slots: 4, usedOnMachine: 3, free: 1, bound: 'memory' });
    expect(c.summary).toBe('3 of 4 slots in use: 16 GB memory, 8 cores, Docker.');
  });

  it('gives 8 on 64 GiB with 16 cores on the host', () => {
    const c = ticketCapacity({
      facts: facts({ totalMemoryBytes: 64 * GIB, availableMemoryBytes: 40 * GIB, cpuCount: 16 }),
      backend: 'host',
      setting: 'auto',
      ...IDLE,
    });
    // 16 cores give 8, the same as the formula's own limit; a machine bound wins a tie with it.
    expect(c).toMatchObject({ ceiling: 8, slots: 8, bound: 'cores' });
    const more = ticketCapacity({
      facts: facts({ totalMemoryBytes: 64 * GIB, availableMemoryBytes: 40 * GIB, cpuCount: 32 }),
      backend: 'host',
      setting: 'auto',
      ...IDLE,
    });
    expect(more).toMatchObject({ ceiling: 8, bound: 'max' });
  });

  it('gives 0 with the disk reason when the disk is nearly full', () => {
    const c = ticketCapacity({
      facts: facts({ freeDiskBytes: DISK_RESERVE_BYTES + GIB }),
      backend: 'host',
      setting: 'auto',
      ...IDLE,
    });
    expect(c).toMatchObject({ ceiling: 0, slots: 0, free: 0, bound: 'disk', hold: 'disk' });
    expect(c.summary).toContain('disk free');
  });

  it('counts the tickets in use on top of the disk room left (free disk already reflects them)', () => {
    const c = ticketCapacity({
      facts: facts({ freeDiskBytes: DISK_RESERVE_BYTES + 2 * GIB }),
      backend: 'host',
      setting: 'auto',
      inUse: inUse({ host: 2 }),
      usedInProject: 2,
    });
    expect(c).toMatchObject({ ceiling: 3, free: 1, bound: 'disk', hold: null });
  });

  it('lets the owner’s setting cap the project, never raise it', () => {
    const capped = ticketCapacity({ facts: facts(), backend: 'docker', setting: 2, ...IDLE });
    expect(capped).toMatchObject({ ceiling: 4, projectCap: 2, slots: 2, bound: 'owner' });
    expect(capped.summary).toContain('This project: 0 of 2 (the project setting).');
    const above = ticketCapacity({ facts: facts(), backend: 'docker', setting: 8, ...IDLE });
    expect(above).toMatchObject({ ceiling: 4, slots: 4, bound: 'memory' });
  });

  it('compares the owner’s setting with the project’s own tickets only', () => {
    // Review of P1, finding 1: two tickets of another project do not use up this project's cap.
    const other = ticketCapacity({
      facts: facts(),
      backend: 'docker',
      setting: 2,
      inUse: inUse({ host: 2 }),
      usedInProject: 0,
    });
    expect(other).toMatchObject({ usedOnMachine: 2, usedInProject: 0, free: 2, bound: 'cores' });
    const own = ticketCapacity({
      facts: facts(),
      backend: 'docker',
      setting: 2,
      inUse: inUse({ docker: 2 }),
      usedInProject: 2,
    });
    expect(own).toMatchObject({ free: 0, bound: 'owner' });
  });

  it('compares the VM’s bound with the project’s own tickets only', () => {
    // A VM project with room for one ticket still starts one while another project runs.
    const c = ticketCapacity({
      facts: facts(),
      backend: 'vm',
      vmMemoryBytes: 4 * GIB,
      setting: 'auto',
      inUse: inUse({ host: 1 }),
      usedInProject: 0,
    });
    expect(c).toMatchObject({ ceiling: 4, projectCap: 1, free: 1, bound: 'vm' });
  });

  it('counts each ticket in use at its own backend’s memory', () => {
    // Review of P1, finding 2: 20 GiB, 16 cores; four VM tickets take 16 GiB, so one host ticket
    // more fits in the 2 GiB left, not four.
    const big = facts({ totalMemoryBytes: 20 * GIB, cpuCount: 16 });
    const host = ticketCapacity({
      facts: big,
      backend: 'host',
      setting: 'auto',
      inUse: inUse({ vm: 4 }),
      usedInProject: 0,
    });
    expect(host).toMatchObject({ ceiling: 5, usedOnMachine: 4, free: 1, bound: 'memory' });
    // The other way round: four host tickets (8 GiB) leave 10 GiB, room for two VM tickets.
    const vm = ticketCapacity({
      facts: big,
      backend: 'vm',
      setting: 'auto',
      inUse: inUse({ host: 4 }),
      usedInProject: 0,
    });
    expect(vm).toMatchObject({ ceiling: 6, free: 2, bound: 'memory' });
  });

  it('ignores a CPU speed the system does not report', () => {
    const none = ticketCapacity({ facts: facts(), backend: 'host', setting: 'auto', ...IDLE });
    const fast = ticketCapacity({
      facts: facts({ cpuSpeedMhz: 3200 }),
      backend: 'host',
      setting: 'auto',
      ...IDLE,
    });
    expect(none.ceiling).toBe(fast.ceiling);
    expect(none.summary).not.toContain('GHz');
    expect(fast.summary).toContain('8 cores at 3.2 GHz');
    expect(HostFactsSchema.safeParse({ ...facts(), cpuSpeedMhz: 0 }).success).toBe(false);
  });

  it('holds new starts under pressure without lowering the ceiling', () => {
    const memory = ticketCapacity({
      facts: facts({ availableMemoryBytes: RUN_MEMORY_BYTES.docker - 1 }),
      backend: 'docker',
      setting: 'auto',
      inUse: inUse({ docker: 1 }),
      usedInProject: 1,
    });
    expect(memory).toMatchObject({ ceiling: 4, usedOnMachine: 1, free: 0, hold: 'memory' });
    expect(memory.summary).toMatch(/^New starts on hold: .* memory available\.$/);
    const load = ticketCapacity({
      facts: facts({ load1: 13 }),
      backend: 'host',
      setting: 'auto',
      ...IDLE,
    });
    expect(load).toMatchObject({ free: 0, hold: 'load' });
  });

  it('lifts a hold only past the release margins and after the minimum hold time', () => {
    const since = NOW;
    const later = (ms: number) => new Date(Date.parse(NOW) + ms).toISOString();
    const look = (over: Partial<ReturnType<typeof facts>>, ms: number) =>
      ticketCapacity({
        facts: facts({ ...over, measuredAt: later(ms) }),
        backend: 'docker',
        setting: 'auto',
        ...IDLE,
        holdBefore: { hold: 'memory', since },
      }).hold;
    const justPast = RUN_MEMORY_BYTES.docker + 1;
    // Past the entry threshold but not the margin: still held, however long.
    expect(look({ availableMemoryBytes: justPast }, 10 * MIN_HOLD_MS)).toBe('memory');
    // Past the margin, but too soon: still held.
    expect(look({}, MIN_HOLD_MS - 1)).toBe('memory');
    // Past the margin and long enough: lifted.
    expect(look({}, MIN_HOLD_MS)).toBeNull();
    // A load past its entry threshold's margin keeps a hold as well (named by what keeps it).
    expect(look({ load1: 8 * HOLD_RELEASE_LOAD_RATIO + 1 }, MIN_HOLD_MS)).toBe('load');
    // With no hold before, the entry thresholds alone decide, as before.
    expect(
      ticketCapacity({
        facts: facts({ availableMemoryBytes: justPast }),
        backend: 'docker',
        setting: 'auto',
        ...IDLE,
      }).hold,
    ).toBeNull();
  });

  it('measures available memory, not raw free pages', () => {
    expect(Object.keys(HostFactsSchema.shape)).toContain('availableMemoryBytes');
    expect(HostFactsSchema.safeParse({ ...facts(), freeMemoryBytes: GIB }).success).toBe(false);
  });

  it('counts the slots in use and never gives a negative free count', () => {
    const full = ticketCapacity({
      facts: facts(),
      backend: 'docker',
      setting: 'auto',
      inUse: inUse({ docker: 6 }),
      usedInProject: 9,
    });
    expect(full).toMatchObject({ ceiling: 4, slots: 4, usedOnMachine: 6, free: 0 });
    // A project never has more in use than the machine.
    expect(full.usedInProject).toBe(6);
  });

  it('takes the VM’s own memory as the project’s bound, at least one ticket', () => {
    const big = facts({ totalMemoryBytes: 64 * GIB, cpuCount: 16 });
    const vm = (vmMemoryBytes: number) =>
      ticketCapacity({ facts: big, backend: 'vm', vmMemoryBytes, setting: 'auto', ...IDLE });
    expect(vm(8 * GIB)).toMatchObject({ ceiling: 8, projectCap: 2, slots: 2, bound: 'vm' });
    expect(vm(2 * GIB)).toMatchObject({ projectCap: 1, slots: 1, bound: 'vm' });
  });

  it('allows auto or 1 to 8 as the owner’s setting', () => {
    for (const ok of ['auto', 1, 8]) {
      expect(ConcurrentTicketsSettingSchema.safeParse(ok).success, String(ok)).toBe(true);
    }
    for (const bad of [0, 9, 2.5, 'max', null]) {
      expect(ConcurrentTicketsSettingSchema.safeParse(bad).success, String(bad)).toBe(false);
    }
  });
});

describe('the setup carries the owner’s cap (ADR-0048 §2)', () => {
  it('is optional on the setup and resettable with null on the update', () => {
    const shape = ProjectAgentSetupSchema.shape.concurrentTickets;
    expect(shape.safeParse(undefined).success).toBe(true);
    expect(shape.safeParse(3).success).toBe(true);
    const update = UpdateProjectSetupRequestSchema.shape.concurrentTickets;
    expect(update.safeParse(null).success).toBe(true);
    expect(update.safeParse('auto').success).toBe(true);
    expect(update.safeParse(0).success).toBe(false);
  });
});

describe('ticket sources and intake (ADR-0048 §5, §6)', () => {
  const source = {
    ticketId: 't-1',
    provider: 'github',
    repo: 'acme/web',
    number: 42,
    url: 'https://github.com/acme/web/issues/42',
    via: 'import',
    createdAt: NOW,
  };

  it('links a ticket to one GitHub issue by its plain URL', () => {
    expect(TicketSourceSchema.parse(source)).toEqual(source);
    for (const url of [
      'http://github.com/acme/web/issues/42',
      'https://github.com/acme/web/pull/42',
      'https://github.com.evil.example/acme/web/issues/42',
      'https://user@github.com/acme/web/issues/42',
      'https://github.com/acme/web/issues/42?x=1',
    ]) {
      expect(TicketSourceSchema.safeParse({ ...source, url }).success, url).toBe(false);
    }
    expect(TicketSourceSchema.safeParse({ ...source, repo: 'acme' }).success).toBe(false);
    // `.` and `..` are no repository name: never a path step in `--repo` or a URL.
    for (const repo of ['acme/.', 'acme/..']) {
      expect(GitHubRepoNameSchema.safeParse(repo).success, repo).toBe(false);
      const url = `https://github.com/${repo}/issues/1`;
      expect(TicketSourceSchema.safeParse({ ...source, repo: 'acme/web', url }).success, url).toBe(
        false,
      );
    }
    for (const repo of ['acme/.github', 'acme/..x', 'acme/web.js']) {
      expect(GitHubRepoNameSchema.safeParse(repo).success, repo).toBe(true);
    }
    expect(TicketSourceSchema.safeParse({ ...source, token: 'ghp_x' }).success).toBe(false);
  });

  it('is off until the owner sets it, needs a label and reads at most every 5 minutes', () => {
    const intake = {
      enabled: true,
      source: 'github',
      label: 'acp',
      intervalMinutes: 15,
      autoQueue: false,
    };
    expect(IntakeSettingsSchema.parse(intake)).toEqual(intake);
    expect(PutIntakeRequestSchema.safeParse({ ...intake, intervalMinutes: 4 }).success).toBe(false);
    expect(PutIntakeRequestSchema.safeParse({ ...intake, label: '' }).success).toBe(false);
    expect(PutIntakeRequestSchema.safeParse({ ...intake, token: 'ghp_x' }).success).toBe(false);
    // GitHub labels go up to 50 characters.
    const long = 'l'.repeat(50);
    expect(PutIntakeRequestSchema.safeParse({ ...intake, label: long }).success).toBe(true);
    expect(PutIntakeRequestSchema.safeParse({ ...intake, label: `${long}x` }).success).toBe(false);
    // A control character is not a label: it would fail later, as a process argument.
    for (const bad of ['a\u0000b', 'a\nb', 'a\u007fb', 'a\tb']) {
      expect(PutIntakeRequestSchema.safeParse({ ...intake, label: bad }).success).toBe(false);
    }
  });

  it('imports at most 50 distinct issues and lists them read only', () => {
    expect(ImportIssuesRequestSchema.safeParse({ numbers: [1, 2] }).success).toBe(true);
    expect(ImportIssuesRequestSchema.safeParse({ numbers: [1, 1] }).success).toBe(false);
    expect(ImportIssuesRequestSchema.safeParse({ numbers: [] }).success).toBe(false);
    const many = Array.from({ length: 51 }, (_, i) => i + 1);
    expect(ImportIssuesRequestSchema.safeParse({ numbers: many }).success).toBe(false);
    const issue = {
      number: 42,
      title: 'Login fails',
      labels: ['acp'],
      url: 'https://github.com/acme/web/issues/42',
      ticketKey: null,
    };
    expect(GitHubIssueDtoSchema.parse(issue)).toEqual(issue);
    expect(GitHubIssueDtoSchema.safeParse({ ...issue, body: 'x' }).success).toBe(false);
    // An issue as GitHub allows it lists: a 256-character title and a 50-character label.
    const real = { ...issue, title: 't'.repeat(256), labels: ['l'.repeat(50)] };
    expect(GitHubIssueDtoSchema.safeParse(real).success).toBe(true);
    expect(
      GitHubIssueListDtoSchema.safeParse({
        repo: 'acme/web',
        label: 'l'.repeat(50),
        issues: [real],
        problem: null,
      }).success,
    ).toBe(true);
  });

  it('reports each issue of an import on its own, a refusal included', () => {
    const result = {
      results: [
        { number: 1, outcome: 'created', ticketKey: 'ABC-1' },
        { number: 2, outcome: 'existing', ticketKey: 'ABC-2' },
        { number: 3, outcome: 'refused', problem: 'The issue is closed.' },
      ],
    };
    expect(ImportIssuesResultDtoSchema.parse(result)).toEqual(result);
    expect(
      ImportIssuesResultDtoSchema.safeParse({
        results: [{ number: 3, outcome: 'refused', ticketKey: 'ABC-3' }],
      }).success,
    ).toBe(false);
  });
});

describe('the lead chat API (ADR-0047)', () => {
  it('keeps the assistant’s names as the same schemas', () => {
    expect(AssistantSessionDtoSchema).toBe(LeadChatSessionDtoSchema);
    expect(AssistantStreamEventSchema).toBe(LeadChatStreamEventSchema);
  });

  const diff: WorkflowDiff = {
    playbook: [],
    blocks: {
      added: [{ id: 'tester', label: 'Tester' }],
      removed: [],
      changed: [
        {
          id: 'dev',
          label: 'Developer',
          fields: [{ field: 'effort', before: 'low', after: 'high' }],
        },
      ],
    },
    arrows: { added: ['The Tester tests the merged work.'], removed: [] },
    limits: [],
    flowBefore: ['The lead plans.'],
    flowAfter: ['The lead plans.', 'The Tester tests the merged work.'],
    weakensFloor: [],
  };
  const proposal = {
    id: 'p-1',
    playbookId: 'pb-1',
    playbookName: 'Default workflow',
    summary: 'Add a tester.',
    diff,
    baseUpdatedAt: NOW,
    state: 'pending',
    problem: null,
  };

  it('streams board lines, Start cards and workflow proposals', () => {
    for (const event of [
      {
        type: 'board',
        action: { kind: 'created', ticketKey: 'ABC-14', summary: 'Created ABC-14' },
      },
      {
        type: 'start-card',
        card: {
          id: 'c-1',
          ticketKey: 'ABC-14',
          playbookId: null,
          playbookName: null,
          capacity: '1 of 4 slots in use: 16 GB memory, 8 cores, Docker.',
          state: 'pending',
          requestId: null,
          runId: null,
          problem: null,
        },
      },
      { type: 'workflow-proposal', proposal },
    ]) {
      expect(LeadChatStreamEventSchema.safeParse(event).success, event.type).toBe(true);
    }
    expect(WorkflowProposalDtoSchema.parse(proposal)).toEqual(proposal);
    expect(
      WorkflowProposalDtoSchema.safeParse({ ...proposal, state: 'saved-by-lead' }).success,
    ).toBe(false);
  });

  it('links a Start card to the request or the run its Approve made', () => {
    const card = {
      id: 'c-1',
      ticketKey: 'ABC-14',
      playbookId: null,
      playbookName: null,
      capacity: null,
      state: 'queued',
      requestId: 'req-1',
      runId: null,
      problem: null,
    };
    expect(LeadChatStartCardDtoSchema.parse(card)).toEqual(card);
    const started = { ...card, state: 'started', requestId: null, runId: 'run-1' };
    expect(LeadChatStartCardDtoSchema.parse(started)).toEqual(started);
    expect(LeadChatStartCardDtoSchema.safeParse({ ...card, extra: 1 }).success).toBe(false);
  });

  it('refuses unknown fields on every new chat DTO', () => {
    const action = { kind: 'created', ticketKey: 'ABC-14', summary: 'Created ABC-14' };
    expect(LeadChatBoardActionDtoSchema.safeParse(action).success).toBe(true);
    expect(LeadChatBoardActionDtoSchema.safeParse({ ...action, text: 'x' }).success).toBe(false);
    expect(WorkflowProposalDtoSchema.safeParse({ ...proposal, extra: 1 }).success).toBe(false);
    expect(
      WorkflowProposalDtoSchema.safeParse({ ...proposal, diff: { ...diff, extra: [] } }).success,
    ).toBe(false);
  });

  it('shows a change to the playbook’s own fields, such as “Runs for” only', () => {
    const typesOnly: WorkflowDiff = {
      playbook: [{ field: 'ticketTypes', before: 'feature', after: 'feature, bug' }],
      blocks: { added: [], removed: [], changed: [] },
      arrows: { added: [], removed: [] },
      limits: [],
      flowBefore: ['The lead plans.'],
      flowAfter: ['The lead plans.'],
      weakensFloor: [],
    };
    const dto = WorkflowProposalDtoSchema.parse({ ...proposal, diff: typesOnly });
    expect(dto.diff.playbook).toEqual([
      { field: 'ticketTypes', before: 'feature', after: 'feature, bug' },
    ]);
    const { playbook: _fields, ...withoutFields } = typesOnly;
    expect(WorkflowProposalDtoSchema.safeParse({ ...proposal, diff: withoutFields }).success).toBe(
      false,
    );
  });

  it('marks a floor weakening and asks for the second confirmation explicitly', () => {
    const weak = {
      ...proposal,
      diff: {
        ...diff,
        weakensFloor: [{ kind: 'checks-removed', words: 'The Checks block is removed.' }],
      },
    };
    expect(WorkflowProposalDtoSchema.safeParse(weak).success).toBe(true);
    expect(ApplyWorkflowProposalRequestSchema.safeParse({ confirmWeakening: true }).success).toBe(
      true,
    );
    expect(ApplyWorkflowProposalRequestSchema.safeParse({ force: true }).success).toBe(false);
  });

  it('shows the capacity with its facts and reason', () => {
    const used = inUse({ docker: 1 });
    const c = ticketCapacity({
      facts: facts(),
      backend: 'docker',
      setting: 'auto',
      inUse: used,
      usedInProject: 1,
    });
    const { measuredAt: _at, ...measured } = facts();
    const dto = {
      backend: 'docker',
      ceiling: c.ceiling,
      machineBound: c.machineBound,
      projectCap: c.projectCap,
      slots: c.slots,
      usedOnMachine: c.usedOnMachine,
      inUse: used,
      usedInProject: c.usedInProject,
      free: c.free,
      resumesWaiting: 0,
      bound: c.bound,
      hold: c.hold,
      setting: 'auto',
      summary: c.summary,
      facts: measured,
      measuredAt: NOW,
    };
    expect(CapacityDtoSchema.parse(dto)).toEqual(dto);
    expect(
      CapacityDtoSchema.safeParse({ ...dto, facts: { ...measured, measuredAt: NOW } }).success,
    ).toBe(false);
  });

  it('keeps an owner action that waits for a slot, ahead of new starts, as data only', () => {
    const action = { type: 'plan', planId: 'p1', decision: 'approve' } as const;
    expect(ProjectLeadResumeActionSchema.parse(action)).toEqual(action);
    expect(ProjectLeadResumeActionSchema.safeParse({ type: 'chat', text: 'x' }).success).toBe(
      false,
    );
    expect(
      ProjectLeadResumeActionSchema.safeParse({ ...action, extra: 'ride along' }).success,
    ).toBe(false);
    const resume = {
      id: 'r1',
      runId: 'run-1',
      ticketId: 't1',
      ticketKey: 'WEB-1',
      ticketTitle: 'Dark mode',
      action: 'plan',
      summary: 'Approve the plan',
      state: 'queued',
      reason: null,
      createdAt: NOW,
    };
    expect(ResumeRequestDtoSchema.parse(resume)).toEqual(resume);
    expect(ResumeQueuedDtoSchema.shape.queued.parse(true)).toBe(true);
  });
});
