import { afterEach, describe, expect, it } from 'vitest';
import {
  approveLatestPlan,
  bootWorkspace,
  createProject,
  createTicket,
  expectStatus,
  runDetail,
  setupBody,
  startHelper,
  startTicket,
  submitPlan,
  type WorkspaceServer,
} from '../verification/workspace/harness.js';

/*
 * ADR-0044 §9 through `startServer`: the cap of three counts roots (runs, chats, lead turns), never
 * a run's own agents. Three runs at once use every slot, and a parent helper with its child still
 * starts under one of them: nothing waits for a slot that only the stranded session could free.
 */

const open: WorkspaceServer[] = [];
afterEach(async () => {
  for (const b of open.splice(0)) await b.close();
});

describe('a run’s agent tree under a full cap', () => {
  it('three runs fill the machine and a parent helper with its child still starts', async () => {
    const b = await bootWorkspace();
    open.push(b);
    const runs: {
      ticketId: string;
      runId: string;
      lead: Awaited<ReturnType<typeof startTicket>>['lead'];
    }[] = [];
    for (const name of ['treea', 'treeb', 'treec']) {
      const project = await createProject(b, name);
      expectStatus(
        await b.put(
          `/api/projects/${project.id}/setup`,
          setupBody(name.toUpperCase(), { maxDepth: 2, maxConcurrentHelpers: 3 }),
        ),
        200,
      );
      const ticket = await createTicket(b, project.id, { title: `Work ${name}` });
      runs.push({ ticketId: ticket.id, ...(await startTicket(b, ticket.id)) });
    }
    // Three leads run: the cap is full of roots.
    expect(b.fake.agents.filter((a) => a.spec.kind === 'lead')).toHaveLength(3);

    const [first] = runs;
    if (first === undefined) throw new Error('no run');
    await submitPlan(b, first.ticketId, first.lead, 'Two levels', [
      { title: 'Split', role: 'Parent', detail: 'Starts a child' },
    ]);
    await approveLatestPlan(b, first.ticketId);
    // Before ADR-0044 §9 these waited for a slot the three leads never freed.
    const parent = await startHelper(b, first.runId, first.lead, 'Parent', 'Split the work');
    const child = await startHelper(b, first.runId, parent, 'Child', 'Do one part');
    const detail = await runDetail(b, first.runId);
    expect(detail.agents.filter((a) => a.status === 'RUNNING')).toHaveLength(3);
    expect(child.id).not.toBe(parent.id);
  }, 120_000);

  it('ACP_MAX_SESSIONS sets the cap the server runs with', async () => {
    const b = await bootWorkspace({ env: { ACP_MAX_SESSIONS: '2' } });
    open.push(b);
    const tickets: string[] = [];
    for (const name of ['capa', 'capb', 'capc']) {
      const project = await createProject(b, name);
      expectStatus(
        await b.put(`/api/projects/${project.id}/setup`, setupBody(name.toUpperCase())),
        200,
      );
      tickets.push((await createTicket(b, project.id, { title: `Work ${name}` })).id);
    }
    const [one, two, three] = tickets;
    if (one === undefined || two === undefined || three === undefined) throw new Error('no ticket');
    await startTicket(b, one);
    await startTicket(b, two);
    // The third run is accepted and waits: no process until one of the two ends.
    expectStatus(await b.post(`/api/tickets/${three}/move`, { status: 'READY' }), 200);
    expectStatus(await b.post(`/api/tickets/${three}/start`), 200);
    await new Promise((r) => setTimeout(r, 200));
    expect(b.fake.agents.filter((a) => a.spec.kind === 'lead')).toHaveLength(2);
  }, 120_000);
});
