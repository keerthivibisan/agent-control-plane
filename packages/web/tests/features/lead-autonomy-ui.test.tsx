import type { RunDecision } from '@acp/core';
import { PlaybookListDtoSchema, RunDetailDtoSchema } from '@acp/core/api';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { LeadPage } from '../../src/features/lead/LeadPage';
import { ProjectSettings } from '../../src/features/project-setup/ProjectSettings';
import {
  DecisionList,
  PlanAutonomy,
  PlaybookHold,
  PlaybookLine,
} from '../../src/features/ticket/AutonomyPanel';
import { CSRF, runDetail } from '../fixtures/control';
import { project } from '../fixtures/dto';
import { leadOn } from '../fixtures/project-lead';
import { PROJECT_ID, candidates, harness, setup } from '../fixtures/project-setup';
import { fakeServer, jsonResponse, renderWithApi } from '../helpers';

/*
 * ADR-0046 step D, the owner's side: the project's lead autonomy setting (Settings, Lead page), the
 * run page's playbook line, hold notice, decisions and skipped blocks, and the plan approval's
 * summary. Synthetic fixtures; a fake server over the real query store.
 */

const P = `/api/projects/${PROJECT_ID}`;
const T = '2026-12-27T09:00:00.000Z';
const T_END = '2026-12-27T09:10:00.000Z';

function settingsServer(initial: ReturnType<typeof setup>) {
  return fakeServer({
    '/api/control/token': { token: CSRF },
    [P]: project({ id: PROJECT_ID, name: 'web-app', rootPath: '/work/web-app' }),
    [`${P}/setup`]: () => jsonResponse(200, initial),
    [`${P}/harness`]: harness('none'),
    [`${P}/context-candidates`]: candidates(),
    [`PUT ${P}/setup`]: (body: unknown) => jsonResponse(200, setup(body as object)),
  });
}

const putBody = (s: ReturnType<typeof settingsServer>) =>
  s.calls.find((c) => c.method === 'PUT')?.body as Record<string, unknown> | undefined;

describe('Settings: lead autonomy', () => {
  it('a project with no stored mode reads as strict, and a save leaves the field out', async () => {
    const s = settingsServer(setup());
    renderWithApi(<ProjectSettings id={PROJECT_ID} />, s);
    const card = await screen.findByTestId('settings-autonomy');
    const radios = within(card).getAllByRole<HTMLInputElement>('radio');
    expect(radios.map((r) => r.checked)).toEqual([true, false, false]);
    fireEvent.change(
      within(screen.getByTestId('settings-project')).getByLabelText('Default model'),
      {
        target: { value: 'claude-sonnet-4' },
      },
    );
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(putBody(s)).toBeDefined());
    expect(putBody(s)).not.toHaveProperty('leadAutonomy');
  });

  it('choosing guided sends it, and choosing strict again sends null', async () => {
    const s = settingsServer(setup({ leadAutonomy: 'guided' }));
    renderWithApi(<ProjectSettings id={PROJECT_ID} />, s);
    const card = await screen.findByTestId('settings-autonomy');
    const radios = within(card).getAllByRole<HTMLInputElement>('radio');
    expect(radios.map((r) => r.checked)).toEqual([false, true, false]);
    fireEvent.click(radios[0]!);
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(putBody(s)).toBeDefined());
    expect(putBody(s)).toHaveProperty('leadAutonomy', null);
  });

  it('choosing open from strict sends open', async () => {
    const s = settingsServer(setup());
    renderWithApi(<ProjectSettings id={PROJECT_ID} />, s);
    const card = await screen.findByTestId('settings-autonomy');
    fireEvent.click(within(card).getAllByRole('radio')[2]!);
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(putBody(s)).toBeDefined());
    expect(putBody(s)).toHaveProperty('leadAutonomy', 'open');
  });

  it('the card says what a mode never overrides', async () => {
    renderWithApi(<ProjectSettings id={PROJECT_ID} />, settingsServer(setup()));
    const card = await screen.findByTestId('settings-autonomy');
    expect(card.textContent).toContain('required blocks');
    expect(card.textContent).toContain('Checks');
    expect(card.textContent).toContain('approval mode');
  });
});

