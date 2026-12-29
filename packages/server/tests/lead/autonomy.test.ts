// Synthetic data only (ADR-0046 step D): a fake VM runtime, scripted fake adapters and a temp git
// repository. Never sbx, the real claude or the Agent SDK.
import { describe, expect, it } from 'vitest';
import { PLAYBOOK_HOLD_MS, workflowTemplateV3, type WorkflowGraphV3 } from '@acp/core';
import { PlaybookDtoSchema, RunDetailDtoSchema, type PlaybookDto } from '@acp/core/api';
import { createRedesignRepositories } from '@acp/db';
import { setupBoard } from '../board/helpers.js';
import { standingBoard, type StandingBoard } from './standing-board.js';

const base = (s: { project: { id: string } }) => `/api/projects/${s.project.id}`;

async function playbook(
  s: StandingBoard,
  name: string,
  graph: WorkflowGraphV3,
  extra: object = {},
): Promise<PlaybookDto> {
  const res = await s.send('post', `${base(s)}/playbooks`, { name, graph, ...extra });
  expect(res.status, JSON.stringify(res.body).slice(0, 300)).toBe(201);
  return PlaybookDtoSchema.parse(res.body);
}

/** The setup as the settings form sends it back: the stored one, with the mode as given. */
async function saveSetup(s: StandingBoard, change: { leadAutonomy?: string | null }) {
  const got = await s.get(`${base(s)}/setup`);
  expect(got.status).toBe(200);
  const {
    projectId: _p,
    updatedAt: _u,
    leadAutonomy: _l,
    ...form
  } = got.body as Record<string, unknown>;
  return s.send('put', `${base(s)}/setup`, { ...form, ...change });
}

async function setMode(s: StandingBoard, mode: 'strict' | 'guided' | 'open' | null) {
  const res = await saveSetup(s, { leadAutonomy: mode });
  expect(res.status, JSON.stringify(res.body).slice(0, 300)).toBe(200);
  return res.body as { leadAutonomy?: string };
}

/** A guided project with three playbooks: the default, a selectable one and a weaker one. */
async function guidedBoard(mode: 'guided' | 'open' = 'guided') {
  const s = await standingBoard();
  const careful = await playbook(s, 'Careful', workflowTemplateV3('todays-setup'), {
    description: 'Plan, build, review.',
    selectableByLead: true,
  });
  const light = await playbook(s, 'Light', workflowTemplateV3('lead-only'), {
    description: 'The lead alone.',
    selectableByLead: true,
  });
  const hidden = await playbook(s, 'Hidden', workflowTemplateV3('todays-setup'));
  await setMode(s, mode);
  return { s, careful, light, hidden };
}

const detailOf = async (s: StandingBoard, runId: string) => {
  const res = await s.get(`/api/runs/${runId}`);
  expect(res.status).toBe(200);
  return RunDetailDtoSchema.parse(res.body);
};
const decisionsOf = async (s: StandingBoard, runId: string) => {
  const res = await s.get(`/api/runs/${runId}/decisions`);
  expect(res.status).toBe(200);
  return (res.body as { decisions: { seq: number; kind: string; by: string; reason: string }[] })
    .decisions;
};
const leadComments = (s: StandingBoard, ticketId: string) =>
  s.workspace.comments
    .listForTicket(ticketId)
    .filter((c) => c.kind === 'system' && c.author === 'app')
    .map((c) => c.body);

describe('the project setting (ADR-0046 §3)', () => {
  it('is strict for a new project, is kept by a save that does not name it, and resets with null', async () => {
    const s = await standingBoard();
    const first = await s.get(`${base(s)}/setup`);
    expect((first.body as { leadAutonomy?: string }).leadAutonomy).toBeUndefined();
    expect((await setMode(s, 'guided')).leadAutonomy).toBe('guided');
    const kept = await saveSetup(s, {});
    expect(kept.status).toBe(200);
    expect((kept.body as { leadAutonomy?: string }).leadAutonomy).toBe('guided');
    expect((await setMode(s, null)).leadAutonomy).toBeUndefined();
    expect((await saveSetup(s, { leadAutonomy: 'wild' })).status).toBe(400);
  });
});

describe('a strict project is unchanged (ADR-0046 §3, §7.7)', () => {
  it('starts at once, with no hold, no autonomy and none of the three tools', async () => {
    const s = await standingBoard();
    const { runId } = await s.start();
    const run = await detailOf(s, runId);
    expect(run.hold ?? null).toBeNull();
    expect(run.leadAutonomy).toBeUndefined();
    expect(run.decisions).toBeUndefined();
    await s.turn(runId, async (t) => {
      expect(t.prompt).not.toContain('Lead autonomy');
      for (const tool of ['choose_playbook', 'skip_block', 'repeat_loop'] as const) {
        await expect(t.call(tool, { reason: 'x' })).rejects.toThrow();
      }
    });
  });
});

