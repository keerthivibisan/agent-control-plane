import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import {
  LEAD_CHAT_MAX_COMMENTS_PER_TICKET,
  LEAD_CHAT_MAX_TICKETS_PER_DAY,
  LEAD_CHAT_MAX_TICKETS_PER_SESSION,
  PROJECT_LEAD_MAX_OPEN_QUESTIONS,
  workflowTemplateV3,
} from '@acp/core';
import { CSRF_HEADER, type LeadChatStartCardDto, type TicketDto } from '@acp/core/api';
import { HttpError } from '../../src/errors.js';
import { setupLeadChat } from './helpers.js';

/*
 * ADR-0047 §4, §5 (P3): the chat's board tools, each checked by the board's own rules, and the
 * Start card, which starts nothing until the owner approves it. Fake adapters only; synthetic data.
 */

let current: Awaited<ReturnType<typeof setupLeadChat>> | undefined;
afterEach(() => {
  current?.assistant.close();
  current = undefined;
});

type Chat = Awaited<ReturnType<typeof setupLeadChat>>;

async function setup(options: Parameters<typeof setupLeadChat>[0] = {}) {
  const s = await setupLeadChat(options);
  current = s;
  return s;
}

async function chatting(s: Chat) {
  expect((await s.post('/session', {})).status).toBe(201);
  expect((await s.post('/session/messages', { text: 'Hello' })).status).toBe(200);
  await s.flush();
  return s.agent();
}

function count(s: Chat, table: string): number {
  return s.db.connection.prepare(`SELECT COUNT(*) FROM "${table}"`).pluck().get() as number;
}

/** A ticket in Backlog, or in Ready. */
async function ticket(s: Chat, title: string, ready = false): Promise<TicketDto> {
  const made = await s.createTicket(title);
  if (ready)
    expect((await s.send('post', `/api/tickets/${made.id}/move`, { status: 'READY' })).status).toBe(
      200,
    );
  return made;
}

/** The ticket as the board has it now. */
async function now(s: Chat, id: string) {
  return (await s.detail(id)).ticket;
}

