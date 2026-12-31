import { describe, expect, it } from 'vitest';
import type { StandingLeadTicketToolName } from '@acp/core';
import {
  PROJECT_LEAD_MAX_OPEN_QUESTIONS,
  PROJECT_LEAD_NOTE_MAX_CHARS,
  PROJECT_LEAD_MAX_NOTES_BYTES,
} from '@acp/core';
import { createLeadToolBridge, type LeadToolRun } from '../../src/lead/tool-bridge.js';
import { StartRefusal } from '../../src/lead/start-queue.js';
import { collectingLogger, engineSetup } from './engine-setup.js';

/*
 * ADR-0044 §5, §8 step 5: the host side of the standing lead's tools, over a real database. The
 * ticket tool handler is a spy, so the tests show what reaches it and what never does.
 */

const MARKER = 'SECRET-TEXT-THAT-MUST-NOT-REACH-A-LOG';

function setup(
  options: {
    enabled?: boolean;
    startTicket?: (projectId: string, input: unknown) => Promise<string>;
  } = {},
) {
  const s = engineSetup(options);
  const work = s.ticketRun('Dark mode');
  const other = s.ticketRun('Other ticket');
  s.queue(work, 3);
  const claim = s.lead.turns.claim(s.record.id, work.run.id);
  if (!claim.ok) throw new Error('no claim');
  const turn = s.lead.turns.markRunning(claim.turn.id, work.agent.id);
  const log = collectingLogger();
  const calls: { runId: string; leadId: string; name: string; input: unknown }[] = [];
  const counts: Record<string, number> = {};
  const yielded: { turnId: string; generation: number }[] = [];
  const runs = new Map<string, LeadToolRun>([
    [
      work.run.id,
      { projectId: s.project.id, ticketId: work.ticket.id, leadAgentRunId: work.agent.id },
    ],
    [
      other.run.id,
      { projectId: s.project.id, ticketId: other.ticket.id, leadAgentRunId: other.agent.id },
    ],
  ]);
  const bridge = createLeadToolBridge({
    repos: s.lead,
    projectExists: (id) => id === s.project.id,
    runOf: (id) => runs.get(id),
    callTicketTool: (runId, leadId, name: StandingLeadTicketToolName, input) => {
      calls.push({ runId, leadId, name, input });
      return Promise.resolve('handler reply');
    },
    ...(options.startTicket !== undefined && { startTicket: options.startTicket }),
    onYielded: (turnId, generation) => yielded.push({ turnId, generation }),
    count: (name, by = 1) => {
      counts[name] = (counts[name] ?? 0) + by;
    },
    logger: log.logger,
  });
  const call = bridge.handlerFor({
    projectId: s.project.id,
    runId: work.run.id,
    turnId: turn.id,
    generation: turn.generation,
  });
  const events = claim.events;
  return { s, work, other, turn, call, calls, counts, yielded, log, runs, events, bridge };
}

type Setup = ReturnType<typeof setup>;
const yieldAll = (t: Setup, extra: Record<string, unknown> = {}) =>
  t.call('yield_lead', {
    runId: t.work.run.id,
    handledEventIds: t.events.map((e) => e.id),
    noteUpdates: [],
    ...extra,
  });
const turnState = (t: Setup) => t.s.lead.turns.get(t.turn.id)?.state;

describe('the run-scoped plan and fix tools (ADR-0046 §12)', () => {
  it('hands submit_plan and reroute_fix to the run’s lead handler, without the runId', async () => {
    const t = setup();
    const plan = {
      summary: 'Add a toggle',
      steps: [{ title: 'Build', role: 'Builder', detail: 'In settings' }],
    };
    await t.call('submit_plan', { runId: t.work.run.id, ...plan });
    await t.call('reroute_fix', { runId: t.work.run.id, changeId: 'helper-1', to: 'lead' });
    expect(t.calls.map((c) => [c.name, c.input])).toEqual([
      ['submit_plan', plan],
      ['reroute_fix', { changeId: 'helper-1', to: 'lead' }],
    ]);
  });

  it('still refuses them for another run, and keeps the handler’s own checks for the rest', async () => {
    const t = setup();
    await expect(
      t.call('reroute_fix', { runId: t.other.run.id, changeId: 'x', to: 'lead' }),
    ).rejects.toThrow('serves another run');
    expect(t.calls).toEqual([]);
  });
});

