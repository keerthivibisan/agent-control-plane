import type { ProjectPolicyDto, ProjectVmDto } from '@acp/core/api';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { AgentTree } from '../../src/features/control/AgentTree';
import { projectVmActionsFor } from '../../src/features/project-setup/vm-actions';
import { ProjectVmCard } from '../../src/features/project-setup/ProjectVmCard';
import { ProjectSettings } from '../../src/features/project-setup/ProjectSettings';
import type { FetchLike } from '../../src/lib/api';
import { ApiProvider } from '../../src/lib/query';
import { CSRF, LEAD_ID, RUN_ID, agent, lead } from '../fixtures/control';
import { project } from '../fixtures/dto';
import { PROJECT_ID, candidates, harness, setup } from '../fixtures/project-setup';
import { HASH_A, HASH_B, HASH_C, noVm, policy, sbxMissing, vm } from '../fixtures/project-vm';
import { fakeServer, jsonResponse, renderWithApi, type RouteTable } from '../helpers';

/*
 * ADR-0043 (proposed): "Where this project runs" on the project's Settings page: the VM's states,
 * Create, Start, Stop and Remove with the server's 409 refusals in plain words, and the network
 * allowlist editor (GET and PUT …/policy; a 404 hides it).
 */

const P = `/api/projects/${PROJECT_ID}`;
const VM = `${P}/vm`;
const POLICY = `${P}/policy`;
const POLL_MS = 10;

interface World {
  vm: ProjectVmDto;
  policy: ProjectPolicyDto | null;
}

/** A gate: an action's request waits for `release`, like the server's blocking create. */
function gate() {
  let release: () => void = () => {};
  const open = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { open, release: () => release() };
}

/**
 * A fake server with a VM and a policy that change as the owner acts. `routes` replace any route
 * (a refusal, a blocking POST). Mutations record their CSRF header.
 */
function server(world: World, routes: RouteTable = {}) {
  const csrf: (string | null)[] = [];
  const base = fakeServer({
    '/api/control/token': { token: CSRF },
    [P]: project({ id: PROJECT_ID, name: 'web-app', rootPath: '/work/web-app' }),
    [VM]: () => jsonResponse(200, world.vm),
    ...(world.policy !== null && { [POLICY]: () => jsonResponse(200, world.policy) }),
    ...routes,
  });
  const fetch: FetchLike = (input, init) => {
    if (init?.method !== undefined && init.method !== 'GET') {
      csrf.push(((init.headers ?? {}) as Record<string, string>)['X-ACP-CSRF'] ?? null);
    }
    return base.fetch(input, init);
  };
  return { fetch, calls: base.calls, csrf };
}

const mutations = (s: ReturnType<typeof server>) => s.calls.filter((c) => c.method !== 'GET');

function renderCard(s: ReturnType<typeof server>) {
  return renderWithApi(<ProjectVmCard projectId={PROJECT_ID} pollMs={POLL_MS} />, s);
}