describe('the hold (ADR-0046 §7)', () => {
  it('opens for a standing run of a guided project: PLANNING, no agent starts, the brief lists the playbooks', async () => {
    const { s } = await guidedBoard();
    const { runId, ticket } = await s.start();
    const run = await detailOf(s, runId);
    expect(run.status).toBe('PLANNING');
    expect(run.leadAutonomy).toBe('guided');
    expect(typeof run.hold?.openedAt).toBe('string');
    expect(typeof run.hold?.expiresAt).toBe('string');
    expect(run.agents.filter((a) => a.status === 'RUNNING')).toEqual([]);
    expect(s.fake.agents.filter((a) => a.spec.kind !== 'lead')).toEqual([]);
    await s.turn(runId, (t) => {
      expect(t.prompt).toContain('waiting for your choice of playbook');
      expect(t.prompt).toContain('Careful');
      expect(t.prompt).toContain('Light');
      expect(t.prompt).toContain('not yours to choose');
    });
    expect(ticket.id).toBeTruthy();
  });

  it('the lead chooses a playbook: the snapshot is replaced, one decision and one comment are kept, the hold closes', async () => {
    const { s, careful } = await guidedBoard();
    const { runId, ticket } = await s.start();
    await s.turn(runId, async (t) => {
      const reply = await t.call('choose_playbook', {
        playbook: 'careful',
        reason: 'It is a risky change.',
      });
      expect(reply).toContain('Careful');
    });
    await s.settle();
    const run = await detailOf(s, runId);
    expect(run.hold ?? null).toBeNull();
    expect(run.playbook).toMatchObject({ id: careful.id, name: 'Careful', source: 'lead' });
    expect(await decisionsOf(s, runId)).toMatchObject([
      { seq: 1, kind: 'playbook', by: 'lead', reason: 'It is a risky change.' },
    ]);
    expect(leadComments(s, ticket.id).some((c) => c.includes('chose the playbook "Careful"'))).toBe(
      true,
    );
    const snapshot = createRedesignRepositories(s.db).runAudit.getRunSnapshot(runId);
    expect(snapshot?.hold).toBeUndefined();
    expect(snapshot?.leadAutonomy).toBe('guided');
    expect(snapshot?.graph?.nodes.length).toBeGreaterThan(0);
  });

  it('refuses every wrong choice with a plain sentence and changes nothing', async () => {
    const { s } = await guidedBoard();
    const { runId } = await s.start();
    await s.turn(runId, async (t) => {
      await expect(t.call('choose_playbook', { playbook: 'Nope', reason: 'x' })).rejects.toThrow(
        /no playbook/,
      );
      await expect(t.call('choose_playbook', { playbook: 'Hidden', reason: 'x' })).rejects.toThrow(
        /not made .* a playbook you may choose/,
      );
      // The floor: "Light" has no change reviewer, which the project's own flow requires.
      await expect(t.call('choose_playbook', { playbook: 'Light', reason: 'x' })).rejects.toThrow(
        /weaker than the project's own flow/,
      );
      await expect(
        t.call('choose_playbook', { playbook: 'Careful', reason: 'x', addBlocks: ['a/b'] }),
      ).rejects.toThrow(/Only an open project/);
      await expect(t.call('choose_playbook', { playbook: 'Careful' })).rejects.toThrow();
    });
    const run = await detailOf(s, runId);
    expect(run.hold).not.toBeNull();
    expect(await decisionsOf(s, runId)).toEqual([]);
  });

  it('refuses a second choice once the hold is closed', async () => {
    const { s } = await guidedBoard();
    const { runId } = await s.start();
    await s.turn(runId, async (t) => {
      await t.call('choose_playbook', { playbook: 'Careful', reason: 'ok' });
      await expect(
        t.call('choose_playbook', { playbook: 'Careful', reason: 'again' }),
      ).rejects.toThrow(/that time is over/);
    });
    expect(await decisionsOf(s, runId)).toHaveLength(1);
  });

  it('does not open when the owner named the playbook at Start', async () => {
    const { s, careful } = await guidedBoard();
    const ticket = await s.createTicket('Named');
    await s.post(`/api/tickets/${ticket.id}/move`, { status: 'READY' });
    const res = await s.post(`/api/tickets/${ticket.id}/start`, { playbookId: careful.id });
    expect(res.status).toBe(200);
    await s.settle();
    const runId = s.orch.runs.list().find((r) => r.ticketId === ticket.id)?.id ?? '';
    const run = await detailOf(s, runId);
    expect(run.hold ?? null).toBeNull();
    expect(run.playbook).toMatchObject({ id: careful.id, source: 'owner' });
  });
});