describe('create_ticket (ADR-0047 §4)', () => {
  it('creates a Backlog ticket as the lead, records who, and starts nothing', async () => {
    const s = await setup();
    const agent = await chatting(s);
    const rec = s.record();
    const runs = count(s, 'orchestration_runs');
    const reply = await agent.callChat('create_ticket', {
      title: 'Add dark mode',
      description: 'Toggle in settings',
      labels: ['ui'],
      priority: 'high',
    });
    expect(reply).toMatch(/^Created [A-Z]+-1 in the Backlog\. It starts nothing\.$/);
    const key = /([A-Z]+-1)/.exec(reply)?.[1] ?? '';
    const made = s.board.listTickets(s.project.id).find((t) => t.key === key);
    expect(made).toMatchObject({
      title: 'Add dark mode',
      status: 'BACKLOG',
      priority: 'high',
      labels: ['ui'],
      // No type given: the owner's type is open for the lead to propose later.
      typeSource: 'default',
    });
    const detail = await s.detail(made?.id ?? '');
    expect(detail.comments.map((c) => [c.author, c.body])).toEqual([
      ['lead', 'Created by the project lead in its chat.'],
    ]);
    // Shown in the chat as a line with the ticket.
    expect(rec.events).toContainEqual({
      type: 'board',
      action: { kind: 'created', ticketKey: key, summary: `Created ${key}` },
    });
    expect(count(s, 'orchestration_runs')).toBe(runs);
    expect(s.fake.agents.filter((a) => a.spec.kind !== 'assistant')).toHaveLength(0);
  });

  it('a type the chat gives is its proposal, not the owner’s', async () => {
    const s = await setup();
    const agent = await chatting(s);
    await agent.callChat('create_ticket', { title: 'Crash on save', type: 'bug' });
    const made = s.board.listTickets(s.project.id)[0];
    expect(made).toMatchObject({ type: 'bug', typeSource: 'lead' });
  });

  it('refuses unknown fields, a blank title and an unknown type', async () => {
    const s = await setup();
    const agent = await chatting(s);
    for (const input of [
      { title: 'x', status: 'READY' },
      { title: '   ' },
      { title: 'x', type: 'epic' },
      { title: 'x', labels: Array.from({ length: 11 }, (_, i) => `l${i}`) },
      {},
    ]) {
      await expect(agent.callChat('create_ticket', input)).rejects.toThrow(
        'Invalid input for create_ticket',
      );
    }
    expect(s.board.listTickets(s.project.id)).toHaveLength(0);
  });

  it(`refuses the ${LEAD_CHAT_MAX_TICKETS_PER_SESSION + 1}st ticket of one chat`, async () => {
    const s = await setup();
    const agent = await chatting(s);
    for (let i = 0; i < LEAD_CHAT_MAX_TICKETS_PER_SESSION; i++) {
      await agent.callChat('create_ticket', { title: `Ticket ${i}` });
    }
    await expect(agent.callChat('create_ticket', { title: 'One too many' })).rejects.toThrow(
      `already created ${LEAD_CHAT_MAX_TICKETS_PER_SESSION} tickets`,
    );
    expect(s.board.listTickets(s.project.id)).toHaveLength(LEAD_CHAT_MAX_TICKETS_PER_SESSION);
    // A new chat starts its own count of 20, within the day's 50.
    expect((await s.post('/session', {})).status).toBe(201);
    await s.post('/session/messages', { text: 'again' });
    await s.flush();
    await expect(s.agent().callChat('create_ticket', { title: 'Fresh chat' })).resolves.toContain(
      'Created',
    );
  });

  it(`refuses the ${LEAD_CHAT_MAX_TICKETS_PER_DAY + 1}st ticket of a project in one UTC day, across chats and a restart of the count`, async () => {
    const s = await setup();
    // The chat made 50 today (across several chats): written the way the chat writes them.
    for (let i = 0; i < LEAD_CHAT_MAX_TICKETS_PER_DAY; i++) {
      await s.board.createTicket(s.project.id, { title: `Earlier ${i}` }, 'lead');
    }
    // The owner's own tickets do not count.
    await s.createTicket('Owner ticket');
    const agent = await chatting(s);
    await expect(agent.callChat('create_ticket', { title: 'Over the day' })).rejects.toThrow(
      `created ${LEAD_CHAT_MAX_TICKETS_PER_DAY} tickets in this project today`,
    );
    // The next UTC day it may again.
    s.clock.now = new Date(s.clock.now.getTime() + 24 * 60 * 60 * 1000);
    await expect(agent.callChat('create_ticket', { title: 'Tomorrow' })).resolves.toContain(
      'Created',
    );
  });

  it('refuses when the chat has ended', async () => {
    const s = await setup();
    const agent = await chatting(s);
    await s.post('/session/end');
    await expect(agent.callChat('create_ticket', { title: 'Late' })).rejects.toThrow(
      'This chat has ended.',
    );
    expect(s.board.listTickets(s.project.id)).toHaveLength(0);
  });
});

describe('update_ticket (ADR-0047 §4)', () => {
  it('changes title, description and labels of a Backlog or Ready ticket, nothing else', async () => {
    const s = await setup();
    const agent = await chatting(s);
    const backlog = await ticket(s, 'First', false);
    const ready = await ticket(s, 'Second', true);
    const typed = await s.createTicket('Typed', { type: 'bug', priority: 'urgent' });
    await expect(
      agent.callChat('update_ticket', {
        ticketKey: backlog.key,
        title: 'First, renamed',
        description: 'New words',
        labels: ['a', 'b'],
      }),
    ).resolves.toBe(`Updated ${backlog.key}.`);
    await agent.callChat('update_ticket', { ticketKey: ready.key, title: 'Second, renamed' });
    await agent.callChat('update_ticket', { ticketKey: typed.key, title: 'Typed, renamed' });
    expect(await now(s, backlog.id)).toMatchObject({
      title: 'First, renamed',
      description: 'New words',
      labels: ['a', 'b'],
      status: 'BACKLOG',
    });
    expect(await now(s, ready.id)).toMatchObject({ title: 'Second, renamed', status: 'READY' });
    // The owner's type and priority stay theirs.
    expect(await now(s, typed.id)).toMatchObject({
      title: 'Typed, renamed',
      type: 'bug',
      typeSource: 'owner',
      priority: 'urgent',
    });
  });

  it('cannot change a type, a priority, a status or anything unknown, or change nothing', async () => {
    const s = await setup();
    const agent = await chatting(s);
    const t = await ticket(s, 'Plain');
    for (const input of [
      { ticketKey: t.key, type: 'bug' },
      { ticketKey: t.key, priority: 'urgent' },
      { ticketKey: t.key, status: 'DONE' },
      { ticketKey: t.key },
      { title: 'No key' },
    ]) {
      await expect(agent.callChat('update_ticket', input)).rejects.toThrow(
        'Invalid input for update_ticket',
      );
    }
    expect(await now(s, t.id)).toMatchObject({
      title: 'Plain',
      type: 'feature',
      priority: 'medium',
    });
  });

  it('refuses a ticket with a run, a finished one, an unknown one and one of another project', async () => {
    const s = await setup();
    const agent = await chatting(s);
    const { ticket: running } = await s.startTicket('Running');
    const cancelled = await ticket(s, 'Cancelled');
    await s.send('post', `/api/tickets/${cancelled.id}/move`, { status: 'CANCELLED' });
    const other = s.repos.projects.insert({
      name: 'other',
      rootPath: mkdtempSync(join(tmpdir(), 'acp-other-')),
    });
    const foreign = await s.board.createTicket(other.id, { title: 'Theirs' });
    for (const key of [running.key, cancelled.key]) {
      await expect(
        agent.callChat('update_ticket', { ticketKey: key, title: 'Nope' }),
      ).rejects.toThrow('not in Backlog or Ready');
    }
    for (const key of ['WEB-999', foreign.key]) {
      await expect(
        agent.callChat('update_ticket', { ticketKey: key, title: 'Nope' }),
      ).rejects.toThrow(`There is no ticket ${key} in this project.`);
    }
    expect((await now(s, running.id)).title).toBe('Running');
    expect(s.board.ticket(foreign.id).ticket.title).toBe('Theirs');
  });
});