describe('start_ticket (ADR-0048 §3)', () => {
  it('is project-scoped: it needs no runId and hands the raw input to the start queue', async () => {
    const seen: [string, unknown][] = [];
    const t = setup({
      startTicket: (projectId, input) => {
        seen.push([projectId, input]);
        return Promise.resolve('Started WEBAPP-2.');
      },
    });
    const input = { requestId: 'r1', reason: 'Next in line.' };
    expect(await t.call('start_ticket', input)).toBe('Started WEBAPP-2.');
    expect(seen).toEqual([[t.s.project.id, input]]);
    expect(t.calls).toEqual([]);
  });

  it('refuses a stale turn before the queue is asked, and a server without the queue', async () => {
    const asked: unknown[] = [];
    const t = setup({
      startTicket: (_projectId, input) => {
        asked.push(input);
        return Promise.resolve('Started.');
      },
    });
    const stale = t.bridge.handlerFor({
      projectId: t.s.project.id,
      runId: t.work.run.id,
      turnId: t.turn.id,
      generation: t.turn.generation + 1,
    });
    await expect(stale('start_ticket', { requestId: 'r1', reason: 'x' })).rejects.toThrow(
      'This turn is over',
    );
    expect(asked).toEqual([]);
    const without = setup();
    await expect(without.call('start_ticket', { requestId: 'r1', reason: 'x' })).rejects.toThrow(
      'not available',
    );
  });

  it('turns a queue refusal into a refusal the model reads, and passes other errors on', async () => {
    const t = setup({
      startTicket: () => Promise.reject(new StartRefusal('no-slot', 'No slot is free.')),
    });
    await expect(t.call('start_ticket', { requestId: 'r1', reason: 'x' })).rejects.toThrow(
      'No slot is free.',
    );
    expect(t.counts['lead-tool-refused-no-slot']).toBe(1);
    const broken = setup({ startTicket: () => Promise.reject(new Error('disk gone')) });
    await expect(broken.call('start_ticket', { requestId: 'r1', reason: 'x' })).rejects.toThrow();
  });
});

