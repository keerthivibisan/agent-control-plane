import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { BoardPage } from '../../src/features/board/BoardPage';
import { useTicketAction } from '../../src/features/ticket/actions';
import { QueuedNoticeBar } from '../../src/components/QueuedNoticeBar';
import {
  continueRun,
  createApiClient,
  decidePlan,
  decidePlanOption,
  isQueuedAnswer,
  rerunTicket,
  reviewAction,
  startTicket,
} from '../../src/lib/api';
import { dismissQueued } from '../../src/lib/queued-notice';
import { board, CSRF, PROJECT_ID, ticketDetail, ticketDto, webProject } from '../fixtures/board';
import { resumeQueued, startQueued } from '../fixtures/capacity';
import { review, runDetail } from '../fixtures/control';
import { fakeServer, jsonResponse, renderWithApi } from '../helpers';

const BOARD = `/api/board?projectId=${PROJECT_ID}`;

function routes(extra: Record<string, unknown>) {
  return fakeServer({
    '/api/projects': [webProject],
    '/api/control/token': { token: CSRF },
    [BOARD]: board(),
    ...extra,
  });
}

afterEach(() => {
  act(() => dismissQueued());
});

describe('the client reads a 202 answer as "queued" (ADR-0048)', () => {
  const answer = (status: number, body: unknown) => () => jsonResponse(status, body);

  it('Start and Re-run return the queued record, not a ticket', async () => {
    const s = routes({
      'POST /api/tickets/t-1/start': answer(202, startQueued('WEB-1')),
    });
    const client = createApiClient(s.fetch);
    for (const run of [startTicket, rerunTicket]) {
      const out = await run(client, 't-1');
      expect(isQueuedAnswer(out)).toBe(true);
      if (isQueuedAnswer(out)) expect('request' in out && out.request.ticketKey).toBe('WEB-1');
    }
  });

  it('the four owner actions return the queued record', async () => {
    const s = routes({
      'POST /api/tickets/t-1/plans/pl-1/decision': answer(202, resumeQueued('plan')),
      'POST /api/tickets/t-1/plan-options/decision': answer(202, resumeQueued('plan-option')),
      'POST /api/runs/run-1/review': answer(202, resumeQueued('review')),
      'POST /api/runs/run-1/continue': answer(202, resumeQueued('continue')),
    });
    const client = createApiClient(s.fetch);
    const approve = { decision: 'approve' } as const;
    const outs = [
      await decidePlan(client, 't-1', 'pl-1', approve),
      await decidePlanOption(client, 't-1', approve),
      await reviewAction(client, 'run-1', {
        agentRunId: 'a-1',
        action: 'rework',
        comment: 'again',
      }),
      await continueRun(client, 'run-1'),
    ];
    for (const out of outs) {
      expect(isQueuedAnswer(out)).toBe(true);
      if (isQueuedAnswer(out)) expect('resume' in out).toBe(true);
    }
    expect(outs.map((o) => (isQueuedAnswer(o) && 'resume' in o ? o.resume.action : null))).toEqual([
      'plan',
      'plan-option',
      'review',
      'continue',
    ]);
  });

  it('a normal 200 answer still parses as the action result', async () => {
    const s = routes({
      'POST /api/tickets/t-1/start': ticketDetail(ticketDto({ id: 't-1', key: 'WEB-1' })),
      'POST /api/runs/run-1/review': review(),
      'POST /api/runs/run-1/continue': runDetail(),
    });
    const client = createApiClient(s.fetch);
    for (const out of [
      await startTicket(client, 't-1'),
      await reviewAction(client, 'run-1', {
        agentRunId: 'a-1',
        action: 'rework',
        comment: 'again',
      }),
      await continueRun(client, 'run-1'),
    ]) {
      expect(isQueuedAnswer(out)).toBe(false);
    }
  });
});

describe('the board says "queued", not "started"', () => {
  it('Start answered 202 shows the queued line and refetches the board', async () => {
    const s = routes({
      'POST /api/tickets/t-13/start': () => jsonResponse(202, startQueued('WEB-13')),
    });
    renderWithApi(<BoardPage projectId={PROJECT_ID} />, s);
    await screen.findAllByTestId('ticket-card');
    const card = screen
      .getAllByTestId('ticket-card')
      .find((c) => c.textContent?.includes('WEB-13'));
    if (!card) throw new Error('no card WEB-13');
    const boardGets = () => s.calls.filter((c) => c.method === 'GET' && c.path === BOARD).length;
    const before = boardGets();
    fireEvent.click(within(card).getByRole('button', { name: 'Move WEB-13' }));
    fireEvent.click(
      await screen.findByRole('menuitem', { name: 'Start (the lead agent plans it)' }),
    );
    const feedback = await screen.findByTestId('board-feedback');
    expect(feedback.textContent).toBe(
      'Queued WEB-13: it waits for a slot, then the lead plans it.',
    );
    expect(feedback.textContent).not.toMatch(/Started/);
    await waitFor(() => expect(boardGets()).toBeGreaterThan(before));
  });
});

function Go() {
  const go = useTicketAction(continueRun);
  return (
    <>
      <button type="button" onClick={() => void go.run('run-1')}>
        go
      </button>
      <QueuedNoticeBar />
    </>
  );
}

describe('an owner action that was queued', () => {
  it('shows "Queued, waits for a slot" until dismissed', async () => {
    const s = routes({
      'POST /api/runs/run-1/continue': () => jsonResponse(202, resumeQueued('continue')),
    });
    renderWithApi(<Go />, s);
    fireEvent.click(screen.getByRole('button', { name: 'go' }));
    const notice = await screen.findByRole('status');
    expect(notice.textContent).toContain('Queued, waits for a slot.');
    expect(notice.textContent).toContain('WEB-13');
    fireEvent.click(within(notice).getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('shows no notice when the action ran', async () => {
    const s = routes({ 'POST /api/runs/run-1/continue': runDetail() });
    renderWithApi(<Go />, s);
    fireEvent.click(screen.getByRole('button', { name: 'go' }));
    await waitFor(() =>
      expect(s.calls.some((c) => c.method === 'POST' && c.path.endsWith('/continue'))).toBe(true),
    );
    expect(screen.queryByRole('status')).toBeNull();
  });
});
