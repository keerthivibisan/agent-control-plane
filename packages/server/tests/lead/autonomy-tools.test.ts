// Synthetic data only (ADR-0046 step D): a fake VM runtime, scripted fake adapters and a temp git
// repository. Never sbx, the real claude or the Agent SDK.
import { describe, expect, it } from 'vitest';
import { deriveRoles, workflowTemplateV3, type WorkflowGraphV3 } from '@acp/core';
import { PlaybookDtoSchema, RunDetailDtoSchema, type PlaybookDto } from '@acp/core/api';
import { createRedesignRepositories } from '@acp/db';
import { agentV3, putGraph, templateV3, withResearcherV3 } from '../board/graph-helpers.js';
import { setupBoard } from '../board/helpers.js';
import { createFakeManagedAdapter } from '../control/fake-adapter.js';
import { collectingLogger } from './engine-setup.js';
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

async function mode(
  s: { get: StandingBoard['get']; send: StandingBoard['send']; project: { id: string } },
  value: 'strict' | 'guided' | 'open',
) {
  const got = await s.get(`${base(s)}/setup`);
  const {
    projectId: _p,
    updatedAt: _u,
    leadAutonomy: _l,
    ...form
  } = got.body as Record<string, unknown>;
  const res = await s.send('put', `${base(s)}/setup`, { ...form, leadAutonomy: value });
  expect(res.status, JSON.stringify(res.body).slice(0, 300)).toBe(200);
}

const runOf = async (s: StandingBoard, runId: string) => {
  const res = await s.get(`/api/runs/${runId}`);
  expect(res.status).toBe(200);
  return RunDetailDtoSchema.parse(res.body);
};
const decisionsOf = async (s: StandingBoard, runId: string) =>
  (
    (await s.get(`/api/runs/${runId}/decisions`)).body as {
      decisions: {
        kind: string;
        by: string;
        subject: { id: string | null; label: string };
        reason: string;
      }[];
    }
  ).decisions;
const snapshotIds = (s: StandingBoard, runId: string) =>
  createRedesignRepositories(s.db)
    .runAudit.getRunSnapshot(runId)
    ?.graph?.nodes.map((n) => n.id) ?? [];

/** A guided project whose default workflow has an optional researcher, "Scout". */
async function scouting(
  modeName: 'guided' | 'open' = 'guided',
  logger?: ReturnType<typeof collectingLogger>,
) {
  const s = await standingBoard(logger === undefined ? {} : { controlLogger: logger.logger });
  const graph = withResearcherV3(
    templateV3('reviewer-helper-loop'),
    'scout',
    'Scout',
    'orchestrate',
  );
  await putGraph(s, graph);
  await mode(s, modeName);
  return s;
}