describe('the run-scoped envelope', () => {
  it('refuses a call without a runId before the handler runs', async () => {
    const t = setup();
    await expect(t.call('list_agents', {})).rejects.toThrow('Name the run');
    await expect(t.call('code_map', { action: 'search', query: 'x' })).rejects.toThrow('runId');
    expect(t.calls).toEqual([]);
    expect(t.counts['lead-tool-refused-no-run-id']).toBe(2);
  });

  it('refuses a run the turn does not serve, whoever it belongs to, before the handler runs', async () => {
    const t = setup();
    await expect(t.call('stop_agent', { runId: t.other.run.id, agentId: 'a1' })).rejects.toThrow(
      'serves another run',
    );
    await expect(t.call('list_agents', { runId: 'no-such-run' })).rejects.toThrow('another run');
    expect(t.calls).toEqual([]);
    expect(t.counts['lead-tool-refused-foreign-run']).toBe(2);
  });

  it('hands a valid ticket call to the existing handler for the run’s lead, without the runId', async () => {
    const t = setup();
    const reply = await t.call('message_agent', {
      runId: t.work.run.id,
      agentId: 'helper-1',
      text: 'hello',
    });
    expect(reply).toBe('handler reply');
    expect(t.calls).toEqual([
      {
        runId: t.work.run.id,
        leadId: t.work.agent.id,
        name: 'message_agent',
        input: { agentId: 'helper-1', text: 'hello' },
      },
    ]);
  });

  it('checks in order: a stale turn is refused before the run is looked at', async () => {
    const t = setup();
    const stale = t.bridge.handlerFor({
      projectId: t.s.project.id,
      runId: t.work.run.id,
      turnId: t.turn.id,
      generation: t.turn.generation + 1,
    });
    await expect(stale('list_agents', {})).rejects.toThrow('This turn is over');
    expect(t.counts['lead-tool-refused-stale-turn']).toBe(1);
    expect(t.counts['lead-tool-refused-no-run-id']).toBeUndefined();
    expect(t.calls).toEqual([]);
  });

  it('refuses a call from a turn that ended, and from a turn id that never existed', async () => {
    const t = setup();
    t.s.lead.turns.interrupt(t.turn.id, 'stopped');
    await expect(t.call('list_agents', { runId: t.work.run.id })).rejects.toThrow('over');
    const ghost = t.bridge.handlerFor({
      projectId: t.s.project.id,
      runId: t.work.run.id,
      turnId: 'ghost',
      generation: 1,
    });
    await expect(ghost('list_agents', { runId: t.work.run.id })).rejects.toThrow('over');
    expect(t.calls).toEqual([]);
  });

  it('refuses when the project’s lead is off, the project is another one, or the run is gone', async () => {
    const t = setup();
    const elsewhere = t.bridge.handlerFor({
      projectId: 'another-project',
      runId: t.work.run.id,
      turnId: t.turn.id,
      generation: t.turn.generation,
    });
    await expect(elsewhere('list_agents', { runId: t.work.run.id })).rejects.toThrow(
      'not available',
    );
    t.runs.delete(t.work.run.id);
    await expect(t.call('list_agents', { runId: t.work.run.id })).rejects.toThrow('no longer');
    t.runs.set(t.work.run.id, {
      projectId: 'someone-else',
      ticketId: null,
      leadAgentRunId: t.work.agent.id,
    });
    await expect(t.call('list_agents', { runId: t.work.run.id })).rejects.toThrow('no longer');
    t.s.lead.leads.setEnabled(t.s.project.id, false);
    await expect(t.call('list_agents', { runId: t.work.run.id })).rejects.toThrow('not available');
    expect(t.calls).toEqual([]);
  });

  it('offers nothing outside the standing set', async () => {
    const t = setup();
    // The planner's and reviewers' tools are not the lead's (`submit_plan` and `reroute_fix` are).
    // @ts-expect-error: not one of the standing lead's tools
    await expect(t.call('post_review', { runId: t.work.run.id })).rejects.toThrow('not available');
    expect(t.calls).toEqual([]);
  });
});

