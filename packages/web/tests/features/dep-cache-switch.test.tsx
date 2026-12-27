import { DependencyCacheRequestSchema, type HarnessStatusDto } from '@acp/core/api';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { HarnessPage } from '../../src/features/harness/HarnessPage';
import { CSRF } from '../fixtures/board';
import { harness, PROJECT_ID, setup } from '../fixtures/project-setup';
import { fakeServer, jsonResponse, renderWithApi, type RouteTable } from '../helpers';

/*
 * ADR-0045: "Cache dependencies between setup runs", the owner's switch on the Harness page's setup
 * card. Shown only for a project that runs its steps in Docker; on unless switched off; it PUTs
 * `{ enabled }` and shows the status the server answers. Synthetic data only.
 */

const BASE = `/api/projects/${PROJECT_ID}`;
const now = () => new Date('2026-12-27T09:05:00.000Z');
const SETUP_STEPS = [
  { id: 'install', name: 'Install', argv: ['pnpm', 'install'], timeoutSec: 600, network: true },
];

function dockerStatus(cacheDeps?: boolean): HarnessStatusDto {
  return harness('ready', {
    setup: SETUP_STEPS,
    execution: {
      backend: 'docker',
      image: 'acp-test/image:1',
      ready: true,
      ...(cacheDeps !== undefined && { cacheDeps }),
    },
  });
}

function renderPage(status: HarnessStatusDto, routes: RouteTable = {}) {
  let current = status;
  const s = fakeServer({
    '/api/control/token': { token: CSRF },
    [`${BASE}/tickets`]: [],
    [`${BASE}/harness`]: () => jsonResponse(200, current),
    [`${BASE}/harness/checks`]: [],
    [`${BASE}/setup`]: setup(),
    [`${BASE}/harness/setup-runs`]: [],
    [`${BASE}/workflow-graph`]: jsonResponse(404, {
      error: { code: 'not_found', message: 'none', requestId: 'r' },
    }),
    [`PUT ${BASE}/execution/dependency-cache`]: (body: unknown) => {
      const { enabled } = DependencyCacheRequestSchema.parse(body);
      current = {
        ...current,
        execution: { ...(current.execution as { backend: 'docker' }), cacheDeps: enabled } as never,
      };
      return jsonResponse(200, current);
    },
    ...routes,
  });
  return { s, ...renderWithApi(<HarnessPage projectId={PROJECT_ID} now={now} />, s) };
}

afterEach(() => window.localStorage.clear());

describe('Harness page: the dependency cache switch (ADR-0045)', () => {
  it('is on when the status has no cacheDeps, and says where steps run and that checks never use it', async () => {
    renderPage(dockerStatus());
    const sw = await screen.findByRole('switch', { name: 'Cache dependencies between setup runs' });
    expect(sw.getAttribute('aria-checked')).toBe('true');
    const card = screen.getByTestId('dep-cache');
    expect(card.dataset['on']).toBe('true');
    expect(within(card).getByTestId('dep-cache-runs-in').textContent).toContain('acp-test/image:1');
    expect(card.textContent).toContain('Checks never use the cache.');
  });

  it('turning it off PUTs { enabled: false } after the control token and shows the answer', async () => {
    const { s } = renderPage(dockerStatus(true));
    const sw = await screen.findByRole('switch', { name: 'Cache dependencies between setup runs' });
    await waitFor(() => expect(sw.hasAttribute('disabled')).toBe(false));
    fireEvent.click(sw);
    await waitFor(() => expect(sw.getAttribute('aria-checked')).toBe('false'));
    const put = s.calls.find(
      (c) => c.method === 'PUT' && c.path === `${BASE}/execution/dependency-cache`,
    );
    expect(put?.body).toEqual({ enabled: false });
    // The mutation fetched the control token first, like every owner action.
    expect(s.calls.some((c) => c.method === 'GET' && c.path === '/api/control/token')).toBe(true);
    expect(screen.getByTestId('dep-cache').dataset['on']).toBe('false');

    // And on again.
    fireEvent.click(sw);
    await waitFor(() => expect(sw.getAttribute('aria-checked')).toBe('true'));
    const puts = s.calls.filter((c) => c.method === 'PUT' && c.path.endsWith('/dependency-cache'));
    expect(puts.map((c) => c.body)).toEqual([{ enabled: false }, { enabled: true }]);
  });

  it('shows a setting that is already off', async () => {
    renderPage(dockerStatus(false));
    const sw = await screen.findByRole('switch', { name: 'Cache dependencies between setup runs' });
    expect(sw.getAttribute('aria-checked')).toBe('false');
  });

  it('says so when the switch was not saved, and keeps its state', async () => {
    renderPage(dockerStatus(true), {
      [`PUT ${BASE}/execution/dependency-cache`]: jsonResponse(409, {
        error: { code: 'not_docker', message: 'only docker', requestId: 'r' },
      }),
    });
    const sw = await screen.findByRole('switch', { name: 'Cache dependencies between setup runs' });
    await waitFor(() => expect(sw.hasAttribute('disabled')).toBe(false));
    fireEvent.click(sw);
    expect(await screen.findByText(/The switch wasn’t saved\./)).toBeTruthy();
    expect(sw.getAttribute('aria-checked')).toBe('true');
  });

  it('is not shown for a project on the host, or from a server without execution status', async () => {
    renderPage(harness('ready', { setup: SETUP_STEPS, execution: { backend: 'host' } }));
    await screen.findByRole('switch', { name: 'Setup may use the network' });
    expect(screen.queryByTestId('dep-cache')).toBeNull();
  });

  it('is not shown without an execution status (an older server)', async () => {
    renderPage(harness('ready', { setup: SETUP_STEPS }));
    await screen.findByRole('switch', { name: 'Setup may use the network' });
    expect(screen.queryByTestId('dep-cache')).toBeNull();
  });
});
