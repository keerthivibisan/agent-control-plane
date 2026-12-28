import { PlaybookDtoSchema, PlaybookListDtoSchema, type PlaybookSummaryDto } from '@acp/core/api';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProjectSettings } from '../../src/features/project-setup/ProjectSettings';
import { NewProjectWizard, SetupWizard } from '../../src/features/project-setup/NewProjectWizard';
import {
  LeadModesProvider,
  type LeadModesClient,
  type LeadModesSettings,
} from '../../src/features/project-setup/wizard/lead-modes';
import type { FetchLike } from '../../src/lib/api';
import { CSRF } from '../fixtures/control';
import { project } from '../fixtures/dto';
import { lead } from '../fixtures/project-lead';
import { PROJECT_ID, candidates, harness, setup } from '../fixtures/project-setup';
import { noVm } from '../fixtures/project-vm';
import { fakeServer, jsonResponse, renderWithApi, type RouteTable } from '../helpers';

/*
 * The setup wizard (ADR-0046 §13): each step, the skip paths and the errors that keep what was
 * typed. A fake server with synthetic data; the lead modes (step D) are a fake client.
 */

const P = `/api/projects/${PROJECT_ID}`;
const T = '2026-12-28T09:00:00.000Z';

function summary(over: Partial<PlaybookSummaryDto> & { id: string; name: string }) {
  return {
    description: '',
    ticketTypes: [],
    isDefault: false,
    selectableByLead: false,
    blockCount: 3,
    requiredCount: 1,
    updatedAt: T,
    ...over,
  } satisfies PlaybookSummaryDto;
}

interface Options {
  routes?: RouteTable;
  playbooks?: PlaybookSummaryDto[];
  /** The list route keeps answering with `playbooks`, as a list that was cached before the make. */
  staleList?: boolean;
}

/** One project's routes. Each POST …/playbooks is recorded and added to the list, like the server. */
function server({ routes = {}, playbooks = [], staleList = false }: Options = {}) {
  let current = setup();
  let listed = [...playbooks];
  let refuse: ((body: { name: string }) => Response | null) | null = null;
  const base = fakeServer({
    '/api/control/token': { token: CSRF },
    [P]: project({ id: PROJECT_ID, name: 'web-app', rootPath: '/work/web-app' }),
    [`${P}/setup`]: () => jsonResponse(200, current),
    [`${P}/harness`]: harness('ready'),
    [`${P}/context-candidates`]: candidates(),
    [`${P}/vm`]: noVm(),
    [`${P}/lead`]: lead(),
    [`${P}/playbooks`]: () =>
      jsonResponse(
        200,
        PlaybookListDtoSchema.parse({
          playbooks: staleList ? playbooks : listed,
          max: 12,
          unsaved: (staleList ? playbooks : listed).length === 0 ? { stored: 'default' } : null,
        }),
      ),
    'POST /api/projects': (body: unknown) =>
      jsonResponse(201, project({ id: PROJECT_ID, ...(body as object) })),
    [`PUT ${P}/setup`]: (body: unknown) => {
      current = setup({ ...(body as object), updatedAt: T });
      return jsonResponse(200, current);
    },
    [`POST ${P}/playbooks`]: (body: unknown) => {
      const input = body as {
        name: string;
        description?: string;
        graph: unknown;
        ticketTypes?: string[];
      };
      const refused = refuse?.(input);
      if (refused) return refused;
      const made = summary({
        id: `pb-${listed.length + 1}`,
        name: input.name,
        ticketTypes: (input.ticketTypes ?? []) as PlaybookSummaryDto['ticketTypes'],
        isDefault: listed.length === 0,
      });
      listed = [...listed, made];
      return jsonResponse(201, PlaybookDtoSchema.parse({ ...made, graph: input.graph }));
    },
    [`PUT ${P}/lead/settings`]: jsonResponse(200, lead({ enabled: true })),
    ...routes,
  });
  const csrf: (string | null)[] = [];
  const fetch: FetchLike = (input, init) => {
    if (init?.method === 'POST' || init?.method === 'PUT' || init?.method === 'DELETE') {
      csrf.push(((init.headers ?? {}) as Record<string, string>)['X-ACP-CSRF'] ?? null);
    }
    return base.fetch(input, init);
  };
  return {
    fetch,
    calls: base.calls,
    csrf,
    refusePlaybook: (fn: typeof refuse) => {
      refuse = fn;
    },
    mutations: () => base.calls.filter((c) => c.method !== 'GET'),
  };
}

