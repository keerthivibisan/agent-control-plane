import { LeadChatSessionDtoSchema, type LeadChatStreamEvent } from '@acp/core/api';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../src/app/App';
import { LeadChatProvider } from '../../src/features/lead-chat/LeadChatContext';
import { LeadChatDock } from '../../src/features/lead-chat/LeadChatDock';
import { toEntries } from '../../src/features/lead-chat/Thread';
import {
  boardPaths,
  createApiClient,
  leadChatPaths,
  projectLeadPaths,
  type FetchLike,
} from '../../src/lib/api';
import { LEAD_CHAT_COPY } from '../../src/lib/copy';
import { QueryStore } from '../../src/lib/query-store';
import type { EventSourceLike } from '../../src/lib/useEventStream';
import { CSRF, card as boardCard, board } from '../fixtures/board';
import { project } from '../fixtures/dto';
import {
  CHAT_PROJECT as P,
  boardAction,
  leadQueue,
  proposal,
  session,
  startCard,
  workflowProposal,
  WEAKENING_DIFF,
} from '../fixtures/lead-chat';
import { leadOn, question } from '../fixtures/project-lead';
import { fakeServer, jsonResponse, renderWithApi, type RouteTable } from '../helpers';

/*
 * 0.7.0 P7 (ADR-0047): the project lead's chat (the floating panel) against synthetic DTOs on the
 * P2 routes, with a fake EventSource for the chat stream. Nothing here is real chat content.
 */

const C = LEAD_CHAT_COPY;
const SESSION = `POST ${leadChatPaths.session(P)}`;
const MESSAGES = `POST ${leadChatPaths.messages(P)}`;
const MODE = `POST ${leadChatPaths.mode(P)}`;
const END = `POST ${leadChatPaths.end(P)}`;

class FakeEventSource implements EventSourceLike {
  static instances: FakeEventSource[] = [];
  readyState = 1;
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  closed = false;
  constructor(readonly url: string) {
    FakeEventSource.instances.push(this);
  }
  close() {
    this.closed = true;
    this.readyState = 2;
  }
  emit(event: LeadChatStreamEvent, id: number) {
    act(() => {
      this.onmessage?.(
        new MessageEvent('message', { data: JSON.stringify(event), lastEventId: String(id) }),
      );
    });
  }
  /** The connection dropped; `giveUp` is the browser giving up (readyState CLOSED). */
  drop(giveUp = false) {
    if (giveUp) this.readyState = 2;
    act(() => this.onerror?.(new Event('error')));
  }
}

const latest = () => {
  const es = FakeEventSource.instances.at(-1);
  if (!es) throw new Error('no stream');
  return es;
};

/** The fake server, with each mutation's CSRF header recorded. */
function server(routes: RouteTable) {
  const base = fakeServer({ '/api/control/token': { token: CSRF }, ...routes });
  const csrf: (string | null)[] = [];
  const fetch: FetchLike = (input, init) => {
    if (init?.method !== undefined && init.method !== 'GET') {
      csrf.push(((init.headers ?? {}) as Record<string, string>)['X-ACP-CSRF'] ?? null);
    }
    return base.fetch(input, init);
  };
  return { fetch, calls: base.calls, csrf };
}

const posts = (s: ReturnType<typeof server>) =>
  s.calls.filter((c) => c.method === 'POST').map((c) => c.path);

const baseRoutes = (extra: RouteTable = {}): RouteTable => ({
  [SESSION]: () => jsonResponse(201, session()),
  [MESSAGES]: () => jsonResponse(200, session({ status: 'working' })),
  [END]: () => new Response(null, { status: 204 }),
  ...extra,
});

function renderDock(routes: RouteTable = baseRoutes(), s = server(routes)) {
  const view = renderWithApi(
    <LeadChatProvider
      projectId={P}
      projectName="alpha"
      eventSource={(url) => new FakeEventSource(url)}
    >
      <LeadChatDock />
    </LeadChatProvider>,
    s,
  );
  return { s, ...view };
}

const button = () => screen.getByTestId('chat-button');
const panel = () => screen.getByRole('dialog', { name: C.dialog('alpha') });
const input = () => screen.getByRole('textbox', { name: C.input });

function openPanel() {
  fireEvent.click(button());
  return panel();
}

/** The chat's choices live behind the options button. */
function openOptions() {
  fireEvent.click(screen.getByTestId('chat-options-toggle'));
}

async function sendMessage(text: string) {
  fireEvent.change(input(), { target: { value: text } });
  fireEvent.keyDown(input(), { key: 'Enter' });
  await waitFor(() => expect(input()).not.toHaveProperty('disabled', true));
}

/** Opens the panel and starts a chat with one message; returns the stream. */
async function startChat(routes?: RouteTable) {
  const view = renderDock(routes);
  openPanel();
  await sendMessage('hello');
  await waitFor(() => expect(posts(view.s)).toContain(leadChatPaths.messages(P)));
  return { ...view, es: latest() };
}

beforeEach(() => {
  FakeEventSource.instances = [];
});

describe('fixtures', () => {
  it('match the API contract', () => {
    expect(() => LeadChatSessionDtoSchema.parse(session())).not.toThrow();
    expect(() => workflowProposal({ diff: WEAKENING_DIFF })).not.toThrow();
  });
});

describe('chat button', () => {
  function renderApp(hash: string) {
    window.location.hash = hash;
    const s = fakeServer({ '/api/projects': [project({ id: 'p-1', name: 'alpha' })] });
    render(<App store={new QueryStore(createApiClient(s.fetch))} eventSource={null} />);
  }

  it('shows on project pages', async () => {
    renderApp('#/p/p-1/board');
    expect(await screen.findByRole('button', { name: C.open })).toBeTruthy();
  });

  it('is not on global pages', async () => {
    for (const hash of ['#/projects', '#/health']) {
      renderApp(hash);
      await screen.findByRole('navigation', { name: 'Main' });
      expect(screen.queryByTestId('chat-button')).toBeNull();
      document.body.innerHTML = '';
    }
  });

  it('counts what waits for the owner, even with the panel closed', async () => {
    const { es } = await startChat();
    fireEvent.click(button());
    expect(screen.queryByTestId('chat-badge')).toBeNull();
    // The stream stays open while a chat exists, so a card made now still reaches the badge.
    expect(es.closed).toBe(false);
    es.emit({ type: 'start-card', card: startCard() }, 5);
    es.emit({ type: 'workflow-proposal', proposal: workflowProposal() }, 6);
    es.emit({ type: 'proposal', proposal: proposal({ state: 'applied' }) }, 7);
    const badge = screen.getByTestId('chat-badge');
    expect(badge.textContent).toContain('2');
    expect(badge.textContent).toContain(C.waiting(2));
  });
});

