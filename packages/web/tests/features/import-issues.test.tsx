import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { BoardPage } from '../../src/features/board/BoardPage';
import { ImportIssuesDialog } from '../../src/features/board/ImportIssues';
import { ISSUES_COPY } from '../../src/lib/copy';
import { CSRF, PROJECT_ID, board, webProject } from '../fixtures/board';
import { fakeServer, jsonResponse, renderWithApi, type RouteTable } from '../helpers';

/*
 * Import from GitHub (ADR-0048 §5): pick open issues, import them as Backlog tickets, link an
 * existing ticket. Fake clients only: no `gh`, no network. Repositories and issues are invented.
 */

const C = ISSUES_COPY;
const P = `/api/projects/${PROJECT_ID}`;
const LIST = `${P}/issues`;
const issue = (number: number, over: Record<string, unknown> = {}) => ({
  number,
  title: `Issue ${number}`,
  labels: ['acp'],
  url: `https://github.com/acme/widgets/issues/${number}`,
  ticketKey: null,
  ...over,
});
const listOf = (issues: unknown[], over: Record<string, unknown> = {}) => ({
  repo: 'acme/widgets',
  label: null,
  issues,
  problem: null,
  ...over,
});

function server(routes: RouteTable = {}) {
  return fakeServer({
    '/api/projects': [webProject],
    '/api/control/token': { token: CSRF },
    [`/api/board?projectId=${PROJECT_ID}`]: board(),
    ...routes,
  });
}

function open(s: ReturnType<typeof server>, onDone = vi.fn(), onClose = vi.fn()) {
  renderWithApi(<ImportIssuesDialog projectId={PROJECT_ID} onClose={onClose} onDone={onDone} />, s);
  return { onDone, onClose };
}

const dialog = () => screen.getByRole('dialog', { name: C.title });