describe('move_ticket (ADR-0047 §4)', () => {
  it('moves between Backlog and Ready, and says so in the chat', async () => {
    const s = await setup();
    const agent = await chatting(s);
    const rec = s.record();
    const t = await ticket(s, 'Movable');
    await expect(agent.callChat('move_ticket', { ticketKey: t.key, to: 'READY' })).resolves.toBe(
      `Moved ${t.key} to Ready.`,
    );
    expect((await now(s, t.id)).status).toBe('READY');
    await agent.callChat('move_ticket', { ticketKey: t.key, to: 'BACKLOG' });
    expect((await now(s, t.id)).status).toBe('BACKLOG');
    expect(rec.events.filter((e) => e.type === 'board')).toEqual([
      {
        type: 'board',
        action: { kind: 'moved', ticketKey: t.key, summary: `Moved ${t.key} to Ready` },
      },
      {
        type: 'board',
        action: { kind: 'moved', ticketKey: t.key, summary: `Moved ${t.key} to Backlog` },
      },
    ]);
    // Already there: said, not an action line.
    await expect(agent.callChat('move_ticket', { ticketKey: t.key, to: 'BACKLOG' })).resolves.toBe(
      `${t.key} is already in Backlog.`,
    );
    expect(rec.events.filter((e) => e.type === 'board')).toHaveLength(2);
  });

  it('never moves into or out of ACTIVE, DONE or CANCELLED', async () => {
    const s = await setup();
    const agent = await chatting(s);
    const t = await ticket(s, 'Stay');
    for (const to of ['ACTIVE', 'DONE', 'CANCELLED', 'PLANNING', 'backlog']) {
      await expect(agent.callChat('move_ticket', { ticketKey: t.key, to })).rejects.toThrow(
        'Invalid input for move_ticket',
      );
    }
    const { ticket: running } = await s.startTicket('Running');
    const cancelled = await ticket(s, 'Cancelled');
    await s.send('post', `/api/tickets/${cancelled.id}/move`, { status: 'CANCELLED' });
    for (const key of [running.key, cancelled.key]) {
      await expect(
        agent.callChat('move_ticket', { ticketKey: key, to: 'BACKLOG' }),
      ).rejects.toThrow('not in Backlog or Ready');
      await expect(agent.callChat('move_ticket', { ticketKey: key, to: 'READY' })).rejects.toThrow(
        'not in Backlog or Ready',
      );
    }
    expect((await now(s, t.id)).status).toBe('BACKLOG');
    expect((await now(s, running.id)).status).toBe('ACTIVE');
    expect((await now(s, cancelled.id)).status).toBe('CANCELLED');
  });

  it('refuses an unknown ticket and one of another project', async () => {
    const s = await setup();
    const agent = await chatting(s);
    const other = s.repos.projects.insert({
      name: 'other',
      rootPath: mkdtempSync(join(tmpdir(), 'acp-other-')),
    });
    const foreign = await s.board.createTicket(other.id, { title: 'Theirs' });
    for (const key of ['WEB-404', foreign.key]) {
      await expect(agent.callChat('move_ticket', { ticketKey: key, to: 'READY' })).rejects.toThrow(
        'There is no ticket',
      );
    }
    expect(s.board.ticket(foreign.id).ticket.status).toBe('BACKLOG');
  });
});

