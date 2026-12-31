// Fake VM runtime, scripted fake adapter, temp git repository: never sbx, claude or the Agent SDK.
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  PROJECT_LEAD_MAX_EVENT_ATTEMPTS,
  defaultProjectWorkflow,
  isPathInside,
  workflowTemplateV3,
} from '@acp/core';
import {
  createOrchestrationRepositories,
  createProjectLeadRepositories,
  createRepositories,
  createWorkspaceRepositories,
} from '@acp/db';
import { setupBoard } from '../board/helpers.js';
import { fakeVmRuntime } from '../control/vm-helpers.js';
import { createSessionScheduler } from '../../src/control/session-scheduler.js';
import { createStandingLead, type StandingLead } from '../../src/lead/standing-lead.js';
import { createProjectLeadStore } from '../../src/lead/project-lead-store.js';
import { createLeadWakeLoop } from '../../src/lead/wake-loop.js';
import { LEAD_TURN_NO_TOOLS_MESSAGE } from '../../src/control/service.js';
import { collectingLogger } from './engine-setup.js';

/*
 * ADR-0044 §6, §8 step 4 through the board and the control service: with dispatch on and the
 * project's lead on, a new ticket run follows the standing lead (no lead session of its own, a
 * `run_started` event); with dispatch off, or the lead off, runs are exactly as before. Then the
 * wake loop starts a turn session in the project's VM through the control service.
 */

async function boot(options: {
  dispatch: 'absent' | 'off' | 'on';
  lead?: boolean;
  /** False: the control service gets no tool bridge, as when the server runs with the flag off. */
  bridge?: boolean;
}) {
  const vm = fakeVmRuntime();
  /** The flag, as a build would fix it; a test flips it to model a later start with it off. */
  const flag = { on: options.dispatch === 'on' };
  const ref: {
    current: StandingLead | undefined;
    orch?: ReturnType<typeof createOrchestrationRepositories>;
    leadRepos?: ReturnType<typeof createProjectLeadRepositories>;
  } = { current: undefined };
  /** The wake loop's `yielded`, once a test made a loop. */
  const hook = { yielded: (_turnId: string, _generation: number): void => undefined };
  // The board makes the database; the standing lead reads it once it exists.
  const late: StandingLead = {
    serves: (id) => ref.current?.serves(id) ?? false,
    isStanding: (id) => ref.current?.isStanding(id) ?? false,
    observe: (prev, next) => ref.current?.observe(prev, next),
    ownerMessage: (run, id) => ref.current?.ownerMessage(run, id),
  };
  const s = await setupBoard({
    vm,
    ...(options.dispatch !== 'absent' && {
      control: {
        standingLead: late,
        // As the composition root wires it (behind the dispatch flag): the tool bridge's inputs.
        ...(options.bridge !== false && {
          leadTurnTools: {
            get repos() {
              if (ref.leadRepos === undefined)
                throw new Error('the lead repositories are not made');
              return ref.leadRepos;
            },
            onYielded: (turnId: string, generation: number) => hook.yielded(turnId, generation),
          },
        }),
        // As the composition root wires it: the stored mode, with the flag on or off.
        isStandingRun: (id: string) => ref.orch?.runs.getLeadMode(id) === 'standing',
      },
    }),
  });
  const folder = s.enableVm();
  const lead = createProjectLeadRepositories(s.db);
  ref.leadRepos = lead;
  const orch = createOrchestrationRepositories(s.db);
  ref.orch = orch;
  const log = collectingLogger();
  ref.current = createStandingLead({
    repos: lead,
    modeOf: (runId) => orch.runs.getLeadMode(runId),
    vmOf: () => true,
    flowIssuesOf: () => [],
    dispatch: () => flag.on,
    logger: log.logger,
  });
  const record = lead.leads.setEnabled(s.project.id, options.lead ?? true);

  /** A ticket moved to Ready and started; nothing is assumed about its lead session. */
  async function start(title = 'Add dark mode') {
    const ticket = await s.createTicket(title);
    expect((await s.post(`/api/tickets/${ticket.id}/move`, { status: 'READY' })).status).toBe(200);
    expect((await s.post(`/api/tickets/${ticket.id}/start`)).status).toBe(200);
    await s.settle();
    const run = orch.runs.list().find((r) => r.ticketId === ticket.id);
    if (run === undefined) throw new Error('the ticket has no run');
    return { ticket, runId: run.id };
  }
  const leadAgents = () => s.fake.agents.filter((a) => a.spec.kind === 'lead');
  return { ...s, vm, folder, lead, orch, record, start, leadAgents, log, flag, hook };
}

