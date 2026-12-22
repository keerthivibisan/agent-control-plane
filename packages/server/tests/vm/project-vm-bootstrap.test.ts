import { describe, expect, it } from 'vitest';
import { startServer } from '../../src/bootstrap.js';
import { loadConfig } from '../../src/config.js';
import { silentLogger } from '../../src/logger.js';
import { createFakeManagedAdapter } from '../control/fake-adapter.js';
import { tempDir } from '../helpers.js';

/*
 * ADR-0043 (proposed): in demo mode nothing may create or touch a VM (AGENTS.md §3.9). Managed
 * execution is switched on with a scripted adapter, so the control panel that the VM routes hang
 * on is mounted: only the missing service keeps them away. No `sbx` is ever started.
 */

describe('startServer in demo mode and the project VM', () => {
  it('mounts no VM routes, so they answer 404 even with the control panel on', async () => {
    const config = loadConfig({ ACP_MODE: 'demo', ACP_DATA_DIR: tempDir() });
    const server = await startServer({
      config,
      logger: silentLogger,
      port: 0,
      now: () => new Date('2026-10-10T13:00:00.000Z'),
      demoBaseTime: new Date('2026-10-10T08:20:00.000Z'),
      normalizeRoot: (p) => Promise.resolve(p),
      managedAdapter: createFakeManagedAdapter().adapter,
    });
    try {
      const base = `http://127.0.0.1:${server.port}`;
      // The control panel is on: its token route answers, and the project exists.
      const tokenRes = await fetch(`${base}/api/control/token`);
      expect(tokenRes.status).toBe(200);
      const { token } = (await tokenRes.json()) as { token: string };
      const projects = (await (await fetch(`${base}/api/projects`)).json()) as { id: string }[];
      expect(projects.length).toBeGreaterThan(0);
      const url = `${base}/api/projects/${projects[0]!.id}/vm`;
      const headers = { 'x-acp-csrf': token };
      for (const [method, path] of [
        ['GET', url],
        ['POST', url],
        ['POST', `${url}/start`],
        ['POST', `${url}/stop`],
        ['DELETE', url],
      ] as const) {
        const res = await fetch(path, { method, headers });
        expect(res.status, `${method} ${path}`).toBe(404);
        expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
          'unknown_route',
        );
      }
    } finally {
      await server.close();
    }
  });
});