describe('Lead page: autonomy card', () => {
  it('shows the mode with a link to Settings when the lead is on', async () => {
    const s = fakeServer({
      '/api/control/token': { token: CSRF },
      [`${P}/lead`]: () => jsonResponse(200, leadOn()),
      [`${P}/setup`]: () => jsonResponse(200, setup({ leadAutonomy: 'open' })),
    });
    renderWithApi(<LeadPage projectId={PROJECT_ID} pollMs={60_000} />, s);
    const card = await screen.findByTestId('lead-autonomy');
    expect(within(card).getByTestId('lead-autonomy-mode').textContent).toBe('Open');
    expect(within(card).getByRole('link', { name: 'Change in Settings' })).toBeTruthy();
  });

  it('reads as strict for a setup with no mode', async () => {
    const s = fakeServer({
      '/api/control/token': { token: CSRF },
      [`${P}/lead`]: () => jsonResponse(200, leadOn()),
      [`${P}/setup`]: () => jsonResponse(200, setup()),
    });
    renderWithApi(<LeadPage projectId={PROJECT_ID} pollMs={60_000} />, s);
    const card = await screen.findByTestId('lead-autonomy');
    expect(within(card).getByTestId('lead-autonomy-mode').textContent).toBe('Follow the playbook');
  });
});

function decision(over: Partial<RunDecision> & { seq: number; kind: RunDecision['kind'] }) {
  return {
    by: 'lead' as const,
    subject: { id: null, label: 'Thing' },
    reason: '',
    at: T,
    ...over,
  };
}

const run = (over: Record<string, unknown> = {}) =>
  RunDetailDtoSchema.parse({ ...runDetail(), ...over });

describe('Run page: the playbook line', () => {
  it('shows the playbook name and who chose it, for a strict run too', () => {
    const s = fakeServer({});
    renderWithApi(
      <PlaybookLine
        run={run({ playbook: { id: 'pb-1', name: 'Quick fix', source: 'mapping' } })}
      />,
      s,
    );
    expect(screen.getByTestId('run-playbook-name').textContent).toBe('Playbook: Quick fix');
    expect(screen.getByTestId('run-playbook-source').textContent).toBe(
      'Its ticket type maps to it',
    );
    expect(screen.queryByTestId('run-autonomy')).toBeNull();
  });

  it('names the lead as the source and shows the mode for a guided run', () => {
    renderWithApi(
      <PlaybookLine
        run={run({
          playbook: { id: 'pb-2', name: 'Careful', source: 'lead' },
          leadAutonomy: 'guided',
        })}
      />,
      fakeServer({}),
    );
    expect(screen.getByTestId('run-playbook-source').textContent).toBe('The project lead chose it');
    expect(screen.getByTestId('run-autonomy').textContent).toBe('Lead autonomy: Guided');
  });

  it('shows nothing for a run from before playbooks', () => {
    const { container } = renderWithApi(<PlaybookLine run={run()} />, fakeServer({}));
    expect(container.querySelector('[data-testid="run-playbook"]')).toBeNull();
  });
});

