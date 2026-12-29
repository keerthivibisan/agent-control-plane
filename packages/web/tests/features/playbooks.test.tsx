import { workflowTemplateV3 } from '@acp/core';
import {
  PlaybookDtoSchema,
  PlaybookListDtoSchema,
  WorkflowGraphDtoSchema,
  type PlaybookListDto,
  type PlaybookSummaryDto,
  type WorkflowGraphDto,
} from '@acp/core/api';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { WF_CSRF, WF_PROJECT_ID, agentFilesFixture, graphDto } from '../../e2e/workflow-fixtures';
import { StartDialog } from '../../src/features/review-loop/StartDialog';
import { WorkflowPage } from '../../src/features/workflow/WorkflowPage';
import { fakeServer, jsonResponse, renderWithApi, type RouteTable } from '../helpers';

/*
 * ADR-0046 step C, the web side: the Workflow page as a list of playbooks with today's editor
 * below for the selected one; create from a template, rename, map ticket types, make default,
 * remove; the computed workflow of a project with no playbook; the Start dialog's playbook pick.
 * A fake server with synthetic data; React Flow needs the same jsdom pieces as the editor tests.
 */

beforeAll(() => {
  if (typeof globalThis.DOMMatrixReadOnly === 'undefined') {
    class Matrix {
      m22: number;
      constructor(transform?: string) {
        const scale = /scale\(([\d.]+)\)/.exec(transform ?? '')?.[1];
        this.m22 = scale === undefined ? 1 : Number(scale);
      }
    }
    Object.assign(globalThis, { DOMMatrixReadOnly: Matrix });
  }
  for (const prop of ['offsetWidth', 'offsetHeight'] as const) {
    Object.defineProperty(HTMLElement.prototype, prop, { configurable: true, get: () => 800 });
  }
  Object.assign(SVGElement.prototype, {
    getBBox: () => ({ x: 0, y: 0, width: 0, height: 0 }),
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

const BASE = `/api/projects/${WF_PROJECT_ID}`;
const LIST = `${BASE}/playbooks`;
const T = '2026-12-28T09:00:00.000Z';

function summary(
  over: Partial<PlaybookSummaryDto> & { id: string; name: string },
): PlaybookSummaryDto {
  return {
    description: '',
    ticketTypes: [],
    isDefault: false,
    selectableByLead: false,
    blockCount: 3,
    requiredCount: 1,
    updatedAt: T,
    ...over,
  };
}

const STANDARD = summary({ id: 'pb-1', name: 'Standard', isDefault: true });
const QUICK = summary({
  id: 'pb-2',
  name: 'Quick fix',
  ticketTypes: ['bug', 'chore'],
  description: 'Small repairs',
  selectableByLead: true,
});

function list(playbooks: PlaybookSummaryDto[], unsaved: PlaybookListDto['unsaved'] = null) {
  return PlaybookListDtoSchema.parse({ playbooks, max: 12, unsaved });
}

const graphOf = (id: string): WorkflowGraphDto =>
  WorkflowGraphDtoSchema.parse({
    ...graphDto(),
    stored: 'v3',
    // Marked custom, so the template picker's choice is a change worth saving.
    graph: {
      ...workflowTemplateV3(id === 'pb-2' ? 'lead-only' : 'reviewer-helper-loop'),
      template: 'custom',
    },
  });

function server(extra: RouteTable = {}, playbooks = [STANDARD, QUICK]) {
  return fakeServer({
    '/api/control/token': { token: WF_CSRF },
    [`${BASE}/agents`]: agentFilesFixture(),
    [LIST]: () => jsonResponse(200, list(playbooks)),
    [`${LIST}/pb-1/graph`]: graphOf('pb-1'),
    [`${LIST}/pb-2/graph`]: graphOf('pb-2'),
    ...extra,
  });
}

function renderPage(s = server()) {
  return { server: s, ...renderWithApi(<WorkflowPage projectId={WF_PROJECT_ID} />, s) };
}

const rows = () => screen.getAllByTestId('playbook-row');
const rowOf = (name: string) => {
  const row = rows().find((r) => r.textContent?.includes(name));
  if (row === undefined) throw new Error(`no row ${name}`);
  return row;
};

describe('the playbook list', () => {
  it('shows each playbook with its types, default mark and counts, and opens the default in the editor', async () => {
    renderPage();
    await screen.findByTestId('playbooks');
    expect(rows()).toHaveLength(2);
    const standard = rowOf('Standard');
    expect(within(standard).getByTestId('playbook-default').textContent).toBe('Default');
    expect(standard.textContent).toContain('No ticket type is set to it');
    expect(standard.textContent).toContain('3 agent blocks · 1 required');
    const quick = rowOf('Quick fix');
    expect(quick.textContent).toContain('Runs for: Bug, Chore');
    expect(quick.textContent).toContain('Small repairs');
    expect(within(quick).queryByTestId('playbook-default')).toBeNull();
    // The editor is on the default playbook, and says so.
    expect(await screen.findByRole('heading', { name: /Editing “Standard”/ })).toBeTruthy();
    expect(standard.dataset['selected']).toBe('true');
    // The default playbook cannot be removed or made default again.
    expect(within(standard).queryByRole('button', { name: /^Remove/ })).toBeNull();
    expect(within(standard).queryByRole('button', { name: /^Make default/ })).toBeNull();
  });

  it('opens another playbook in the editor and loads its own graph', async () => {
    const { server: s } = renderPage();
    await screen.findByRole('heading', { name: /Editing “Standard”/ });
    fireEvent.click(within(rowOf('Quick fix')).getByTestId('playbook-edit'));
    expect(await screen.findByRole('heading', { name: /Editing “Quick fix”/ })).toBeTruthy();
    expect(s.calls.some((c) => c.method === 'GET' && c.path === `${LIST}/pb-2/graph`)).toBe(true);
    expect(rowOf('Quick fix').dataset['selected']).toBe('true');
  });

  it("saves a playbook's graph to its own route", async () => {
    const puts: unknown[] = [];
    const s = server({
      [`PUT ${LIST}/pb-1/graph`]: (body: unknown) => {
        puts.push(body);
        return jsonResponse(200, graphOf('pb-1'));
      },
    });
    renderPage(s);
    await screen.findByRole('heading', { name: /Editing “Standard”/ });
    // Any edit will do: a template swap is the shortest.
    fireEvent.click(await screen.findByTestId('open-templates'));
    fireEvent.click(await screen.findByRole('button', { name: /Use this template/ }));
    await act(async () => {
      fireEvent.click(await screen.findByTestId('save-workflow'));
    });
    await waitFor(() => expect(puts).toHaveLength(1));
    expect((puts[0] as { graph: { version: number } }).graph.version).toBe(3);
    expect(s.calls.some((c) => c.method === 'PUT' && c.path === `${BASE}/workflow-graph`)).toBe(
      false,
    );
  });

  it('creates a playbook from a template and opens it', async () => {
    const posts: unknown[] = [];
    const made = summary({ id: 'pb-3', name: 'Careful' });
    let playbooks = [STANDARD, QUICK];
    const s = server({
      [LIST]: () => jsonResponse(200, list(playbooks)),
      [`POST ${LIST}`]: (body: unknown) => {
        posts.push(body);
        playbooks = [...playbooks, made];
        return jsonResponse(
          201,
          PlaybookDtoSchema.parse({ ...made, graph: graphOf('pb-1').graph }),
        );
      },
      [`${LIST}/pb-3/graph`]: graphOf('pb-1'),
    });
    renderPage(s);
    await screen.findByTestId('playbooks');
    fireEvent.click(screen.getByTestId<HTMLButtonElement>('new-playbook-button'));
    const dialog = await screen.findByTestId('new-playbook');
    const create = within(dialog).getByRole<HTMLButtonElement>('button', {
      name: 'Create playbook',
    });
    expect(create.disabled).toBe(true);
    fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: ' Careful ' } });
    fireEvent.change(within(dialog).getByLabelText('Description (optional)'), {
      target: { value: 'Two reviewers' },
    });
    act(() => {
      fireEvent.click(create);
    });
    await waitFor(() => expect(posts).toHaveLength(1));
    const body = posts[0] as { name: string; description: string; graph: { version: number } };
    expect(body).toMatchObject({ name: 'Careful', description: 'Two reviewers' });
    expect(body.graph.version).toBe(3);
    expect(await screen.findByRole('heading', { name: /Editing “Careful”/ })).toBeTruthy();
    expect(screen.queryByTestId('new-playbook')).toBeNull();
  });

  it('says why a create was refused (a name already used) and keeps the dialog', async () => {
    const s = server({
      [`POST ${LIST}`]: () =>
        jsonResponse(409, {
          error: {
            code: 'playbook_name_taken',
            message: 'Another playbook of this project already has this name',
            requestId: 'r1',
          },
        }),
    });
    renderPage(s);
    await screen.findByTestId('playbooks');
    fireEvent.click(screen.getByTestId<HTMLButtonElement>('new-playbook-button'));
    const dialog = await screen.findByTestId('new-playbook');
    fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: 'Standard' } });
    act(() => {
      fireEvent.click(within(dialog).getByRole('button', { name: 'Create playbook' }));
    });
    expect((await within(dialog).findByTestId('playbook-failure')).textContent).toContain(
      'already has this name',
    );
    expect(screen.getByTestId('new-playbook')).toBeTruthy();
  });

  it('disables a new playbook at the limit', async () => {
    const many = Array.from({ length: 12 }, (_, i) =>
      summary({ id: `pb-${i + 1}`, name: `P${i}`, isDefault: i === 0 }),
    );
    renderPage(server({ [`${LIST}/pb-1/graph`]: graphOf('pb-1') }, many));
    await screen.findByTestId('playbooks');
    const button = screen.getByTestId<HTMLButtonElement>('new-playbook-button');
    expect(button.disabled).toBe(true);
    expect(button.title).toBe('A project can have at most 12 playbooks.');
  });

  it('renames and re-describes, sending only what changed', async () => {
    const patches: unknown[] = [];
    const s = server({
      [`PATCH ${LIST}/pb-2`]: (body: unknown) => {
        patches.push(body);
        return jsonResponse(
          200,
          PlaybookDtoSchema.parse({ ...QUICK, name: 'Hotfix', graph: graphOf('pb-2').graph }),
        );
      },
    });
    renderPage(s);
    await screen.findByTestId('playbooks');
    fireEvent.click(within(rowOf('Quick fix')).getByRole('button', { name: 'Rename Quick fix' }));
    const dialog = await screen.findByTestId('rename-playbook');
    const save = within(dialog).getByRole<HTMLButtonElement>('button', { name: 'Save' });
    expect(save.disabled).toBe(true);
    fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: 'Hotfix' } });
    act(() => {
      fireEvent.click(save);
    });
    await waitFor(() => expect(patches).toEqual([{ name: 'Hotfix' }]));
    await waitFor(() => expect(screen.queryByTestId('rename-playbook')).toBeNull());
  });

  it('marks a playbook for the lead from the same dialog', async () => {
    const patches: unknown[] = [];
    const s = server({
      [`PATCH ${LIST}/pb-1`]: (body: unknown) => {
        patches.push(body);
        return jsonResponse(
          200,
          PlaybookDtoSchema.parse({ ...STANDARD, graph: graphOf('pb-1').graph }),
        );
      },
    });
    renderPage(s);
    await screen.findByTestId('playbooks');
    fireEvent.click(within(rowOf('Standard')).getByRole('button', { name: 'Rename Standard' }));
    const dialog = await screen.findByTestId('rename-playbook');
    fireEvent.click(within(dialog).getByLabelText(/The standing lead may pick this playbook/));
    act(() => {
      fireEvent.click(within(dialog).getByRole<HTMLButtonElement>('button', { name: 'Save' }));
    });
    await waitFor(() => expect(patches).toEqual([{ selectableByLead: true }]));
  });

  it('maps ticket types: a type set to another playbook is shown with its name and cannot be taken', async () => {
    const puts: unknown[] = [];
    const s = server({
      [`PUT ${LIST}/pb-1/types`]: (body: unknown) => {
        puts.push(body);
        return jsonResponse(
          200,
          PlaybookDtoSchema.parse({
            ...STANDARD,
            ticketTypes: ['feature'],
            graph: graphOf('pb-1').graph,
          }),
        );
      },
    });
    renderPage(s);
    await screen.findByTestId('playbooks');
    fireEvent.click(
      within(rowOf('Standard')).getByRole('button', { name: 'Ticket types Standard' }),
    );
    const dialog = await screen.findByTestId('playbook-types');
    const bug = within(dialog).getByTestId<HTMLInputElement>('type-bug');
    expect(bug.disabled).toBe(true);
    expect(dialog.textContent).toContain('Set to “Quick fix”');
    fireEvent.click(within(dialog).getByTestId('type-feature'));
    act(() => {
      fireEvent.click(within(dialog).getByRole<HTMLButtonElement>('button', { name: 'Save' }));
    });
    await waitFor(() => expect(puts).toEqual([{ ticketTypes: ['feature'] }]));
  });

  it('makes a playbook the default', async () => {
    const posts: string[] = [];
    const s = server({
      [`POST ${LIST}/pb-2/default`]: () => {
        posts.push('pb-2');
        return jsonResponse(
          200,
          PlaybookDtoSchema.parse({ ...QUICK, isDefault: true, graph: graphOf('pb-2').graph }),
        );
      },
    });
    renderPage(s);
    await screen.findByTestId('playbooks');
    act(() => {
      fireEvent.click(
        within(rowOf('Quick fix')).getByRole('button', { name: 'Make default Quick fix' }),
      );
    });
    await waitFor(() => expect(posts).toEqual(['pb-2']));
  });

  it('removes a playbook after asking, and the editor falls back to the default', async () => {
    let playbooks = [STANDARD, QUICK];
    const deletes: string[] = [];
    const s = server({
      [LIST]: () => jsonResponse(200, list(playbooks)),
      [`DELETE ${LIST}/pb-2`]: () => {
        deletes.push('pb-2');
        playbooks = [STANDARD];
        return new Response(null, { status: 204 });
      },
    });
    renderPage(s);
    await screen.findByRole('heading', { name: /Editing “Standard”/ });
    fireEvent.click(within(rowOf('Quick fix')).getByTestId('playbook-edit'));
    await screen.findByRole('heading', { name: /Editing “Quick fix”/ });
    fireEvent.click(within(rowOf('Quick fix')).getByRole('button', { name: 'Remove Quick fix' }));
    const dialog = await screen.findByTestId('remove-playbook');
    expect(dialog.textContent).toContain('Runs that used it keep their own copy');
    act(() => {
      fireEvent.click(within(dialog).getByRole('button', { name: 'Remove playbook' }));
    });
    await waitFor(() => expect(deletes).toEqual(['pb-2']));
    expect(await screen.findByRole('heading', { name: /Editing “Standard”/ })).toBeTruthy();
    await waitFor(() => expect(rows()).toHaveLength(1));
  });
});