describe('how a hold closes without the lead (ADR-0046 §7.4)', () => {
  it('"Start with" the same playbook closes it and records the owner', async () => {
    const { s } = await guidedBoard();
    const { runId, ticket } = await s.start();
    const original = (await detailOf(s, runId)).playbook?.id ?? '';
    expect((await s.post(`/api/runs/${runId}/playbook`, { playbookId: original })).status).toBe(
      200,
    );
    await s.settle();
    expect((await detailOf(s, runId)).hold ?? null).toBeNull();
    expect(await decisionsOf(s, runId)).toMatchObject([{ kind: 'hold-closed', by: 'owner' }]);
    expect(leadComments(s, ticket.id).some((c) => c.includes('wait for the lead'))).toBe(true);
    // The hold is closed: a second press is refused.
    expect((await s.post(`/api/runs/${runId}/playbook`, { playbookId: original })).status).toBe(
      409,
    );
  });

  it('"Start with" another playbook needs no selectable flag and is not held to the floor', async () => {
    const { s, light } = await guidedBoard();
    const { runId } = await s.start();
    const res = await s.post(`/api/runs/${runId}/playbook`, { playbookId: light.id });
    expect(res.status, JSON.stringify(res.body).slice(0, 300)).toBe(200);
    await s.settle();
    const run = await detailOf(s, runId);
    expect(run.playbook).toMatchObject({ id: light.id, source: 'owner' });
    expect(await decisionsOf(s, runId)).toMatchObject([{ kind: 'playbook', by: 'owner' }]);
  });

  it('answers 404 for an unknown playbook and 400 for a bad body', async () => {
    const { s } = await guidedBoard();
    const { runId } = await s.start();
    expect((await s.post(`/api/runs/${runId}/playbook`, { playbookId: 'nope' })).status).toBe(404);
    expect((await s.post(`/api/runs/${runId}/playbook`, {})).status).toBe(400);
    expect(
      (await s.post(`/api/runs/${runId}/playbook`, { playbookId: 'x', extra: 1 })).status,
    ).toBe(400);
  });

  it('closes after the hold limit, and the run proceeds with its own playbook', async () => {
    const { s } = await guidedBoard();
    const { runId } = await s.start();
    s.clock.now = new Date(s.clock.now.getTime() + PLAYBOOK_HOLD_MS - 1000);
    s.control.sweep();
    expect((await detailOf(s, runId)).hold).not.toBeNull();
    s.clock.now = new Date(s.clock.now.getTime() + 2000);
    s.control.sweep();
    await s.settle();
    expect((await detailOf(s, runId)).hold ?? null).toBeNull();
    expect(await decisionsOf(s, runId)).toMatchObject([
      { kind: 'hold-closed', by: 'app', reason: '' },
    ]);
    expect((await decisionsOf(s, runId))[0]).toMatchObject({ subject: { label: 'timeout' } });
  });

  it('closes when the lead is switched off', async () => {
    const { s } = await guidedBoard();
    const { runId } = await s.start();
    s.lead.leads.setEnabled(s.project.id, false);
    s.control.sweep();
    await s.settle();
    expect((await decisionsOf(s, runId))[0]).toMatchObject({
      kind: 'hold-closed',
      subject: { label: 'lead-off' },
    });
  });

  it('does not count the hold toward the run time limit', async () => {
    const { s } = await guidedBoard();
    const { runId } = await s.start();
    // Waiting far longer than the run limit does not time the run out.
    s.clock.now = new Date(s.clock.now.getTime() + PLAYBOOK_HOLD_MS - 1000);
    s.control.sweep();
    const run = await detailOf(s, runId);
    expect(run.status).toBe('PLANNING');
  });
});