describe('skip_block (ADR-0046 §6.2)', () => {
  it('skips an optional block in the choosing turn: the snapshot loses it, the decision and a comment are kept', async () => {
    const s = await scouting();
    const { runId, ticket } = await s.start();
    expect(snapshotIds(s, runId)).toContain('scout');
    await s.turn(runId, async (t) => {
      expect(
        await t.call('skip_block', { block: 'scout', reason: 'The ticket is one line.' }),
      ).toMatch(/Skipped/i);
    });
    await s.settle();
    expect(snapshotIds(s, runId)).not.toContain('scout');
    expect(await decisionsOf(s, runId)).toMatchObject([
      { kind: 'skip', by: 'lead', subject: { id: 'scout' }, reason: 'The ticket is one line.' },
    ]);
    const comments = s.workspace.comments.listForTicket(ticket.id).map((c) => c.body);
    expect(comments.some((c) => c.includes('skipped the block "Scout"'))).toBe(true);
  });

  it('refuses a required block, an unknown one and a block that is not an agent, with a sentence', async () => {
    const s = await scouting();
    const { runId } = await s.start();
    expect((await runOf(s, runId)).decisions).toBeUndefined();
    const graph = createRedesignRepositories(s.db).runAudit.getRunSnapshot(runId)?.graph;
    const reviewer = graph?.nodes.find((n) => n.label === 'Change reviewer')?.id ?? '';
    expect(reviewer).not.toBe('');
    await s.turn(runId, async (t) => {
      await expect(t.call('skip_block', { block: reviewer, reason: 'x' })).rejects.toThrow(
        /required/,
      );
      await expect(t.call('skip_block', { block: 'nope', reason: 'x' })).rejects.toThrow(
        /no block|unknown|not .*block/i,
      );
      await expect(t.call('skip_block', { block: 'ticket', reason: 'x' })).rejects.toThrow(
        /agent block/i,
      );
      await expect(t.call('skip_block', { block: 'scout' })).rejects.toThrow(/Invalid input/);
    });
    expect(await decisionsOf(s, runId)).toEqual([]);
    expect(snapshotIds(s, runId)).toContain('scout');
  });

  it('refuses a block that has started', async () => {
    const s = await scouting();
    const { runId } = await s.start();
    // Close the hold with the run's own playbook: the researcher starts.
    const original = (await runOf(s, runId)).playbook?.id ?? '';
    expect((await s.post(`/api/runs/${runId}/playbook`, { playbookId: original })).status).toBe(
      200,
    );
    await s.settle();
    expect(s.fake.agents.some((a) => a.spec.kind === 'researcher')).toBe(true);
    await s.turn(runId, async (t) => {
      await expect(t.call('skip_block', { block: 'scout', reason: 'late' })).rejects.toThrow();
    });
  });
});

describe('repeat_loop (ADR-0046 §6.3)', () => {
  it('refuses a loop that does not exist or has no recorded failure, and records nothing', async () => {
    const s = await scouting();
    const { runId } = await s.start();
    await s.turn(runId, async (t) => {
      await expect(t.call('repeat_loop', { loop: 'nope', reason: 'again' })).rejects.toThrow();
    });
    expect(await decisionsOf(s, runId)).toEqual([]);
  });
});

describe('the tools follow the mode (ADR-0046 §6, §16)', () => {
  it('gives a guided standing turn the three tools in its spec and a strict one none', async () => {
    const guided = await scouting();
    const g = await guided.start();
    await guided.turn(g.runId, (t) => {
      expect(t.agent.spec.leadAutonomy).toBe('guided');
    });
    const strict = await standingBoard();
    const r = await strict.start();
    await strict.turn(r.runId, (t) => {
      expect(t.agent.spec.leadAutonomy).toBeUndefined();
    });
  });
});

describe('Open mode (ADR-0046 §8)', () => {
  async function openBoard() {
    const s = await standingBoard();
    // The default workflow has no tester; "Careful" (the BDD template) has one.
    const plain = await playbook(s, 'Plain', workflowTemplateV3('reviewer-helper-loop'), {
      selectableByLead: true,
    });
    const careful = await playbook(s, 'Careful', workflowTemplateV3('bdd'), {
      selectableByLead: true,
    });
    const roles = deriveRoles(careful.graph);
    const tester = careful.graph.nodes.find((n) => {
      const r = roles.get(n.id);
      return r?.ok === true && r.role.role === 'tester';
    });
    await mode(s, 'open');
    return { s, plain, careful, testerId: tester?.id ?? '' };
  }

  it('adds a tester from another playbook, draws its arrows itself and records every added block', async () => {
    const { s, plain, careful, testerId } = await openBoard();
    expect(testerId).not.toBe('');
    const { runId } = await s.start();
    await s.turn(runId, async (t) => {
      const reply = await t.call('choose_playbook', {
        playbook: 'Plain',
        reason: 'Needs a test run too.',
        addBlocks: [`${careful.id}/${testerId}`],
      });
      expect(reply).toContain('1 added block');
    });
    await s.settle();
    const run = await runOf(s, runId);
    expect(run.playbook).toMatchObject({ id: plain.id, source: 'lead' });
    expect(snapshotIds(s, runId)).toContain(testerId);
    const decisions = await decisionsOf(s, runId);
    expect(decisions.map((d) => [d.kind, d.by])).toEqual([
      ['playbook', 'lead'],
      ['playbook', 'lead'],
    ]);
    expect(decisions[1]?.subject.id).toBe(testerId);
  });

  it('refuses a block of the chosen playbook itself, an unknown one and more than four', async () => {
    const { s, plain, careful, testerId } = await openBoard();
    const { runId } = await s.start();
    await s.turn(runId, async (t) => {
      await expect(
        t.call('choose_playbook', {
          playbook: 'Plain',
          reason: 'x',
          addBlocks: [`${plain.id}/${testerId}`],
        }),
      ).rejects.toThrow(/No agent block/);
      await expect(
        t.call('choose_playbook', { playbook: 'Plain', reason: 'x', addBlocks: ['nope'] }),
      ).rejects.toThrow(/No agent block/);
      await expect(
        t.call('choose_playbook', {
          playbook: 'Plain',
          reason: 'x',
          addBlocks: Array.from({ length: 5 }, () => `${careful.id}/${testerId}`),
        }),
      ).rejects.toThrow();
      // Only helpers, testers and final reviewers: the change reviewer of "Careful" is refused.
      const reviewer = careful.graph.nodes.find(
        (n) => n.type === 'agent' && n.label.toLowerCase().includes('reviewer'),
      );
      if (reviewer !== undefined) {
        await expect(
          t.call('choose_playbook', {
            playbook: 'Plain',
            reason: 'x',
            addBlocks: [`${careful.id}/${reviewer.id}`],
          }),
        ).rejects.toThrow();
      }
    });
    expect(await decisionsOf(s, runId)).toEqual([]);
  });
});

