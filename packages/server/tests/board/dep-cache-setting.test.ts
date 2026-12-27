import { DEFAULT_EXECUTION_LIMITS, type ExecutionSettings } from '@acp/core';
import { HarnessStatusDtoSchema } from '@acp/core/api';
import { createWorkspaceRepositories } from '@acp/db';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import type { DockerClient } from '../../src/harness/index.js';
import { createProjectRemovalService } from '../../src/projects/removal.js';
import { expectError } from '../control/helpers.js';
import { setupBoard } from './helpers.js';

/*
 * ADR-0045: the owner's switch for the dependency cache (PUT …/execution/dependency-cache), what
 * the harness status says about it, and the removal of a project's cache volumes. Fake Docker
 * client; synthetic data only.
 */

const DOCKER: ExecutionSettings = {
  backend: 'docker',
  image: 'acp-test/image:1',
  limits: DEFAULT_EXECUTION_LIMITS,
  network: 'none',
};

const docker: DockerClient = {
  available: () => Promise.resolve({ ok: true, version: '29' }),
  imageExists: () => Promise.resolve('present'),
  kill: () => Promise.resolve(true),
  remove: () => Promise.resolve(true),
  sweep: () => Promise.resolve({ removed: 0 }),
  prepareDepVolume: () => Promise.resolve(false),
  sweepDepVolumes: () => Promise.resolve({ removed: [] }),
  removeDepVolumes: () => Promise.resolve({ removed: [] }),
};

async function board() {
  const s = await setupBoard({ harnessDocker: docker });
  const repo = createWorkspaceRepositories(s.db);
  const path = `/api/projects/${s.project.id}/execution/dependency-cache`;
  return { s, repo, path };
}

describe('PUT /api/projects/:id/execution/dependency-cache (ADR-0045)', () => {
  it('switches the cache off and on for a docker project, keeping the rest of the setting', async () => {
    const { s, repo, path } = await board();
    repo.projectExecution.upsert(s.project.id, DOCKER);
    const before = await s.get(`/api/projects/${s.project.id}/harness`);
    expect(HarnessStatusDtoSchema.parse(before.body).execution).toMatchObject({
      backend: 'docker',
      cacheDeps: true,
    });

    const off = await s.send('put', path, { enabled: false });
    expect(off.status).toBe(200);
    expect(HarnessStatusDtoSchema.parse(off.body).execution).toMatchObject({
      backend: 'docker',
      image: 'acp-test/image:1',
      cacheDeps: false,
    });
    expect(repo.projectExecution.get(s.project.id).settings).toEqual({
      ...DOCKER,
      cacheDeps: false,
    });
    // The next status read says so as well, not an older cached answer.
    expect(
      HarnessStatusDtoSchema.parse((await s.get(`/api/projects/${s.project.id}/harness`)).body)
        .execution,
    ).toMatchObject({
      cacheDeps: false,
    });

    const on = await s.send('put', path, { enabled: true });
    expect(HarnessStatusDtoSchema.parse(on.body).execution).toMatchObject({ cacheDeps: true });
    expect(repo.projectExecution.get(s.project.id).settings).toMatchObject({ cacheDeps: true });
  });

  it('is refused for a project on the host, and changes nothing', async () => {
    const { s, repo, path } = await board();
    expectError(await s.send('put', path, { enabled: false }), 409, 'not_docker');
    expect(repo.projectExecution.get(s.project.id).settings).toEqual({ backend: 'host' });
  });

  it('needs the CSRF token, a closed body and a known project', async () => {
    const { s, repo, path } = await board();
    repo.projectExecution.upsert(s.project.id, DOCKER);
    expectError(await request(s.app).put(path).send({ enabled: false }), 403, 'csrf_missing');
    for (const body of [{}, { enabled: 'no' }, { enabled: false, image: 'evil:1' }, []]) {
      const res = await s.send('put', path, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect(repo.projectExecution.get(s.project.id).settings).toEqual(DOCKER);
    expect(
      (await s.send('put', '/api/projects/nope/execution/dependency-cache', { enabled: true }))
        .status,
    ).toBe(404);
  });
});

describe('removing a project removes its cache volumes (ADR-0045 §4)', () => {
  const removalDeps = (
    s: Awaited<ReturnType<typeof setupBoard>>,
    depCache: NonNullable<Parameters<typeof createProjectRemovalService>[0]['depCache']>,
  ) =>
    createProjectRemovalService({
      db: s.db,
      repos: s.repos,
      control: s.control,
      checks: s.checks,
      depCache,
      dataDir: s.dataDir,
      logger: { log() {} },
      publish: () => undefined,
    });

  it('asks before the records go and removes after, only when the project may have volumes', async () => {
    const s = await setupBoard();
    const order: string[] = [];
    const service = removalDeps(s, {
      mayHaveVolumes: (id) => (order.push(`ask ${id}`), true),
      removeForProject: (id) => {
        // By now the project's records are gone, as is its execution setting.
        order.push(`remove ${id} ${s.repos.projects.getById(id) === undefined ? 'gone' : 'there'}`);
        return Promise.resolve();
      },
    });
    await service.remove(s.project.id);
    expect(order).toEqual([`ask ${s.project.id}`, `remove ${s.project.id} gone`]);
  });

  it('does not touch Docker for a project that never had volumes', async () => {
    const s = await setupBoard();
    const removeForProject = vi.fn(() => Promise.resolve());
    const service = removalDeps(s, { mayHaveVolumes: () => false, removeForProject });
    await service.remove(s.project.id);
    expect(removeForProject).not.toHaveBeenCalled();
  });

  it('still removes the project when its volumes cannot be removed', async () => {
    const s = await setupBoard();
    const service = removalDeps(s, {
      mayHaveVolumes: () => true,
      removeForProject: () => Promise.reject(new Error('docker is down')),
    });
    await service.remove(s.project.id);
    expect(s.repos.projects.getById(s.project.id)).toBeUndefined();
  });
});