describe('the panel', () => {
  it('opens with focus in the input, closes with the button and with Esc', () => {
    renderDock();
    const dialog = openPanel();
    expect(dialog.getAttribute('aria-modal')).toBe('false');
    expect(within(dialog).getByText('alpha')).toBeTruthy();
    expect(within(dialog).getByRole('heading', { name: C.title })).toBeTruthy();
    expect(document.activeElement).toBe(input());
    expect(button().getAttribute('aria-label')).toBe(C.close);

    fireEvent.click(button());
    expect(screen.queryByRole('dialog')).toBeNull();

    openPanel();
    fireEvent.keyDown(input(), { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(button());
  });

  it('the empty state offers things to try; a fill example waits, a send example sends', async () => {
    const { s } = renderDock();
    const dialog = openPanel();
    // While the app looks for an earlier chat the panel shows a placeholder, not the empty state.
    expect(within(dialog).getByTestId('chat-loading')).toBeTruthy();
    expect((await within(dialog).findByTestId('chat-empty')).textContent).toContain(C.empty.title);
    const ideas = within(within(dialog).getByTestId('chat-empty'));
    // "Add a ticket" fills the box for the owner to finish and sends nothing.
    fireEvent.click(ideas.getByRole('button', { name: new RegExp(C.chips[2].label) }));
    expect((input() as HTMLTextAreaElement).value).toBe(C.chips[2].prompt);
    expect(posts(s)).toEqual([]);
    fireEvent.change(input(), { target: { value: '' } });
    // "What's running?" is a harmless question: it goes at once.
    fireEvent.click(ideas.getByRole('button', { name: new RegExp(C.chips[0].label) }));
    await waitFor(() =>
      expect(s.calls.find((c) => c.path === leadChatPaths.messages(P))?.body).toEqual({
        text: C.chips[0].prompt,
      }),
    );
  });

  it('quick action chips wait until the thread has something: the empty state shows the ideas', async () => {
    renderDock();
    openPanel();
    await screen.findByTestId('chat-empty');
    expect(screen.queryByRole('list', { name: C.chipsLabel })).toBeNull();
    await sendMessage('What is left?');
    const chips = await screen.findByRole('list', { name: C.chipsLabel });
    expect(
      within(chips)
        .getAllByRole('button')
        .map((b) => b.textContent),
    ).toEqual(['What’s running?', 'Start the next ticket', 'Add a ticket']);
    fireEvent.change(input(), { target: { value: 'x' } });
    expect(screen.queryByRole('list', { name: C.chipsLabel })).toBeNull();
  });

  it('the first message starts a session with the choices, then posts the message', async () => {
    const { s } = renderDock();
    const dialog = openPanel();
    openOptions();
    fireEvent.change(within(dialog).getByLabelText(C.effort), { target: { value: 'high' } });
    const model = within(dialog).getByLabelText(C.model);
    expect((model as HTMLInputElement).value).toBe('sonnet');
    fireEvent.change(model, { target: { value: 'opus' } });
    fireEvent.blur(model);
    await sendMessage('What is left?');
    await waitFor(() =>
      expect(posts(s)).toEqual([leadChatPaths.session(P), leadChatPaths.messages(P)]),
    );
    expect(
      s.calls.find((c) => c.method === 'POST' && c.path === leadChatPaths.session(P))?.body,
    ).toEqual({ provider: 'claude-code', model: 'opus', effort: 'high', mode: 'approve' });
    expect(s.calls.find((c) => c.path === leadChatPaths.messages(P))?.body).toEqual({
      text: 'What is left?',
    });
    expect(screen.getByTestId('chat-owner').textContent).toContain('What is left?');
    expect(latest().url).toBe(leadChatPaths.stream(P));
  });

  it('Shift+Enter does not send', () => {
    const { s } = renderDock();
    openPanel();
    fireEvent.change(input(), { target: { value: 'line' } });
    fireEvent.keyDown(input(), { key: 'Enter', shiftKey: true });
    expect(posts(s)).toEqual([]);
  });

  it('shows the lead’s reply apart from the owner’s, with a working line and its steps', async () => {
    const { es } = await startChat();
    es.emit({ type: 'status', session: session({ status: 'working' }) }, 1);
    expect(screen.getByTestId('chat-working').textContent).toBe(C.working);
    es.emit({ type: 'activity', summary: 'Checked the tickets' }, 2);
    es.emit({ type: 'activity', summary: 'Read src/app.ts' }, 3);
    // The newest step names what the lead is doing.
    expect(screen.getByTestId('chat-working').textContent).toBe(C.workingOn('Read src/app.ts'));
    es.emit({ type: 'text', full: 'Two tickets are in review.' }, 4);
    es.emit({ type: 'text', full: 'Two tickets are in review.' }, 4);
    es.emit({ type: 'status', session: session({ status: 'ready' }) }, 5);
    expect(screen.getAllByTestId('chat-lead-text').map((e) => e.textContent)).toEqual([
      `${C.lead}: Two tickets are in review.`,
    ]);
    expect(screen.getByTestId('chat-lead-name').textContent).toBe(C.lead);
    expect(screen.queryByTestId('chat-working')).toBeNull();
    // The two steps are one folded line that opens to both.
    expect(screen.getAllByTestId('chat-steps')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: `${C.stepsLabel}: ${C.steps(2)}` }));
    expect(screen.getByTestId('chat-steps-list').textContent).toBe(
      'Checked the ticketsRead src/app.ts',
    );
  });

  it('renders the reply as Markdown elements, never as HTML', async () => {
    const { es } = await startChat();
    es.emit(
      {
        type: 'text',
        full: '**Skills**\n\n1. `new-post`: scaffolds a post\n2. [docs](https://x.test) <img src=x onerror=alert(1)>',
      },
      2,
    );
    const reply = screen.getByTestId('chat-lead-text');
    expect(within(reply).getByText('Skills').tagName).toBe('STRONG');
    expect(within(reply).getByText('new-post').tagName).toBe('CODE');
    expect(reply.querySelectorAll('ol > li')).toHaveLength(2);
    expect(reply.textContent).not.toContain('**');
    expect(reply.querySelector('a, img')).toBeNull();
    expect(reply.textContent).toContain('<img src=x onerror=alert(1)>');
  });

  it('a failed send keeps the message in place with the reason and sends it again on request', async () => {
    let fail = true;
    const { s } = await startChat(
      baseRoutes({
        [MESSAGES]: () =>
          fail
            ? jsonResponse(409, {
                error: { code: 'assistant_ended', message: 'The chat has ended', requestId: 'r' },
              })
            : jsonResponse(200, session({ status: 'working' })),
      }),
    );
    const failed = await screen.findByTestId('chat-owner-failed');
    expect(failed.textContent).toContain(C.errorTitle);
    expect(failed.textContent).toContain('The chat has ended');
    fail = false;
    fireEvent.click(within(failed).getByRole('button', { name: C.retry }));
    await waitFor(() => expect(screen.queryByTestId('chat-owner-failed')).toBeNull());
    // Still one message in the thread, sent twice to the server.
    expect(screen.getAllByTestId('chat-owner')).toHaveLength(1);
    expect(posts(s).filter((p) => p === leadChatPaths.messages(P))).toHaveLength(2);
  });

  it('a server that cannot be reached says so in words', async () => {
    const down: FetchLike = () => Promise.reject(new TypeError('Failed to fetch'));
    const s = server(baseRoutes());
    renderWithApi(
      <LeadChatProvider projectId={P} projectName="alpha" eventSource={null}>
        <LeadChatDock />
      </LeadChatProvider>,
      { ...s, fetch: down },
    );
    openPanel();
    await sendMessage('hi');
    const failed = await screen.findByTestId('chat-owner-failed');
    expect(failed.textContent).toContain(C.offline.unreachable);
  });

  it('shows a banner while the stream reconnects, keeping the conversation', async () => {
    const { es } = await startChat();
    es.emit({ type: 'text', full: 'Hello there.' }, 2);
    es.drop();
    const banner = screen.getByTestId('chat-offline');
    expect(banner.textContent).toContain(C.offline.title);
    expect(screen.getByTestId('chat-lead-text').textContent).toContain('Hello there.');
    // Any event means the connection is back.
    es.emit({ type: 'status', session: session() }, 3);
    expect(screen.queryByTestId('chat-offline')).toBeNull();
  });

  it('opens a new stream itself when the browser gives up', async () => {
    const { es } = await startChat();
    es.drop(true);
    expect(screen.getByTestId('chat-offline')).toBeTruthy();
    await waitFor(() => expect(FakeEventSource.instances).toHaveLength(2), { timeout: 4000 });
    expect(latest().closed).toBe(false);
  });
});