describe('a new ticket run, by mode', () => {
  it('keeps its own lead when dispatch is not part of the server at all', async () => {
    const b = await boot({ dispatch: 'absent' });
    const { runId } = await b.start();
    expect(b.leadAgents()).toHaveLength(1);
    expect(b.orch.runs.getLeadMode(runId)).toBeNull();
    expect(b.lead.events.counts(b.record.id)).toEqual({ queued: 0, claimed: 0, blocked: 0 });
  });

  it('keeps its own lead when dispatch is off, even with the project’s lead switched on', async () => {
    const b = await boot({ dispatch: 'off' });
    const { runId } = await b.start();
    expect(b.leadAgents()).toHaveLength(1);
    expect(b.orch.runs.getLeadMode(runId)).toBeNull();
    expect(b.lead.events.list(b.record.id)).toEqual([]);
    expect(b.lead.turns.latest(b.record.id)).toBeUndefined();
  });

  it('keeps its own lead when dispatch is on but the project’s lead is off', async () => {
    const b = await boot({ dispatch: 'on', lead: false });
    const { runId } = await b.start();
    expect(b.leadAgents()).toHaveLength(1);
    expect(b.orch.runs.getLeadMode(runId)).toBeNull();
    expect(b.lead.events.list(b.record.id)).toEqual([]);
  });

  it('follows the standing lead when both are on: no session of its own, one run_started event', async () => {
    const b = await boot({ dispatch: 'on' });
    const { runId, ticket } = await b.start();
    expect(b.leadAgents()).toHaveLength(0);
    expect(b.orch.runs.getLeadMode(runId)).toBe('standing');
    const events = b.lead.events.list(b.record.id);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      kind: 'run_started',
      runId,
      ticketId: ticket.id,
      sourceKey: `run:${runId}:started`,
      state: 'queued',
    });
    expect(b.control.counters().diagnostics['lead-served-by-standing-lead']).toBe(1);
  });

  it('shows the run’s lead as served by the project lead, not as a lead that never started', async () => {
    const b = await boot({ dispatch: 'on' });
    const { runId } = await b.start();
    const lead = b.control.peek(runId)?.agents.find((a) => a.kind === 'lead');
    expect(lead?.status).toBe('RUNNING');
    expect(lead?.latestActivity).toBe('Served by the project lead');
    // The run page reads the same row.
    const page = await b.get(`/api/runs/${runId}`);
    const shown = (page.body as { agents: { kind: string; status: string }[] }).agents.find(
      (a) => a.kind === 'lead',
    );
    expect(shown?.status).toBe('RUNNING');
    // The owner's chat to it is not a fault: the project lead reads it as an event.
    const dropsBefore = b.control.counters().diagnostics['message-dropped'] ?? 0;
    b.control.chat(runId, { text: 'Prefer the small change.' });
    await b.settle();
    expect(b.control.counters().diagnostics['message-dropped'] ?? 0).toBe(dropsBefore);
    // A run with its own lead is left as it was: its lead is a session that starts by itself.
    const own = await boot({ dispatch: 'on', lead: false });
    const ownRun = await own.start();
    expect(
      own.control.peek(ownRun.runId)?.agents.find((a) => a.kind === 'lead')?.latestActivity,
    ).not.toBe('Served by the project lead');
  });

  it('a run keeps its mode: switching the lead on or off later changes nothing for runs already made', async () => {
    const b = await boot({ dispatch: 'on', lead: false });
    const own = await b.start('Own lead');
    expect(b.orch.runs.getLeadMode(own.runId)).toBeNull();
    b.lead.leads.setEnabled(b.project.id, true);
    const standing = await b.start('Standing lead');
    expect(b.orch.runs.getLeadMode(standing.runId)).toBe('standing');
    // The run that began with its own lead hears nothing more from the standing lead.
    b.control.chat(own.runId, { text: 'hello lead' });
    await b.settle();
    expect(b.lead.events.list(b.record.id).map((e) => e.runId)).toEqual([standing.runId]);
    // The standing run stays standing when the lead is switched off; it just records nothing now.
    b.lead.leads.setEnabled(b.project.id, false);
    b.control.chat(standing.runId, { text: 'anyone there' });
    await b.settle();
    expect(b.orch.runs.getLeadMode(standing.runId)).toBe('standing');
    expect(b.lead.events.list(b.record.id)).toHaveLength(1);
  });

  it('a standing run never gets a lead of its own, even when the flag is off later', async () => {
    const b = await boot({ dispatch: 'on' });
    // A separate planner: the lead starts only after the owner approves the plan.
    const wf = await b.send('put', `/api/projects/${b.project.id}/workflow`, {
      plannerMode: 'separate',
      stages: defaultProjectWorkflow('x', '2026-10-16T09:00:00.000Z').stages,
    });
    expect(wf.status).toBe(200);
    const { ticket, runId } = await b.start('Planned');
    expect(b.orch.runs.getLeadMode(runId)).toBe('standing');
    const planner = b.fake.agents.find((a) => a.spec.kind === 'planner');
    if (planner === undefined) throw new Error('the planner did not start');
    // The app starts again with dispatch off: the run's stored mode still decides.
    b.flag.on = false;
    planner.started();
    await b.settle();
    await planner.callLead('submit_plan', {
      summary: 'Add a theme toggle',
      steps: [{ title: 'Build the toggle', role: 'Builder', detail: 'In settings' }],
    });
    await b.settle();
    const plan = (await b.detail(ticket.id)).plans[0];
    await b.post(`/api/tickets/${ticket.id}/plans/${plan?.id ?? ''}/decision`, {
      decision: 'approve',
    });
    await b.settle();
    expect(b.leadAgents()).toHaveLength(0);
    expect(b.control.counters().diagnostics['lead-served-by-standing-lead']).toBeGreaterThan(0);
  });

  it('records the owner’s message as an event with the stored message’s id, not its text', async () => {
    const b = await boot({ dispatch: 'on' });
    const { runId } = await b.start();
    const marker = 'OWNER-TEXT-THAT-MUST-NOT-BE-STORED-IN-EVENTS';
    const stored = b.control.chat(runId, { text: marker });
    const events = b.lead.events.list(b.record.id);
    const reply = events.find((e) => e.kind === 'owner_reply');
    expect(reply?.sourceKey).toBe(`owner-message:${stored.id}`);
    expect(JSON.stringify(events)).not.toContain(marker);
    const rows = b.db.connection.prepare('SELECT * FROM project_lead_events').all();
    expect(JSON.stringify(rows)).not.toContain(marker);
    expect(JSON.stringify(b.log.lines)).not.toContain(marker);
  });
});