const next = () => fireEvent.click(screen.getByRole('button', { name: 'Next' }));
const skip = () => fireEvent.click(screen.getByRole('button', { name: 'Skip this step' }));
const step = (key: string) => screen.findByTestId(`wizard-step-${key}`);

/** Adds the folder and waits for the "where it runs" step. */
async function addFolder() {
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'web-app' } });
  fireEvent.change(screen.getByLabelText('Folder path'), { target: { value: '/work/web-app' } });
  fireEvent.click(screen.getByRole('button', { name: 'Add project' }));
  await step('runs');
}

/** Folder, then Next through "where it runs", the checks, the team, approvals and files. */
async function toPlaybooks(afterTeam?: () => void) {
  await addFolder();
  next();
  await step('harness');
  next();
  const team = await step('agents');
  await within(team).findByLabelText('Ticket prefix');
  afterTeam?.();
  next();
  await step('allowlist');
  next();
  await step('context');
  next();
  await step('playbooks');
}

function fakeModes(initial?: LeadModesSettings) {
  const saved: { projectId: string; settings: LeadModesSettings }[] = [];
  const client: LeadModesClient = {
    available: true,
    load: () => Promise.resolve(initial ?? { autonomy: 'strict', required: [] }),
    save: (projectId, settings) => {
      saved.push({ projectId, settings });
      return Promise.resolve();
    },
  };
  return { client, saved };
}

afterEach(() => {
  window.location.hash = '';
  vi.restoreAllMocks();
});