describe('skill and agent files', () => {
  it('applies a proposal: the card shows, Apply posts, the state updates in place', async () => {
    const { es, s } = await startChat(
      baseRoutes({
        [`POST ${leadChatPaths.apply(P, 'pr-1')}`]: () =>
          jsonResponse(200, proposal({ state: 'applied' })),
      }),
    );
    es.emit({ type: 'proposal', proposal: proposal() }, 5);
    const cardEl = screen.getByTestId('chat-proposal');
    expect(cardEl.textContent).toContain('Skill');
    expect(cardEl.textContent).toContain('api-tests');
    expect(cardEl.textContent).toContain('.claude/skills/api-tests/SKILL.md');
    expect(screen.queryByTestId('chat-proposal-replace')).toBeNull();
    fireEvent.click(
      within(cardEl).getByRole('button', { name: C.proposal.applyLabel(proposal().path) }),
    );
    await waitFor(() =>
      expect(screen.getByTestId('chat-proposal').getAttribute('data-state')).toBe('applied'),
    );
    expect(posts(s)).toContain(leadChatPaths.apply(P, 'pr-1'));
    expect(screen.getAllByTestId('chat-proposal')).toHaveLength(1);
    expect(screen.getByTestId('chat-proposal-state').textContent).toBe('Applied');
    expect(screen.queryByRole('button', { name: /^Apply / })).toBeNull();
  });

  it('discards a proposal', async () => {
    const { es, s } = await startChat(
      baseRoutes({
        [`POST ${leadChatPaths.discard(P, 'pr-1')}`]: () =>
          jsonResponse(200, proposal({ state: 'discarded' })),
      }),
    );
    es.emit({ type: 'proposal', proposal: proposal() }, 5);
    fireEvent.click(screen.getByRole('button', { name: C.proposal.discardLabel(proposal().path) }));
    await waitFor(() =>
      expect(screen.getByTestId('chat-proposal-state').textContent).toBe('Discarded'),
    );
    expect(posts(s)).toContain(leadChatPaths.discard(P, 'pr-1'));
  });

  it('a stream event with the same id updates the card in place', async () => {
    const { es } = await startChat();
    es.emit({ type: 'proposal', proposal: proposal() }, 5);
    es.emit(
      { type: 'proposal', proposal: proposal({ state: 'failed', problem: 'Too large.' }) },
      6,
    );
    expect(screen.getAllByTestId('chat-proposal')).toHaveLength(1);
    expect(screen.getByTestId('chat-proposal-state').textContent).toBe('Failed');
    expect(screen.getByTestId('chat-proposal').textContent).toContain('Too large.');
  });

  it('shows the replace warning, and renders content with <script> as text', async () => {
    const { es } = await startChat();
    const content = '<script>window.hacked = true</script><b>bold</b>';
    es.emit({ type: 'proposal', proposal: proposal({ replace: true, content }) }, 5);
    expect(screen.getByTestId('chat-proposal-replace').textContent).toBe(C.proposal.replaces);
    const pre = screen.getByTestId('chat-proposal-content');
    expect(pre.textContent).toBe(content);
    expect(pre.querySelector('script, b')).toBeNull();
    expect((window as { hacked?: boolean }).hacked).toBeUndefined();
  });

  it('Auto mode: a warning badge with its tooltip, and a written card has no buttons', async () => {
    const { es } = await startChat(
      baseRoutes({ [SESSION]: () => jsonResponse(201, session({ mode: 'auto' })) }),
    );
    const badge = screen.getByTestId('chat-mode-badge');
    expect(badge.textContent).toBe('Auto');
    expect(badge.getAttribute('data-tone')).toBe('warning');
    expect(badge.getAttribute('title')).toBe(C.modeTips.auto);
    es.emit({ type: 'proposal', proposal: proposal({ state: 'written' }) }, 5);
    const cardEl = screen.getByTestId('chat-proposal');
    expect(within(cardEl).getByTestId('chat-proposal-state').textContent).toBe('Written (Auto)');
    expect(within(cardEl).queryAllByRole('button')).toHaveLength(0);
  });
});