describe('comment_ticket (ADR-0047 §4)', () => {
  it('adds a comment with author lead, on any ticket of the project', async () => {
    const s = await setup();
    const agent = await chatting(s);
    const t = await ticket(s, 'Talked about');
    const { ticket: running } = await s.startTicket('Running');
    await expect(
      agent.callChat('comment_ticket', {
        ticketKey: t.key,
        text: 'Looks like a duplicate of WEB-1',
      }),
    ).resolves.toContain(`Comment added to ${t.key}`);
    await agent.callChat('comment_ticket', {
      ticketKey: running.key,
      text: 'A note on a live run',
    });
    const detail = await s.detail(t.id);
    expect(detail.comments.map((c) => [c.author, c.body, c.kind])).toEqual([
      ['lead', 'Looks like a duplicate of WEB-1', 'comment'],
    ]);
    expect((await s.detail(running.id)).comments.at(-1)?.author).toBe('lead');
  });

  it(`refuses the ${LEAD_CHAT_MAX_COMMENTS_PER_TICKET + 1}th comment on one ticket in a chat, not on another`, async () => {
    const s = await setup();
    const agent = await chatting(s);
    const a = await ticket(s, 'A');
    const b = await ticket(s, 'B');
    for (let i = 0; i < LEAD_CHAT_MAX_COMMENTS_PER_TICKET; i++) {
      await agent.callChat('comment_ticket', { ticketKey: a.key, text: `Comment ${i}` });
    }
    await expect(
      agent.callChat('comment_ticket', { ticketKey: a.key, text: 'Too many' }),
    ).rejects.toThrow(`already added ${LEAD_CHAT_MAX_COMMENTS_PER_TICKET} comments`);
    await expect(
      agent.callChat('comment_ticket', { ticketKey: b.key, text: 'Fine' }),
    ).resolves.toContain('Comment added');
    expect((await s.detail(a.id)).comments).toHaveLength(LEAD_CHAT_MAX_COMMENTS_PER_TICKET);
  });

  it('refuses long or empty text, unknown fields, an unknown ticket and one of another project', async () => {
    const s = await setup();
    const agent = await chatting(s);
    const t = await ticket(s, 'T');
    const other = s.repos.projects.insert({
      name: 'other',
      rootPath: mkdtempSync(join(tmpdir(), 'acp-other-')),
    });
    const foreign = await s.board.createTicket(other.id, { title: 'Theirs' });
    for (const input of [
      { ticketKey: t.key, text: 'x'.repeat(4001) },
      { ticketKey: t.key, text: '  ' },
      { ticketKey: t.key, text: 'x', author: 'owner' },
    ]) {
      await expect(agent.callChat('comment_ticket', input)).rejects.toThrow(
        'Invalid input for comment_ticket',
      );
    }
    for (const key of ['WEB-404', foreign.key]) {
      await expect(
        agent.callChat('comment_ticket', { ticketKey: key, text: 'Hi' }),
      ).rejects.toThrow('There is no ticket');
    }
    expect((await s.detail(t.id)).comments).toHaveLength(0);
    expect((await s.detail(foreign.id)).comments).toHaveLength(0);
  });
});

describe('ask_owner (ADR-0047 §4)', () => {
  it('stores a durable question with no run, about a ticket or not', async () => {
    const s = await setup();
    const agent = await chatting(s);
    const t = await ticket(s, 'Asked about');
    await expect(
      agent.callChat('ask_owner', {
        question: 'Which database should WEB-1 use?',
        ticketKey: t.key,
      }),
    ).resolves.toContain('stored for the owner');
    await agent.callChat('ask_owner', { question: 'Is this a Postgres project?' });
    const lead = s.lead.leads.get(s.project.id);
    const stored = s.lead.questions.list(lead?.id ?? '', { state: 'open' });
    expect(stored).toHaveLength(2);
    expect(stored.every((q) => q.runId === null && q.recipient === 'owner')).toBe(true);
    expect(stored.find((q) => q.ticketId === t.id)?.question).toBe(
      'Which database should WEB-1 use?',
    );
    expect(stored.filter((q) => q.ticketId === null)).toHaveLength(1);
  });

  it(`refuses the ${PROJECT_LEAD_MAX_OPEN_QUESTIONS + 1}st open question, long text and a foreign ticket`, async () => {
    const s = await setup();
    const agent = await chatting(s);
    for (let i = 0; i < PROJECT_LEAD_MAX_OPEN_QUESTIONS; i++) {
      await agent.callChat('ask_owner', { question: `Question ${i}?` });
    }
    await expect(agent.callChat('ask_owner', { question: 'One more?' })).rejects.toThrow(
      `${PROJECT_LEAD_MAX_OPEN_QUESTIONS} questions are already open`,
    );
    const lead = s.lead.leads.get(s.project.id);
    expect(s.lead.questions.list(lead?.id ?? '', { state: 'open' })).toHaveLength(
      PROJECT_LEAD_MAX_OPEN_QUESTIONS,
    );
    await expect(agent.callChat('ask_owner', { question: 'x'.repeat(1001) })).rejects.toThrow(
      'Invalid input for ask_owner',
    );
    await expect(
      agent.callChat('ask_owner', { question: 'About?', ticketKey: 'WEB-404' }),
    ).rejects.toThrow('There is no ticket');
  });
});