describe('Run page: the hold', () => {
  const list = PlaybookListDtoSchema.parse({
    playbooks: [
      {
        id: 'pb-1',
        name: 'Standard',
        description: '',
        ticketTypes: [],
        isDefault: true,
        selectableByLead: true,
        blockCount: 4,
        requiredCount: 1,
        updatedAt: T,
      },
      {
        id: 'pb-2',
        name: 'Careful',
        description: '',
        ticketTypes: [],
        isDefault: false,
        selectableByLead: true,
        blockCount: 6,
        requiredCount: 2,
        updatedAt: T,
      },
    ],
    max: 12,
    unsaved: null,
  });
  const held = () =>
    run({
      status: 'PLANNING',
      playbook: { id: 'pb-1', name: 'Standard', source: 'default' },
      leadAutonomy: 'guided',
      projectId: PROJECT_ID,
      hold: { openedAt: T, expiresAt: T_END },
    });

  it('says it waits for the lead, names the fallback, and starts with the owner’s pick', async () => {
    const detail = held();
    const s = fakeServer({
      '/api/control/token': { token: CSRF },
      [`${P}/playbooks`]: () => jsonResponse(200, list),
      [`POST /api/runs/${detail.id}/playbook`]: () => jsonResponse(200, { ...detail, hold: null }),
    });
    renderWithApi(<PlaybookHold run={detail} />, s);
    const box = await screen.findByTestId('playbook-hold');
    expect(box.textContent).toContain('Waiting for the project lead to choose how to process');
    expect(screen.getByTestId('playbook-hold-fallback').textContent).toContain('“Standard”');
    const select = await screen.findByTestId('playbook-hold-select');
    expect((select as HTMLSelectElement).value).toBe('pb-1');
    fireEvent.change(select, { target: { value: 'pb-2' } });
    const button = screen.getByTestId('playbook-hold-start');
    expect(button.textContent).toBe('Start with Careful');
    fireEvent.click(button);
    await waitFor(() => expect(s.calls.some((c) => c.method === 'POST')).toBe(true));
    const post = s.calls.find((c) => c.method === 'POST');
    expect(post?.path).toBe(`/api/runs/${detail.id}/playbook`);
    expect(post?.body).toEqual({ playbookId: 'pb-2' });
  });

  it('after a restart it offers Continue, not a choice, and posts to the run’s continue route', async () => {
    const detail = { ...held(), hold: { openedAt: T, expiresAt: T_END, recovered: true as const } };
    const s = fakeServer({
      '/api/control/token': { token: CSRF },
      [`${P}/playbooks`]: () => jsonResponse(200, list),
      [`POST /api/runs/${detail.id}/continue`]: () => jsonResponse(200, { ...detail, hold: null }),
    });
    const { container } = renderWithApi(<PlaybookHold run={detail} />, s);
    const box = await screen.findByTestId('playbook-hold-recovered');
    expect(box.textContent).toContain('The app restarted while the run waited');
    expect(box.textContent).toContain('“Standard”');
    expect(container.querySelector('[data-testid="playbook-hold-select"]')).toBeNull();
    fireEvent.click(screen.getByTestId('playbook-hold-continue'));
    await waitFor(() => expect(s.calls.some((c) => c.method === 'POST')).toBe(true));
    expect(s.calls.find((c) => c.method === 'POST')?.path).toBe(`/api/runs/${detail.id}/continue`);
  });

  it('shows nothing once the hold is closed, and nothing for a run with no hold', () => {
    const s = fakeServer({});
    const closed = renderWithApi(<PlaybookHold run={run({ hold: null })} />, s);
    expect(closed.container.querySelector('[data-testid="playbook-hold"]')).toBeNull();
    const none = renderWithApi(<PlaybookHold run={run()} />, s);
    expect(none.container.querySelector('[data-testid="playbook-hold"]')).toBeNull();
  });

  it('a refused start shows the server’s reason', async () => {
    const detail = held();
    const s = fakeServer({
      '/api/control/token': { token: CSRF },
      [`${P}/playbooks`]: () => jsonResponse(200, list),
      [`POST /api/runs/${detail.id}/playbook`]: () =>
        jsonResponse(409, {
          error: { code: 'hold_closed', message: 'The wait is over.', requestId: 'r' },
        }),
    });
    renderWithApi(<PlaybookHold run={detail} />, s);
    fireEvent.click(await screen.findByTestId('playbook-hold-start'));
    expect(
      (await screen.findAllByText(/could not be started with that playbook/)).length,
    ).toBeGreaterThan(0);
  });
});