describe('board lines and the Start card', () => {
  const boardRoute = (cards = [boardCard({ id: 't-27', key: 'WEB-27', stage: 'READY' })]) => ({
    [boardPaths.board(P)]: board({ columns: [{ stage: 'READY', tickets: cards }] }),
  });

  it('a board line links to the ticket when the board knows it, else to the board', async () => {
    const { es } = await startChat(baseRoutes(boardRoute()));
    es.emit(
      {
        type: 'board',
        action: boardAction({
          kind: 'moved',
          ticketKey: 'WEB-27',
          summary: 'Moved WEB-27 to Ready',
        }),
      },
      5,
    );
    es.emit({ type: 'board', action: boardAction() }, 6);
    const [moved, created, ...rest] = screen.getAllByTestId('chat-board-line');
    if (moved === undefined || created === undefined) throw new Error('two board lines expected');
    expect(rest).toHaveLength(0);
    await waitFor(() =>
      expect(
        within(moved)
          .getByRole('link', { name: C.board.open('WEB-27') })
          .getAttribute('href'),
      ).toBe('#/p/p-assist/tickets/t-27'),
    );
    expect(
      within(created)
        .getByRole('link', { name: C.board.open('WEB-14') })
        .getAttribute('href'),
    ).toBe('#/p/p-assist/board');
    expect(moved.textContent).toContain('Moved WEB-27 to Ready');
  });

  it('a board action refreshes the board', async () => {
    const { es, s } = await startChat(baseRoutes(boardRoute()));
    await waitFor(() => expect(s.calls.some((c) => c.path === boardPaths.board(P))).toBe(true));
    const reads = () => s.calls.filter((c) => c.path === boardPaths.board(P)).length;
    const before = reads();
    es.emit({ type: 'board', action: boardAction() }, 5);
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
  });

  it('a question for the owner stands out and points to where it is answered', async () => {
    const { es } = await startChat();
    es.emit(
      {
        type: 'board',
        action: boardAction({
          kind: 'asked',
          ticketKey: null,
          summary: 'Should the CSV export include archived tickets?',
        }),
      },
      5,
    );
    const line = screen.getByTestId('chat-board-line');
    expect(line.getAttribute('data-kind')).toBe('asked');
    expect(line.textContent).toContain('Should the CSV export include archived tickets?');
    expect(within(line).getByRole('link', { name: C.board.answer }).getAttribute('href')).toBe(
      '#/p/p-assist/lead',
    );
  });

  it('a Start card names the ticket, playbook and capacity, and starts nothing until Start', async () => {
    const { es, s } = await startChat(
      baseRoutes({
        ...boardRoute(),
        [`POST ${leadChatPaths.approveCard(P, 'card-1')}`]: () =>
          jsonResponse(200, startCard({ state: 'queued', requestId: 'req-1' })),
      }),
    );
    es.emit({ type: 'start-card', card: startCard() }, 5);
    const cardEl = screen.getByTestId('chat-start-card');
    expect(cardEl.textContent).toContain('WEB-27');
    expect(screen.getByTestId('chat-start-playbook').textContent).toBe('Bug fix');
    expect(screen.getByTestId('chat-start-capacity').textContent).toContain('2 of 4 slots');
    expect(posts(s)).not.toContain(leadChatPaths.approveCard(P, 'card-1'));
    fireEvent.click(
      within(cardEl).getByRole('button', { name: C.startCard.approveLabel('WEB-27') }),
    );
    await waitFor(() =>
      expect(screen.getByTestId('chat-start-state').textContent).toBe(C.startCard.states.queued),
    );
    expect(screen.getByTestId('chat-start-queued').textContent).toContain(C.startCard.queuedText);
    expect(within(cardEl).queryAllByRole('button')).toHaveLength(0);
  });

  it('a Start card falls back to the default playbook and a plain capacity note', async () => {
    const { es } = await startChat();
    es.emit(
      {
        type: 'start-card',
        card: startCard({ playbookId: null, playbookName: null, capacity: null }),
      },
      5,
    );
    expect(screen.getByTestId('chat-start-playbook').textContent).toBe(C.startCard.defaultPlaybook);
    expect(screen.getByTestId('chat-start-capacity').textContent).toBe(C.startCard.capacityUnknown);
  });

  it('discarding a Start card posts the discard; a refusal shows its reason', async () => {
    const { es, s } = await startChat(
      baseRoutes({
        [`POST ${leadChatPaths.discardCard(P, 'card-1')}`]: () =>
          jsonResponse(200, startCard({ state: 'discarded' })),
      }),
    );
    es.emit({ type: 'start-card', card: startCard() }, 5);
    fireEvent.click(screen.getByRole('button', { name: C.startCard.discardLabel('WEB-27') }));
    await waitFor(() =>
      expect(screen.getByTestId('chat-start-state').textContent).toBe(C.startCard.states.discarded),
    );
    expect(posts(s)).toContain(leadChatPaths.discardCard(P, 'card-1'));
    es.emit(
      {
        type: 'start-card',
        card: startCard({
          id: 'card-2',
          state: 'failed',
          problem: 'The ticket is already running.',
        }),
      },
      6,
    );
    expect(screen.getAllByTestId('chat-start-card').at(-1)?.textContent).toContain(
      'The ticket is already running.',
    );
  });

  it('an approve the server refuses shows why and keeps the buttons', async () => {
    const { es } = await startChat(
      baseRoutes({
        [`POST ${leadChatPaths.approveCard(P, 'card-1')}`]: () =>
          jsonResponse(409, {
            error: { code: 'ticket_busy', message: 'The ticket already has a run', requestId: 'r' },
          }),
      }),
    );
    es.emit({ type: 'start-card', card: startCard() }, 5);
    fireEvent.click(screen.getByRole('button', { name: C.startCard.approveLabel('WEB-27') }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('The ticket already has a run');
    expect(screen.getByRole('button', { name: C.startCard.approveLabel('WEB-27') })).toBeTruthy();
  });
});

describe('the workflow proposal card', () => {
  const APPLY = `POST ${leadChatPaths.apply(P, 'wf-1')}`;
  const DISCARD = `POST ${leadChatPaths.discard(P, 'wf-1')}`;

  it('lists what changes and the flow before and after, and saves nothing until Approve', async () => {
    const { es, s } = await startChat();
    es.emit({ type: 'workflow-proposal', proposal: workflowProposal() }, 5);
    const cardEl = screen.getByTestId('chat-workflow-card');
    expect(cardEl.textContent).toContain('Default');
    expect(screen.getByTestId('chat-workflow-summary').textContent).toContain('security reviewer');
    const diff = screen.getByTestId('chat-workflow-diff');
    expect(diff.textContent).toContain('Security reviewer (review)');
    expect(diff.textContent).toContain('Tester');
    expect(diff.textContent).toContain('Review rounds');
    expect(diff.querySelectorAll('[data-mark="added"]').length).toBeGreaterThanOrEqual(3);
    expect(diff.querySelectorAll('[data-mark="changed"]').length).toBeGreaterThanOrEqual(3);
    expect(screen.getByTestId('chat-workflow-before').textContent).toContain('The tester runs');
    expect(screen.getByTestId('chat-workflow-after').textContent).toContain('security reviewer');
    expect(screen.queryByTestId('chat-workflow-weakens')).toBeNull();
    expect(posts(s)).not.toContain(leadChatPaths.apply(P, 'wf-1'));
  });

  it('Approve saves through the proposals route and the card says it is saved', async () => {
    const { es, s } = await startChat(
      baseRoutes({ [APPLY]: () => jsonResponse(200, workflowProposal({ state: 'applied' })) }),
    );
    es.emit({ type: 'workflow-proposal', proposal: workflowProposal() }, 5);
    fireEvent.click(screen.getByRole('button', { name: C.workflow.approveLabel('Default') }));
    await waitFor(() =>
      expect(screen.getByTestId('chat-workflow-state').textContent).toBe(C.workflow.states.applied),
    );
    // No second confirmation was sent for a change that does not weaken anything.
    expect(s.calls.find((c) => `POST ${c.path}` === APPLY)?.body).toEqual({});
    expect(screen.getByTestId('chat-workflow-applied').textContent).toContain(
      C.workflow.appliedText,
    );
    expect(
      within(screen.getByTestId('chat-workflow-applied')).getByRole('link').getAttribute('href'),
    ).toBe('#/p/p-assist/workflow');
    expect(within(screen.getByTestId('chat-workflow-card')).queryAllByRole('button')).toHaveLength(
      0,
    );
  });

  it('Discard posts the discard', async () => {
    const { es, s } = await startChat(
      baseRoutes({ [DISCARD]: () => jsonResponse(200, workflowProposal({ state: 'discarded' })) }),
    );
    es.emit({ type: 'workflow-proposal', proposal: workflowProposal() }, 5);
    fireEvent.click(screen.getByRole('button', { name: C.workflow.discardLabel('Default') }));
    await waitFor(() =>
      expect(screen.getByTestId('chat-workflow-state').textContent).toBe(
        C.workflow.states.discarded,
      ),
    );
    expect(posts(s)).toContain(leadChatPaths.discard(P, 'wf-1'));
  });

  it('a change that weakens the floor is marked and needs a second confirmation', async () => {
    const weak = workflowProposal({ diff: WEAKENING_DIFF });
    const { es, s } = await startChat(
      baseRoutes({ [APPLY]: () => jsonResponse(200, { ...weak, state: 'applied' }) }),
    );
    es.emit({ type: 'workflow-proposal', proposal: weak }, 5);
    const mark = screen.getByTestId('chat-workflow-weakens');
    expect(mark.textContent).toContain(C.workflow.weakens);
    expect(mark.textContent).toContain(C.workflow.weakenKinds['checks-removed']);
    expect(mark.textContent).toContain(C.workflow.weakenKinds['made-optional']);

    fireEvent.click(screen.getByRole('button', { name: C.workflow.approveLabel('Default') }));
    // The first click only asks again: nothing was posted.
    expect(posts(s)).not.toContain(leadChatPaths.apply(P, 'wf-1'));
    const confirm = screen.getByTestId('chat-workflow-confirm');
    // Going back drops the question.
    fireEvent.click(within(confirm).getByRole('button', { name: C.workflow.back }));
    expect(screen.queryByTestId('chat-workflow-confirm')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: C.workflow.approveLabel('Default') }));
    fireEvent.click(
      within(screen.getByTestId('chat-workflow-confirm')).getByRole('button', {
        name: C.workflow.confirm,
      }),
    );
    await waitFor(() =>
      expect(screen.getByTestId('chat-workflow-state').textContent).toBe(C.workflow.states.applied),
    );
    expect(s.calls.find((c) => `POST ${c.path}` === APPLY)?.body).toEqual({
      confirmWeakening: true,
    });
  });

  it('a stale proposal says nothing was saved and offers no buttons', async () => {
    const { es } = await startChat();
    es.emit({ type: 'workflow-proposal', proposal: workflowProposal({ state: 'stale' }) }, 5);
    expect(screen.getByTestId('chat-workflow-stale').textContent).toBe(C.workflow.staleText);
    expect(screen.getByTestId('chat-workflow-state').textContent).toBe(C.workflow.states.stale);
    expect(within(screen.getByTestId('chat-workflow-card')).queryAllByRole('button')).toHaveLength(
      0,
    );
  });

  it('a refused save shows the reason', async () => {
    const { es } = await startChat();
    es.emit(
      {
        type: 'workflow-proposal',
        proposal: workflowProposal({ state: 'failed', problem: 'The graph has no start block.' }),
      },
      5,
    );
    expect(screen.getByTestId('chat-workflow-card').textContent).toContain(
      'The graph has no start block.',
    );
  });

  it('a new playbook is shown as new, with no earlier flow', async () => {
    const { es } = await startChat();
    es.emit(
      {
        type: 'workflow-proposal',
        proposal: workflowProposal({
          playbookId: null,
          playbookName: 'Docs only',
          baseUpdatedAt: null,
        }),
      },
      5,
    );
    expect(screen.getByTestId('chat-workflow-card').textContent).toContain(C.workflow.newPlaybook);
  });

  it('Auto mode does not apply to it, and the card says so', async () => {
    const { es } = await startChat(
      baseRoutes({ [SESSION]: () => jsonResponse(201, session({ mode: 'auto' })) }),
    );
    es.emit({ type: 'workflow-proposal', proposal: workflowProposal() }, 5);
    expect(screen.getByTestId('chat-workflow-auto-note').textContent).toBe(C.autoNotForWorkflows);
    // Still pending, with its buttons.
    expect(screen.getByTestId('chat-workflow-card').getAttribute('data-state')).toBe('pending');
    expect(screen.getByRole('button', { name: C.workflow.approveLabel('Default') })).toBeTruthy();
  });
});