describe('Stop on a run that waits for the playbook (ADR-0046 §7)', () => {
  it('Stop in the hold leaves no hold; the sweep and a late choice then do nothing', async () => {
    const { s } = await guidedBoard();
    const { runId } = await s.start();
    const original = (await detailOf(s, runId)).playbook?.id ?? '';
    expect(original).not.toBe('');
    expect((await s.post(`/api/runs/${runId}/stop`, {})).status).toBe(200);
    await s.settle();
    const run = await detailOf(s, runId);
    expect(run.hold ?? null).toBeNull();
    expect(['CANCELLING', 'CANCELLED']).toContain(run.status);
    expect(await decisionsOf(s, runId)).toMatchObject([{ kind: 'hold-closed', by: 'app' }]);
    expect(((await decisionsOf(s, runId))[0] as { subject?: unknown }).subject).toMatchObject({
      label: 'stopped',
    });
    // Past the hold limit, with the lead switched off: nothing more is recorded.
    s.clock.now = new Date(s.clock.now.getTime() + PLAYBOOK_HOLD_MS + 1000);
    s.lead.leads.setEnabled(s.project.id, false);
    s.control.sweep();
    await s.settle();
    expect(await decisionsOf(s, runId)).toHaveLength(1);
    // "Start with" and the lead's choice are refused on the stopped run.
    const late = await s.post(`/api/runs/${runId}/playbook`, { playbookId: original });
    expect(late.status).toBe(409);
    expect(JSON.stringify(late.body)).toContain('no_playbook_hold');
    expect(s.fake.agents.filter((a) => a.spec.kind !== 'lead')).toHaveLength(0);
  });

  it('a finished run whose old snapshot still holds a hold shows none and records nothing', async () => {
    const { s } = await guidedBoard();
    const { runId } = await s.start();
    const audit = createRedesignRepositories(s.db).runAudit;
    const held = audit.getRunSnapshot(runId);
    if (held?.hold === undefined) throw new Error('the run stored no hold');
    expect((await s.post(`/api/runs/${runId}/stop`, {})).status).toBe(200);
    await s.settle();
    expect((await detailOf(s, runId)).status).toBe('CANCELLED');
    // What the build before the Stop fix left behind: a stopped run with its hold still stored.
    audit.setRunSnapshot(runId, { ...(audit.getRunSnapshot(runId) ?? held), hold: held.hold });
    const again = await setupBoard({
      reopen: { dbPath: s.dbPath, repo: s.repo, dataDir: s.dataDir },
    });
    const run = RunDetailDtoSchema.parse((await again.get(`/api/runs/${runId}`)).body);
    expect(run.status).toBe('CANCELLED');
    expect(run.hold ?? null).toBeNull();
    again.clock.now = new Date(again.clock.now.getTime() + PLAYBOOK_HOLD_MS + 1000);
    again.control.sweep();
    await again.settle();
    const kept = (await again.get(`/api/runs/${runId}/decisions`)).body as {
      decisions: { subject: { label: string } }[];
    };
    expect(kept.decisions.map((d) => d.subject.label)).toEqual(['stopped']);
  });

  it('Stop on a recovered hold leaves no hold either, and Continue is refused', async () => {
    const { s } = await guidedBoard();
    const { runId } = await s.start();
    const again = await setupBoard({
      reopen: { dbPath: s.dbPath, repo: s.repo, dataDir: s.dataDir },
    });
    expect(
      RunDetailDtoSchema.parse((await again.get(`/api/runs/${runId}`)).body).hold,
    ).toMatchObject({ recovered: true });
    expect((await again.post(`/api/runs/${runId}/stop`, {})).status).toBe(200);
    await again.settle();
    const run = RunDetailDtoSchema.parse((await again.get(`/api/runs/${runId}`)).body);
    expect(run.hold ?? null).toBeNull();
    const kept = (await again.get(`/api/runs/${runId}/decisions`)).body as {
      decisions: { kind: string; subject: { label: string } }[];
    };
    expect(kept.decisions.map((d) => d.subject.label)).toEqual(['restart', 'stopped']);
    expect((await again.post(`/api/runs/${runId}/continue`, {})).status).toBeGreaterThanOrEqual(
      400,
    );
    again.control.sweep();
    await again.settle();
    expect(
      ((await again.get(`/api/runs/${runId}/decisions`)).body as { decisions: unknown[] })
        .decisions,
    ).toHaveLength(2);
  });
});