describe('Import from GitHub', () => {
  it('lists the open issues with their labels and the repository', async () => {
    open(
      server({
        [LIST]: listOf([issue(1, { labels: ['acp', 'ui', 'bug', 'x', 'y'] }), issue(2)]),
      }),
    );
    expect(await screen.findByTestId('issue-1')).toBeTruthy();
    expect(screen.getByTestId('issues-repo').textContent).toBe('acme/widgets');
    expect(within(screen.getByTestId('issue-1')).getByText('+2 more')).toBeTruthy();
    expect(within(dialog()).getByText('2 open issues')).toBeTruthy();
    // Nothing is selected, so Import is off and says why.
    expect(screen.getByRole('button', { name: 'Import' }).hasAttribute('disabled')).toBe(true);
  });

  it('asks again with the label the owner typed', async () => {
    const s = server({
      [LIST]: listOf([issue(1)]),
      [`${LIST}?label=acp`]: listOf([issue(2)], { label: 'acp' }),
    });
    open(s);
    await screen.findByTestId('issue-1');
    fireEvent.change(screen.getByLabelText(C.labelField), { target: { value: ' acp ' } });
    fireEvent.click(screen.getByRole('button', { name: C.show }));
    expect(await screen.findByTestId('issue-2')).toBeTruthy();
    expect(screen.queryByTestId('issue-1')).toBeNull();
    expect(s.calls.some((c) => c.path === `${LIST}?label=acp`)).toBe(true);
  });

  it('imports the picked issues with the per-start token, then shows what happened', async () => {
    const s = server({
      [LIST]: listOf([issue(1), issue(2), issue(3, { ticketKey: 'WEB-9' })]),
      [`POST ${P}/issues/import`]: {
        results: [
          { number: 1, outcome: 'created', ticketKey: 'WEB-20' },
          { number: 2, outcome: 'refused', problem: 'The issue is closed.' },
        ],
      },
    });
    const { onDone } = open(s);
    await screen.findByTestId('issue-1');
    // An issue that already has a ticket cannot be picked again.
    expect(screen.getByLabelText<HTMLInputElement>('Issue #3: Issue 3').disabled).toBe(true);
    fireEvent.click(screen.getByLabelText('Issue #1: Issue 1'));
    fireEvent.click(screen.getByLabelText('Issue #2: Issue 2'));
    fireEvent.click(screen.getByRole('button', { name: 'Import 2 issues' }));
    const result = await screen.findByTestId('import-result');
    expect(within(result).getByText('WEB-20')).toBeTruthy();
    expect(within(result).getByText(/Issue #2: The issue is closed\./)).toBeTruthy();
    const post = s.calls.find((c) => c.method === 'POST' && c.path === `${P}/issues/import`);
    expect(post?.body).toEqual({ numbers: [1, 2] });
    fireEvent.click(screen.getByRole('button', { name: C.done }));
    expect(onDone).toHaveBeenCalledWith('Imported one issue: WEB-20.');
  });

  it('selects every issue that has no ticket yet', async () => {
    open(server({ [LIST]: listOf([issue(1), issue(2), issue(3, { ticketKey: 'WEB-9' })]) }));
    await screen.findByTestId('issue-1');
    fireEvent.click(screen.getByLabelText(C.selectAll(2)));
    expect(screen.getByRole('button', { name: 'Import 2 issues' })).toBeTruthy();
    fireEvent.click(screen.getByLabelText(C.selectAll(2)));
    expect(screen.getByRole('button', { name: 'Import' })).toBeTruthy();
  });

  it('says in plain words when gh is not ready, and checks again on request', async () => {
    const s = server({
      [LIST]: listOf([], {
        repo: null,
        problem: 'Log in to GitHub in a terminal with gh auth login, then try again',
      }),
    });
    open(s);
    const problem = await screen.findByTestId('issues-problem');
    expect(within(problem).getByText(/gh auth login/)).toBeTruthy();
    const before = s.calls.filter((c) => c.path === LIST).length;
    fireEvent.click(within(problem).getByRole('button', { name: C.refresh }));
    await waitFor(() =>
      expect(s.calls.filter((c) => c.path === LIST).length).toBeGreaterThan(before),
    );
  });

  it('has an empty state for a label nobody uses', async () => {
    const s = server({
      [LIST]: listOf([issue(1)]),
      [`${LIST}?label=none`]: listOf([], { label: 'none' }),
    });
    open(s);
    await screen.findByTestId('issue-1');
    fireEvent.change(screen.getByLabelText(C.labelField), { target: { value: 'none' } });
    fireEvent.click(screen.getByRole('button', { name: C.show }));
    const empty = await screen.findByTestId('issues-empty');
    expect(empty.textContent).toContain('“none”');
  });

  it('shows the server’s reason when the import fails, and keeps the pick', async () => {
    const s = server({
      [LIST]: listOf([issue(1)]),
      [`POST ${P}/issues/import`]: jsonResponse(409, {
        error: { code: 'gh-not-logged-in', message: 'Log in to GitHub first', requestId: 'r' },
      }),
    });
    open(s);
    await screen.findByTestId('issue-1');
    fireEvent.click(screen.getByLabelText('Issue #1: Issue 1'));
    fireEvent.click(screen.getByRole('button', { name: 'Import 1 issue' }));
    const alerts = await screen.findAllByRole('alert');
    expect(alerts.some((a) => a.textContent?.includes('Log in to GitHub first'))).toBe(true);
    expect(screen.getByLabelText<HTMLInputElement>('Issue #1: Issue 1').checked).toBe(true);
  });

  it('links an existing ticket to an issue', async () => {
    const ticket = board().columns.flatMap((c) => c.tickets)[0];
    if (ticket === undefined) throw new Error('no ticket in the fixture');
    const s = server({
      [LIST]: listOf([issue(5)]),
      [`POST /api/tickets/${ticket.id}/source`]: {
        ticketId: ticket.id,
        provider: 'github',
        repo: 'acme/widgets',
        number: 5,
        url: 'https://github.com/acme/widgets/issues/5',
        via: 'link',
        createdAt: '2026-12-30T08:00:00.000Z',
      },
    });
    open(s);
    await screen.findByTestId('issue-5');
    fireEvent.click(screen.getByRole('button', { name: C.link.openLabel(5) }));
    const select = await screen.findByLabelText<HTMLSelectElement>(/^Ticket for #5/);
    await waitFor(() => expect(select.options.length).toBeGreaterThan(1));
    fireEvent.change(select, { target: { value: ticket.id } });
    fireEvent.click(screen.getByRole('button', { name: C.link.confirm }));
    expect((await screen.findByTestId('issues-linked')).textContent).toBe(
      C.link.linked(ticket.key, 5),
    );
    const post = s.calls.find((c) => c.method === 'POST' && c.path.endsWith('/source'));
    expect(post?.body).toEqual({ number: 5 });
  });

  it('closes on Cancel without importing anything', async () => {
    const s = server({ [LIST]: listOf([issue(1)]) });
    const { onClose } = open(s);
    await screen.findByTestId('issue-1');
    fireEvent.click(screen.getByRole('button', { name: C.cancel }));
    expect(onClose).toHaveBeenCalled();
    expect(s.calls.some((c) => c.method === 'POST' && c.path.includes('/import'))).toBe(false);
  });
});

describe('Import from GitHub, the dialog chrome', () => {
  it('has a Close button in the header that closes the dialog', async () => {
    const { onClose } = open(server({ [LIST]: listOf([issue(1)]) }));
    await screen.findByTestId('issue-1');
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalled();
  });

  it('says just "Import" with nothing picked, and counts once some are', async () => {
    open(server({ [LIST]: listOf([issue(1), issue(2), issue(3)]) }));
    await screen.findByTestId('issue-1');
    const primary = screen.getByRole('button', { name: 'Import' });
    expect(primary.hasAttribute('disabled')).toBe(true);
    expect(screen.queryByRole('button', { name: /Import 0/ })).toBeNull();
    fireEvent.click(screen.getByLabelText(C.selectAll(3)));
    expect(screen.getByRole('button', { name: 'Import 3 issues' }).hasAttribute('disabled')).toBe(
      false,
    );
  });

  it('shows the repository as plain text, and nothing at all when gh is not ready', async () => {
    const ready = server({ [LIST]: listOf([issue(1)]) });
    const view = renderWithApi(
      <ImportIssuesDialog projectId={PROJECT_ID} onClose={vi.fn()} onDone={vi.fn()} />,
      ready,
    );
    expect((await screen.findByTestId('issues-repo')).textContent).toBe('acme/widgets');
    expect(screen.getByTestId('issues-repo').closest('input')).toBeNull();
    view.unmount();
    open(server({ [LIST]: listOf([], { repo: null, problem: 'Log in to GitHub' }) }));
    await screen.findByTestId('issues-problem');
    expect(screen.queryByTestId('issues-repo')).toBeNull();
    expect(dialog().textContent).not.toContain('—');
  });
});

describe('Import from GitHub, when the list cannot be read', () => {
  it('says so in words, with the server’s sentence and a Try again', async () => {
    const s = server({
      [LIST]: jsonResponse(502, {
        error: {
          code: 'gh-failed',
          message: 'The GitHub CLI could not list issues',
          requestId: 'r',
        },
      }),
    });
    open(s);
    const box = await screen.findByTestId('issues-error');
    expect(box.textContent).toContain(C.error.title);
    expect(box.textContent).toContain('The GitHub CLI could not list issues');
    const before = s.calls.filter((c) => c.path === LIST).length;
    fireEvent.click(within(box).getByRole('button', { name: C.error.retry }));
    await waitFor(() =>
      expect(s.calls.filter((c) => c.path === LIST).length).toBeGreaterThan(before),
    );
  });
});

describe('Import from GitHub, focus and the live region (P9 review)', () => {
  const linked = (ticketId: string) => ({
    ticketId,
    provider: 'github',
    repo: 'acme/widgets',
    number: 5,
    url: 'https://github.com/acme/widgets/issues/5',
    via: 'link',
    createdAt: '2026-12-30T08:00:00.000Z',
  });

  async function openLink(s: ReturnType<typeof server>) {
    open(s);
    await screen.findByTestId('issue-5');
    fireEvent.click(screen.getByRole('button', { name: C.link.openLabel(5) }));
    const select = await screen.findByLabelText<HTMLSelectElement>(/^Ticket for #5/);
    await waitFor(() => expect(select.options.length).toBeGreaterThan(1));
    return select;
  }

  it('returns focus to the issue’s "Link a ticket" button after Cancel', async () => {
    const select = await openLink(server({ [LIST]: listOf([issue(5), issue(6)]) }));
    await waitFor(() => expect(document.activeElement).toBe(select));
    fireEvent.click(
      within(screen.getByTestId('link-5')).getByRole('button', { name: C.link.cancel }),
    );
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('button', { name: C.link.openLabel(5) }),
      ),
    );
  });

  it('returns focus there after a link, and the live region then says what was linked', async () => {
    const ticket = board().columns.flatMap((c) => c.tickets)[0];
    if (ticket === undefined) throw new Error('no ticket in the fixture');
    const select = await openLink(
      server({
        [LIST]: listOf([issue(5), issue(6)]),
        [`POST /api/tickets/${ticket.id}/source`]: linked(ticket.id),
      }),
    );
    fireEvent.change(select, { target: { value: ticket.id } });
    fireEvent.click(screen.getByRole('button', { name: C.link.confirm }));
    await screen.findByTestId('issues-linked');
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('button', { name: C.link.openLabel(5) }),
      ),
    );
    expect(within(dialog()).getByRole('status', { hidden: true }).textContent).toBe(
      C.link.linked(ticket.key, 5),
    );
  });

  it('after a link and then an import, the live region and the page speak of the import', async () => {
    const ticket = board().columns.flatMap((c) => c.tickets)[0];
    if (ticket === undefined) throw new Error('no ticket in the fixture');
    const select = await openLink(
      server({
        [LIST]: listOf([issue(5), issue(6)]),
        [`POST /api/tickets/${ticket.id}/source`]: linked(ticket.id),
        [`POST ${P}/issues/import`]: {
          results: [{ number: 6, outcome: 'created', ticketKey: 'WEB-21' }],
        },
      }),
    );
    fireEvent.change(select, { target: { value: ticket.id } });
    fireEvent.click(screen.getByRole('button', { name: C.link.confirm }));
    await screen.findByTestId('issues-linked');
    fireEvent.click(screen.getByLabelText('Issue #6: Issue 6'));
    fireEvent.click(screen.getByRole('button', { name: 'Import 1 issue' }));
    await screen.findByTestId('import-result');
    expect(screen.queryByTestId('issues-linked')).toBeNull();
    expect(within(dialog()).getByRole('status', { hidden: true }).textContent).toBe(C.result.title);
  });

  it('moves focus to Done when the import has finished', async () => {
    open(
      server({
        [LIST]: listOf([issue(1)]),
        [`POST ${P}/issues/import`]: {
          results: [{ number: 1, outcome: 'created', ticketKey: 'WEB-20' }],
        },
      }),
    );
    await screen.findByTestId('issue-1');
    fireEvent.click(screen.getByLabelText('Issue #1: Issue 1'));
    fireEvent.click(screen.getByRole('button', { name: 'Import 1 issue' }));
    await screen.findByTestId('import-result');
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('button', { name: C.done })),
    );
  });

  it('shows the select-all box as mixed when some, not all, issues are picked', async () => {
    open(server({ [LIST]: listOf([issue(1), issue(2)]) }));
    await screen.findByTestId('issue-1');
    const all = screen.getByLabelText<HTMLInputElement>(C.selectAll(2));
    expect(all.indeterminate).toBe(false);
    expect(all.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(screen.getByLabelText('Issue #1: Issue 1'));
    expect(all.indeterminate).toBe(true);
    expect(all.getAttribute('aria-checked')).toBe('mixed');
    fireEvent.click(screen.getByLabelText('Issue #2: Issue 2'));
    expect(all.indeterminate).toBe(false);
    expect(all.checked).toBe(true);
    expect(all.getAttribute('aria-checked')).toBe('true');
  });
});

describe('the Board', () => {
  it('opens the dialog from the header and says what was imported', async () => {
    const s = server({
      [LIST]: listOf([issue(1)]),
      [`POST ${P}/issues/import`]: {
        results: [{ number: 1, outcome: 'created', ticketKey: 'WEB-20' }],
      },
    });
    renderWithApi(<BoardPage projectId={PROJECT_ID} />, s);
    const button = await screen.findByRole('button', { name: C.button });
    await waitFor(() => expect(button.hasAttribute('disabled')).toBe(false));
    fireEvent.click(button);
    await screen.findByTestId('issue-1');
    fireEvent.click(screen.getByLabelText('Issue #1: Issue 1'));
    fireEvent.click(screen.getByRole('button', { name: 'Import 1 issue' }));
    await screen.findByTestId('import-result');
    fireEvent.click(screen.getByRole('button', { name: C.done }));
    expect((await screen.findByTestId('board-feedback')).textContent).toContain('WEB-20');
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