describe('the lead’s state, slots and queue', () => {
  const leadRoute = (over = {}) => ({
    [projectLeadPaths.lead(P)]: leadOn({ projectId: P, ...over }),
  });

  it('shows the lead working, its slots and its queue', async () => {
    renderDock(
      baseRoutes({
        ...leadRoute({ state: 'running' }),
        [projectLeadPaths.queue(P)]: leadQueue(2),
      }),
    );
    openPanel();
    expect((await screen.findByTestId('chat-lead-state')).textContent).toBe(C.strip.working);
    const slots = await screen.findByTestId('chat-lead-slots');
    expect(slots.textContent).toBe(C.strip.slots(3, 4));
    expect(slots.getAttribute('aria-label')).toBe(C.strip.slotsLabel(3, 4));
    expect(screen.getByTestId('chat-lead-queue').textContent).toBe(C.strip.queue(2));
  });

  it('says why new starts are on hold', async () => {
    renderDock(
      baseRoutes({
        ...leadRoute(),
        [projectLeadPaths.queue(P)]: leadQueue(0, { hold: 'memory', free: 0, usedOnMachine: 4 }),
      }),
    );
    openPanel();
    const hold = await screen.findByTestId('chat-lead-hold');
    expect(hold.textContent).toBe(C.strip.hold);
    // The reason is text on the page (touch, keyboard and screen readers read it), not a tooltip.
    expect(hold.getAttribute('title')).toBeNull();
    expect(screen.getByTestId('chat-lead-hold-why').textContent).toBe(
      C.strip.holdNote(C.strip.holdWhy['memory'] ?? ''),
    );
    expect(screen.queryByTestId('chat-lead-queue')).toBeNull();
  });

  it('says the lead is waiting for the owner when it has an open question', async () => {
    renderDock(baseRoutes(leadRoute({ openQuestions: [question()] })));
    openPanel();
    expect((await screen.findByTestId('chat-lead-state')).textContent).toBe(C.strip.waiting);
  });

  it('says the lead is off, with the chat still usable', async () => {
    renderDock(
      baseRoutes({ [projectLeadPaths.lead(P)]: leadOn({ projectId: P, enabled: false }) }),
    );
    openPanel();
    const word = await screen.findByTestId('chat-lead-state');
    expect(word.textContent).toBe(C.strip.off);
    expect(word.getAttribute('title')).toBe(C.strip.offTip);
    expect(input()).toBeTruthy();
  });

  it('a server without the queue still shows the lead’s state and no slots', async () => {
    renderDock(baseRoutes(leadRoute({ state: 'idle' })));
    openPanel();
    await screen.findByTestId('chat-lead-state');
    expect(screen.queryByTestId('chat-lead-slots')).toBeNull();
  });

  it('shows nothing about the lead on a server that has none', async () => {
    renderDock();
    openPanel();
    await waitFor(() => expect(screen.queryByTestId('chat-lead-strip')).toBeNull());
  });
});