describe('setup wizard: the whole way', () => {
  it('makes a playbook for each ticket type, with the team, the change reviewer required', async () => {
    const s = server();
    const modes = fakeModes();
    renderWithApi(
      <LeadModesProvider client={modes.client}>
        <NewProjectWizard />
      </LeadModesProvider>,
      s,
    );
    await toPlaybooks(() => {
      // The team: the helper runs on Codex with a model and effort of its own.
      const helper = screen.getByTestId('team-role-helper');
      fireEvent.change(within(helper).getByLabelText('Helper provider'), {
        target: { value: 'codex' },
      });
      fireEvent.change(within(helper).getByLabelText('Helper model'), {
        target: { value: 'gpt-6.1-sol' },
      });
      fireEvent.change(within(helper).getByLabelText('Helper effort'), {
        target: { value: 'high' },
      });
    });

    // Features follow BDD, bugs the bug flow, chores the simple one; the owner can change each.
    expect(screen.getByLabelText<HTMLSelectElement>('Workflow for Features').value).toBe('bdd');
    expect(screen.getByLabelText<HTMLSelectElement>('Workflow for Bugs').value).toBe('bug-fix');
    expect(screen.getByLabelText<HTMLSelectElement>('Workflow for Chores').value).toBe('lead-only');
    expect(screen.getByText('Next makes 3 workflows.')).toBeTruthy();
    next();
    await step('lead');

    const posts = s.calls.filter((c) => c.method === 'POST' && c.path === `${P}/playbooks`);
    expect(posts.map((c) => (c.body as { name: string }).name)).toEqual([
      'Feature flow',
      'Bug flow',
      'Chore flow',
    ]);
    type Body = {
      ticketTypes: string[];
      graph: {
        template: string;
        nodes: {
          id: string;
          provider?: string;
          model?: string | null;
          effort?: string;
          requirement?: string;
        }[];
      };
    };
    const bodies = posts.map((c) => c.body as Body);
    expect(bodies.map((b) => [b.ticketTypes, b.graph.template])).toEqual([
      [['feature'], 'bdd'],
      [['bug'], 'bug-fix'],
      [['chore'], 'lead-only'],
    ]);
    const bug = bodies[1];
    expect(bug?.graph.nodes.find((n) => n.id === 'helpers')).toMatchObject({
      provider: 'codex',
      model: 'gpt-6.1-sol',
      effort: 'high',
    });
    expect(bug?.graph.nodes.find((n) => n.id === 'review')).toMatchObject({
      requirement: 'required',
    });
    const feature = bodies[0];
    expect(feature?.graph.nodes.find((n) => n.id === 'developer')).toMatchObject({
      provider: 'codex',
    });

    // The lead: on (the project has a VM), guided, the change reviewer required.
    const leadStep = await step('lead');
    const modesBox = await within(leadStep).findByTestId('wizard-lead-modes');
    expect(within(modesBox).getByLabelText<HTMLInputElement>(/^Guided/).checked).toBe(true);
    expect(within(modesBox).getByLabelText<HTMLInputElement>('Change reviewer').checked).toBe(true);
    fireEvent.click(within(leadStep).getByLabelText('Switch the lead on'));
    fireEvent.click(screen.getByRole('button', { name: 'Finish and open the board' }));
    await waitFor(() => expect(window.location.hash).toBe(`#/p/${PROJECT_ID}/board`));
    expect(
      s.calls.find((c) => c.method === 'PUT' && c.path === `${P}/lead/settings`)?.body,
    ).toEqual({ enabled: true });
    expect(modes.saved).toEqual([
      { projectId: PROJECT_ID, settings: { autonomy: 'guided', required: ['change-reviewer'] } },
    ]);
    // Every mutation carried the CSRF token.
    expect(s.csrf.every((t) => t === CSRF)).toBe(true);
  });

  it('says "coming with the lead modes" while the server has none, and sends nothing for them', async () => {
    const s = server();
    renderWithApi(<NewProjectWizard />, s);
    await toPlaybooks();
    skip();
    const leadStep = await step('lead');
    expect(within(leadStep).getByText('Coming with the lead modes')).toBeTruthy();
    expect(within(leadStep).queryByTestId('wizard-lead-modes')).toBeNull();
    expect(within(leadStep).queryByLabelText(/^Guided/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Finish and open the board' }));
    await waitFor(() => expect(window.location.hash).toBe(`#/p/${PROJECT_ID}/board`));
    expect(s.calls.some((c) => c.path.includes('/lead/settings'))).toBe(false);
  });
});

describe('setup wizard: skipping', () => {
  it('keeps today’s defaults when every step is skipped: only the project is made', async () => {
    const s = server();
    renderWithApi(<NewProjectWizard />, s);
    await addFolder();
    for (const key of ['harness', 'agents', 'allowlist', 'context', 'playbooks', 'lead']) {
      skip();
      await step(key);
    }
    skip();
    await waitFor(() => expect(window.location.hash).toBe(`#/p/${PROJECT_ID}/board`));
    expect(s.mutations().map((c) => `${c.method} ${c.path}`)).toEqual(['POST /api/projects']);
  });

  it('can go back and skip a step that was filled in: nothing is sent for a skipped step', async () => {
    const s = server();
    renderWithApi(<NewProjectWizard />, s);
    await addFolder();
    skip();
    const team = await step('harness').then(() => {
      skip();
      return step('agents');
    });
    fireEvent.change(await within(team).findByLabelText('Ticket prefix'), {
      target: { value: 'ZZZ' },
    });
    skip();
    await step('allowlist');
    expect(s.calls.some((c) => c.method === 'PUT')).toBe(false);
  });
});

type MadeBody = {
  name: string;
  ticketTypes: string[];
  graph: { nodes: { id: string; type: string; provider?: string; auto?: boolean }[] };
};
const madePlaybooks = (s: ReturnType<typeof server>) =>
  s.calls
    .filter((c) => c.method === 'POST' && c.path === `${P}/playbooks`)
    .map((c) => c.body as MadeBody);

describe('setup wizard: a skipped step does not reach the workflows it makes', () => {
  it('Full auto picked, then Skip: the made workflows still ask the owner to approve plans', async () => {
    const s = server();
    renderWithApi(<NewProjectWizard />, s);
    await addFolder();
    for (const key of ['harness', 'agents', 'allowlist']) {
      skip();
      await step(key);
    }
    fireEvent.click(within(screen.getByTestId('wizard-approvals')).getByLabelText(/^Full auto/));
    skip();
    await step('context');
    skip();
    await step('playbooks');
    next();
    await step('lead');
    const bodies = madePlaybooks(s);
    expect(bodies).toHaveLength(3);
    for (const body of bodies) {
      const gate = body.graph.nodes.find((n) => n.type === 'plan-approval');
      expect(gate?.auto).toBe(false);
    }
    // The project itself was never changed.
    expect(s.calls.some((c) => c.method === 'PUT')).toBe(false);
  });

  it('Full auto picked and saved with Next: the made workflows follow it', async () => {
    const s = server();
    renderWithApi(<NewProjectWizard />, s);
    await addFolder();
    for (const key of ['harness', 'agents', 'allowlist']) {
      skip();
      await step(key);
    }
    fireEvent.click(within(screen.getByTestId('wizard-approvals')).getByLabelText(/^Full auto/));
    next();
    await step('context');
    skip();
    await step('playbooks');
    next();
    await step('lead');
    for (const body of madePlaybooks(s)) {
      expect(body.graph.nodes.find((n) => n.type === 'plan-approval')?.auto).toBe(true);
    }
  });

  it('a team edited and then skipped is not written into the made workflows', async () => {
    const s = server();
    renderWithApi(<NewProjectWizard />, s);
    await addFolder();
    for (const key of ['harness', 'agents']) {
      skip();
      await step(key);
    }
    const helper = await screen.findByTestId('team-role-helper');
    fireEvent.change(within(helper).getByLabelText('Helper provider'), {
      target: { value: 'codex' },
    });
    skip();
    await step('allowlist');
    skip();
    await step('context');
    skip();
    await step('playbooks');
    next();
    await step('lead');
    const bodies = madePlaybooks(s);
    expect(bodies).toHaveLength(3);
    expect(bodies.flatMap((b) => b.graph.nodes).some((n) => n.provider === 'codex')).toBe(false);
  });
});

describe('setup wizard: a new project gets the guided lead modes when it is made', () => {
  const guided = { autonomy: 'guided', required: ['change-reviewer'] };

  it('saves them right after the project is made, and skipping every step keeps them', async () => {
    const s = server();
    const modes = fakeModes();
    renderWithApi(
      <LeadModesProvider client={modes.client}>
        <NewProjectWizard />
      </LeadModesProvider>,
      s,
    );
    await addFolder();
    await waitFor(() => expect(modes.saved).toHaveLength(1));
    for (const key of ['harness', 'agents', 'allowlist', 'context', 'playbooks', 'lead']) {
      skip();
      await step(key);
    }
    skip();
    await waitFor(() => expect(window.location.hash).toBe(`#/p/${PROJECT_ID}/board`));
    expect(modes.saved).toEqual([{ projectId: PROJECT_ID, settings: guided }]);
  });

  it('the Lead step’s edits overwrite them', async () => {
    const s = server();
    const modes = fakeModes();
    renderWithApi(
      <LeadModesProvider client={modes.client}>
        <NewProjectWizard />
      </LeadModesProvider>,
      s,
    );
    await addFolder();
    for (const key of ['harness', 'agents', 'allowlist', 'context', 'playbooks', 'lead']) {
      skip();
      await step(key);
    }
    const leadStep = await step('lead');
    fireEvent.click(await within(leadStep).findByLabelText(/^Open/));
    fireEvent.click(screen.getByRole('button', { name: 'Finish and open the board' }));
    await waitFor(() => expect(window.location.hash).toBe(`#/p/${PROJECT_ID}/board`));
    expect(modes.saved.map((m) => m.settings.autonomy)).toEqual(['guided', 'open']);
  });

  it('saves them on the Lead step when the save at creation was refused', async () => {
    const s = server();
    const modes = fakeModes();
    const refused = vi.spyOn(modes.client, 'save').mockRejectedValueOnce(new Error('refused'));
    renderWithApi(
      <LeadModesProvider client={modes.client}>
        <NewProjectWizard />
      </LeadModesProvider>,
      s,
    );
    await addFolder();
    await waitFor(() => expect(refused).toHaveBeenCalledTimes(1));
    for (const key of ['harness', 'agents', 'allowlist', 'context', 'playbooks', 'lead']) {
      skip();
      await step(key);
    }
    await step('lead');
    fireEvent.click(screen.getByRole('button', { name: 'Finish and open the board' }));
    await waitFor(() => expect(window.location.hash).toBe(`#/p/${PROJECT_ID}/board`));
    expect(refused).toHaveBeenCalledTimes(2);
  });

  it('shows a refused save at creation on the Lead step, and Skip there tries again', async () => {
    const s = server();
    const modes = fakeModes();
    const save = vi.spyOn(modes.client, 'save').mockRejectedValue(new Error('refused'));
    renderWithApi(
      <LeadModesProvider client={modes.client}>
        <NewProjectWizard />
      </LeadModesProvider>,
      s,
    );
    await addFolder();
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    for (const key of ['harness', 'agents', 'allowlist', 'context', 'playbooks', 'lead']) {
      skip();
      await step(key);
    }
    const leadStep = await step('lead');
    expect((await within(leadStep).findByTestId('wizard-lead-error')).textContent).toContain(
      'The lead settings could not be saved.',
    );
    // Skip tries again; still refused, so the owner stays and sees why.
    skip();
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    expect(window.location.hash).not.toBe(`#/p/${PROJECT_ID}/board`);
    expect(within(await step('lead')).queryByTestId('wizard-lead-error')).not.toBeNull();
    // The second Skip leaves, knowing.
    skip();
    await waitFor(() => expect(window.location.hash).toBe(`#/p/${PROJECT_ID}/board`));
    expect(save).toHaveBeenCalledTimes(2);
  });

  it('Skip on the Lead step saves them when the save at creation was refused once', async () => {
    const s = server();
    const modes = fakeModes();
    const save = vi.spyOn(modes.client, 'save').mockRejectedValueOnce(new Error('refused'));
    renderWithApi(
      <LeadModesProvider client={modes.client}>
        <NewProjectWizard />
      </LeadModesProvider>,
      s,
    );
    await addFolder();
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    for (const key of ['harness', 'agents', 'allowlist', 'context', 'playbooks', 'lead']) {
      skip();
      await step(key);
    }
    await step('lead');
    skip();
    await waitFor(() => expect(window.location.hash).toBe(`#/p/${PROJECT_ID}/board`));
    expect(save).toHaveBeenCalledTimes(2);
  });

  it('a reopened wizard saves nothing for the lead modes unless they are edited', async () => {
    const s = server();
    const modes = fakeModes({ autonomy: 'strict', required: [] });
    renderWithApi(
      <LeadModesProvider client={modes.client}>
        <SetupWizard projectId={PROJECT_ID} />
      </LeadModesProvider>,
      s,
    );
    await step('runs');
    for (const key of ['harness', 'agents', 'allowlist', 'context', 'playbooks', 'lead']) {
      skip();
      await step(key);
    }
    await step('lead');
    fireEvent.click(screen.getByRole('button', { name: 'Finish' }));
    await waitFor(() => expect(window.location.hash).toBe(`#/p/${PROJECT_ID}/settings`));
    expect(modes.saved).toEqual([]);
  });
});

describe('setup wizard: errors keep what was typed', () => {
  it('keeps the choices when a workflow is refused, and does not make the made ones twice', async () => {
    // A list that does not show the made flow yet (a stale cache): the step remembers it itself.
    const s = server({ staleList: true });
    s.refusePlaybook((body) =>
      body.name === 'Bug flow'
        ? jsonResponse(409, {
            error: { code: 'playbook_name_taken', message: 'That name is taken.', requestId: 'r' },
          })
        : null,
    );
    renderWithApi(<NewProjectWizard />, s);
    await toPlaybooks();
    fireEvent.change(screen.getByLabelText('Workflow for Chores'), {
      target: { value: 'default' },
    });
    next();
    const failed = await screen.findByTestId('wizard-playbooks-error');
    expect(within(failed).getByText(/A workflow could not be made/)).toBeTruthy();
    expect(within(failed).getAllByText(/That name is taken/).length).toBeGreaterThan(0);
    // Still here, with what was chosen; the feature flow was made.
    expect(screen.getByLabelText<HTMLSelectElement>('Workflow for Chores').value).toBe('default');
    expect(screen.getByLabelText<HTMLSelectElement>('Workflow for Bugs').value).toBe('bug-fix');
    expect(screen.getByTestId('wizard-playbooks-made').textContent).toContain('Feature flow');

    // Fixed: the next press makes the bug flow only.
    s.refusePlaybook(null);
    next();
    await step('lead');
    const names = s.calls
      .filter((c) => c.method === 'POST' && c.path === `${P}/playbooks`)
      .map((c) => (c.body as { name: string }).name);
    expect(names).toEqual(['Feature flow', 'Bug flow', 'Bug flow']);
  });

  it('shows why the lead cannot be switched on, and the server’s refusal, keeping the choice', async () => {
    const s = server({ routes: { [`${P}/lead`]: lead({ hasVm: false }) } });
    renderWithApi(<NewProjectWizard />, s);
    await toPlaybooks();
    skip();
    const leadStep = await step('lead');
    expect(await within(leadStep).findByTestId('wizard-lead-blocked')).toBeTruthy();
    expect(
      within(leadStep).getByText(
        'The lead needs a project VM. Make one in the “Where it runs” step.',
      ),
    ).toBeTruthy();
    expect(within(leadStep).getByLabelText<HTMLInputElement>('Switch the lead on').disabled).toBe(
      true,
    );
  });

  it('keeps the switch when the server refuses it', async () => {
    const s = server({
      routes: {
        [`PUT ${P}/lead/settings`]: jsonResponse(409, {
          error: { code: 'lead_needs_vm', message: 'no vm', requestId: 'r' },
        }),
      },
    });
    renderWithApi(<NewProjectWizard />, s);
    await toPlaybooks();
    skip();
    const leadStep = await step('lead');
    const box = await within(leadStep).findByLabelText<HTMLInputElement>('Switch the lead on');
    await waitFor(() => expect(box.disabled).toBe(false));
    fireEvent.click(box);
    fireEvent.click(screen.getByRole('button', { name: 'Finish and open the board' }));
    expect(await screen.findByTestId('wizard-lead-error')).toBeTruthy();
    expect(window.location.hash).not.toBe(`#/p/${PROJECT_ID}/board`);
    expect(within(leadStep).getByLabelText<HTMLInputElement>('Switch the lead on').checked).toBe(
      true,
    );
  });

  it('keeps the typed team fields when a saving step is refused', async () => {
    const s = server({
      routes: {
        [`PUT ${P}/setup`]: jsonResponse(500, {
          error: { code: 'internal', message: 'disk full', requestId: 'r' },
        }),
      },
    });
    renderWithApi(<NewProjectWizard />, s);
    await addFolder();
    next();
    await step('harness');
    next();
    const team = await step('agents');
    fireEvent.change(await within(team).findByLabelText('Ticket prefix'), {
      target: { value: 'ZZZ' },
    });
    fireEvent.change(within(team).getByLabelText('Helper model'), { target: { value: 'sonnet' } });
    next();
    expect(
      await screen.findByText(/Your choices couldn’t be saved|couldn't be saved/),
    ).toBeTruthy();
    expect(within(team).getByLabelText<HTMLInputElement>('Ticket prefix').value).toBe('ZZZ');
    expect(within(team).getByLabelText<HTMLInputElement>('Helper model').value).toBe('sonnet');
    expect(screen.queryByTestId('wizard-step-allowlist')).toBeNull();
  });
});

describe('setup wizard: reopened from Settings', () => {
  it('starts at "where it runs", leaves a type that has a playbook alone, and finishes in Settings', async () => {
    const s = server({
      playbooks: [
        summary({ id: 'pb-1', name: 'Standard', isDefault: true }),
        summary({ id: 'pb-2', name: 'Quick fix', ticketTypes: ['bug'] }),
      ],
    });
    renderWithApi(<SetupWizard projectId={PROJECT_ID} />, s);
    const nav = await screen.findByRole('navigation', { name: 'Setup steps' });
    expect(within(nav).getAllByRole('listitem')).toHaveLength(7);
    expect(within(nav).queryByText('Folder')).toBeNull();
    expect(await screen.findByRole('heading', { level: 1, name: /Set up this project: web-app/ }));
    await step('runs');
    expect(s.calls.some((c) => c.method === 'POST')).toBe(false);
    for (const key of ['harness', 'agents', 'allowlist', 'context']) {
      skip();
      await step(key);
    }
    skip();
    await step('playbooks');
    await waitFor(() =>
      expect(screen.getByLabelText<HTMLSelectElement>('Workflow for Bugs').disabled).toBe(true),
    );
    expect(screen.getByText('Already follows “Quick fix”.')).toBeTruthy();
    expect(screen.getByText('Next makes 2 workflows.')).toBeTruthy();
    next();
    await step('lead');
    const names = s.calls
      .filter((c) => c.method === 'POST' && c.path === `${P}/playbooks`)
      .map((c) => (c.body as { name: string }).name);
    expect(names).toEqual(['Feature flow', 'Chore flow']);
    fireEvent.click(screen.getByRole('button', { name: 'Finish' }));
    await waitFor(() => expect(window.location.hash).toBe(`#/p/${PROJECT_ID}/settings`));
  });

  it('picks a free name when a planned one is taken by a playbook that serves no type', async () => {
    const s = server({
      playbooks: [
        summary({ id: 'pb-1', name: 'Standard', isDefault: true }),
        summary({ id: 'pb-2', name: 'Bug flow' }),
      ],
    });
    renderWithApi(<SetupWizard projectId={PROJECT_ID} />, s);
    await step('runs');
    for (const key of ['harness', 'agents', 'allowlist', 'context']) {
      skip();
      await step(key);
    }
    skip();
    await step('playbooks');
    next();
    await step('lead');
    expect(madePlaybooks(s).map((b) => [b.name, b.ticketTypes])).toEqual([
      ['Feature flow', ['feature']],
      ['Bug flow 2', ['bug']],
      ['Chore flow', ['chore']],
    ]);
  });

  it('loads the lead modes the project has', async () => {
    const s = server();
    const modes = fakeModes({ autonomy: 'open', required: ['tester'] });
    renderWithApi(
      <LeadModesProvider client={modes.client}>
        <SetupWizard projectId={PROJECT_ID} />
      </LeadModesProvider>,
      s,
    );
    await step('runs');
    for (const key of ['harness', 'agents', 'allowlist', 'context', 'playbooks']) {
      skip();
      await step(key === 'playbooks' ? 'playbooks' : key);
    }
    skip();
    const leadStep = await step('lead');
    await waitFor(() =>
      expect(within(leadStep).getByLabelText<HTMLInputElement>(/^Open/).checked).toBe(true),
    );
    expect(within(leadStep).getByLabelText<HTMLInputElement>('Tester').checked).toBe(true);
    expect(within(leadStep).getByLabelText<HTMLInputElement>('Change reviewer').checked).toBe(
      false,
    );
  });

  it('is offered in Settings, and ?wizard=1 shows it in place of the settings', async () => {
    const s = server();
    const { unmount } = renderWithApi(<ProjectSettings id={PROJECT_ID} />, s);
    const card = await screen.findByTestId('settings-setup-guide');
    expect(
      within(card).getByRole('link', { name: 'Open the setup guide' }).getAttribute('href'),
    ).toBe(`#/p/${PROJECT_ID}/settings?wizard=1`);
    unmount();
    renderWithApi(<ProjectSettings id={PROJECT_ID} wizard />, s);
    expect(await step('runs')).toBeTruthy();
    expect(screen.queryByTestId('settings-project')).toBeNull();
  });
});
