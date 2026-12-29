import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { NewTicketDialog } from '../../src/features/board/NewTicketDialog';
import { TypeProposal } from '../../src/features/ticket/TypeProposal';
import { BOARD_COPY, LEAD_AUTONOMY_COPY } from '../../src/lib/copy';
import { CSRF, ticketDto } from '../fixtures/board';
import { leadOn, lead } from '../fixtures/project-lead';
import { PROJECT_ID, setup } from '../fixtures/project-setup';
import { fakeServer, jsonResponse, renderWithApi } from '../helpers';

/*
 * ADR-0046 step F, the owner's side (§6.4): "Let the lead decide" in New ticket, and the ticket
 * page's "Type proposed by the lead" with its reason, Keep and Change. Synthetic fixtures; a fake
 * server over the real query store.
 */

const P = `/api/projects/${PROJECT_ID}`;
const D = BOARD_COPY.dialog;
const C = LEAD_AUTONOMY_COPY.typeProposal;

function dialogServer(
  mode: 'strict' | 'guided' | 'open',
  leadState: ReturnType<typeof lead> = leadOn(),
) {
  return fakeServer({
    '/api/control/token': { token: CSRF },
    [`${P}/setup`]: setup(mode === 'strict' ? {} : { leadAutonomy: mode }),
    [`${P}/lead`]: leadState,
    [`POST ${P}/tickets`]: (body: unknown) =>
      jsonResponse(
        201,
        ticketDto({
          id: 't-new',
          key: 'WEB-31',
          ...(typeof body === 'object' && body !== null && 'type' in body
            ? { typeSource: 'owner' }
            : { typeSource: 'default' }),
        }),
      ),
  });
}

async function openDialog(s: ReturnType<typeof dialogServer>) {
  const onCreated = vi.fn();
  renderWithApi(
    <NewTicketDialog projectId={PROJECT_ID} onClose={() => undefined} onCreated={onCreated} />,
    s,
  );
  const dialog = screen.getByRole('dialog', { name: 'New ticket' });
  // The setup and the lead load after the first paint.
  await waitFor(() => expect(s.calls.filter((c) => c.path.endsWith('/lead')).length).toBe(1));
  await new Promise((r) => setTimeout(r, 20));
  return { dialog, onCreated };
}

const hasLeave = (dialog: HTMLElement) =>
  within(dialog).getByLabelText(D.type).querySelectorAll('[data-testid="type-let-lead-decide"]')
    .length === 1;

describe('New ticket: Let the lead decide', () => {
  it.each(['guided', 'open'] as const)(
    'is offered in a %s project whose lead is on and dispatching',
    async (mode) => {
      const { dialog } = await openDialog(dialogServer(mode));
      await waitFor(() => expect(hasLeave(dialog)).toBe(true));
    },
  );

  it('is not offered in a strict project', async () => {
    const { dialog } = await openDialog(dialogServer('strict'));
    expect(hasLeave(dialog)).toBe(false);
  });

  it('is not offered when the lead is off', async () => {
    const { dialog } = await openDialog(dialogServer('guided', lead({ enabled: false })));
    expect(hasLeave(dialog)).toBe(false);
  });

  it('is not offered when the server does not dispatch', async () => {
    const { dialog } = await openDialog(dialogServer('guided', leadOn({ dispatch: 'disabled' })));
    expect(hasLeave(dialog)).toBe(false);
  });

  it('sends no type when it is chosen, and a type when one is picked', async () => {
    const s = dialogServer('guided');
    const { dialog } = await openDialog(s);
    await waitFor(() => expect(hasLeave(dialog)).toBe(true));
    fireEvent.change(within(dialog).getByLabelText(D.titleField), { target: { value: 'Login' } });
    fireEvent.change(within(dialog).getByLabelText(D.type), { target: { value: 'lead-decides' } });
    expect(within(dialog).getByText(D.letLeadDecideHint)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: D.create }));
    await waitFor(() => expect(s.calls.some((c) => c.method === 'POST')).toBe(true));
    const sent = s.calls.find((c) => c.method === 'POST')?.body as Record<string, unknown>;
    expect(sent['title']).toBe('Login');
    expect(sent).not.toHaveProperty('type');
  });

  it('a ticket created with the default choice sends its type', async () => {
    const s = dialogServer('guided');
    const { dialog } = await openDialog(s);
    fireEvent.change(within(dialog).getByLabelText(D.titleField), { target: { value: 'Login' } });
    fireEvent.change(within(dialog).getByLabelText(D.type), { target: { value: 'bug' } });
    fireEvent.click(within(dialog).getByRole('button', { name: D.create }));
    await waitFor(() => expect(s.calls.some((c) => c.method === 'POST')).toBe(true));
    expect(s.calls.find((c) => c.method === 'POST')?.body).toMatchObject({ type: 'bug' });
  });
});