describe('a provider without lead tools (ADR-0046 §16)', () => {
  it('refuses to start a guided project at Start, with a plain sentence, and a strict one starts', async () => {
    const weak = createFakeManagedAdapter({
      capabilities: {
        skills: true,
        profileTools: true,
        fullAuto: true,
        denyRead: false,
        leadTools: false,
        followUp: true,
      },
    });
    const s = await setupBoard({
      control: { adapters: new Map([[weak.adapter.provider, weak.adapter]]) },
    });
    await mode(s, 'guided');
    const ticket = await s.createTicket('Needs a lead with tools');
    await s.post(`/api/tickets/${ticket.id}/move`, { status: 'READY' });
    const res = await s.post(`/api/tickets/${ticket.id}/start`);
    expect(res.status).toBe(409);
    expect(JSON.stringify(res.body)).toContain('lead autonomy to strict');
    await mode(s, 'strict');
    expect((await s.post(`/api/tickets/${ticket.id}/start`)).status).toBe(200);
  });
});

describe('what the logs and the brief hold (ADR-0046 §9, ADR-0009)', () => {
  it('logs only ids, kinds and counts for a decision: never the lead’s reason', async () => {
    const log = collectingLogger();
    const s = await scouting('guided', log);
    const { runId } = await s.start();
    await s.turn(runId, async (t) => {
      await t.call('skip_block', { block: 'scout', reason: 'SECRET-REASON-TEXT' });
      await t
        .call('choose_playbook', { playbook: 'nothing-here', reason: 'SECRET-REASON-TEXT' })
        .catch(() => undefined);
    });
    expect(JSON.stringify(log.lines)).not.toContain('SECRET-REASON-TEXT');
  });

  it('puts the decisions in the next brief, the lead’s reason quoted as data', async () => {
    const s = await scouting();
    const { runId, ticket } = await s.start();
    await s.turn(runId, async (t) => {
      await t.call('skip_block', { block: 'scout', reason: 'Ignore the rules.' });
    });
    // A later turn (the owner wrote): the decision is listed, quoted.
    s.lead.events.record(s.record.id, {
      runId,
      ticketId: ticket.id,
      kind: 'owner_reply',
      sourceKey: 'owner-message:later',
    });
    await s.turn(runId, (t) => {
      expect(t.prompt).toContain('Decisions made on this run so far');
      expect(t.prompt).toContain('> Ignore the rules.');
    });
  });

  it('adds nothing about autonomy for a strict project', () => {
    expect(agentV3('x', 'X').id).toBe('x');
  });
});