describe('yield_lead', () => {
  it('ends the turn as yielded, marks the named events handled and releases the rest', async () => {
    const t = setup();
    const [first, second] = t.events;
    const reply = await t.call('yield_lead', {
      runId: t.work.run.id,
      handledEventIds: [first?.id, second?.id],
      noteUpdates: [{ op: 'add', text: 'Dark mode lands in settings.' }],
    });
    expect(reply).toContain('2 events handled');
    expect(reply).toContain('1 returned to the queue');
    expect(turnState(t)).toBe('yielded');
    const states = t.s.lead.events.list(t.s.record.id).map((e) => [e.id, e.state]);
    expect(states).toEqual([
      [first?.id, 'handled'],
      [second?.id, 'handled'],
      [t.events[2]?.id, 'queued'],
    ]);
    expect(t.s.lead.notes.list(t.s.record.id).map((n) => n.text)).toEqual([
      'Dark mode lands in settings.',
    ]);
    expect(t.yielded).toEqual([{ turnId: t.turn.id, generation: t.turn.generation }]);
    // Nothing more can be done in a turn that yielded.
    await expect(t.call('list_agents', { runId: t.work.run.id })).rejects.toThrow('over');
    await expect(yieldAll(t)).rejects.toThrow('over');
    expect(t.yielded).toHaveLength(1);
  });

  it('is all or nothing: a refused part changes nothing and the turn stays as it was', async () => {
    const t = setup();
    const before = t.s.lead.notes.list(t.s.record.id);
    await expect(
      t.call('yield_lead', {
        runId: t.work.run.id,
        handledEventIds: [t.events[0]?.id, 'an-event-of-another-turn'],
        noteUpdates: [{ op: 'add', text: 'must not be kept' }],
      }),
    ).rejects.toThrow('Nothing changed');
    expect(turnState(t)).toBe('running');
    expect(t.s.lead.notes.list(t.s.record.id)).toEqual(before);
    expect(t.s.lead.events.list(t.s.record.id).map((e) => e.state)).toEqual([
      'claimed',
      'claimed',
      'claimed',
    ]);
    expect(t.yielded).toEqual([]);
    // It can be called again, right this time.
    await yieldAll(t);
    expect(turnState(t)).toBe('yielded');
  });

  it('refuses an event of another run’s turn, and a yield that names another run', async () => {
    const t = setup();
    const foreign = t.s.queue(t.other, 1, 'x');
    await expect(
      t.call('yield_lead', {
        runId: t.work.run.id,
        handledEventIds: [foreign[0]?.id],
        noteUpdates: [],
      }),
    ).rejects.toThrow('Nothing changed');
    await expect(
      t.call('yield_lead', { runId: t.other.run.id, handledEventIds: [], noteUpdates: [] }),
    ).rejects.toThrow('another run');
    expect(turnState(t)).toBe('running');
  });

  it('refuses unknown fields, so nothing else can ride along, and never echoes them', async () => {
    const t = setup();
    const error = await yieldAll(t, { transcript: MARKER }).catch((e: Error) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('not valid');
    expect((error as Error).message).not.toContain(MARKER);
    await expect(
      t.call('yield_lead', {
        runId: t.work.run.id,
        handledEventIds: [],
        noteUpdates: [{ op: 'add', text: 'x', reasoning: MARKER }],
      }),
    ).rejects.toThrow('not valid');
    expect(turnState(t)).toBe('running');
    expect(JSON.stringify(t.log.lines)).not.toContain(MARKER);
  });

  it('holds the note caps: text length, update count, event ids, total bytes, note count', async () => {
    const t = setup();
    const tooLong = 'x'.repeat(PROJECT_LEAD_NOTE_MAX_CHARS + 1);
    await expect(yieldAll(t, { noteUpdates: [{ op: 'add', text: tooLong }] })).rejects.toThrow(
      'not valid',
    );
    const eleven = Array.from({ length: 11 }, (_, i) => ({ op: 'add', text: `n${i}` }));
    await expect(yieldAll(t, { noteUpdates: eleven })).rejects.toThrow('not valid');
    const twenty1 = Array.from({ length: 21 }, (_, i) => `e${i}`);
    await expect(yieldAll(t, { handledEventIds: twenty1 })).rejects.toThrow('not valid');
    await expect(yieldAll(t, { handledEventIds: ['a', 'a'] })).rejects.toThrow('not valid');
    // Eight notes of 1000 characters fill 8000 of the 8192 bytes; a ninth goes over.
    for (let i = 0; i < 8; i++) {
      t.s.lead.notes.add(t.s.record.id, { text: 'y'.repeat(1000), author: 'owner' });
    }
    expect(t.s.lead.notes.usage(t.s.record.id).bytes).toBeLessThanOrEqual(
      PROJECT_LEAD_MAX_NOTES_BYTES,
    );
    await expect(
      yieldAll(t, { noteUpdates: [{ op: 'add', text: 'z'.repeat(400) }] }),
    ).rejects.toThrow('Nothing changed');
    expect(t.s.lead.notes.list(t.s.record.id)).toHaveLength(8);
    expect(turnState(t)).toBe('running');
    // A removal ahead of the addition makes the room, in the same yield.
    const first = t.s.lead.notes.list(t.s.record.id)[0];
    await yieldAll(t, {
      noteUpdates: [
        { op: 'remove', noteId: first?.id },
        { op: 'add', text: 'z'.repeat(400) },
      ],
    });
    expect(turnState(t)).toBe('yielded');
  });

  it('skips and counts a note change that names a note the owner deleted', async () => {
    const t = setup();
    const note = t.s.lead.notes.add(t.s.record.id, { text: 'old', author: 'lead' });
    t.s.lead.notes.remove(t.s.record.id, note.id);
    const reply = await yieldAll(t, {
      noteUpdates: [
        { op: 'replace', noteId: note.id, text: 'new text' },
        { op: 'remove', noteId: note.id },
        { op: 'add', text: 'kept' },
      ],
    });
    expect(reply).toContain('2 note changes skipped');
    expect(t.counts['lead-note-update-skipped']).toBe(2);
    expect(t.s.lead.notes.list(t.s.record.id).map((n) => n.text)).toEqual(['kept']);
    expect(turnState(t)).toBe('yielded');
  });
});

describe('ask_owner', () => {
  it('stores a durable question with the run, ticket and asking lead', async () => {
    const t = setup();
    const reply = await t.call('ask_owner', {
      runId: t.work.run.id,
      question: 'Should dark mode follow the system setting?',
    });
    expect(reply).toContain('stored for the owner');
    const stored = t.s.lead.questions.list(t.s.record.id, { state: 'open' });
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      recipient: 'owner',
      runId: t.work.run.id,
      ticketId: t.work.ticket.id,
      askedByAgentRunId: t.work.agent.id,
      state: 'open',
    });
    // Asking does not end the turn.
    expect(turnState(t)).toBe('running');
  });

  it('holds the caps: 1000 characters, and at most 20 open (the 21st is refused, none dropped)', async () => {
    const t = setup();
    await expect(
      t.call('ask_owner', { runId: t.work.run.id, question: 'q'.repeat(1001) }),
    ).rejects.toThrow('not valid');
    await expect(t.call('ask_owner', { runId: t.work.run.id, question: '   ' })).rejects.toThrow(
      'not valid',
    );
    for (let i = 0; i < PROJECT_LEAD_MAX_OPEN_QUESTIONS; i++) {
      await t.call('ask_owner', { runId: t.work.run.id, question: `Question ${i}?` });
    }
    await expect(
      t.call('ask_owner', { runId: t.work.run.id, question: 'One too many?' }),
    ).rejects.toThrow('already open');
    const open = t.s.lead.questions.list(t.s.record.id, { state: 'open' });
    expect(open).toHaveLength(PROJECT_LEAD_MAX_OPEN_QUESTIONS);
    expect(open.some((q) => q.question === 'One too many?')).toBe(false);
  });

  it('refuses another run, and a field it does not know', async () => {
    const t = setup();
    await expect(t.call('ask_owner', { runId: t.other.run.id, question: 'Why?' })).rejects.toThrow(
      'another run',
    );
    await expect(
      t.call('ask_owner', { runId: t.work.run.id, question: 'Why?', agentId: 'a1' }),
    ).rejects.toThrow('not valid');
    expect(t.s.lead.questions.list(t.s.record.id)).toEqual([]);
  });
});

describe('what is logged', () => {
  it('never carries a question, a note, or a tool input', async () => {
    const t = setup();
    await t.call('ask_owner', { runId: t.work.run.id, question: `${MARKER} question` });
    await t.call('message_agent', {
      runId: t.work.run.id,
      agentId: 'helper-1',
      text: `${MARKER} message`,
    });
    await t.call('ask_owner', { runId: 'wrong', question: MARKER }).catch(() => undefined);
    await yieldAll(t, { noteUpdates: [{ op: 'add', text: `${MARKER} note` }] });
    const logged = JSON.stringify({ lines: t.log.lines, counts: t.counts });
    expect(logged).not.toContain(MARKER);
    expect(t.log.lines.length).toBeGreaterThan(0);
  });
});