describe('Where this project runs: no VM', () => {
  it('says agents run on this computer, explains a VM and offers Create VM with the default memory', async () => {
    const s = server({ vm: noVm(), policy: null });
    renderCard(s);
    const none = await screen.findByTestId('vm-none');
    expect(within(none).getByText('On this computer')).toBeTruthy();
    expect(within(none).getByText(/so its agents run on this computer/)).toBeTruthy();
    expect(
      within(none).getByText(
        /one Docker Sandboxes microVM for this project\. Only the project’s folder is inside it, and once it exists, every agent of this project runs in it\./,
      ),
    ).toBeTruthy();
    // No promise about the network: the server has no policy routes here (policy: null).
    expect(none.textContent).not.toMatch(/network is closed|can reach only|closed except/);
    expect(screen.queryByTestId('vm-network-note')).toBeNull();
    expect(within(none).getByLabelText<HTMLInputElement>('Memory (MiB)').value).toBe('3072');
    const create = within(none).getByRole('button', { name: 'Create VM' });
    expect((create as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByRole('button', { name: 'Start' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Remove VM' })).toBeNull();
  });

  it('says the allowlist limits the network only under a deny-all sbx policy, once the policy routes exist', async () => {
    const s = server({
      vm: noVm(),
      policy: policy(['github.com:443'], { applied: { state: 'no-vm', lastError: null } }),
    });
    renderCard(s);
    const note = await screen.findByTestId('vm-network-note');
    expect(note.textContent).toContain(
      'only while this computer’s Docker Sandboxes network policy',
    );
    expect(note.textContent).toContain('deny-all');
    expect(screen.getByTestId('vm-none').textContent).not.toMatch(/network is closed/);
  });

  it('disables Create VM and gives the sbx problem sentence when Docker Sandboxes is not available', async () => {
    const s = server({ vm: sbxMissing(), policy: null });
    renderCard(s);
    const problem = await screen.findByTestId('vm-sbx-problem');
    expect(problem.textContent).toContain('Docker Sandboxes (sbx) is not installed.');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Create VM' }).disabled).toBe(
      true,
    );
    expect(screen.getByLabelText<HTMLInputElement>('Memory (MiB)').disabled).toBe(true);
    expect(mutations(s)).toEqual([]);
  });

  it.each(['100', '40000', '2.5', 'lots', ''])(
    'refuses memory %j in plain words and sends nothing',
    async (text) => {
      const s = server({ vm: noVm(), policy: null });
      renderCard(s);
      const field = await screen.findByLabelText('Memory (MiB)');
      fireEvent.change(field, { target: { value: text } });
      fireEvent.click(screen.getByRole('button', { name: 'Create VM' }));
      expect((await screen.findByRole('alert')).textContent).toBe(
        'Enter a whole number from 512 to 32,768.',
      );
      expect(field.getAttribute('aria-invalid')).toBe('true');
      expect(mutations(s)).toEqual([]);
    },
  );

  it('creates the VM with the chosen memory, follows its status while the request blocks, then shows it', async () => {
    const world: World = { vm: noVm(), policy: null };
    const created = gate();
    const s = server(world, {
      [`POST ${VM}`]: async (body: unknown) => {
        // The server reports `creating` for as long as the POST has not answered.
        world.vm = noVm({ status: 'creating', busy: true });
        await created.open;
        world.vm = vm({ memoryMiB: (body as { memoryMiB: number }).memoryMiB });
        return jsonResponse(201, world.vm);
      },
    });
    renderCard(s);
    const field = await screen.findByLabelText('Memory (MiB)');
    fireEvent.change(field, { target: { value: '4,096' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create VM' }));

    // The POST has not answered; the next read of the VM says it is being created.
    expect(await screen.findByTestId('vm-creating')).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Creating…' }).disabled).toBe(
      true,
    );
    expect(screen.getByLabelText<HTMLInputElement>('Memory (MiB)').disabled).toBe(true);
    const polls = () => s.calls.filter((c) => c.method === 'GET' && c.path === VM).length;
    const before = polls();
    await waitFor(() => expect(polls()).toBeGreaterThan(before + 1));

    created.release();
    const present = await screen.findByTestId('vm-present');
    expect(present.getAttribute('data-status')).toBe('running');
    expect(within(present).getByText('4,096 MiB')).toBeTruthy();
    expect(screen.queryByTestId('vm-none')).toBeNull();
    expect(mutations(s)).toEqual([{ method: 'POST', path: VM, body: { memoryMiB: 4096 } }]);
    expect(s.csrf).toEqual([CSRF]);
    // The polling ends with the action: no more reads once it is over.
    const after = polls();
    await new Promise((r) => setTimeout(r, POLL_MS * 6));
    expect(polls()).toBe(after);
  });

  it('sends one action at a time per project, however often it is asked', async () => {
    const started = gate();
    const s = server(
      { vm: vm({ status: 'stopped' }), policy: null },
      {
        [`POST ${VM}/start`]: async () => {
          await started.open;
          return jsonResponse(200, vm());
        },
      },
    );
    const { store } = renderCard(s);
    await screen.findByTestId('vm-present');
    const actions = projectVmActionsFor(store);
    const first = actions.run(PROJECT_ID, 'start');
    await actions.run(PROJECT_ID, 'stop');
    await actions.run(PROJECT_ID, 'remove');
    expect(actions.state(PROJECT_ID).running).toBe('start');
    started.release();
    await first;
    expect(actions.state(PROJECT_ID)).toEqual({ running: null, failed: null });
    expect(mutations(s)).toEqual([{ method: 'POST', path: `${VM}/start`, body: {} }]);
  });

  it('keeps showing the create after the owner leaves the page and comes back', async () => {
    const world: World = { vm: noVm(), policy: null };
    const created = gate();
    const s = server(world, {
      [`POST ${VM}`]: async () => {
        world.vm = noVm({ status: 'creating', busy: true });
        await created.open;
        world.vm = vm();
        return jsonResponse(201, world.vm);
      },
    });
    const first = renderCard(s);
    fireEvent.click(await screen.findByRole('button', { name: 'Create VM' }));
    await screen.findByTestId('vm-creating');
    first.unmount();
    // A new page over the same store: the request is still running, nothing is sent twice.
    render(
      <ApiProvider store={first.store}>
        <ProjectVmCard projectId={PROJECT_ID} pollMs={POLL_MS} />
      </ApiProvider>,
    );
    expect(await screen.findByTestId('vm-creating')).toBeTruthy();
    expect(mutations(s)).toHaveLength(1);
    created.release();
    expect((await screen.findByTestId('vm-present')).getAttribute('data-status')).toBe('running');
  });
});

describe('Where this project runs: a VM', () => {
  it.each([
    ['running', 'Running', /The VM is running\./],
    ['stopped', 'Stopped', /The VM is stopped\. Start it/],
    ['unavailable', 'Unknown', /cannot be read right now/],
    ['absent', 'Missing', /does not list it any more/],
  ] as const)('shows a %s VM with its size and age', async (status, word, text) => {
    const s = server({
      vm: vm({
        status,
        ...(status === 'unavailable' && {
          sbx: {
            available: false,
            version: null,
            problem: 'Docker Sandboxes (sbx) did not answer in time.',
          },
        }),
      }),
      policy: null,
    });
    renderCard(s);
    const present = await screen.findByTestId('vm-present');
    expect(present.getAttribute('data-status')).toBe(status);
    expect(within(present).getByText(word)).toBeTruthy();
    expect(within(present).getByTestId('vm-status-text').textContent).toMatch(text);
    // Docker Sandboxes' own problem sentence shows only when it cannot be asked.
    if (status === 'unavailable') {
      expect(within(present).getByTestId('vm-sbx-problem').textContent).toContain(
        'Docker Sandboxes (sbx) did not answer in time.',
      );
    } else expect(within(present).queryByTestId('vm-sbx-problem')).toBeNull();
    expect(within(present).getByText('3,072 MiB')).toBeTruthy();
    expect(present.querySelector('time')?.getAttribute('datetime')).toBe(
      '2026-12-22T09:00:00.000Z',
    );
    expect(within(present).getByText('In a VM')).toBeTruthy();
  });

  it('enables only what the status allows', async () => {
    const buttons = async (status: 'running' | 'stopped' | 'absent' | 'unavailable') => {
      const s = server({
        vm: vm({
          status,
          ...(status === 'unavailable' && {
            sbx: {
              available: false,
              version: null,
              problem: 'Docker Sandboxes (sbx) is not installed.',
            },
          }),
        }),
        policy: null,
      });
      const r = renderCard(s);
      await screen.findByTestId('vm-present');
      const state = ['Start', 'Stop', 'Remove VM'].map(
        (name) => !screen.getByRole<HTMLButtonElement>('button', { name }).disabled,
      );
      r.unmount();
      return state;
    };
    expect(await buttons('running')).toEqual([false, true, true]);
    expect(await buttons('stopped')).toEqual([true, false, true]);
    expect(await buttons('absent')).toEqual([false, false, true]);
    expect(await buttons('unavailable')).toEqual([false, false, false]);
  });

  it('shows the last error the app recorded', async () => {
    const s = server({
      vm: vm({
        status: 'stopped',
        lastError: 'The VM could not be started. Docker Sandboxes (sbx) reported an error.',
      }),
      policy: null,
    });
    renderCard(s);
    expect((await screen.findByTestId('vm-last-error')).textContent).toBe(
      'The last action failed: The VM could not be started. Docker Sandboxes (sbx) reported an error.',
    );
  });

  it('disables every button while the VM reports busy, and says why', async () => {
    const s = server({ vm: vm({ status: 'running', busy: true }), policy: null });
    renderCard(s);
    expect((await screen.findByTestId('vm-busy')).textContent).toMatch(
      /An action on this VM is running/,
    );
    for (const name of ['Start', 'Stop', 'Remove VM']) {
      expect(screen.getByRole<HTMLButtonElement>('button', { name }).disabled).toBe(true);
    }
  });

  it('starts a stopped VM with the CSRF header, disabling the buttons while it runs', async () => {
    const world: World = { vm: vm({ status: 'stopped' }), policy: null };
    const started = gate();
    const s = server(world, {
      [`POST ${VM}/start`]: async () => {
        world.vm = vm({ status: 'stopped', busy: true });
        await started.open;
        world.vm = vm({ status: 'running' });
        return jsonResponse(200, world.vm);
      },
    });
    renderCard(s);
    fireEvent.click(await screen.findByRole('button', { name: 'Start' }));
    expect(await screen.findByRole('button', { name: 'Starting…' })).toBeTruthy();
    for (const name of ['Stop', 'Remove VM']) {
      expect(screen.getByRole<HTMLButtonElement>('button', { name }).disabled).toBe(true);
    }
    // A second click while it runs sends nothing more.
    fireEvent.click(screen.getByRole('button', { name: 'Starting…' }));
    started.release();
    await waitFor(() =>
      expect(screen.getByTestId('vm-present').getAttribute('data-status')).toBe('running'),
    );
    expect(mutations(s)).toEqual([{ method: 'POST', path: `${VM}/start`, body: {} }]);
    expect(s.csrf).toEqual([CSRF]);
  });

  it('stops a running VM, and says that stopping ends the agents in it', async () => {
    const world: World = { vm: vm({ status: 'running' }), policy: null };
    const s = server(world, {
      [`POST ${VM}/stop`]: () => {
        world.vm = vm({ status: 'stopped' });
        return jsonResponse(200, world.vm);
      },
    });
    renderCard(s);
    expect(
      await screen.findByText('Stopping the VM ends any agent still working in it.'),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    await waitFor(() =>
      expect(screen.getByTestId('vm-present').getAttribute('data-status')).toBe('stopped'),
    );
    expect(mutations(s)).toEqual([{ method: 'POST', path: `${VM}/stop`, body: {} }]);
    expect(screen.queryByText('Stopping the VM ends any agent still working in it.')).toBeNull();
  });

  it('asks before removing, in words that say the project and its repository stay, then removes', async () => {
    const world: World = { vm: vm({ status: 'stopped' }), policy: null };
    const s = server(world, {
      [`DELETE ${VM}`]: () => {
        world.vm = noVm();
        return jsonResponse(200, world.vm);
      },
    });
    renderCard(s);
    fireEvent.click(await screen.findByRole('button', { name: 'Remove VM' }));
    const ask = await screen.findByTestId('confirm');
    expect(ask.textContent).toContain(
      'This deletes the VM only, not the project or its repository.',
    );
    // Nothing is sent until the owner confirms; "Keep it" closes the question.
    expect(mutations(s)).toEqual([]);
    fireEvent.click(within(ask).getByRole('button', { name: 'Keep it' }));
    expect(screen.queryByTestId('confirm')).toBeNull();
    expect(mutations(s)).toEqual([]);

    fireEvent.click(screen.getByRole('button', { name: 'Remove VM' }));
    fireEvent.click(
      within(await screen.findByTestId('confirm')).getByRole('button', { name: 'Remove the VM' }),
    );
    // The page goes back to "no VM": agents run on this computer again.
    expect(await screen.findByTestId('vm-none')).toBeTruthy();
    expect(screen.queryByTestId('vm-error')).toBeNull();
    expect(mutations(s)).toEqual([{ method: 'DELETE', path: VM, body: undefined }]);
    expect(s.csrf).toEqual([CSRF]);
  });

  it.each([
    [
      'vm_in_use',
      'Another project’s agents are using the VM that is running, and only one VM runs at a time. Wait until they finish, then try again.',
    ],
    [
      'project_busy',
      'This project has agents running or starting, or a run still open for your review. Stop its runs first, then try again.',
    ],
    ['vm_busy', 'Another action on a VM is already running. Wait until it ends, then try again.'],
  ])('shows a 409 %s in plain words, not the server text', async (code, sentence) => {
    const s = server(
      { vm: vm({ status: 'stopped' }), policy: null },
      {
        [`POST ${VM}/start`]: jsonResponse(409, {
          error: { code, message: 'server wording that is not shown', requestId: 'req-1' },
        }),
      },
    );
    renderCard(s);
    fireEvent.click(await screen.findByRole('button', { name: 'Start' }));
    const error = await screen.findByTestId('vm-error');
    // The sentence is the first alert; the server's own words stay under Technical details.
    const alert = within(error).getAllByRole('alert')[0];
    expect(alert?.textContent).toBe(sentence);
    expect(alert?.closest('details')).toBeNull();
    expect(
      within(error)
        .getByText(/server wording/)
        .closest('details'),
    ).not.toBeNull();
    // The buttons are back, and the VM was read again.
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Start' }).disabled).toBe(false);
  });

  it('shows a refused remove the same way, and keeps the VM', async () => {
    const s = server(
      { vm: vm({ status: 'stopped' }), policy: null },
      {
        [`DELETE ${VM}`]: jsonResponse(409, {
          error: { code: 'project_busy', message: 'x', requestId: 'req-1' },
        }),
      },
    );
    renderCard(s);
    fireEvent.click(await screen.findByRole('button', { name: 'Remove VM' }));
    fireEvent.click(
      within(await screen.findByTestId('confirm')).getByRole('button', { name: 'Remove the VM' }),
    );
    expect((await screen.findByTestId('vm-error')).textContent).toContain(
      'a run still open for your review. Stop its runs first, then try again.',
    );
    expect(screen.getByTestId('vm-present')).toBeTruthy();
  });

  it('says what failed, with the server’s own sentence, for any other refusal', async () => {
    const s = server(
      { vm: vm({ status: 'stopped' }), policy: null },
      {
        [`POST ${VM}/start`]: jsonResponse(502, {
          error: {
            code: 'vm_start_failed',
            message: 'The VM could not be started',
            requestId: 'r',
          },
        }),
      },
    );
    renderCard(s);
    fireEvent.click(await screen.findByRole('button', { name: 'Start' }));
    expect((await screen.findByTestId('vm-error')).textContent).toContain(
      'The VM could not be started. The VM could not be started',
    );
  });

  it('shows a create refused for disk space with the server’s sentence', async () => {
    const s = server(
      { vm: noVm(), policy: null },
      {
        [`POST ${VM}`]: jsonResponse(409, {
          error: {
            code: 'vm_disk_low',
            message: 'Less than 10 GiB of disk is free where the app keeps its data',
            requestId: 'r',
          },
        }),
      },
    );
    renderCard(s);
    fireEvent.click(await screen.findByRole('button', { name: 'Create VM' }));
    expect((await screen.findByTestId('vm-error')).textContent).toContain(
      'The VM could not be created. Less than 10 GiB of disk is free',
    );
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Create VM' }).disabled).toBe(
      false,
    );
  });

  it('says so, and offers no editor, when the server has no project VMs', async () => {
    const s = server(
      { vm: vm(), policy: null },
      { [VM]: jsonResponse(404, { error: { code: 'not_found', message: 'x', requestId: 'r' } }) },
    );
    renderCard(s);
    expect((await screen.findByTestId('vm-unavailable')).textContent).toContain('no project VMs');
    expect(screen.queryByTestId('allowlist')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Create VM' })).toBeNull();
  });

  it('is part of the project’s Settings page', async () => {
    const s = server(
      { vm: noVm(), policy: null },
      {
        [`${P}/setup`]: setup(),
        [`${P}/harness`]: harness('none'),
        [`${P}/context-candidates`]: candidates(),
      },
    );
    renderWithApi(<ProjectSettings id={PROJECT_ID} />, s);
    const card = await screen.findByTestId('settings-vm');
    expect(within(card).getByRole('heading', { name: 'Where this project runs' })).toBeTruthy();
  });
});

describe('Network allowlist', () => {
  const hostsOf = () =>
    within(screen.getByRole('list', { name: 'Allowed hosts' }))
      .getAllByRole('listitem')
      .map((li) => li.querySelector('code')?.textContent);

  it('lists the hosts with the apply state and the short SHA', async () => {
    const s = server({ vm: vm(), policy: policy() });
    renderCard(s);
    const box = await screen.findByTestId('allowlist');
    expect(within(box).getByRole('heading', { name: 'Network allowlist' })).toBeTruthy();
    expect(hostsOf()).toEqual(['registry.npmjs.org:443', 'github.com:443']);
    expect(within(box).getByTestId('allowlist-sha').textContent).toBe(HASH_A.slice(0, 7));
    expect(within(box).getByTestId('allowlist-state').getAttribute('data-state')).toBe('applied');
    expect(within(box).getByText('Applied to the VM.')).toBeTruthy();
    expect(
      within(box).getByRole<HTMLButtonElement>('button', { name: 'Save allowlist' }).disabled,
    ).toBe(true);
  });

  const UNENFORCED =
    "The machine's sbx network policy is not deny-all, so this allowlist cannot be enforced. Run `sbx policy reset` and `sbx policy init deny-all`.";

  it.each([
    ['pending', null, 'Saved, not applied yet.', /not enforced yet/],
    ['no-vm', null, 'Saved. This project has no VM yet.', /this project has no VM yet/],
    [
      'failed',
      'The project’s network policy could not be applied: sbx did not answer.',
      'The VM did not take the allowlist.',
      /the VM did not take it, so it is not enforced and agents of this project will not start/,
    ],
    [
      'unenforced',
      UNENFORCED,
      'Saved, but not enforced.',
      /saved, but it is not enforced.*Agents still start/,
    ],
  ] as const)(
    'shows the %s apply state without claiming enforcement',
    async (state, lastError, pill, intro) => {
      const s = server({
        vm: vm(),
        policy: policy(['github.com:443'], { applied: { state, lastError } }),
      });
      renderCard(s);
      const box = await screen.findByTestId('allowlist');
      expect(within(box).getByTestId('allowlist-state').getAttribute('data-state')).toBe(state);
      expect(within(box).getByText(pill)).toBeTruthy();
      const text = within(box).getByTestId('allowlist-text').textContent ?? '';
      expect(text).toMatch(intro);
      // "Allowed" is promised only once the list is applied.
      expect(text).not.toMatch(/can reach only/);
      if (lastError === null) expect(within(box).queryByTestId('allowlist-apply-error')).toBeNull();
      else expect(within(box).getByTestId('allowlist-apply-error').textContent).toBe(lastError);
    },
  );

  it('applied: the VM can reach only the listed hosts, plus Claude’s own', async () => {
    const s = server({ vm: vm(), policy: policy() });
    renderCard(s);
    expect((await screen.findByTestId('allowlist-text')).textContent).toBe(
      'ACP added an allow rule to the VM for each of these hosts. Besides them, the VM can reach the model and sign-in hosts Claude needs, the few hosts Docker Sandboxes allows every VM (such as its package mirrors), and any rule added to this VM outside ACP.',
    );
    // Never an exhaustive guarantee: the VM's own rules and sbx's defaults also apply.
    expect(screen.getByTestId('allowlist-text').textContent).not.toMatch(/only these hosts/);
    expect(screen.queryByTestId('allowlist-commands')).toBeNull();
  });

  it('unenforced: a warning pill, the server’s sentence and the two commands to run', async () => {
    const s = server({
      vm: vm(),
      policy: policy(['github.com:443'], {
        applied: { state: 'unenforced', lastError: UNENFORCED },
      }),
    });
    renderCard(s);
    const box = await screen.findByTestId('allowlist');
    expect(within(box).getByText('Saved, but not enforced.').className).toMatch(/warning/);
    expect(within(box).getByTestId('allowlist-apply-error').textContent).toBe(UNENFORCED);
    const commands = within(within(box).getByTestId('allowlist-commands'))
      .getAllByText(/^sbx policy/)
      .map((c) => c.textContent);
    expect(commands).toEqual(['sbx policy reset', 'sbx policy init deny-all']);
  });

  it('failed: agents are refused, and an unchanged list can be saved again to retry', async () => {
    const ambiguous =
      "The project's network policy could not be applied: An earlier attempt to add a network rule has an unknown outcome, so no rule was adopted or removed. Save the project's policy again to clear it.";
    const world: World = {
      vm: vm(),
      policy: policy(['github.com:443'], { applied: { state: 'failed', lastError: ambiguous } }),
    };
    const s = server(world, {
      [`PUT ${POLICY}`]: (body: unknown) => {
        const next = (body as { policy: ProjectPolicyDto['policy'] }).policy;
        world.policy = policy(next.egress.allowHosts, { updatedAt: '2026-12-26T10:00:00.000Z' });
        return jsonResponse(200, world.policy);
      },
    });
    renderCard(s);
    const box = await screen.findByTestId('allowlist');
    expect(within(box).getByTestId('allowlist-apply-error').textContent).toBe(ambiguous);
    expect(within(box).getByTestId('allowlist-failed-help').textContent).toMatch(
      /not started.*Save again/,
    );
    // Nothing was edited, yet the owner can save: that is the retry.
    const again = within(box).getByRole<HTMLButtonElement>('button', { name: 'Save again' });
    expect(again.disabled).toBe(false);
    fireEvent.click(again);
    expect((await screen.findByRole('status')).textContent).toContain('Saved');
    expect(mutations(s)).toEqual([
      {
        method: 'PUT',
        path: POLICY,
        body: {
          policy: { version: 1, egress: { allowHosts: ['github.com:443'] } },
          expectedSha256: HASH_A,
        },
      },
    ]);
  });

  it.each(['applied', 'pending', 'no-vm', 'unenforced'] as const)(
    'in the %s state an unchanged list cannot be saved (nothing to retry)',
    async (state) => {
      const s = server({
        vm: vm(),
        policy: policy(['github.com:443'], { applied: { state, lastError: null } }),
      });
      renderCard(s);
      const box = await screen.findByTestId('allowlist');
      expect(
        within(box).getByRole<HTMLButtonElement>('button', { name: 'Save allowlist' }).disabled,
      ).toBe(true);
      expect(within(box).queryByTestId('allowlist-failed-help')).toBeNull();
    },
  );

  it('says there are no hosts when the list is empty, and promises the model hosts only once applied', async () => {
    const s = server({ vm: vm(), policy: policy([]) });
    renderCard(s);
    expect((await screen.findByTestId('allowlist-empty')).textContent).toBe(
      'No hosts. The VM can still reach the model and sign-in hosts Claude needs and the few hosts Docker Sandboxes allows every VM.',
    );
  });

  it('a draft emptied of every host says nothing changes until it is saved', async () => {
    const s = server({ vm: vm(), policy: policy(['github.com:443']) });
    renderCard(s);
    fireEvent.click(await screen.findByRole('button', { name: 'Remove github.com:443' }));
    const empty = (await screen.findByTestId('allowlist-empty')).textContent ?? '';
    expect(empty).toBe('No hosts in this draft. Nothing changes until you save.');
    expect(empty).not.toMatch(/can still reach|can reach only/);
  });

  it.each(['pending', 'no-vm', 'failed', 'unenforced'] as const)(
    'an empty list in the %s state promises nothing yet',
    async (state) => {
      const s = server({
        vm: vm(),
        policy: policy([], { applied: { state, lastError: state === 'pending' ? null : 'Why.' } }),
      });
      renderCard(s);
      const empty = (await screen.findByTestId('allowlist-empty')).textContent ?? '';
      expect(empty).toBe(
        'No hosts saved. Once the list is enforced, the VM can reach only the model and sign-in hosts Claude needs and the few hosts Docker Sandboxes allows every VM.',
      );
    },
  );

  it('adds a host checked with the egress schema: trimmed, lower case, once', async () => {
    const s = server({ vm: vm(), policy: policy(['github.com:443']) });
    renderCard(s);
    const field = await screen.findByLabelText('Add a host');
    fireEvent.change(field, { target: { value: '  *.PyPI.org:443 ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect(hostsOf()).toEqual(['github.com:443', '*.pypi.org:443']);
    expect((field as HTMLInputElement).value).toBe('');
    expect(screen.getByText('You have unsaved changes.')).toBeTruthy();
    expect(screen.getByText('Not saved yet')).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Save allowlist' }).disabled).toBe(
      false,
    );
    // Nothing is sent by adding.
    expect(mutations(s)).toEqual([]);

    fireEvent.change(field, { target: { value: 'github.com:443' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect((await screen.findByRole('alert')).textContent).toBe(
      'That host is already in the list.',
    );
    expect(hostsOf()).toEqual(['github.com:443', '*.pypi.org:443']);
  });

  it.each([
    [
      'https://example.com',
      'Use a host name such as registry.npmjs.org or *.github.com, optionally with :port.',
    ],
    [
      'example',
      'Use a host name such as registry.npmjs.org or *.github.com, optionally with :port.',
    ],
    ['10.0.0.1', 'Use a host name, not an IP address.'],
    ['example.com:70000', 'The port must be between 1 and 65535.'],
  ])('refuses %j with the schema’s own message', async (text, message) => {
    const s = server({ vm: vm(), policy: policy(['github.com:443']) });
    renderCard(s);
    const field = await screen.findByLabelText('Add a host');
    fireEvent.change(field, { target: { value: text } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect((await screen.findByRole('alert')).textContent).toBe(message);
    expect(field.getAttribute('aria-invalid')).toBe('true');
    expect(hostsOf()).toEqual(['github.com:443']);
    // Typing again clears the complaint.
    fireEvent.change(field, { target: { value: 'example.com' } });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('removes a host, can discard the change, and saves with PUT and the CSRF header', async () => {
    const world: World = { vm: vm(), policy: policy() };
    const s = server(world, {
      [`PUT ${POLICY}`]: (body: unknown) => {
        const next = (body as { policy: ProjectPolicyDto['policy'] }).policy;
        world.policy = policy(next.egress.allowHosts, { sha256: HASH_B });
        return jsonResponse(200, world.policy);
      },
    });
    renderCard(s);
    await screen.findByTestId('allowlist');
    fireEvent.click(screen.getByRole('button', { name: 'Remove github.com:443' }));
    expect(hostsOf()).toEqual(['registry.npmjs.org:443']);
    fireEvent.click(screen.getByRole('button', { name: 'Discard changes' }));
    expect(hostsOf()).toEqual(['registry.npmjs.org:443', 'github.com:443']);

    fireEvent.click(screen.getByRole('button', { name: 'Remove github.com:443' }));
    fireEvent.change(screen.getByLabelText('Add a host'), { target: { value: 'pypi.org:443' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save allowlist' }));

    expect((await screen.findByRole('status')).textContent).toContain('Saved');
    expect(mutations(s)).toEqual([
      {
        method: 'PUT',
        path: POLICY,
        body: {
          policy: {
            version: 1,
            egress: { allowHosts: ['registry.npmjs.org:443', 'pypi.org:443'] },
          },
          expectedSha256: HASH_A,
        },
      },
    ]);
    expect(s.csrf).toEqual([CSRF]);
    // The new hash is shown, and nothing is unsaved.
    await waitFor(() =>
      expect(screen.getByTestId('allowlist-sha').textContent).toBe(HASH_B.slice(0, 7)),
    );
    expect(hostsOf()).toEqual(['registry.npmjs.org:443', 'pypi.org:443']);
    expect(screen.queryByText('You have unsaved changes.')).toBeNull();
  });

  describe('a draft and a stored policy that changes under it', () => {
    const SERVER_ERROR = () =>
      jsonResponse(500, { error: { code: 'internal', message: 'Disk full.', requestId: 'r' } });
    const putBodies = (s: ReturnType<typeof server>) =>
      s.calls
        .filter((c) => c.method === 'PUT')
        .map((c) => (c.body as { expectedSha256: string }).expectedSha256);

    async function dirtyDraft() {
      fireEvent.change(await screen.findByLabelText('Add a host'), {
        target: { value: 'pypi.org:443' },
      });
      fireEvent.click(screen.getByRole('button', { name: 'Add' }));
      expect(hostsOf()).toContain('pypi.org:443');
    }

    it('never overwrites a dirty draft when a refetch brings a new hash: asks, and Reload drops the draft', async () => {
      const world: World = { vm: vm(), policy: policy(['github.com:443']) };
      let puts = 0;
      const s = server(world, {
        [`PUT ${POLICY}`]: (body: unknown) => {
          puts += 1;
          if (puts === 1) {
            // Another tab saves; this save fails for another reason, and the reread brings it in.
            world.policy = policy(['github.com:443', 'other.example.org:443'], { sha256: HASH_B });
            return SERVER_ERROR();
          }
          const next = (body as { policy: ProjectPolicyDto['policy'] }).policy;
          world.policy = policy(next.egress.allowHosts, { sha256: HASH_C });
          return jsonResponse(200, world.policy);
        },
      });
      renderCard(s);
      await dirtyDraft();
      fireEvent.click(screen.getByRole('button', { name: 'Save allowlist' }));
      const notice = await screen.findByTestId('allowlist-changed');
      expect(notice.textContent).toContain('This allowlist was changed elsewhere');
      // The draft is still there.
      expect(hostsOf()).toEqual(['github.com:443', 'pypi.org:443']);
      expect(screen.getByRole('button', { name: 'Save allowlist' })).toBeTruthy();

      fireEvent.click(within(notice).getByRole('button', { name: 'Reload' }));
      expect(screen.queryByTestId('allowlist-changed')).toBeNull();
      expect(hostsOf()).toEqual(['github.com:443', 'other.example.org:443']);
      expect(screen.queryByText('You have unsaved changes.')).toBeNull();

      // The next save is based on the reloaded policy.
      fireEvent.click(screen.getByRole('button', { name: 'Remove github.com:443' }));
      fireEvent.click(screen.getByRole('button', { name: 'Save allowlist' }));
      await screen.findByRole('status');
      expect(putBodies(s)).toEqual([HASH_A, HASH_B]);
    });

    it('Keep editing keeps the draft on its base, and saving it asks again with the server’s stored policy', async () => {
      const world: World = { vm: vm(), policy: policy(['github.com:443']) };
      let puts = 0;
      const s = server(world, {
        [`PUT ${POLICY}`]: () => {
          puts += 1;
          if (puts === 1) {
            world.policy = policy(['github.com:443', 'other.example.org:443'], { sha256: HASH_B });
            return SERVER_ERROR();
          }
          // The stored policy the 409 carries is newer than what this page has read.
          return jsonResponse(409, {
            error: { code: 'policy_changed', message: 'server wording', requestId: 'r' },
            current: policy(['from-the-409.example.org:443'], { sha256: HASH_C }),
          });
        },
      });
      renderCard(s);
      await dirtyDraft();
      fireEvent.click(screen.getByRole('button', { name: 'Save allowlist' }));
      fireEvent.click(
        within(await screen.findByTestId('allowlist-changed')).getByRole('button', {
          name: 'Keep editing',
        }),
      );
      expect(screen.queryByTestId('allowlist-changed')).toBeNull();
      expect(hostsOf()).toEqual(['github.com:443', 'pypi.org:443']);

      // Saving again sends the draft's own base, not the hash the page has since read.
      fireEvent.click(screen.getByRole('button', { name: 'Save allowlist' }));
      const again = await screen.findByTestId('allowlist-changed');
      expect(putBodies(s)).toEqual([HASH_A, HASH_A]);
      expect(hostsOf()).toEqual(['github.com:443', 'pypi.org:443']);
      fireEvent.click(within(again).getByRole('button', { name: 'Reload' }));
      expect(hostsOf()).toEqual(['from-the-409.example.org:443']);
    });

    it('a choice to keep editing is not asked again when the reread brings the same stored policy', async () => {
      const world: World = { vm: vm(), policy: policy(['github.com:443']) };
      const reread = gate();
      let hold = false;
      const s = server(world, {
        [POLICY]: async () => {
          if (hold) await reread.open;
          return jsonResponse(200, world.policy);
        },
        [`PUT ${POLICY}`]: () => {
          // The 409 answers first; the reread of the same stored policy is still on its way.
          hold = true;
          world.policy = policy([], { sha256: HASH_B });
          return jsonResponse(409, {
            error: { code: 'policy_changed', message: 'server wording', requestId: 'r' },
            current: world.policy,
          });
        },
      });
      renderCard(s);
      await dirtyDraft();
      fireEvent.click(screen.getByRole('button', { name: 'Save allowlist' }));
      fireEvent.click(
        within(await screen.findByTestId('allowlist-changed')).getByRole('button', {
          name: 'Keep editing',
        }),
      );
      expect(screen.queryByTestId('allowlist-changed')).toBeNull();
      reread.release();
      await waitFor(() =>
        expect(screen.getByTestId('allowlist-sha').textContent).toBe(HASH_B.slice(0, 7)),
      );
      expect(screen.queryByTestId('allowlist-changed')).toBeNull();
      expect(hostsOf()).toEqual(['github.com:443', 'pypi.org:443']);
    });

    it('a 409 policy_changed keeps the draft even when the reread brings a new hash', async () => {
      const world: World = { vm: vm(), policy: policy(['github.com:443']) };
      const s = server(world, {
        [`PUT ${POLICY}`]: () => {
          // A concurrent tightening landed: the reread brings its hash, and so does the 409.
          world.policy = policy([], { sha256: HASH_B });
          return jsonResponse(409, {
            error: { code: 'policy_changed', message: 'server wording', requestId: 'r' },
            current: world.policy,
          });
        },
      });
      renderCard(s);
      await dirtyDraft();
      fireEvent.click(screen.getByRole('button', { name: 'Save allowlist' }));
      await screen.findByTestId('allowlist-changed');
      await waitFor(() =>
        expect(screen.getByTestId('allowlist-sha').textContent).toBe(HASH_B.slice(0, 7)),
      );
      // The reread did not replace the draft, and the question is still there.
      expect(hostsOf()).toEqual(['github.com:443', 'pypi.org:443']);
      expect(screen.getByTestId('allowlist-changed')).toBeTruthy();
      expect(screen.getByText('You have unsaved changes.')).toBeTruthy();
    });

    it('a clean draft follows a change from elsewhere without asking', async () => {
      const world: World = { vm: vm(), policy: policy(['github.com:443']) };
      const s = server(world, {
        [`PUT ${POLICY}`]: (body: unknown) => {
          const next = (body as { policy: ProjectPolicyDto['policy'] }).policy;
          // Another tab saved once more right after this one.
          world.policy = policy(['elsewhere.example.org:443'], { sha256: HASH_C });
          return jsonResponse(200, policy(next.egress.allowHosts, { sha256: HASH_B }));
        },
      });
      renderCard(s);
      await dirtyDraft();
      fireEvent.click(screen.getByRole('button', { name: 'Save allowlist' }));
      await waitFor(() => expect(hostsOf()).toEqual(['elsewhere.example.org:443']));
      expect(screen.queryByTestId('allowlist-changed')).toBeNull();
    });
  });

  it('says only removing is possible while a run is active, and keeps the draft', async () => {
    const s = server(
      { vm: vm(), policy: policy(['github.com:443']) },
      {
        [`PUT ${POLICY}`]: jsonResponse(409, {
          error: { code: 'policy_widening_during_run', message: 'server wording', requestId: 'r' },
        }),
      },
    );
    renderCard(s);
    fireEvent.change(await screen.findByLabelText('Add a host'), {
      target: { value: 'pypi.org:443' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save allowlist' }));
    const warning = await screen.findByTestId('allowlist-widening');
    expect(warning.textContent).toBe('A run is active, so you can only remove hosts now.');
    expect(hostsOf()).toEqual(['github.com:443', 'pypi.org:443']);
    // Removing the new host is what is allowed: the owner can save that.
    fireEvent.click(screen.getByRole('button', { name: 'Remove pypi.org:443' }));
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Save allowlist' }).disabled).toBe(
      true,
    );
  });

  it('shows any other failed save with the server’s sentence', async () => {
    const s = server(
      { vm: vm(), policy: policy(['github.com:443']) },
      {
        [`PUT ${POLICY}`]: jsonResponse(500, {
          error: { code: 'internal', message: 'Disk full.', requestId: 'r' },
        }),
      },
    );
    renderCard(s);
    fireEvent.click(await screen.findByRole('button', { name: 'Remove github.com:443' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save allowlist' }));
    expect(await screen.findByText(/The allowlist could not be saved\. Disk full\./)).toBeTruthy();
  });

  it('is hidden, with a short note, when the server has no policy routes (404)', async () => {
    const s = server({ vm: vm(), policy: null });
    renderCard(s);
    expect((await screen.findByTestId('allowlist-unavailable')).textContent).toBe(
      'This version of the app has no network allowlist to edit yet.',
    );
    expect(screen.queryByTestId('allowlist')).toBeNull();
    // The VM part still works.
    expect(screen.getByTestId('vm-present')).toBeTruthy();
  });

  it('is shown for a project without a VM too (the policy applies when one is created)', async () => {
    const s = server({
      vm: noVm(),
      policy: policy(['github.com:443'], { applied: { state: 'no-vm', lastError: null } }),
    });
    renderCard(s);
    expect(await screen.findByTestId('allowlist')).toBeTruthy();
    expect(screen.getByTestId('vm-none')).toBeTruthy();
  });
});

describe('The VM badge on an agent (AgentTree)', () => {
  const badges = () => screen.queryAllByTestId('agent-vm-badge');

  it('marks an agent that runs in the VM, with words for screen readers, and nobody else', () => {
    const agents = [
      { ...lead, runsIn: 'vm' as const },
      agent({ id: 'a-vm', role: 'In the VM', runsIn: 'vm' }),
      agent({ id: 'a-host', role: 'On the host', runsIn: 'host' }),
      agent({ id: 'a-none', role: 'Never started' }),
    ];
    renderWithApi(
      <AgentTree agents={agents} runId={RUN_ID} canMessage={false} onMessage={() => {}} />,
      fakeServer({}),
    );
    const inVm = screen.getByTestId(`agent-${LEAD_ID}`);
    expect(badges()).toHaveLength(2);
    expect(within(inVm).getByTestId('agent-vm-badge').textContent).toBe(
      'VMRuns in the project’s VM',
    );
    // The visible word is "VM"; the full sentence is what a screen reader reads.
    expect(within(inVm).getByText('Runs in the project’s VM').className).toContain('sr-only');
    expect(within(inVm).getByText('VM').getAttribute('aria-hidden')).toBe('true');
    expect(within(screen.getByTestId('agent-a-vm')).getAllByTestId('agent-vm-badge')).toHaveLength(
      1,
    );
    expect(within(screen.getByTestId('agent-a-host')).queryByTestId('agent-vm-badge')).toBeNull();
    expect(within(screen.getByTestId('agent-a-none')).queryByTestId('agent-vm-badge')).toBeNull();
  });
});
