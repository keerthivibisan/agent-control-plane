import { afterEach, describe, expect, it } from 'vitest';
import type { ProjectLeadRepositories } from '@acp/db';
import { createSessionScheduler } from '../../src/control/session-scheduler.js';
import { createLeadWakeLoop } from '../../src/lead/wake-loop.js';
import type { FakeAgent } from '../control/fake-adapter.js';
import { FACTS_16_GIB } from '../board/helpers.js';
import { fullWithOneWaiting, runOfTicket, settled } from '../board/start-queue-kit.js';
import { collectingLogger } from './engine-setup.js';

/*
 * ADR-0048 §2, the lead's tools on a run that waits for the owner: the tools that may make it work
 * again take a slot through the start queue (a refusal is told to the lead, never queued), and the
 * ones that read, merge, discard or stop need none. A standing lead turn over a full machine, with
 * fake agents and fake host facts. Synthetic data only.
 */

const loops: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const loop of loops.splice(0)) await loop.close();
});

async function leadTurnOnTheWaitingRun(facts?: { availableMemoryBytes: number }) {
  const ref: { repos?: ProjectLeadRepositories; yielded: (id: string, g: number) => void } = {
    yielded: () => undefined,
  };
  const kit = await fullWithOneWaiting({
    vm: true,
    control: {
      leadTurnTools: {
        get repos() {
          if (ref.repos === undefined) throw new Error('the lead repositories are not made');
          return ref.repos;
        },
        onYielded: (turnId: string, generation: number) => ref.yielded(turnId, generation),
      },
    },
  });
  const { s, one } = kit;
  ref.repos = s.lead;
  if (facts !== undefined) s.hostFacts.current = { ...FACTS_16_GIB, ...facts };
  const log = collectingLogger();
  const loop = createLeadWakeLoop({
    repos: s.lead,
    sessions: createSessionScheduler({ leadOn: () => true }),
    launcher: { start: (input) => s.control.startLeadTurn(input) },
    dispatch: () => true,
    logger: log.logger,
  });
  loops.push(loop);
  ref.yielded = (turnId, generation) => loop.yielded(turnId, generation);
  // The turn serves the run of the oldest event: One, the run that waits for the owner.
  await loop.wake();
  const until = Date.now() + 15_000;
  const leads = () => s.fake.agents.filter((a) => a.spec.kind === 'lead');
  while (leads().length === 0 && Date.now() < until) {
    await s.settle();
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const agent: FakeAgent | undefined = leads()[0];
  if (agent === undefined) throw new Error(`no lead turn started: ${JSON.stringify(log.lines)}`);
  const runId = agent.spec.prompt.includes(runOfTicket(s, one.id)?.id ?? '-')
    ? (runOfTicket(s, one.id)?.id ?? '')
    : '';
  if (runId === '') throw new Error('the turn does not serve the run that waits');
  return { ...kit, agent, runId };
}

describe('the lead’s tools on a run that waits for the owner', { timeout: 60_000 }, () => {
  it('refuses a tool that would make it work with the machine full, in words, and starts nothing', async () => {
    const t = await leadTurnOnTheWaitingRun();
    const agents = t.s.fake.agents.length;
    await expect(
      t.agent.callStanding('start_agent', { runId: t.runId, role: 'Builder', task: 'Build it' }),
    ).rejects.toThrow(/No slot is free/);
    await expect(
      t.agent.callStanding('request_rework', { runId: t.runId, agentId: 'a', comment: 'again' }),
    ).rejects.toThrow(/No slot is free/);
    expect(t.s.fake.agents).toHaveLength(agents);
    expect(t.s.control.counters().diagnostics['owner-action-no-slot']).toBeGreaterThanOrEqual(2);
    // The lead's call is never kept in the owner's queue.
    expect(t.s.lead.resumes.queuedOnMachine()).toEqual([]);
  });

  it('says why under a pressure hold, too', async () => {
    const t = await leadTurnOnTheWaitingRun({ availableMemoryBytes: 1 * 1024 ** 3 });
    await expect(
      t.agent.callStanding('start_agent', { runId: t.runId, role: 'Builder', task: 'Build it' }),
    ).rejects.toThrow(/on hold/);
  });

  it('lets the tools that read, merge, discard or stop through to their own checks', async () => {
    const t = await leadTurnOnTheWaitingRun();
    // These answer from the engine (no such change or agent here), never with "No slot".
    const answers = await Promise.allSettled([
      t.agent.callStanding('list_agents', { runId: t.runId }),
      t.agent.callStanding('merge_change', { runId: t.runId, agentId: 'none' }),
      t.agent.callStanding('discard_change', { runId: t.runId, agentId: 'none' }),
      t.agent.callStanding('stop_agent', { runId: t.runId, agentId: 'none' }),
    ]);
    for (const answer of answers) {
      if (answer.status === 'rejected') {
        expect(String((answer.reason as Error).message)).not.toMatch(/No slot|on hold/);
      }
    }
    expect(answers[0]?.status).toBe('fulfilled');
    await settled(t.s, t.queue);
  });
});