describe('a project with no playbook saved yet', () => {
  it('shows its computed workflow as the default, and saving it is the first playbook', async () => {
    const puts: unknown[] = [];
    let saved = false;
    const s = fakeServer({
      '/api/control/token': { token: WF_CSRF },
      [`${BASE}/agents`]: agentFilesFixture(),
      [LIST]: () => jsonResponse(200, saved ? list([STANDARD]) : list([], { stored: 'default' })),
      [`${LIST}/pb-1/graph`]: graphOf('pb-1'),
      [`${BASE}/workflow-graph`]: () => jsonResponse(200, graphDto()),
      [`PUT ${BASE}/workflow-graph`]: (body: unknown) => {
        puts.push(body);
        saved = true;
        return jsonResponse(200, graphOf('pb-1'));
      },
    });
    renderPage(s);
    const unsaved = await screen.findByTestId('playbook-unsaved');
    expect(unsaved.textContent).toContain('Default workflow');
    expect(unsaved.textContent).toContain('Not saved as a playbook yet');
    expect(rows).toThrow();
    // The editor is today's: it saves through the workflow-graph route.
    fireEvent.click(await screen.findByTestId('open-templates'));
    fireEvent.click(await screen.findByRole('button', { name: /Use this template/ }));
    await act(async () => {
      fireEvent.click(await screen.findByTestId('save-workflow'));
    });
    await waitFor(() => expect(puts).toHaveLength(1));
    // Afterwards the list has the playbook.
    await waitFor(() => expect(rows()).toHaveLength(1));
    expect(screen.queryByTestId('playbook-unsaved')).toBeNull();
    // The editor of the new playbook replaced the one that saved; "Saved" still shows.
    expect((await screen.findByTestId('saved')).textContent).toContain('Saved');
  });
});