describe('a standing-lead turn through the control service', () => {
  async function turnSetup(options: { bridge?: boolean } = {}) {
    const b = await boot({ dispatch: 'on', ...options });
    const run = await b.start();
    const sessions = createSessionScheduler({ leadOn: () => true });
    const loop = createLeadWakeLoop({
      repos: b.lead,
      sessions,
      launcher: { start: (input) => b.control.startLeadTurn(input) },
      dispatch: () => true,
      logger: b.log.logger,
    });
    b.hook.yielded = (turnId, generation) => {
      loop.yielded(turnId, generation);
    };
    return { ...b, ...run, sessions, loop };
  }

  const tick = () => new Promise((resolve) => setImmediate(resolve));
  async function nextLeadAgent(b: Awaited<ReturnType<typeof turnSetup>>, count: number) {
    // A read checkout is a real `git` call: wait for it by the clock, not by turns of the loop.
    const until = Date.now() + 15_000;
    while (b.leadAgents().length < count && Date.now() < until) {
      await b.settle();
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const agent = b.leadAgents()[count - 1];
    if (agent === undefined) {
      throw new Error(`lead session ${count} did not start: ${JSON.stringify(b.log.lines)}`);
    }
    return agent;
  }

  it('starts a fresh read-only lead session in the project VM, apart from the run’s engine', async () => {
    const b = await turnSetup();
    const before = b.control.peek(b.runId);
    await b.loop.wake();
    const agent = await nextLeadAgent(b, 1);
    const leadId = before?.agents.find((a) => a.kind === 'lead')?.id;
    if (leadId === undefined) throw new Error('the run has no lead record');
    // The run's lead identity, a fresh session (nothing resumed), in the VM and the VM folder.
    expect(agent.id).toBe(leadId);
    expect(agent.spec.followUp).toBeUndefined();
    expect(agent.spec.vm?.vmName).toBe(`acp-p-${b.project.id}`);
    expect(agent.spec.vm?.agentRunId.startsWith(`${leadId}-`)).toBe(true);
    expect(isPathInside(b.folder, agent.spec.cwd)).toBe(true);
    expect(agent.spec.cwd).toBe(join(b.folder, 'read', leadId));
    expect(agent.spec.cwd).not.toBe(b.repo);
    // Told what the app knows: the run, its ticket and the event, from the app's records.
    expect(agent.spec.prompt).toContain(b.runId);
    expect(agent.spec.prompt).toContain(`run:${b.runId}:started`);
    // Read-only: any tool use is denied. The turn has the standing lead's tools, not the lead's.
    await expect(agent.ask('Bash', 'rm -rf')).resolves.toMatchObject({ allow: false });
    expect(agent.spec.leadTools).toBeUndefined();
    expect(agent.spec.standingLeadTools).toBeDefined();
    await expect(agent.callLead('start_agent', { role: 'x', task: 'y' })).rejects.toThrow(
      'no lead tools',
    );
    // The turn is running, holds the reserved slot, and the project's VM is in use.
    expect(b.lead.turns.latest(b.record.id)).toMatchObject({
      state: 'running',
      agentRunId: leadId,
    });
    expect(b.sessions.stats().running['standing-lead']).toBe(1);
    expect(b.control.vmInUse(b.project.id)).toBe(true);
    expect(b.control.activeRuns(b.project.id).map((r) => r.runId)).toContain(b.runId);
    // The run's own state is untouched by the session: its lead never started.
    expect(b.control.peek(b.runId)?.agents.find((a) => a.id === leadId)?.status).toBe(
      before?.agents.find((a) => a.id === leadId)?.status,
    );
    agent.finish('success');
    await b.loop.close();
  });

  it('notes the turn’s own provider session when it starts, for the owner’s usage view', async () => {
    const b = await turnSetup();
    await b.loop.wake();
    const agent = await nextLeadAgent(b, 1);
    const turn = b.lead.turns.latest(b.record.id);
    expect(turn).toMatchObject({ provider: null, providerSessionId: null });
    agent.started('sess-turn-1');
    await b.settle();
    expect(b.lead.turns.get(turn?.id ?? '')).toMatchObject({
      provider: 'claude-code',
      providerSessionId: 'sess-turn-1',
    });
    agent.finish('success');
    await b.loop.close();
  });

  it('keeps a turn running when its session cannot be noted, and counts it', async () => {
    const b = await turnSetup();
    await b.loop.wake();
    const agent = await nextLeadAgent(b, 1);
    const turn = b.lead.turns.latest(b.record.id);
    const noting = vi.spyOn(b.lead.turns, 'recordSession').mockImplementation(() => {
      throw new Error('the database is busy');
    });
    try {
      agent.started('sess-turn-2');
      await b.settle();
    } finally {
      noting.mockRestore();
    }
    expect(b.lead.turns.get(turn?.id ?? '')).toMatchObject({ state: 'running' });
    expect(b.control.counters().diagnostics['lead-turn-session-not-noted']).toBe(1);
    agent.finish('success');
    await b.loop.close();
  });

  it('answers a ticket tool through the lead’s own handler, and refuses a call that names no run or another one', async () => {
    const b = await turnSetup();
    await b.loop.wake();
    const agent = await nextLeadAgent(b, 1);
    const listed = await agent.callStanding('list_agents', { runId: b.runId });
    expect(typeof listed).toBe('string');
    await expect(agent.callStanding('list_agents', {})).rejects.toThrow('Name the run');
    await expect(agent.callStanding('list_agents', { runId: 'another-run' })).rejects.toThrow(
      'serves another run',
    );
    // The engine's checks still apply: no helper starts before the owner approved a plan.
    await expect(
      agent.callStanding('start_agent', { runId: b.runId, role: 'Builder', task: 'Build it' }),
    ).rejects.toThrow(/plan/i);
    expect(b.control.peek(b.runId)?.agents.filter((a) => a.kind === 'worker')).toEqual([]);
    agent.finish('success');
    await b.loop.close();
  });

  it('without a tool bridge a turn has no usable tools and can only end as an interrupt', async () => {
    const b = await turnSetup({ bridge: false });
    await b.loop.wake();
    const agent = await nextLeadAgent(b, 1);
    expect(agent.spec.leadTools).toBeUndefined();
    await expect(agent.callStanding('list_agents', { runId: b.runId })).rejects.toThrow(
      LEAD_TURN_NO_TOOLS_MESSAGE,
    );
    await expect(
      agent.callStanding('yield_lead', { runId: b.runId, handledEventIds: [], noteUpdates: [] }),
    ).rejects.toThrow(LEAD_TURN_NO_TOOLS_MESSAGE);
    expect(b.lead.turns.latest(b.record.id)).toMatchObject({ state: 'running' });
    agent.finish('success');
    await b.loop.close();
  });

  it('ends the turn as yielded on an accepted yield: events handled, session stopped, slot freed, no interrupt', async () => {
    const b = await turnSetup();
    await b.loop.wake();
    const agent = await nextLeadAgent(b, 1);
    const claimed = b.lead.events.list(b.record.id, { states: ['claimed'] });
    expect(claimed.length).toBeGreaterThan(0);
    const reply = await agent.callStanding('yield_lead', {
      runId: b.runId,
      handledEventIds: claimed.map((e) => e.id),
      noteUpdates: [{ op: 'add', text: 'Dark mode is a settings toggle.' }],
    });
    expect(reply).toContain('handled');
    await b.loop.idle();
    expect(b.lead.turns.latest(b.record.id)).toMatchObject({
      state: 'yielded',
      interruptReason: null,
    });
    expect(b.lead.events.counts(b.record.id)).toEqual({ queued: 0, claimed: 0, blocked: 0 });
    expect(b.lead.notes.list(b.record.id).map((n) => n.text)).toEqual([
      'Dark mode is a settings toggle.',
    ]);
    expect(b.loop.stats()).toMatchObject({ turnsYielded: 1, turnsInterrupted: 0 });
    // The session was stopped by the app (the yield ends the turn), and nothing started again.
    expect(b.leadAgents()).toHaveLength(1);
    // The slot frees once the VM's stop is confirmed, a moment after the session ended.
    const until = Date.now() + 10_000;
    while (b.sessions.stats().running['standing-lead'] !== 0 && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(b.sessions.stats().running['standing-lead']).toBe(0);
    expect(b.control.vmInUse(b.project.id)).toBe(false);
    await b.loop.close();
  });

  it('ends a running turn at once when the owner switches the lead off, and frees the project', async () => {
    const b = await turnSetup();
    const store = createProjectLeadStore({
      repos: b.lead,
      vm: createWorkspaceRepositories(b.db).projectVm,
      projects: createRepositories(b.db).projects,
      workflowOf: () =>
        Promise.resolve({ graph: workflowTemplateV3('todays-setup', { planner: true }) }),
      onSwitchedOff: (projectId) => b.loop.interruptProject(projectId, 'lead-off'),
      logger: b.log.logger,
    });
    await b.loop.wake();
    const agent = await nextLeadAgent(b, 1);
    const turn = b.lead.turns.latest(b.record.id);
    expect(turn).toMatchObject({ state: 'running' });
    expect(b.control.vmInUse(b.project.id)).toBe(true);

    await store.setEnabled(b.project.id, false);
    // Not the five-minute limit: the turn ends as soon as the stop is confirmed.
    await b.loop.idle();
    expect(b.lead.turns.get(turn?.id ?? '')).toMatchObject({
      state: 'interrupted',
      interruptReason: 'lead-off',
    });
    // `yield_lead` stays refused: the lead is off, and the turn is over.
    await expect(
      agent.callStanding('yield_lead', { runId: b.runId, handledEventIds: [], noteUpdates: [] }),
    ).rejects.toThrow();
    expect(b.lead.turns.get(turn?.id ?? '')?.state).toBe('interrupted');
    // The slot frees once the VM's stop is confirmed; then nothing holds the project's VM, which
    // is what removing the VM checks.
    const until = Date.now() + 10_000;
    while (b.sessions.stats().running['standing-lead'] !== 0 && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(b.sessions.stats().running['standing-lead']).toBe(0);
    expect(b.control.vmInUse(b.project.id)).toBe(false);
    expect(b.loop.projectBusy(b.project.id)).toBe(false);
    // Nothing started again for the events that went back to the queue.
    expect(b.leadAgents()).toHaveLength(1);
    await b.loop.close();
  });

  it('keeps a turn whose yield was refused running, so the lead can fix it and yield again', async () => {
    const b = await turnSetup();
    await b.loop.wake();
    const agent = await nextLeadAgent(b, 1);
    await expect(
      agent.callStanding('yield_lead', {
        runId: b.runId,
        handledEventIds: ['not-an-event-of-this-turn'],
        noteUpdates: [],
      }),
    ).rejects.toThrow('Nothing changed');
    expect(b.lead.turns.latest(b.record.id)).toMatchObject({ state: 'running' });
    expect(b.lead.events.counts(b.record.id).claimed).toBeGreaterThan(0);
    agent.finish('success');
    await b.loop.close();
  });

  it('reads a quiet end as an interrupt, stops the VM turn, frees the slot and blocks on the third try', async () => {
    const b = await turnSetup();
    await b.loop.wake();
    for (let tries = 1; tries <= PROJECT_LEAD_MAX_EVENT_ATTEMPTS; tries++) {
      const agent = await nextLeadAgent(b, tries);
      // A success with no yield is still not a success.
      agent.finish('success');
      await b.settle();
      await tick();
    }
    await b.loop.idle();
    expect(b.leadAgents()).toHaveLength(PROJECT_LEAD_MAX_EVENT_ATTEMPTS);
    expect(b.lead.events.counts(b.record.id)).toEqual({ queued: 0, claimed: 0, blocked: 1 });
    expect(b.lead.turns.latest(b.record.id)).toMatchObject({
      state: 'interrupted',
      interruptReason: 'ended-without-yield',
      generation: PROJECT_LEAD_MAX_EVENT_ATTEMPTS,
    });
    // Every turn's VM process group was stopped, and the slot is free.
    const leadId = b.control.peek(b.runId)?.agents.find((a) => a.kind === 'lead')?.id ?? '';
    expect(b.vm.stops.filter((v) => v.agentRunId.startsWith(`${leadId}-`))).toHaveLength(
      PROJECT_LEAD_MAX_EVENT_ATTEMPTS,
    );
    expect(b.sessions.stats().running['standing-lead']).toBe(0);
    expect(b.control.vmInUse(b.project.id)).toBe(false);
    await b.loop.close();
  });

  it('keeps a project from being removed while a turn serves its ended run', async () => {
    const b = await turnSetup();
    b.control.stopRun(b.runId);
    await b.settle();
    expect(b.control.peek(b.runId)?.run.status).toBe('CANCELLED');
    // The end is a milestone the lead is told about.
    expect(b.lead.events.list(b.record.id).map((e) => e.sourceKey)).toContain(
      `run:${b.runId}:ended:CANCELLED`,
    );
    expect(b.control.activeRuns(b.project.id)).toEqual([]);
    await b.loop.wake();
    const agent = await nextLeadAgent(b, 1);
    // The run is over, yet its turn is at work in the VM: removal must wait for it.
    expect(b.control.activeRuns(b.project.id).map((r) => r.runId)).toEqual([b.runId]);
    agent.finish('success');
    await b.loop.close();
    await b.settle();
    expect(b.control.activeRuns(b.project.id)).toEqual([]);
  });

  it('counts the run as at work while a turn is still preparing its VM', async () => {
    const b = await turnSetup();
    b.control.stopRun(b.runId);
    await b.settle();
    expect(b.control.activeRuns(b.project.id)).toEqual([]);
    // The VM takes its time: the turn has a slot and no session yet.
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    const prepare = b.vm.prepare.bind(b.vm);
    let reached = false;
    b.vm.prepare = async (input) => {
      reached = true;
      await gate;
      return prepare(input);
    };
    await b.loop.wake();
    const until = Date.now() + 15_000;
    while (!reached && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(b.leadAgents()).toHaveLength(0);
    // Removal must wait for it: a checkout and a VM hold are being made for the project.
    expect(b.control.activeRuns(b.project.id).map((r) => r.runId)).toEqual([b.runId]);
    open();
    const agent = await nextLeadAgent(b, 1);
    agent.finish('success');
    await b.loop.close();
    await b.settle();
    expect(b.control.activeRuns(b.project.id)).toEqual([]);
  }, 30_000);

  it('a throw while preparing a turn refuses it: no count, no slot, no VM hold is left behind', async () => {
    const b = await turnSetup();
    b.control.stopRun(b.runId);
    await b.settle();
    const released = vi.fn();
    const slot = { class: 'standing-lead' as const, key: 'throwing-turn', release: released };
    const input = {
      projectId: b.project.id,
      runId: b.runId,
      turnId: 'turn-1',
      generation: 1,
      prompt: 'Look at the run.',
      slot,
    };
    const read = vi.spyOn(b.repos.projects, 'getById').mockImplementation(() => {
      throw new Error('the database is gone');
    });
    try {
      const outcome = b.control.startLeadTurn(input);
      expect(await outcome).toEqual({ ok: false, reason: 'start-failed' });
    } finally {
      read.mockRestore();
    }
    expect(b.control.activeRuns(b.project.id)).toEqual([]);
    expect(released).toHaveBeenCalledTimes(1);
    expect(b.leadAgents()).toHaveLength(0);
  }, 30_000);

  it('a turn that ends still frees the run even if its slot release throws', async () => {
    const b = await turnSetup();
    b.control.stopRun(b.runId);
    await b.settle();
    const released = vi.fn(() => {
      throw new Error('the scheduler is gone');
    });
    const slot = { class: 'standing-lead' as const, key: 'throwing-release', release: released };
    const outcome = await b.control.startLeadTurn({
      projectId: b.project.id,
      runId: b.runId,
      turnId: 'turn-1',
      generation: 1,
      prompt: 'Look at the run.',
      slot,
    });
    expect(outcome).toMatchObject({ ok: true });
    const agent = await nextLeadAgent(b, 1);
    expect(b.control.activeRuns(b.project.id).map((r) => r.runId)).toEqual([b.runId]);
    agent.finish('success');
    await b.settle();
    await new Promise((resolve) => setTimeout(resolve, 50));
    await b.settle();
    expect(released).toHaveBeenCalledTimes(1);
    // The run's count is released last, even though the slot release before it threw.
    expect(b.control.activeRuns(b.project.id)).toEqual([]);
  }, 30_000);

  it('offers start_ticket to the session only with a mode, and in that mode (ADR-0048 §3)', async () => {
    const b = await turnSetup();
    b.control.stopRun(b.runId);
    await b.settle();
    const turn = (turnId: string, startTickets?: 'queued' | 'queued-or-ready') => ({
      projectId: b.project.id,
      runId: b.runId,
      turnId,
      generation: 1,
      prompt: 'Look at the run.',
      slot: { class: 'standing-lead' as const, key: turnId, release: () => undefined },
      ...(startTickets !== undefined && { startTickets }),
    });
    expect(await b.control.startLeadTurn(turn('turn-mode', 'queued-or-ready'))).toMatchObject({
      ok: true,
    });
    const agent = await nextLeadAgent(b, 1);
    expect(agent.spec.standingLeadStartTickets).toBe('queued-or-ready');
    agent.finish('success');
    await b.settle();
    await new Promise((resolve) => setTimeout(resolve, 50));
    await b.settle();
    expect(await b.control.startLeadTurn(turn('turn-none'))).toMatchObject({ ok: true });
    const plain = await nextLeadAgent(b, 2);
    expect(plain.spec.standingLeadStartTickets).toBeUndefined();
    plain.finish('success');
    await b.settle();
  }, 30_000);

  it('a VM that fails to prepare refuses the turn and releases the hold', async () => {
    const b = await turnSetup();
    b.control.stopRun(b.runId);
    await b.settle();
    const released = vi.fn();
    const slot = { class: 'standing-lead' as const, key: 'throwing-turn', release: released };
    b.vm.prepare = () => {
      throw new Error('sbx exploded');
    };
    const outcome = await b.control.startLeadTurn({
      projectId: b.project.id,
      runId: b.runId,
      turnId: 'turn-1',
      generation: 1,
      prompt: 'Look at the run.',
      slot,
    });
    expect(outcome).toMatchObject({ ok: false });
    expect(b.control.activeRuns(b.project.id)).toEqual([]);
    await b.settle();
    expect(released).toHaveBeenCalledTimes(1);
    expect(b.leadAgents()).toHaveLength(0);
  }, 30_000);

  it('refuses a turn for a project without a VM, on the host never', async () => {
    const b = await turnSetup();
    b.vm.usesVmOverride.set(b.project.id, false);
    await b.loop.wake();
    await b.settle();
    await tick();
    await b.loop.idle();
    expect(b.leadAgents()).toHaveLength(0);
    // Refused before anything was prepared: no VM turn, no checkout.
    expect(b.vm.prepares).toEqual([]);
    expect(b.lead.turns.latest(b.record.id)).toMatchObject({
      state: 'interrupted',
      interruptReason: 'launch-refused',
    });
    expect(b.sessions.stats().running['standing-lead']).toBe(0);
    await b.loop.close();
  });
});