describe('queue_ticket and the Start card (ADR-0047 §5)', () => {
  it('shows a card for a Ready ticket and starts nothing', async () => {
    const s = await setup();
    const agent = await chatting(s);
    const rec = s.record();
    const t = await ticket(s, 'Ready one', true);
    const runs = count(s, 'orchestration_runs');
    const agents = s.fake.agents.length;
    const reply = await agent.callChat('queue_ticket', { ticketKey: t.key });
    expect(reply).toContain('Nothing starts until they approve it');
    const cards = rec.events.flatMap((e) => (e.type === 'start-card' ? [e.card] : []));
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({
      ticketKey: t.key,
      playbookId: null,
      playbookName: null,
      state: 'pending',
      requestId: null,
      runId: null,
      problem: null,
    });
    expect(count(s, 'orchestration_runs')).toBe(runs);
    expect(s.fake.agents).toHaveLength(agents);
    expect(count(s, 'project_lead_start_requests')).toBe(0);
    expect((await now(s, t.id)).status).toBe('READY');
  });

  it('refuses a Backlog ticket, one with a run, a duplicate card, an unknown ticket and a foreign one', async () => {
    const s = await setup();
    const agent = await chatting(s);
    const backlog = await ticket(s, 'Backlog');
    const { ticket: running } = await s.startTicket('Running');
    const ready = await ticket(s, 'Ready', true);
    const other = s.repos.projects.insert({
      name: 'other',
      rootPath: mkdtempSync(join(tmpdir(), 'acp-other-')),
    });
    const foreign = await s.board.createTicket(other.id, { title: 'Theirs' });
    await expect(agent.callChat('queue_ticket', { ticketKey: backlog.key })).rejects.toThrow(
      'Move it to Ready first',
    );
    await expect(agent.callChat('queue_ticket', { ticketKey: running.key })).rejects.toThrow(
      'it has a run, or it is finished',
    );
    await agent.callChat('queue_ticket', { ticketKey: ready.key });
    await expect(agent.callChat('queue_ticket', { ticketKey: ready.key })).rejects.toThrow(
      'already waits for the owner',
    );
    for (const key of ['WEB-404', foreign.key]) {
      await expect(agent.callChat('queue_ticket', { ticketKey: key })).rejects.toThrow(
        'There is no ticket',
      );
    }
  });

  it('allows ten waiting cards and refuses the eleventh', async () => {
    const s = await setup();
    const agent = await chatting(s);
    const tickets: TicketDto[] = [];
    for (let i = 0; i < 11; i++) tickets.push(await ticket(s, `Ready ${i}`, true));
    for (const t of tickets.slice(0, 10))
      await agent.callChat('queue_ticket', { ticketKey: t.key });
    await expect(agent.callChat('queue_ticket', { ticketKey: tickets[10]?.key })).rejects.toThrow(
      '10 Start cards already wait',
    );
  });

  it('names a playbook by name or id, and refuses an unknown one and one of another project', async () => {
    const s = await setup();
    const agent = await chatting(s);
    const rec = s.record();
    const mine = s.playbooks.create({
      projectId: s.project.id,
      name: 'Careful loop',
      graph: workflowTemplateV3('reviewer-helper-loop'),
    });
    const other = s.repos.projects.insert({
      name: 'other',
      rootPath: mkdtempSync(join(tmpdir(), 'acp-other-')),
    });
    const theirs = s.playbooks.create({
      projectId: other.id,
      name: 'Theirs',
      graph: workflowTemplateV3('reviewer-helper-loop'),
    });
    const a = await ticket(s, 'A', true);
    const b = await ticket(s, 'B', true);
    await agent.callChat('queue_ticket', { ticketKey: a.key, playbook: 'careful LOOP' });
    await agent.callChat('queue_ticket', { ticketKey: b.key, playbook: mine.id });
    const cards = rec.events.flatMap((e) => (e.type === 'start-card' ? [e.card] : []));
    expect(cards.map((c) => [c.playbookId, c.playbookName])).toEqual([
      [mine.id, 'Careful loop'],
      [mine.id, 'Careful loop'],
    ]);
    const c = await ticket(s, 'C', true);
    for (const playbook of ['Nope', theirs.id, theirs.name]) {
      await expect(agent.callChat('queue_ticket', { ticketKey: c.key, playbook })).rejects.toThrow(
        'There is no playbook',
      );
    }
  });

  it('with the standing lead on, refuses a playbook it could not keep', async () => {
    const s = await setup();
    s.lead.leads.setEnabled(s.project.id, true);
    const agent = await chatting(s);
    s.playbooks.create({
      projectId: s.project.id,
      name: 'Careful loop',
      graph: workflowTemplateV3('reviewer-helper-loop'),
    });
    const t = await ticket(s, 'T', true);
    await expect(
      agent.callChat('queue_ticket', { ticketKey: t.key, playbook: 'Careful loop' }),
    ).rejects.toThrow('chooses the playbook');
    await expect(agent.callChat('queue_ticket', { ticketKey: t.key })).resolves.toContain(
      'Start card',
    );
  });

  it('refuses unknown fields and an empty ticket key', async () => {
    const s = await setup();
    const agent = await chatting(s);
    for (const input of [{}, { ticketKey: 'nope' }, { ticketKey: 'WEB-1', start: true }]) {
      await expect(agent.callChat('queue_ticket', input)).rejects.toThrow(
        'Invalid input for queue_ticket',
      );
    }
  });
});