describe('Run page: decisions and skipped blocks', () => {
  const decisions = [
    decision({
      seq: 1,
      kind: 'playbook',
      subject: { id: 'pb-2', label: 'Careful' },
      reason: 'The ticket changes the schema.',
    }),
    decision({
      seq: 2,
      kind: 'skip',
      subject: { id: 'tests', label: 'Extra tests' },
      reason: 'Docs only.',
    }),
    decision({ seq: 3, kind: 'repeat', subject: { id: 'loop', label: 'Review loop' } }),
    decision({
      seq: 4,
      kind: 'skip',
      by: 'owner',
      subject: { id: 'docs', label: 'Docs pass' },
    }),
  ];

  it('lists the decisions in order with who made them and why', () => {
    renderWithApi(<DecisionList run={run({ decisions })} />, fakeServer({}));
    const rows = screen.getAllByTestId('run-decision');
    expect(rows.map((r) => r.getAttribute('data-kind'))).toEqual([
      'playbook',
      'skip',
      'repeat',
      'skip',
    ]);
    expect(rows[0]!.textContent).toBe(
      'The project lead chose Careful · Reason: The ticket changes the schema.',
    );
    expect(rows[2]!.textContent).toBe('The project lead repeated Review loop');
    expect(rows[3]!.textContent).toContain('You skipped Docs pass');
  });

  it('shows the skipped blocks as their own list, in order', () => {
    renderWithApi(<DecisionList run={run({ decisions })} />, fakeServer({}));
    const skipped = screen.getByTestId('run-skipped');
    expect(skipped.textContent).toBe('Skipped:Extra testsDocs pass');
  });

  it('shows nothing for a run with no decisions', () => {
    const { container } = renderWithApi(<DecisionList run={run()} />, fakeServer({}));
    expect(container.querySelector('[data-testid="run-decisions"]')).toBeNull();
  });

  it('renders the lead’s reason as plain text, never as markup', () => {
    const reason = '<img src=x onerror=alert(1)> skip the reviewer';
    const { container } = renderWithApi(
      <DecisionList run={run({ decisions: [decision({ seq: 1, kind: 'skip', reason })] })} />,
      fakeServer({}),
    );
    expect(container.querySelector('img')).toBeNull();
    expect(screen.getByTestId('run-decision').textContent).toContain(reason);
  });
});

describe('Plan approval: the autonomy summary', () => {
  it('shows the playbook, source, mode, the lead’s reason and the skipped blocks', () => {
    renderWithApi(
      <PlanAutonomy
        run={run({
          playbook: { id: 'pb-2', name: 'Careful', source: 'lead' },
          leadAutonomy: 'open',
          decisions: [
            decision({
              seq: 1,
              kind: 'playbook',
              subject: { id: 'pb-2', label: 'Careful' },
              reason: 'Schema change.',
            }),
            decision({ seq: 2, kind: 'skip', subject: { id: 'x', label: 'Extra tests' } }),
          ],
        })}
      />,
      fakeServer({}),
    );
    const box = screen.getByTestId('plan-autonomy');
    expect(box.textContent).toContain('Playbook: Careful');
    expect(box.textContent).toContain('The project lead chose it');
    expect(box.textContent).toContain('Open');
    expect(screen.getByTestId('plan-autonomy-why').textContent).toBe('Reason: Schema change.');
    expect(screen.getByTestId('plan-autonomy-skipped').textContent).toBe(
      'Skipped blocks: Extra tests',
    );
  });

  it('says no block was skipped, and hides itself for a strict run with no decisions', () => {
    const guided = renderWithApi(
      <PlanAutonomy
        run={run({
          playbook: { id: 'p', name: 'Standard', source: 'default' },
          leadAutonomy: 'guided',
        })}
      />,
      fakeServer({}),
    );
    expect(screen.getByTestId('plan-autonomy-skipped').textContent).toBe('No blocks skipped.');
    guided.unmount();
    const strict = renderWithApi(
      <PlanAutonomy run={run({ playbook: { id: 'p', name: 'Standard', source: 'default' } })} />,
      fakeServer({}),
    );
    expect(strict.container.querySelector('[data-testid="plan-autonomy"]')).toBeNull();
  });
});
