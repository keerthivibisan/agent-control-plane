import { join } from 'node:path';
import { DEFAULT_EXECUTION_LIMITS, type ExecutionSettings, type Project } from '@acp/core';
import { createRepositories, createWorkspaceRepositories, openDatabase } from '@acp/db';
import { afterEach, describe, expect, it } from 'vitest';
import { createProjectHarness } from '../../src/board/harness.js';
import type { DockerAvailability, DockerClient } from '../../src/harness/index.js';
import { silentLogger } from '../../src/logger.js';
import { tempDir, write } from '../workspace/helpers.js';

/*
 * ADR-0041: the harness status says where the checks run and, for docker, whether they can run
 * now. A fake Docker client; synthetic paths only.
 */

const MANIFEST = {
  version: 1,
  checks: [{ id: 'test', name: 'Test', argv: ['pnpm', 'test'], timeoutSec: 60, required: true }],
};
const DOCKER: ExecutionSettings = {
  backend: 'docker',
  image: 'acp-test/image:1',
  limits: DEFAULT_EXECUTION_LIMITS,
  network: 'none',
};

const closers: (() => void)[] = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
});

function fakeDocker(
  up: DockerAvailability,
  image: 'present' | 'missing' | 'unavailable' = 'present',
) {
  const calls: string[] = [];
  const docker: DockerClient = {
    available: () => (calls.push('available'), Promise.resolve(up)),
    imageExists: (name) => (calls.push(`image ${name}`), Promise.resolve(image)),
    kill: () => Promise.resolve(true),
    remove: () => Promise.resolve(true),
    sweep: () => Promise.resolve({ removed: 0 }),
    prepareDepVolume: () => Promise.resolve(false),
    sweepDepVolumes: () => Promise.resolve({ removed: [] }),
    removeDepVolumes: () => Promise.resolve({ removed: [] }),
  };
  return { docker, calls };
}

function setup(options: { execution?: ExecutionSettings; docker?: DockerClient } = {}) {
  const db = openDatabase(join(tempDir(), 'acp.sqlite'));
  closers.push(() => db.close());
  const root = tempDir('acp-harness-');
  write(root, '.acp/harness.json', JSON.stringify(MANIFEST));
  const repos = createRepositories(db);
  const project: Project = repos.projects.insert({ name: 'web', rootPath: root });
  const harness = createProjectHarness({
    repos,
    workspace: createWorkspaceRepositories(db),
    now: () => new Date('2026-12-20T10:00:00.000Z'),
    logger: silentLogger,
    ...(options.execution && { execution: () => options.execution as ExecutionSettings }),
    ...(options.docker && { docker: options.docker }),
  });
  return { harness, project };
}

describe('harness status execution (ADR-0041)', () => {
  it('says host by default and never asks Docker', async () => {
    const { docker, calls } = fakeDocker({ ok: true, version: '29' });
    const { harness, project } = setup({ docker });
    const status = await harness.status(project);
    expect(status).toMatchObject({ state: 'ready', problems: [], execution: { backend: 'host' } });
    expect(calls).toEqual([]);
  });

  it('says docker and ready when Docker answers and the image is present', async () => {
    const { docker, calls } = fakeDocker({ ok: true, version: '29' });
    const { harness, project } = setup({ execution: DOCKER, docker });
    const status = await harness.status(project);
    expect(status.execution).toEqual({
      backend: 'docker',
      image: 'acp-test/image:1',
      cacheDeps: true,
      ready: true,
    });
    expect(status.problems).toEqual([]);
    expect(calls).toEqual(['available', 'image acp-test/image:1']);
  });

  it('says whether the dependency cache is on (ADR-0045), and follows a change at once', async () => {
    const { docker } = fakeDocker({ ok: true, version: '29' });
    let current: ExecutionSettings = DOCKER;
    const db = openDatabase(join(tempDir(), 'acp.sqlite'));
    closers.push(() => db.close());
    const root = tempDir('acp-harness-');
    write(root, '.acp/harness.json', JSON.stringify(MANIFEST));
    const repos = createRepositories(db);
    const project = repos.projects.insert({ name: 'web', rootPath: root });
    const harness = createProjectHarness({
      repos,
      workspace: createWorkspaceRepositories(db),
      now: () => new Date('2026-12-20T10:00:00.000Z'),
      logger: silentLogger,
      docker,
      execution: () => current,
    });
    expect((await harness.status(project)).execution).toMatchObject({ cacheDeps: true });
    current = { ...DOCKER, cacheDeps: false };
    // Within the status cache window, but the switch is shown as it is now.
    expect((await harness.status(project)).execution).toMatchObject({ cacheDeps: false });
    current = { ...DOCKER, cacheDeps: true };
    expect((await harness.status(project)).execution).toMatchObject({ cacheDeps: true });
  });

  it('says why not when Docker is down, as a problem too; the harness state is unchanged', async () => {
    const { docker } = fakeDocker({ ok: false, reason: 'Docker is installed but not running.' });
    const { harness, project } = setup({ execution: DOCKER, docker });
    const status = await harness.status(project);
    expect(status.state).toBe('ready');
    expect(status.execution).toMatchObject({ backend: 'docker', ready: false });
    const problem = status.execution?.backend === 'docker' ? status.execution.problem : undefined;
    expect(problem).toContain('not running');
    expect(status.problems).toEqual([problem]);
  });

  it('says the image is missing', async () => {
    const { docker } = fakeDocker({ ok: true, version: '29' }, 'missing');
    const { harness, project } = setup({ execution: DOCKER, docker });
    const status = await harness.status(project);
    expect(status.execution).toMatchObject({ ready: false });
    expect(status.problems.join(' ')).toContain("'acp-test/image:1' is not on this computer");
  });

  it('is not ready when the app has no Docker client', async () => {
    const { harness, project } = setup({ execution: DOCKER });
    expect((await harness.status(project)).execution).toMatchObject({ ready: false });
  });

  it('asks Docker again only after the cache or on a fresh read; reading the manifest never asks', async () => {
    const { docker, calls } = fakeDocker({ ok: true, version: '29' });
    const { harness, project } = setup({ execution: DOCKER, docker });
    await harness.status(project);
    await harness.status(project);
    await harness.read(project);
    await harness.agentSetup(project.id);
    expect(calls.filter((c) => c === 'available')).toHaveLength(1);
    await harness.status(project, { fresh: true });
    expect(calls.filter((c) => c === 'available')).toHaveLength(2);
  });

  it('claims no backend and says why when the setting cannot be read', async () => {
    const { docker, calls } = fakeDocker({ ok: true, version: '29' });
    const db = openDatabase(join(tempDir(), 'acp.sqlite'));
    closers.push(() => db.close());
    const root = tempDir('acp-harness-');
    write(root, '.acp/harness.json', JSON.stringify(MANIFEST));
    const repos = createRepositories(db);
    const project = repos.projects.insert({ name: 'web', rootPath: root });
    const harness = createProjectHarness({
      repos,
      workspace: createWorkspaceRepositories(db),
      now: () => new Date('2026-12-20T10:00:00.000Z'),
      logger: silentLogger,
      docker,
      execution: () => {
        throw new Error('corrupt row');
      },
    });
    const status = await harness.status(project);
    expect(status).not.toHaveProperty('execution');
    expect(status.problems).toEqual([
      "The project's execution setting could not be read, so its checks cannot run.",
    ]);
    expect(calls).toEqual([]);
  });
});