describe('Approve and Discard (ADR-0047 §5)', () => {
  async function card(s: Chat, agent: ReturnType<Chat['agent']>, ready = true) {
    const t = await ticket(s, 'Offered', ready);
    const rec = s.record();
    await agent.callChat('queue_ticket', { ticketKey: t.key });
    const dto = rec.events.flatMap((e) => (e.type === 'start-card' ? [e.card] : [])).at(-1);
    if (dto === undefined) throw new Error('no card');
    return { t, dto, rec };
  }

  for (const path of ['lead/chat', 'assistant']) {
    it(`/${path}: with the lead off, Approve is a plain Start and the card says which run`, async () => {
      const s = await setup();
      const agent = await chatting(s);
      const { t, dto, rec } = await card(s, agent);
      const res = await request(s.app)
        .post(`/api/projects/${s.project.id}/${path}/cards/${dto.id}/approve`)
        .set(CSRF_HEADER, s.token);
      expect(res.status).toBe(200);
      const body = res.body as LeadChatStartCardDto;
      expect(body).toMatchObject({ id: dto.id, state: 'started', requestId: null, problem: null });
      expect(body.runId).toBeTypeOf('string');
      // The ticket began its run, exactly as the Start click does.
      const started = await s.detail(t.id);
      expect(started.ticket.status).toBe('ACTIVE');
      expect(started.currentRun?.id).toBe(body.runId);
      expect(count(s, 'project_lead_start_requests')).toBe(0);
      // The change is on the stream, and the chat's agent is told.
      expect(rec.events.at(-1)).toMatchObject({ type: 'start-card', card: { state: 'started' } });
      await s.flush();
      expect(agent.sent.at(-1)).toContain(`The owner approved the start of ${t.key}`);
    });
  }

  it('with the standing lead on, Approve makes a start request and starts no run', async () => {
    const s = await setup();
    s.lead.leads.setEnabled(s.project.id, true);
    const agent = await chatting(s);
    const { t, dto } = await card(s, agent);
    const runs = count(s, 'orchestration_runs');
    const res = await s.post(`/cards/${dto.id}/approve`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ state: 'queued', runId: null, problem: null });
    const lead = s.lead.leads.get(s.project.id);
    const queued = s.lead.startRequests.list(lead?.id ?? '', { states: ['queued'] });
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({ ticketId: t.id, state: 'queued' });
    expect((res.body as { requestId: string }).requestId).toBe(queued[0]?.id);
    expect(count(s, 'orchestration_runs')).toBe(runs);
    expect((await now(s, t.id)).status).toBe('READY');
    await s.flush();
    expect(agent.sent.at(-1)).toContain('waits in the project');
  });

  it('Discard starts nothing, and the card cannot be approved afterwards', async () => {
    const s = await setup();
    const agent = await chatting(s);
    const { t, dto } = await card(s, agent);
    const res = await s.post(`/cards/${dto.id}/discard`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ state: 'discarded' });
    expect((await s.post(`/cards/${dto.id}/approve`)).status).toBe(409);
    expect((await s.post(`/cards/${dto.id}/discard`)).status).toBe(409);
    expect(count(s, 'orchestration_runs')).toBe(0);
    expect((await now(s, t.id)).status).toBe('READY');
    await s.flush();
    expect(agent.sent.at(-1)).toContain('discarded the Start card');
  });

  it('a second Approve finds the card decided and starts no second run', async () => {
    const s = await setup();
    const agent = await chatting(s);
    const { dto } = await card(s, agent);
    const [first, second] = await Promise.all([
      s.post(`/cards/${dto.id}/approve`),
      s.post(`/cards/${dto.id}/approve`),
    ]);
    expect([first.status, second.status].sort()).toEqual([200, 409]);
    expect(count(s, 'orchestration_runs')).toBe(1);
  });

  it('refuses Approve and Discard without the CSRF token, and an unknown card', async () => {
    const s = await setup();
    const agent = await chatting(s);
    const { t, dto } = await card(s, agent);
    for (const path of ['lead/chat', 'assistant']) {
      for (const action of ['approve', 'discard']) {
        const res = await request(s.app).post(
          `/api/projects/${s.project.id}/${path}/cards/${dto.id}/${action}`,
        );
        expect(res.status).toBe(403);
      }
    }
    expect((await s.post('/cards/not-a-card/approve')).status).toBe(404);
    expect((await s.post('/cards/not-a-card/discard')).status).toBe(404);
    expect(count(s, 'orchestration_runs')).toBe(0);
    expect((await now(s, t.id)).status).toBe('READY');
  });

  it('a ticket that left Ready meanwhile fails the card with a sentence and starts nothing', async () => {
    const s = await setup();
    const agent = await chatting(s);
    const { t, dto } = await card(s, agent);
    await s.send('post', `/api/tickets/${t.id}/move`, { status: 'BACKLOG' });
    const res = await s.post(`/cards/${dto.id}/approve`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      state: 'failed',
      runId: null,
      requestId: null,
      problem: `${t.key} is not in Ready any more, so it cannot be started.`,
    });
    expect(count(s, 'orchestration_runs')).toBe(0);
    await s.flush();
    expect(agent.sent.at(-1)).toContain('it was refused');
  });

  it('a start the board refuses fails the card with the board’s sentence', async () => {
    const s = await setup();
    const agent = await chatting(s);
    const { dto } = await card(s, agent);
    const spy = vi
      .spyOn(s.board, 'startTicket')
      .mockImplementation(() =>
        Promise.reject(
          new HttpError(409, 'lead_busy', 'The project lead is working another ticket.'),
        ),
      );
    try {
      const res = await s.post(`/cards/${dto.id}/approve`);
      expect(res.body).toMatchObject({
        state: 'failed',
        problem: 'The project lead is working another ticket.',
      });
    } finally {
      spy.mockRestore();
    }
    expect(count(s, 'orchestration_runs')).toBe(0);
  });

  it('an unexpected failure of the start gives a fixed sentence, never its own words', async () => {
    const s = await setup();
    const agent = await chatting(s);
    const { dto } = await card(s, agent);
    const spy = vi
      .spyOn(s.board, 'startTicket')
      .mockImplementation(() => Promise.reject(new Error('SQLITE_BUSY at /secret/path')));
    try {
      const res = await s.post(`/cards/${dto.id}/approve`);
      expect(res.body).toMatchObject({
        state: 'failed',
        problem: 'The ticket could not be started.',
      });
      expect(JSON.stringify(res.body)).not.toContain('secret');
    } finally {
      spy.mockRestore();
    }
    expect(JSON.stringify(s.logs)).not.toContain('/secret/path');
  });

  it('a fresh stream connection gets the cards still waiting, never decided ones', async () => {
    const s = await setup();
    const agent = await chatting(s);
    const first = await card(s, agent);
    const second = await card(s, agent);
    await s.post(`/cards/${first.dto.id}/discard`);
    const fresh = s.record();
    const cards = fresh.replay.flatMap((r) =>
      r.event.type === 'start-card' ? [r.event.card] : [],
    );
    expect(cards.map((c) => c.id)).toEqual([second.dto.id]);
  });

  it('ending the chat drops its cards: nothing can be approved afterwards', async () => {
    const s = await setup();
    const agent = await chatting(s);
    const { t, dto } = await card(s, agent);
    await s.post('/session/end');
    expect((await s.post(`/cards/${dto.id}/approve`)).status).toBe(404);
    expect(count(s, 'orchestration_runs')).toBe(0);
    expect((await now(s, t.id)).status).toBe('READY');
  });

  it('a new chat does not inherit the old chat’s cards', async () => {
    const s = await setup();
    const agent = await chatting(s);
    const { dto } = await card(s, agent);
    expect((await s.post('/session', {})).status).toBe(201);
    expect((await s.post(`/cards/${dto.id}/approve`)).status).toBe(404);
    expect(count(s, 'orchestration_runs')).toBe(0);
  });
});