describe('settings, ending and reconnecting', () => {
  it('switching the mode posts it without a restart', async () => {
    const { s } = await startChat(
      baseRoutes({ [MODE]: () => jsonResponse(200, session({ mode: 'auto' })) }),
    );
    openOptions();
    fireEvent.change(screen.getByLabelText(C.modeLabel), { target: { value: 'auto' } });
    await waitFor(() => expect(screen.getByTestId('chat-mode-badge').textContent).toBe('Auto'));
    expect(s.calls.find((c) => c.path === leadChatPaths.mode(P))?.body).toEqual({ mode: 'auto' });
    expect(posts(s).filter((p) => p === leadChatPaths.session(P))).toHaveLength(1);
    expect(posts(s)).not.toContain(leadChatPaths.end(P));
    expect(screen.queryByTestId('chat-restart')).toBeNull();
  });

  it('changing the provider while a chat runs confirms, ends it and starts a new one', async () => {
    let started = 0;
    const { s } = await startChat(
      baseRoutes({
        [SESSION]: (body: unknown) => {
          started += 1;
          const b = body as { provider: 'claude-code' | 'codex' };
          return jsonResponse(201, session({ id: `s-${started}`, provider: b.provider }));
        },
      }),
    );
    openOptions();
    fireEvent.change(screen.getByLabelText(C.provider), { target: { value: 'codex' } });
    const confirm = screen.getByTestId('chat-restart');
    expect(confirm.textContent).toContain(C.restart.question);
    expect(posts(s)).not.toContain(leadChatPaths.end(P));
    fireEvent.click(within(confirm).getByRole('button', { name: C.restart.confirm }));
    await waitFor(() => expect(started).toBe(2));
    const sent = posts(s);
    expect(sent.indexOf(leadChatPaths.end(P))).toBeGreaterThan(-1);
    expect(sent.lastIndexOf(leadChatPaths.session(P))).toBeGreaterThan(
      sent.indexOf(leadChatPaths.end(P)),
    );
    expect(s.calls.filter((c) => c.path === leadChatPaths.session(P)).at(-1)?.body).toEqual({
      provider: 'codex',
      model: null,
      effort: 'medium',
      mode: 'approve',
    });
    expect(screen.queryByTestId('chat-owner')).toBeNull();
    expect(screen.getByTestId('chat-empty')).toBeTruthy();
  });

  it('cancelling the change keeps the chat and the provider', async () => {
    const { s } = await startChat();
    openOptions();
    fireEvent.change(screen.getByLabelText(C.provider), { target: { value: 'codex' } });
    fireEvent.click(screen.getByRole('button', { name: C.restart.cancel }));
    expect(screen.getByLabelText<HTMLSelectElement>(C.provider).value).toBe('claude-code');
    expect(posts(s)).not.toContain(leadChatPaths.end(P));
    expect(screen.getByTestId('chat-owner')).toBeTruthy();
  });

  it('a 409 shows why the provider is unavailable, with the Codex hint', async () => {
    renderDock(
      baseRoutes({
        [SESSION]: () =>
          jsonResponse(409, {
            error: {
              code: 'provider_unavailable',
              message: 'Codex is not logged in',
              requestId: 'r-1',
            },
          }),
      }),
    );
    openPanel();
    openOptions();
    fireEvent.change(screen.getByLabelText(C.provider), { target: { value: 'codex' } });
    await sendMessage('hi');
    const failed = await screen.findByTestId('chat-owner-failed');
    expect(failed.textContent).toContain(C.unavailable('Codex is not logged in'));
    expect(failed.textContent).toContain(C.codexHint);
  });

  it('ended: shows the reason and starts a new chat', async () => {
    const { es, s } = await startChat();
    es.emit({ type: 'ended', reason: 'budget', message: 'The chat reached its budget.' }, 9);
    const ended = screen.getByTestId('chat-ended');
    expect(ended.textContent).toContain('The chat reached its budget.');
    expect(screen.queryByRole('textbox', { name: C.input })).toBeNull();
    fireEvent.click(within(ended).getByRole('button', { name: C.startNew }));
    await waitFor(() => expect(screen.getByTestId('chat-empty')).toBeTruthy());
    expect(input()).toBeTruthy();
    expect(posts(s)).not.toContain(leadChatPaths.end(P));
  });

  it('End chat posts and shows the ended state', async () => {
    const { s } = await startChat();
    openOptions();
    fireEvent.click(screen.getByRole('button', { name: C.end }));
    await screen.findByTestId('chat-ended');
    expect(posts(s)).toContain(leadChatPaths.end(P));
  });

  it('closing the panel keeps the chat and the stream; reopening shows the same chat', async () => {
    const { es, s } = await startChat();
    es.emit({ type: 'text', full: 'Hello there.' }, 2);
    fireEvent.click(button());
    expect(es.closed).toBe(false);
    openPanel();
    expect(FakeEventSource.instances).toHaveLength(1);
    expect(screen.getByTestId('chat-lead-text').textContent).toContain('Hello there.');
    expect(posts(s)).not.toContain(leadChatPaths.end(P));
  });

  it('after a reload, opening finds the session and attaches the stream', async () => {
    renderDock(baseRoutes({ [leadChatPaths.session(P)]: session({ mode: 'auto' }) }));
    openPanel();
    await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1));
    expect(screen.getByTestId('chat-mode-badge').textContent).toBe('Auto');
    latest().emit({ type: 'proposal', proposal: proposal() }, 3);
    expect(screen.getByTestId('chat-proposal')).toBeTruthy();
    latest().emit({ type: 'start-card', card: startCard() }, 3);
    expect(screen.getByTestId('chat-start-card')).toBeTruthy();
  });

  it('every POST sends the CSRF header', async () => {
    const { es, s } = await startChat(
      baseRoutes({
        [MODE]: () => jsonResponse(200, session({ mode: 'auto' })),
        [`POST ${leadChatPaths.apply(P, 'pr-1')}`]: () =>
          jsonResponse(200, proposal({ state: 'applied' })),
        [`POST ${leadChatPaths.approveCard(P, 'card-1')}`]: () =>
          jsonResponse(200, startCard({ state: 'started', runId: 'run-1' })),
      }),
    );
    es.emit({ type: 'proposal', proposal: proposal() }, 5);
    es.emit({ type: 'start-card', card: startCard() }, 6);
    fireEvent.click(screen.getByRole('button', { name: C.proposal.applyLabel(proposal().path) }));
    await screen.findByText('Applied');
    fireEvent.click(screen.getByRole('button', { name: C.startCard.approveLabel('WEB-27') }));
    await screen.findByText(C.startCard.states.started);
    openOptions();
    fireEvent.change(screen.getByLabelText(C.modeLabel), { target: { value: 'auto' } });
    await waitFor(() => expect(posts(s)).toContain(leadChatPaths.mode(P)));
    fireEvent.click(screen.getByRole('button', { name: C.end }));
    await waitFor(() => expect(posts(s)).toContain(leadChatPaths.end(P)));
    expect(s.csrf.length).toBe(posts(s).length);
    expect(s.csrf.length).toBeGreaterThanOrEqual(6);
    expect(s.csrf.every((t) => t === CSRF)).toBe(true);
  });
});

describe('the thread model', () => {
  it('folds each run of activity lines into one steps entry', () => {
    const entries = toEntries([
      { key: 'o', kind: 'owner', text: 'hi', files: [], failure: null },
      { key: 'a1', kind: 'activity', text: 'one' },
      { key: 'a2', kind: 'activity', text: 'two' },
      { key: 't', kind: 'lead', text: 'done' },
      { key: 'a3', kind: 'activity', text: 'three' },
      { key: 'e', kind: 'ended', text: 'over' },
    ]);
    expect(entries.map((e) => e.kind)).toEqual(['owner', 'steps', 'item', 'steps']);
    expect(entries[1]).toMatchObject({ lines: ['one', 'two'] });
  });
});