describe('New ticket: when the option goes away', () => {
  it('a Let-the-lead-decide choice sends a Feature once the lead is off, never the option itself', async () => {
    let current = leadOn();
    const s = fakeServer({
      '/api/control/token': { token: CSRF },
      [`${P}/setup`]: setup({ leadAutonomy: 'guided' }),
      [`${P}/lead`]: () => jsonResponse(200, current),
      [`POST ${P}/tickets`]: () => jsonResponse(201, ticketDto({ id: 't-new', key: 'WEB-31' })),
    });
    const { store } = renderWithApi(
      <NewTicketDialog projectId={PROJECT_ID} onClose={() => undefined} onCreated={vi.fn()} />,
      s,
    );
    const dialog = screen.getByRole('dialog', { name: 'New ticket' });
    await waitFor(() => expect(hasLeave(dialog)).toBe(true));
    fireEvent.change(within(dialog).getByLabelText(D.titleField), { target: { value: 'Login' } });
    fireEvent.change(within(dialog).getByLabelText(D.type), { target: { value: 'lead-decides' } });
    // The lead is switched off while the dialog is open.
    current = lead({ enabled: false });
    act(() => {
      store.invalidate(() => true);
    });
    await waitFor(() => expect(hasLeave(dialog)).toBe(false));
    expect(within(dialog).getByLabelText<HTMLSelectElement>(D.type).value).toBe('feature');
    fireEvent.click(within(dialog).getByRole('button', { name: D.create }));
    await waitFor(() => expect(s.calls.some((c) => c.method === 'POST')).toBe(true));
    expect(s.calls.find((c) => c.method === 'POST')?.body).toMatchObject({ type: 'feature' });
  });
});

function proposalServer(type: 'bug' | 'chore' = 'bug') {
  return fakeServer({
    '/api/control/token': { token: CSRF },
    'POST /api/tickets/t-1/type/confirm': () =>
      jsonResponse(200, ticketDto({ id: 't-1', key: 'WEB-1', type, typeSource: 'owner' })),
    'PATCH /api/tickets/t-1': (body: unknown) =>
      jsonResponse(
        200,
        ticketDto({ id: 't-1', key: 'WEB-1', ...(body as object), typeSource: 'owner' }),
      ),
  });
}

const proposed = (
  over: Parameters<typeof ticketDto>[0] extends infer T ? Partial<T> : never = {},
) =>
  ticketDto({
    id: 't-1',
    key: 'WEB-1',
    type: 'bug',
    typeSource: 'lead',
    typeReason: 'It repairs a crash on login.',
    ...over,
  });