describe('a server from before playbooks', () => {
  it("shows today's single editor", async () => {
    const s = fakeServer({
      '/api/control/token': { token: WF_CSRF },
      [`${BASE}/agents`]: agentFilesFixture(),
      [`${BASE}/workflow-graph`]: graphDto(),
    });
    renderWithApi(<WorkflowPage projectId={WF_PROJECT_ID} />, s);
    expect(await screen.findByTestId('workflow-header')).toBeTruthy();
    expect(screen.queryByTestId('playbooks')).toBeNull();
    expect(screen.getByRole('heading', { level: 1, name: 'Workflow' })).toBeTruthy();
  });
});

describe('the Start dialog', () => {
  function start(playbooks: PlaybookSummaryDto[] | null) {
    const sent: unknown[] = [];
    const s = fakeServer({
      '/api/control/token': { token: WF_CSRF },
      [`${BASE}/workflow-graph`]: graphDto(),
      ...(playbooks === null ? {} : { [LIST]: list(playbooks) }),
    });
    renderWithApi(
      <StartDialog
        projectId={WF_PROJECT_ID}
        ticketKey="WEB-1"
        kind="start"
        pending={false}
        error={null}
        onStart={(r) => sent.push(r)}
        onClose={() => {}}
      />,
      s,
    );
    return sent;
  }

  it('offers a playbook only when the project has more than one', async () => {
    start([STANDARD]);
    await screen.findByTestId('start-dialog-summary');
    expect(screen.queryByTestId('start-playbook')).toBeNull();
  });

  it('sends the picked playbook, and nothing when left on Automatic', async () => {
    const sent = start([STANDARD, QUICK]);
    const select = await screen.findByTestId<HTMLSelectElement>('start-playbook');
    expect(select.value).toBe('');
    expect(
      within(select)
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual(['Automatic', 'Standard · Default', 'Quick fix']);
    fireEvent.click(screen.getByRole('button', { name: /^Start/ }));
    expect(sent.at(-1)).toEqual({});
    fireEvent.change(select, { target: { value: 'pb-2' } });
    fireEvent.click(screen.getByRole('button', { name: /^Start/ }));
    expect(sent.at(-1)).toEqual({ playbookId: 'pb-2' });
  });

  it('shows no playbook choice on a server without playbooks', async () => {
    start(null);
    await screen.findByTestId('start-dialog-summary');
    expect(screen.queryByTestId('start-playbook')).toBeNull();
  });
});