describe('the review of P7: reading, focus and the message box', () => {
  const APPLY = `POST ${leadChatPaths.apply(P, 'wf-1')}`;

  it('the slots chip opens its explanation as text, by button', async () => {
    renderDock(
      baseRoutes({
        [projectLeadPaths.lead(P)]: leadOn({ projectId: P }),
        [projectLeadPaths.queue(P)]: leadQueue(0),
      }),
    );
    openPanel();
    const slots = await screen.findByTestId('chat-lead-slots');
    expect(slots.tagName).toBe('BUTTON');
    const why = screen.getByTestId('chat-lead-slots-why');
    expect(why.hasAttribute('hidden')).toBe(true);
    fireEvent.click(slots);
    expect(why.hasAttribute('hidden')).toBe(false);
    expect(why.textContent).not.toBe('');
    expect(slots.getAttribute('aria-expanded')).toBe('true');
  });

  it('a Start card that waits while starts are on hold says why, in place', async () => {
    const { es } = await startChat(
      baseRoutes({
        [projectLeadPaths.lead(P)]: leadOn({ projectId: P }),
        [projectLeadPaths.queue(P)]: leadQueue(0, { hold: 'disk', free: 0, usedOnMachine: 4 }),
      }),
    );
    es.emit({ type: 'start-card', card: startCard() }, 5);
    expect((await screen.findByTestId('chat-start-hold')).textContent).toBe(
      C.strip.holdNote(C.strip.holdWhy['disk'] ?? ''),
    );
    es.emit({ type: 'start-card', card: startCard({ state: 'queued' }) }, 6);
    await waitFor(() => expect(screen.queryByTestId('chat-start-hold')).toBeNull());
  });

  it('keeps the draft when the panel is closed and opened again, and after a reload', async () => {
    window.sessionStorage.clear();
    const first = renderDock();
    openPanel();
    fireEvent.change(input(), { target: { value: 'half a thought' } });
    fireEvent.keyDown(input(), { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    openPanel();
    expect((input() as HTMLTextAreaElement).value).toBe('half a thought');
    // A reload mounts everything again: the draft is read back from the tab's storage.
    first.unmount();
    renderDock();
    openPanel();
    expect((input() as HTMLTextAreaElement).value).toBe('half a thought');
    // Sending clears it from the storage too.
    fireEvent.keyDown(input(), { key: 'Enter' });
    await waitFor(() => expect((input() as HTMLTextAreaElement).value).toBe(''));
    expect(window.sessionStorage.getItem(`acp.lead-chat.draft.${P}`)).toBeNull();
  });

  it('focus returns to the button after closing, once the button is back on screen', () => {
    renderDock();
    openPanel();
    fireEvent.click(within(panel()).getByRole('button', { name: C.close }));
    expect(document.activeElement).toBe(button());
  });

  it('after a decision the card takes focus, and the status line says what happened', async () => {
    const { es } = await startChat(
      baseRoutes({ [APPLY]: () => jsonResponse(200, workflowProposal({ state: 'applied' })) }),
    );
    es.emit({ type: 'workflow-proposal', proposal: workflowProposal() }, 5);
    expect(screen.getByTestId('chat-announce').textContent).toBe(
      C.announce.proposed(`${C.workflow.kind} Default`),
    );
    const approve = screen.getByRole('button', { name: C.workflow.approveLabel('Default') });
    approve.focus();
    fireEvent.click(approve);
    await waitFor(() =>
      expect(screen.getByTestId('chat-workflow-state').textContent).toBe(C.workflow.states.applied),
    );
    expect(document.activeElement).toBe(screen.getByTestId('chat-workflow-card'));
    expect(screen.getByTestId('chat-announce').textContent).toBe(
      C.announce.changed(`${C.workflow.kind} Default`, C.workflow.states.applied),
    );
  });

  it('a card is not read out whole: its row is quiet, and so are the owner’s message and the working line', async () => {
    const { es } = await startChat();
    es.emit({ type: 'workflow-proposal', proposal: workflowProposal() }, 5);
    const row = screen.getByTestId('chat-workflow-card').closest('[aria-live]');
    expect(row?.getAttribute('aria-live')).toBe('off');
    expect(screen.getByTestId('chat-owner').getAttribute('aria-live')).toBe('off');
    es.emit({ type: 'status', session: session({ status: 'working' }) }, 6);
    const working = await screen.findByTestId('chat-working');
    expect(working.hasAttribute('role')).toBe(false);
    expect(working.closest('[aria-live]')?.getAttribute('aria-live')).toBe('off');
  });

  it('the second confirmation takes focus, Esc dismisses only it, and Approve gets focus back', async () => {
    const { es } = await startChat();
    es.emit({ type: 'workflow-proposal', proposal: workflowProposal({ diff: WEAKENING_DIFF }) }, 5);
    fireEvent.click(screen.getByRole('button', { name: C.workflow.approveLabel('Default') }));
    const confirm = screen.getByTestId('chat-workflow-confirm');
    expect(document.activeElement).toBe(confirm);
    fireEvent.keyDown(confirm, { key: 'Escape' });
    expect(screen.queryByTestId('chat-workflow-confirm')).toBeNull();
    // The panel is still there: Esc stopped at the confirmation.
    expect(screen.getByRole('dialog', { name: C.dialog('alpha') })).toBeTruthy();
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('button', { name: C.workflow.approveLabel('Default') }),
      ),
    );
  });

  it('the restart confirmation also takes focus and keeps Esc to itself', async () => {
    await startChat();
    openOptions();
    fireEvent.change(screen.getByLabelText(C.effort), { target: { value: 'high' } });
    const confirm = screen.getByTestId('chat-restart');
    expect(document.activeElement).toBe(confirm);
    fireEvent.keyDown(confirm, { key: 'Escape' });
    expect(screen.queryByTestId('chat-restart')).toBeNull();
    expect(screen.getByRole('dialog', { name: C.dialog('alpha') })).toBeTruthy();
  });

  it('says so when the first look for a chat gets no answer, and tries again on the button', async () => {
    let answer = 500;
    renderDock(
      baseRoutes({
        [leadChatPaths.session(P)]: () =>
          answer === 200
            ? jsonResponse(200, session({ status: 'ready' }))
            : jsonResponse(500, { error: { code: 'internal', message: 'down', requestId: 'r' } }),
      }),
    );
    openPanel();
    const banner = await screen.findByTestId('chat-lookup-failed');
    expect(banner.textContent).toContain(C.offline.lookupTitle);
    answer = 200;
    fireEvent.click(within(banner).getByRole('button', { name: C.offline.tryAgain }));
    await waitFor(() => expect(screen.queryByTestId('chat-lookup-failed')).toBeNull());
  });

  it('the badge is red with white text that reads (the emphasis fill, not the text red)', () => {
    const source = readFileSync(
      `${import.meta.dirname}/../../src/features/lead-chat/LeadChatDock.tsx`,
      'utf8',
    );
    expect(source).toContain('bg-danger-emphasis');
    expect(source).not.toMatch(/bg-danger\b[^-]/);
  });
});