describe('the ticket page: Type proposed by the lead', () => {
  it('shows the type and the reason as plain text, with Keep and Change', () => {
    renderWithApi(<TypeProposal ticket={proposed()} />, proposalServer());
    const box = screen.getByTestId('type-proposal');
    expect(within(box).getByText(C.title, { exact: false })).toBeTruthy();
    expect(screen.getByTestId('type-proposal-type').textContent).toBe('Bug');
    expect(screen.getByTestId('type-proposal-reason').textContent).toContain(
      'It repairs a crash on login.',
    );
    expect(screen.getByTestId('type-proposal-keep')).toBeTruthy();
    expect(screen.getByTestId('type-proposal-change')).toBeTruthy();
    expect(box.textContent).toContain(C.nextRun);
  });

  it('never renders the lead’s reason as markup', () => {
    renderWithApi(
      <TypeProposal ticket={proposed({ typeReason: '<img src=x onerror=alert(1)> **bold**' })} />,
      proposalServer(),
    );
    const reason = screen.getByTestId('type-proposal-reason');
    expect(reason.querySelector('img')).toBeNull();
    expect(reason.textContent).toContain('<img src=x onerror=alert(1)> **bold**');
  });

  it('Keep posts the confirmation and sends nothing else', async () => {
    const s = proposalServer();
    renderWithApi(<TypeProposal ticket={proposed()} />, s);
    fireEvent.click(screen.getByTestId('type-proposal-keep'));
    await waitFor(() =>
      expect(s.calls.some((c) => c.path === '/api/tickets/t-1/type/confirm')).toBe(true),
    );
    expect(s.calls.filter((c) => c.method !== 'GET').map((c) => `${c.method} ${c.path}`)).toEqual([
      'POST /api/tickets/t-1/type/confirm',
    ]);
  });

  it('Change offers the four types and saves the pick', async () => {
    const s = proposalServer();
    renderWithApi(<TypeProposal ticket={proposed()} />, s);
    fireEvent.click(screen.getByTestId('type-proposal-change'));
    const select = screen.getByTestId<HTMLSelectElement>('type-proposal-select');
    expect([...select.options].map((o) => o.value)).toEqual(['feature', 'bug', 'chore', 'harness']);
    expect(select.value).toBe('bug');
    fireEvent.change(select, { target: { value: 'chore' } });
    fireEvent.click(screen.getByTestId('type-proposal-save'));
    await waitFor(() => expect(s.calls.some((c) => c.method === 'PATCH')).toBe(true));
    expect(s.calls.find((c) => c.method === 'PATCH')).toMatchObject({
      path: '/api/tickets/t-1',
      body: { type: 'chore' },
    });
  });

  it('Save with the proposed type itself is a Keep, not an edit', async () => {
    const s = proposalServer();
    renderWithApi(<TypeProposal ticket={proposed()} />, s);
    fireEvent.click(screen.getByTestId('type-proposal-change'));
    expect(screen.getByTestId<HTMLSelectElement>('type-proposal-select').value).toBe('bug');
    fireEvent.click(screen.getByTestId('type-proposal-save'));
    await waitFor(() =>
      expect(s.calls.some((c) => c.path === '/api/tickets/t-1/type/confirm')).toBe(true),
    );
    expect(s.calls.filter((c) => c.method !== 'GET').map((c) => `${c.method} ${c.path}`)).toEqual([
      'POST /api/tickets/t-1/type/confirm',
    ]);
  });

  it('a type left open reads "Type left open", offers Change only, and Save sets it as the owner’s', async () => {
    const s = proposalServer();
    const open = ticketDto({ id: 't-1', key: 'WEB-1', type: 'feature', typeSource: 'default' });
    renderWithApi(<TypeProposal ticket={open} />, s);
    const box = screen.getByTestId('type-proposal');
    expect(box.textContent).toContain(C.openTitle);
    expect(box.textContent).toContain(C.openHint);
    expect(screen.queryByTestId('type-proposal-reason')).toBeNull();
    expect(screen.queryByTestId('type-proposal-keep')).toBeNull();
    fireEvent.click(screen.getByTestId('type-proposal-change'));
    // The same type as the stored one is saved as an edit, not a Keep.
    expect(screen.getByTestId<HTMLSelectElement>('type-proposal-select').value).toBe('feature');
    fireEvent.click(screen.getByTestId('type-proposal-save'));
    await waitFor(() => expect(s.calls.some((c) => c.method === 'PATCH')).toBe(true));
    expect(s.calls.filter((c) => c.method !== 'GET').map((c) => `${c.method} ${c.path}`)).toEqual([
      'PATCH /api/tickets/t-1',
    ]);
    expect(s.calls.find((c) => c.method === 'PATCH')?.body).toEqual({ type: 'feature' });
  });

  it('shows nothing for a type the owner set', () => {
    renderWithApi(
      <TypeProposal ticket={ticketDto({ id: 't-1', key: 'WEB-1', typeSource: 'owner' })} />,
      proposalServer(),
    );
    expect(screen.queryByTestId('type-proposal')).toBeNull();
  });

  it('Cancel closes the picker without a request', () => {
    const s = proposalServer();
    renderWithApi(<TypeProposal ticket={proposed()} />, s);
    fireEvent.click(screen.getByTestId('type-proposal-change'));
    fireEvent.click(screen.getByRole('button', { name: C.cancel }));
    expect(screen.queryByTestId('type-proposal-select')).toBeNull();
    expect(s.calls.filter((c) => c.method !== 'GET')).toEqual([]);
  });

  it('says so when Keep fails', async () => {
    const s = fakeServer({
      '/api/control/token': { token: CSRF },
      'POST /api/tickets/t-1/type/confirm': () =>
        jsonResponse(409, { error: { code: 'no_type_proposal', message: 'x', requestId: 'r' } }),
    });
    renderWithApi(<TypeProposal ticket={proposed()} />, s);
    fireEvent.click(screen.getByTestId('type-proposal-keep'));
    expect(await screen.findByText(C.failed, { exact: false })).toBeTruthy();
  });
});