describe('what the board tools log (ADR-0009)', () => {
  it('keeps ticket text, comments, questions and card words out of the logs', async () => {
    const s = await setup();
    const agent = await chatting(s);
    const t = await agent
      .callChat('create_ticket', { title: 'TITLE-SECRET', description: 'DESCRIPTION-SECRET' })
      .then(() => s.board.listTickets(s.project.id)[0]);
    await agent.callChat('update_ticket', { ticketKey: t?.key, title: 'RENAMED-SECRET' });
    await agent.callChat('comment_ticket', { ticketKey: t?.key, text: 'COMMENT-SECRET' });
    await agent.callChat('ask_owner', { question: 'QUESTION-SECRET?', ticketKey: t?.key });
    await agent.callChat('move_ticket', { ticketKey: t?.key, to: 'READY' });
    await agent.callChat('queue_ticket', { ticketKey: t?.key });
    await expect(
      agent.callChat('comment_ticket', { ticketKey: 'WEB-404', text: 'REFUSED-SECRET' }),
    ).rejects.toThrow();
    const text = JSON.stringify(s.logs);
    for (const secret of [
      'TITLE-SECRET',
      'DESCRIPTION-SECRET',
      'RENAMED-SECRET',
      'COMMENT-SECRET',
      'QUESTION-SECRET',
      'REFUSED-SECRET',
    ]) {
      expect(text).not.toContain(secret);
    }
    expect(s.logs.some((l) => l.message === 'lead chat board tool done')).toBe(true);
    expect(s.logs.find((l) => l.message === 'lead chat board tool refused')?.fields).toMatchObject({
      tool: 'comment_ticket',
      code: 'unknown-ticket',
    });
  });

  it('answers an unexpected board failure with one fixed sentence', async () => {
    const s = await setup();
    const agent = await chatting(s);
    const t = await ticket(s, 'T');
    const spy = vi.spyOn(s.board, 'moveTicket').mockImplementation(() => {
      throw new Error('SQLITE_BUSY at /secret/path');
    });
    try {
      await expect(
        agent.callChat('move_ticket', { ticketKey: t.key, to: 'READY' }),
      ).rejects.toThrow('The board could not do that. Nothing changed.');
    } finally {
      spy.mockRestore();
    }
    expect(
      JSON.stringify(s.logs.filter((l) => l.fields?.['tool'] === 'move_ticket')),
    ).not.toContain('secret');
  });
});

describe('the chat is still no turn and still cannot run tickets (ADR-0047 §2, §5)', () => {
  it('makes no turn row and starts no run through any board tool', async () => {
    const s = await setup();
    s.lead.leads.setEnabled(s.project.id, true);
    const agent = await chatting(s);
    const t = await ticket(s, 'Ready', true);
    await agent.callChat('queue_ticket', { ticketKey: t.key });
    await agent.callChat('create_ticket', { title: 'More' });
    await agent.callChat('comment_ticket', { ticketKey: t.key, text: 'Hi' });
    expect(count(s, 'project_lead_turns')).toBe(0);
    expect(count(s, 'orchestration_runs')).toBe(0);
    expect(count(s, 'project_lead_start_requests')).toBe(0);
    // There is no tool to start: start_ticket is a standing turn's tool, not the chat's.
    await expect(agent.callChat('start_ticket' as never, { ticketId: t.id })).rejects.toThrow(
      "The project lead's chat cannot use this tool.",
    );
  });
});
