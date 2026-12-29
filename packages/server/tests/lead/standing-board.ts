// Fake VM runtime, scripted fake adapters, temp git repository: never sbx, claude or the Agent SDK.
import { afterEach, expect } from 'vitest';
import { createOrchestrationRepositories, createProjectLeadRepositories } from '@acp/db';
import { workflowWords } from '@acp/orchestrator';
import { fakeVmRuntime } from '../control/vm-helpers.js';
import type { FakeAgent } from '../control/fake-adapter.js';
import { setupBoard } from '../board/helpers.js';
import { FILES } from '../board/loop-helpers.js';
import { createSessionScheduler } from '../../src/control/session-scheduler.js';
import { createStandingLead, type StandingLead } from '../../src/lead/standing-lead.js';
import { createLeadWakeLoop } from '../../src/lead/wake-loop.js';
import { collectingLogger } from './engine-setup.js';
import type { Logger } from '../../src/logger.js';

/*
 * ADR-0046 §12 (step B): a project whose runs follow the standing lead, over a VM project with a
 * fake runtime, a real board and the real control service. The test plays the engine's agents
 * (`b.fake`) and the standing lead's turns (`turn`). Synthetic data only.
 */

/** Wake loops of the running tests: stopped after each, so no session outlives its test. */
const loops: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const loop of loops.splice(0)) await loop.close();
});

export async function standingBoard(options: { controlLogger?: Logger } = {}) {
  const vm = fakeVmRuntime();
  const ref: {
    current: StandingLead | undefined;
    orch?: ReturnType<typeof createOrchestrationRepositories>;
    leadRepos?: ReturnType<typeof createProjectLeadRepositories>;
  } = { current: undefined };
  const hook = { yielded: (_turnId: string, _generation: number): void => undefined };
  const late: StandingLead = {
    serves: (id) => ref.current?.serves(id) ?? false,
    isStanding: (id) => ref.current?.isStanding(id) ?? false,
    observe: (prev, next, effects) => ref.current?.observe(prev, next, effects),
    ownerMessage: (run, id) => ref.current?.ownerMessage(run, id),
  };
  const s = await setupBoard({
    files: FILES,
    vm,
    ...(options.controlLogger !== undefined && { logger: options.controlLogger }),
    control: {
      standingLead: late,
      leadTurnTools: {
        get repos() {
          if (ref.leadRepos === undefined) throw new Error('the lead repositories are not made');
          return ref.leadRepos;
        },
        onYielded: (turnId: string, generation: number) => hook.yielded(turnId, generation),
      },
      isStandingRun: (id: string) => ref.orch?.runs.getLeadMode(id) === 'standing',
    },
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
    dispatch: () => true,
    logger: log.logger,
  });
  const record = lead.leads.setEnabled(s.project.id, true);
  const sessions = createSessionScheduler({ leadOn: () => true });
  const loop = createLeadWakeLoop({
    repos: lead,
    sessions,
    launcher: { start: (input) => s.control.startLeadTurn(input) },
    dispatch: () => true,
    workflowOf: (runId) => {
      const state = s.control.peek(runId);
      return state === undefined ? undefined : workflowWords(state);
    },
    autonomyOf: (runId) => s.control.autonomyBrief(runId),
    logger: log.logger,
  });
  loops.push(loop);
  hook.yielded = (turnId, generation) => {
    loop.yielded(turnId, generation);
  };
  /** Lead sessions the tests already took; the loop starts the next one by itself when events wait. */
  let taken = 0;

  /** A ticket moved to Ready and started; its run follows the standing lead. */
  async function start(title = 'Add dark mode') {
    const ticket = await s.createTicket(title);
    expect((await s.post(`/api/tickets/${ticket.id}/move`, { status: 'READY' })).status).toBe(200);
    const started = await s.post(`/api/tickets/${ticket.id}/start`);
    expect(started.status, JSON.stringify(started.body).slice(0, 400)).toBe(200);
    await s.settle();
    const run = orch.runs.list().find((r) => r.ticketId === ticket.id);
    if (run === undefined) throw new Error('the ticket has no run');
    expect(orch.runs.getLeadMode(run.id)).toBe('standing');
    return { ticket, runId: run.id };
  }

  const leadAgents = () => s.fake.agents.filter((a) => a.spec.kind === 'lead');

  /** Every event of the project's lead, as kind and key. */
  const events = () =>
    lead.events.list(record.id).map((e) => ({ kind: e.kind, key: e.sourceKey, state: e.state }));

  async function nextLeadAgent(index: number): Promise<FakeAgent> {
    // A read checkout is a real `git` call: wait for it by the clock, not by turns of the loop.
    const until = Date.now() + 15_000;
    while (leadAgents().length <= index && Date.now() < until) {
      await s.settle();
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const agent = leadAgents()[index];
    if (agent === undefined) {
      throw new Error(`lead session ${index + 1} did not start: ${JSON.stringify(log.lines)}`);
    }
    return agent;
  }

  /**
   * One standing-lead turn for `runId`: the loop claims the queued events (it starts a turn by
   * itself right after a yield when more are waiting), a session starts, `act` calls tools through
   * it, and the turn yields with every claimed event handled.
   */
  async function turn<T>(
    runId: string,
    act: (t: {
      call: (name: Parameters<FakeAgent['callStanding']>[0], input?: object) => Promise<string>;
      prompt: string;
      claimed: { kind: string; sourceKey: string }[];
      agent: FakeAgent;
    }) => T | Promise<T>,
  ): Promise<T> {
    await loop.wake();
    const agent = await nextLeadAgent(taken);
    taken += 1;
    const claimed = lead.events.list(record.id, { states: ['claimed'] });
    const call = (name: Parameters<FakeAgent['callStanding']>[0], input: object = {}) =>
      agent.callStanding(name, { runId, ...input });
    const result = await act({ call, prompt: agent.spec.prompt, claimed, agent });
    await call('yield_lead', { handledEventIds: claimed.map((e) => e.id), noteUpdates: [] });
    // The app stops the session after an accepted yield.
    const until = Date.now() + 10_000;
    while (!agent.ended && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return result;
  }

  return { ...s, vm, folder, lead, orch, record, start, turn, events, leadAgents, loop, log };
}

export type StandingBoard = Awaited<ReturnType<typeof standingBoard>>;