describe('a restart (ADR-0046 §7.5)', () => {
  it('keeps the hold, recovered, with the decision; Continue then starts the run with its own playbook', async () => {
    const { s } = await guidedBoard();
    const { runId, ticket } = await s.start();
    expect((await detailOf(s, runId)).hold).not.toBeNull();
    const again = await setupBoard({
      reopen: { dbPath: s.dbPath, repo: s.repo, dataDir: s.dataDir },
    });
    const run = RunDetailDtoSchema.parse((await again.get(`/api/runs/${runId}`)).body);
    expect(run.hold).toMatchObject({ recovered: true });
    expect(run.status).toBe('PLANNING');
    expect(run.leadAutonomy).toBe('guided');
    expect(again.fake.agents).toHaveLength(0);
    const decisions = (await again.get(`/api/runs/${runId}/decisions`)).body as {
      decisions: { kind: string; by: string; subject: { label: string } }[];
    };
    expect(decisions.decisions).toMatchObject([
      { kind: 'hold-closed', by: 'app', subject: { label: 'restart' } },
    ]);
    expect(
      again.workspace.comments
        .listForTicket(ticket.id)
        .some((c) => c.body.includes('wait for the lead')),
    ).toBe(true);
    // A choice cannot be made any more, and "Start with" has no planner left to choose from.
    const late = await again.post(`/api/runs/${runId}/playbook`, {
      playbookId: run.playbook?.id ?? '',
    });
    expect(run.playbook?.id).toBeDefined();
    expect(late.status).toBe(409);
    expect(JSON.stringify(late.body)).toContain('no_playbook_hold');
    // The owner's Continue starts the playbook in the snapshot, with the briefs stored with it.
    const go = await again.post(`/api/runs/${runId}/continue`, {});
    expect(go.status, JSON.stringify(go.body).slice(0, 300)).toBe(200);
    const started = RunDetailDtoSchema.parse(go.body);
    expect(started.hold ?? null).toBeNull();
    expect(started.status).toBe('PLANNING');
    await again.settle();
    expect(again.fake.agents.length).toBeGreaterThan(0);
    expect(again.fake.agents[0]?.spec.prompt).toContain(ticket.key);
    // A second restart finds nothing waiting, and records nothing more.
    const kept = (await again.get(`/api/runs/${runId}/decisions`)).body as {
      decisions: { kind: string }[];
    };
    expect(kept.decisions.map((d) => d.kind)).toEqual(['hold-closed']);
  });

  it('a hold stored without its briefs is dropped like an interrupted run, with the restart record', async () => {
    const { s } = await guidedBoard();
    const { runId } = await s.start();
    const audit = createRedesignRepositories(s.db).runAudit;
    const stored = audit.getRunSnapshot(runId);
    if (stored?.hold === undefined) throw new Error('the run stored no hold');
    audit.setRunSnapshot(runId, { ...stored, hold: { openedAt: stored.hold.openedAt } });
    const again = await setupBoard({
      reopen: { dbPath: s.dbPath, repo: s.repo, dataDir: s.dataDir },
    });
    const run = RunDetailDtoSchema.parse((await again.get(`/api/runs/${runId}`)).body);
    expect(run.hold ?? null).toBeNull();
    expect(run.status).toBe('NEEDS_REVIEW');
    const kept = (await again.get(`/api/runs/${runId}/decisions`)).body as {
      decisions: { kind: string; subject: { label: string } }[];
    };
    expect(kept.decisions).toMatchObject([{ kind: 'hold-closed', subject: { label: 'restart' } }]);
    expect(again.fake.agents).toHaveLength(0);
  });

  it('keeps a choice the lead already made, in the stored snapshot and the playbook', async () => {
    const { s, careful } = await guidedBoard();
    const { runId } = await s.start();
    await s.turn(runId, async (t) => {
      await t.call('choose_playbook', { playbook: 'Careful', reason: 'Because.' });
    });
    await s.settle();
    const again = await setupBoard({
      reopen: { dbPath: s.dbPath, repo: s.repo, dataDir: s.dataDir },
    });
    const run = RunDetailDtoSchema.parse((await again.get(`/api/runs/${runId}`)).body);
    expect(run.playbook).toMatchObject({ id: careful.id, source: 'lead' });
    expect(run.decisions).toMatchObject([{ kind: 'playbook', by: 'lead', reason: 'Because.' }]);
  });
});

describe('a guided project without the standing lead (ADR-0046 §7.7)', () => {
  it('starts at once with no hold, and its own lead gets skip_block and repeat_loop but not choose_playbook', async () => {
    const s = await setupBoard();
    const got = await s.get(`${base(s)}/setup`);
    const {
      projectId: _p,
      updatedAt: _u,
      leadAutonomy: _l,
      ...form
    } = got.body as Record<string, unknown>;
    expect(
      (await s.send('put', `${base(s)}/setup`, { ...form, leadAutonomy: 'guided' })).status,
    ).toBe(200);
    const { detail } = await s.startTicket('Plain start');
    const runId = detail.currentRun?.id ?? '';
    const run = RunDetailDtoSchema.parse((await s.get(`/api/runs/${runId}`)).body);
    expect(run.hold ?? null).toBeNull();
    expect(run.leadAutonomy).toBe('guided');
    expect(s.fake.lead().spec.leadAutonomy).toBe('guided');
    await expect(
      s.fake.lead().callLead('choose_playbook', { playbook: 'x', reason: 'y' }),
    ).rejects.toThrow();
  });
});