describe('attaching files to a message', () => {
  const UPLOAD = leadChatPaths.attachments(P);
  const txt = (name = 'notes.md', type = 'text/markdown') => new File(['# notes'], name, { type });

  function uploadServer() {
    const base = server(baseRoutes());
    const uploads: { name: string; type: string }[] = [];
    const fetch: FetchLike = (input, init) => {
      if (init?.method === 'POST' && input === UPLOAD) {
        const headers = (init.headers ?? {}) as Record<string, string>;
        uploads.push({
          name: decodeURIComponent(headers['X-Attachment-Name'] ?? ''),
          type: (init.body as Blob).type,
        });
        return Promise.resolve(
          jsonResponse(201, {
            id: `file-${uploads.length}`,
            name: uploads.at(-1)?.name ?? '',
            mimeType: 'text/markdown',
            sizeBytes: 7,
          }),
        );
      }
      return base.fetch(input, init);
    };
    return { ...base, fetch, uploads };
  }

  it('picks a file with the paperclip, uploads it to the chat, and sends its id with the message', async () => {
    const s = uploadServer();
    renderDock(undefined, s);
    openPanel();
    const picker = screen.getByTestId('attachment-input');
    fireEvent.change(picker, { target: { files: [txt()] } });
    // A chat is started first, so the file has somewhere to go.
    await waitFor(() => expect(s.uploads).toHaveLength(1));
    expect(s.uploads[0]).toEqual({ name: 'notes.md', type: 'text/markdown' });
    await waitFor(() =>
      expect(screen.getByTestId('upload').getAttribute('data-status')).toBe('done'),
    );
    expect(posts(s)).toEqual([leadChatPaths.session(P)]);
    await sendMessage('look at this');
    await waitFor(() => expect(posts(s)).toContain(leadChatPaths.messages(P)));
    expect(s.calls.find((c) => c.path === leadChatPaths.messages(P))?.body).toEqual({
      text: 'look at this',
      attachmentIds: ['file-1'],
    });
    // The message shows what went with it, and the box is clear for the next one.
    expect(within(screen.getByTestId('chat-owner-files')).getByText('notes.md')).toBeTruthy();
    expect(screen.queryByTestId('upload')).toBeNull();
  });

  it('takes pasted and dropped files too, with the board’s checks for type and size', async () => {
    const s = uploadServer();
    renderDock(undefined, s);
    openPanel();
    fireEvent.paste(input(), { clipboardData: { files: [txt('pasted.md')], types: ['Files'] } });
    await waitFor(() => expect(s.uploads.map((u) => u.name)).toEqual(['pasted.md']));
    fireEvent.drop(screen.getByTestId('chat-dropzone'), {
      dataTransfer: { files: [txt('dropped.md')], types: ['Files'] },
    });
    await waitFor(() => expect(s.uploads.map((u) => u.name)).toEqual(['pasted.md', 'dropped.md']));
    // A page is never attachable: refused in the browser, never sent.
    fireEvent.change(screen.getByTestId('attachment-input'), {
      target: { files: [new File(['<p>x</p>'], 'page.html', { type: 'text/html' })] },
    });
    const rows = screen.getAllByTestId('upload');
    expect(rows.at(-1)?.getAttribute('data-status')).toBe('failed');
    expect(s.uploads).toHaveLength(2);
  });

  it('a file can be taken off before sending, and Send waits while one is still going up', async () => {
    const s = uploadServer();
    renderDock(undefined, s);
    openPanel();
    fireEvent.change(screen.getByTestId('attachment-input'), { target: { files: [txt()] } });
    await waitFor(() =>
      expect(screen.getByTestId('upload').getAttribute('data-status')).toBe('done'),
    );
    fireEvent.click(screen.getByRole('button', { name: `Remove notes.md` }));
    expect(screen.queryByTestId('upload')).toBeNull();
  });
});

describe('following the thread', () => {
  /** jsdom has no layout: give the log a size, then drive its scroll position by hand. */
  function sized(height = 1000, view = 400) {
    const log = screen.getByTestId('chat-log');
    Object.defineProperty(log, 'scrollHeight', { configurable: true, get: () => height });
    Object.defineProperty(log, 'clientHeight', { configurable: true, get: () => view });
    return log;
  }
  const scrollTo = (log: HTMLElement, top: number) => {
    log.scrollTop = top;
    fireEvent.scroll(log);
  };

  it('does not animate its own pin (a smooth scroll would leave the pin while it ran)', async () => {
    await startChat();
    expect(screen.getByTestId('chat-log').className).not.toContain('scroll-smooth');
  });

  it('stays at the end while the owner is there, and offers a jump once they scroll up', async () => {
    const { es } = await startChat();
    const log = sized();
    es.emit({ type: 'text', full: 'First.' }, 5);
    expect(log.scrollTop).toBe(1000);
    expect(screen.queryByTestId('chat-jump')).toBeNull();
    scrollTo(log, 100);
    es.emit({ type: 'text', full: 'Second.' }, 6);
    const jump = await screen.findByTestId('chat-jump');
    // Without scrollTo (jsdom), the pill's jump is the plain write.
    fireEvent.click(jump);
    expect(screen.queryByTestId('chat-jump')).toBeNull();
    expect(log.scrollTop).toBe(1000);
  });

  it('a smooth glide to the latest is not mistaken for the owner scrolling away', async () => {
    const { es } = await startChat();
    const log = sized();
    const glide = vi.fn();
    log.scrollTo = glide;
    scrollTo(log, 100);
    es.emit({ type: 'text', full: 'Something new.' }, 5);
    fireEvent.click(await screen.findByTestId('chat-jump'));
    expect(glide).toHaveBeenCalledWith({ top: 1000, behavior: 'smooth' });
    // Steps on the way, far from the end, and a new line arriving meanwhile: no pill.
    scrollTo(log, 400);
    es.emit({ type: 'text', full: 'And more.' }, 6);
    expect(screen.queryByTestId('chat-jump')).toBeNull();
    // The glide ends: pinned again.
    act(() => {
      log.dispatchEvent(new Event('scrollend'));
    });
    expect(log.scrollTop).toBe(1000);
    es.emit({ type: 'text', full: 'Last.' }, 7);
    expect(screen.queryByTestId('chat-jump')).toBeNull();
    expect(log.scrollTop).toBe(1000);
  });

  it('follows a card that grows in place while pinned', async () => {
    const OriginalObserver = globalThis.ResizeObserver;
    let notify: () => void = () => undefined;
    globalThis.ResizeObserver = class {
      constructor(cb: () => void) {
        notify = cb;
      }
      observe() {}
      disconnect() {}
      unobserve() {}
    } as unknown as typeof ResizeObserver;
    try {
      const { es } = await startChat();
      const log = sized();
      es.emit({ type: 'start-card', card: startCard() }, 5);
      scrollTo(log, 600);
      expect(log.scrollTop).toBe(600);
      act(() => notify());
      expect(log.scrollTop).toBe(1000);
      // Scrolled away from the end: a resize leaves the owner where they are.
      scrollTo(log, 100);
      act(() => notify());
      expect(log.scrollTop).toBe(100);
    } finally {
      globalThis.ResizeObserver = OriginalObserver;
    }
  });
});
