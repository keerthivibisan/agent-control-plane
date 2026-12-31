import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { App } from '../../src/app/App';
import { createApiClient, leadChatPaths, projectLeadPaths } from '../../src/lib/api';
import { LEAD_CHAT_COPY } from '../../src/lib/copy';
import { QueryStore } from '../../src/lib/query-store';
import type { EventSourceLike } from '../../src/lib/useEventStream';
import { project } from '../fixtures/dto';
import { session, startCard } from '../fixtures/lead-chat';
import { leadOn } from '../fixtures/project-lead';
import { fakeServer, jsonResponse } from '../helpers';
import { CSRF } from '../fixtures/board';

/*
 * 0.7.0 P7 (ADR-0047 §1): the Lead page's Chat tab and the floating panel are one conversation.
 * The whole app is rendered, so the shell's provider is the one under test.
 */

const C = LEAD_CHAT_COPY;
const P = 'p-1';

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
  }
  emit(event: unknown, id: number) {
    act(() => {
      this.onmessage?.(
        new MessageEvent('message', { data: JSON.stringify(event), lastEventId: String(id) }),
      );
    });
  }
}

function renderApp(hash: string) {
  window.location.hash = hash;
  const s = fakeServer({
    '/api/control/token': { token: CSRF },
    '/api/projects': [project({ id: P, name: 'alpha' })],
    [projectLeadPaths.lead(P)]: leadOn({ projectId: P }),
    [leadChatPaths.session(P)]: session({ projectId: P }),
    [`POST ${leadChatPaths.messages(P)}`]: () => jsonResponse(200, session({ status: 'working' })),
  });
  render(
    <App
      store={new QueryStore(createApiClient(s.fetch))}
      eventSource={(url) => new FakeEventSource(url)}
    />,
  );
  return s;
}

/** The chat's stream (the app's own notice stream is a separate one). */
const chatStreams = () =>
  FakeEventSource.instances.filter((i) => i.url === leadChatPaths.stream(P));
const chatStream = () => {
  const es = chatStreams()[0];
  if (es === undefined) throw new Error('no chat stream');
  return es;
};

beforeEach(() => {
  FakeEventSource.instances = [];
});

describe('the Lead page’s Chat tab', () => {
  it('has an Overview tab and a Chat tab; the overview is the default', async () => {
    renderApp(`#/p/${P}/lead`);
    const tabs = await screen.findByRole('tablist', { name: C.tabs.label });
    expect(
      within(tabs)
        .getAllByRole('tab')
        .map((t) => t.textContent),
    ).toEqual([C.tabs.overview, C.tabs.chat]);
    expect(await screen.findByTestId('lead-opt-in')).toBeTruthy();
    expect(screen.queryByTestId('chat-page')).toBeNull();
  });

  it('opens on ?tab=chat with the conversation filling the page and the floating panel gone', async () => {
    renderApp(`#/p/${P}/lead?tab=chat`);
    const page = await screen.findByTestId('chat-page');
    expect(page.getAttribute('aria-label')).toBe(C.dialog('alpha'));
    expect(screen.queryByTestId('chat-button')).toBeNull();
    expect(screen.queryByTestId('chat-panel')).toBeNull();
    // The existing chat is found and its stream opens.
    await waitFor(() => expect(chatStreams()).toHaveLength(1));
  });

  it('is the same conversation as the floating panel', async () => {
    renderApp(`#/p/${P}/lead?tab=chat`);
    await screen.findByTestId('chat-page');
    await waitFor(() => expect(chatStreams()).toHaveLength(1));
    chatStream().emit({ type: 'text', full: 'Two tickets are in review.' }, 2);
    chatStream().emit({ type: 'start-card', card: startCard() }, 3);
    expect(
      within(screen.getByTestId('chat-page')).getByTestId('chat-lead-text').textContent,
    ).toContain('Two tickets are in review.');
    // Back to the overview: the floating button returns, with the card waiting behind its badge.
    fireEvent.click(screen.getByTestId('lead-tab-overview'));
    await screen.findByTestId('lead-opt-in');
    expect((await screen.findByTestId('chat-badge')).textContent).toContain('1');
    // Opening the panel shows the same thread, without a second stream.
    fireEvent.click(screen.getByTestId('chat-button'));
    const panel = screen.getByTestId('chat-panel');
    expect(within(panel).getByTestId('chat-lead-text').textContent).toContain(
      'Two tickets are in review.',
    );
    expect(within(panel).getByTestId('chat-start-card')).toBeTruthy();
    expect(chatStreams()).toHaveLength(1);
  });

  it('the tab change is the address', async () => {
    renderApp(`#/p/${P}/lead`);
    fireEvent.click(await screen.findByTestId('lead-tab-chat'));
    await waitFor(() => expect(window.location.hash).toBe(`#/p/${P}/lead?tab=chat`));
    fireEvent.click(screen.getByTestId('lead-tab-overview'));
    await waitFor(() => expect(window.location.hash).toBe(`#/p/${P}/lead`));
  });

  it('does not take focus from the tab list, and keeps the draft when the tab is left', async () => {
    window.sessionStorage.clear();
    renderApp(`#/p/${P}/lead`);
    const chatTab = await screen.findByTestId('lead-tab-chat');
    chatTab.focus();
    fireEvent.click(chatTab);
    const box = await screen.findByRole('textbox', { name: C.input });
    // The box did not grab the keyboard (a phone would also open its on-screen keyboard).
    expect(document.activeElement).not.toBe(box);
    fireEvent.change(box, { target: { value: 'not sent yet' } });
    fireEvent.click(screen.getByTestId('lead-tab-overview'));
    await screen.findByTestId('lead-opt-in');
    fireEvent.click(screen.getByTestId('lead-tab-chat'));
    expect((await screen.findByRole<HTMLTextAreaElement>('textbox', { name: C.input })).value).toBe(
      'not sent yet',
    );
  });
});
