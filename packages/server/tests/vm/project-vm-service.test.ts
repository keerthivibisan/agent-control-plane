import { existsSync, mkdirSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ProjectVmDtoSchema } from '@acp/core/api';
import { HttpError } from '../../src/errors.js';
import { MIN_FREE_BYTES } from '../../src/vm/project-vm-service.js';
import { GIB, OTHER, PROJECT, setupVm, tempFolder, type VmHarness } from './fakes.js';

/*
 * ADR-0043 (proposed): the project VM service over a fake repository and a scripted sbx client.
 * Synthetic data only; no real `sbx`, `docker` or user folder.
 */

async function failure(promise: Promise<unknown>): Promise<HttpError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(HttpError);
    return error as HttpError;
  }
  throw new Error('expected the call to fail');
}

async function rejects(promise: Promise<unknown>, status: number, code: string) {
  const error = await failure(promise);
  expect({ status: error.status, code: error.code }).toEqual({ status, code });
  return error;
}

/** A project with a recorded VM that exists in sbx, in the given state. */
function withVm(h: VmHarness, projectId = PROJECT, status: 'running' | 'stopped' = 'running') {
  const folder = join(h.projectsDir, projectId);
  mkdirSync(folder, { recursive: true });
  const workspace = realpathSync(folder);
  const name = h.nameOf(projectId);
  h.repo.insert({ projectId, name, memoryMiB: 3072, workspace });
  h.sbx.add(name, status, [workspace]);
  return { name, workspace };
}

const nonList = (h: VmHarness) => h.sbx.calls.filter((c) => c !== 'list' && c !== 'available');

describe('status', () => {
  it('404s for an unknown project', async () => {
    const h = setupVm();
    await rejects(h.service.status('nope'), 404, 'not_found');
  });

  it('is absent with no record and no sandbox, and the DTO is valid', async () => {
    const h = setupVm();
    const dto = await h.service.status(PROJECT);
    expect(ProjectVmDtoSchema.parse(dto)).toEqual({
      projectId: PROJECT,
      name: 'acp-p-p-111',
      status: 'absent',
      memoryMiB: null,
      createdAt: null,
      lastError: null,
      busy: false,
      sbx: { available: true, version: '0.99.0', problem: null },
    });
  });

  it('maps running and stopped from sbx, with memory and time from the record', async () => {
    const h = setupVm({ deps: { statusCacheMs: 0 } });
    withVm(h, PROJECT, 'running');
    expect(await h.service.status(PROJECT)).toMatchObject({
      status: 'running',
      memoryMiB: 3072,
      createdAt: '2026-12-22T10:00:00.000Z',
    });
    h.sbx.sandboxes.set('acp-p-p-111', {
      ...h.sbx.sandboxes.get('acp-p-p-111')!,
      status: 'paused',
    });
    expect((await h.service.status(PROJECT)).status).toBe('stopped');
  });

  it('is absent when the record exists but sbx has no such sandbox (removed outside the app)', async () => {
    const h = setupVm();
    withVm(h);
    h.sbx.sandboxes.clear();
    expect(await h.service.status(PROJECT)).toMatchObject({ status: 'absent', memoryMiB: 3072 });
  });

  it('shows the record’s last error', async () => {
    const h = setupVm();
    withVm(h);
    h.repo.setLastError(PROJECT, 'The VM could not be started.');
    expect((await h.service.status(PROJECT)).lastError).toBe('The VM could not be started.');
  });

  it('is unavailable when sbx is not installed', async () => {
    const h = setupVm();
    h.sbx.fail.available = 'not-installed';
    const dto = await h.service.status(PROJECT);
    expect(dto.status).toBe('unavailable');
    expect(dto.sbx).toEqual({ available: false, version: null, problem: 'sbx is not installed.' });
  });

  it('is unavailable when the list fails, with a fixed sentence and no sbx output', async () => {
    const h = setupVm();
    h.sbx.fail.list = 'bad-output';
    const dto = await h.service.status(PROJECT);
    expect(dto.status).toBe('unavailable');
    expect(dto.sbx).toEqual({
      available: false,
      version: '0.99.0',
      problem: 'Docker Sandboxes (sbx) answered in a format this app does not know.',
    });
  });

  it('shows creating and busy while a create runs, and is never blocked by it', async () => {
    const h = setupVm();
    const release = h.sbx.hold('create');
    const creating = h.service.create(PROJECT, {});
    await waitFor(() => h.sbx.calls.includes('create acp-p-p-111'));
    const during = await h.service.status(PROJECT);
    expect(during).toMatchObject({ status: 'creating', busy: true });
    release();
    const done = await creating;
    expect(done).toMatchObject({ status: 'running', busy: false });
  });

  it('shows busy while a stop runs', async () => {
    const h = setupVm();
    withVm(h);
    const release = h.sbx.hold('stop');
    const stopping = h.service.stop(PROJECT);
    await waitFor(() => h.sbx.calls.some((c) => c.startsWith('stop')));
    expect(await h.service.status(PROJECT)).toMatchObject({ status: 'running', busy: true });
    release();
    expect(await stopping).toMatchObject({ status: 'stopped', busy: false });
  });

  it('reuses the list for statusCacheMs and asks again after it or after an action', async () => {
    const h = setupVm();
    const lists = () => h.sbx.calls.filter((c) => c === 'list').length;
    await h.service.status(PROJECT);
    await h.service.status(PROJECT);
    expect(lists()).toBe(1);
    h.clock.now = new Date(h.clock.now.getTime() + 2_001);
    await h.service.status(PROJECT);
    expect(lists()).toBe(2);
    withVm(h);
    await h.service.stop(PROJECT); // the status after the action asks again
    expect(lists()).toBe(3);
  });

  it('reuses the answer of `sbx version` for 30 seconds', async () => {
    const h = setupVm({ deps: { statusCacheMs: 0 } });
    const versions = () => h.sbx.calls.filter((c) => c === 'available').length;
    await h.service.status(PROJECT);
    await h.service.status(PROJECT);
    expect(versions()).toBe(1);
    h.clock.now = new Date(h.clock.now.getTime() + 30_001);
    await h.service.status(PROJECT);
    expect(versions()).toBe(2);
  });
});

describe('create', () => {
  it('makes the 0700 folder, creates the VM with its real path and records it', async () => {
    const h = setupVm();
    const dto = await h.service.create(PROJECT, { memoryMiB: 2048 });
    const folder = join(h.projectsDir, PROJECT);
    expect(statSync(folder).mode & 0o777).toBe(0o700);
    expect(statSync(h.projectsDir).mode & 0o777).toBe(0o700);
    const workspace = realpathSync(folder);
    expect(h.sbx.sandboxes.get('acp-p-p-111')).toMatchObject({
      memoryMiB: 2048,
      workspaces: [workspace],
    });
    expect(h.repo.get(PROJECT)).toMatchObject({
      name: 'acp-p-p-111',
      memoryMiB: 2048,
      workspace,
      lastError: null,
    });
    expect(ProjectVmDtoSchema.parse(dto)).toMatchObject({
      status: 'running',
      memoryMiB: 2048,
      busy: false,
    });
  });

  it('defaults the memory to 3 GiB', async () => {
    const h = setupVm();
    await h.service.create(PROJECT, {});
    expect(h.repo.get(PROJECT)?.memoryMiB).toBe(3072);
  });

  it('400s for a memory size out of range, before anything runs', async () => {
    const h = setupVm();
    await rejects(h.service.create(PROJECT, { memoryMiB: 100 }), 400, 'invalid_request');
    await rejects(h.service.create(PROJECT, { memoryMiB: 99_999 }), 400, 'invalid_request');
    expect(h.sbx.calls).toEqual([]);
    expect(existsSync(h.projectsDir)).toBe(false);
  });

  it('404s for an unknown project', async () => {
    const h = setupVm();
    await rejects(h.service.create('nope', {}), 404, 'not_found');
    expect(h.sbx.calls).toEqual([]);
  });

  it('409 vm_exists when a record exists', async () => {
    const h = setupVm();
    withVm(h);
    await rejects(h.service.create(PROJECT, {}), 409, 'vm_exists');
    expect(nonList(h)).toEqual([]);
  });

  it('409 vm_exists when a live sandbox has the name but there is no record', async () => {
    const h = setupVm();
    h.sbx.add('acp-p-p-111', 'stopped', ['/elsewhere']);
    await rejects(h.service.create(PROJECT, {}), 409, 'vm_exists');
    expect(nonList(h)).toEqual([]);
  });

  it('503 sbx_unavailable when sbx is not installed, and when the list fails', async () => {
    const h = setupVm();
    h.sbx.fail.available = 'not-installed';
    await rejects(h.service.create(PROJECT, {}), 503, 'sbx_unavailable');
    const g = setupVm();
    g.sbx.fail.list = 'timeout';
    await rejects(g.service.create(PROJECT, {}), 503, 'sbx_unavailable');
    expect(nonList(g)).toEqual([]);
    expect(g.repo.get(PROJECT)).toBeUndefined();
  });

  it('409 vm_disk_low under 10 GiB free, and when the disk cannot be read', async () => {
    const h = setupVm();
    h.disk.free = MIN_FREE_BYTES - 1;
    await rejects(h.service.create(PROJECT, {}), 409, 'vm_disk_low');
    h.disk.free = new Error('statfs failed');
    await rejects(h.service.create(PROJECT, {}), 409, 'vm_disk_low');
    expect(nonList(h)).toEqual([]);
    expect(existsSync(join(h.projectsDir, PROJECT))).toBe(false);
    h.disk.free = MIN_FREE_BYTES; // exactly enough
    await h.service.create(PROJECT, {});
    expect(h.repo.get(PROJECT)).toBeDefined();
  });

  it('uses 10 GiB as the limit', () => {
    expect(MIN_FREE_BYTES).toBe(10 * GIB);
  });

  it('refuses a projects folder that is a symbolic link', async () => {
    const h = setupVm();
    const outside = tempFolder('acp-vm-outside-');
    symlinkSync(outside, h.projectsDir);
    await rejects(h.service.create(PROJECT, {}), 409, 'vm_folder_unsafe');
    expect(nonList(h)).toEqual([]);
    expect(existsSync(join(outside, PROJECT))).toBe(false);
  });

  it('refuses a project folder that is a symbolic link, and one that is a file', async () => {
    const h = setupVm();
    const outside = tempFolder('acp-vm-outside-');
    mkdirSync(h.projectsDir, { recursive: true });
    symlinkSync(outside, join(h.projectsDir, PROJECT));
    await rejects(h.service.create(PROJECT, {}), 409, 'vm_folder_unsafe');
    writeFileSync(join(h.projectsDir, OTHER), 'x');
    await rejects(h.service.create(OTHER, {}), 409, 'vm_folder_unsafe');
    expect(nonList(h)).toEqual([]);
    expect(h.repo.list()).toEqual([]);
  });

  it('uses an existing real project folder', async () => {
    const h = setupVm();
    mkdirSync(join(h.projectsDir, PROJECT), { recursive: true });
    writeFileSync(join(h.projectsDir, PROJECT, 'keep.txt'), 'x');
    await h.service.create(PROJECT, {});
    expect(existsSync(join(h.projectsDir, PROJECT, 'keep.txt'))).toBe(true);
  });

  it('a failed create leaves no record, removes the half-made VM and says so with a fixed sentence', async () => {
    const h = setupVm();
    h.sbx.fail.create = 'exit';
    // A real `sbx create` can fail after it made the VM: it is then in the list, with no record.
    h.sbx.leaveOnCreateFail = true;
    const error = await rejects(h.service.create(PROJECT, {}), 502, 'vm_create_failed');
    expect(error.message).toBe(
      'The VM could not be created. Docker Sandboxes (sbx) reported an error.',
    );
    expect(h.repo.get(PROJECT)).toBeUndefined();
    expect(h.sbx.calls).toContain('remove acp-p-p-111');
    // The leftover entry is gone because `remove` ran for that name, not because it never existed.
    expect(h.sbx.calls.indexOf('create acp-p-p-111')).toBeLessThan(
      h.sbx.calls.indexOf('remove acp-p-p-111'),
    );
    expect(h.sbx.sandboxes.has('acp-p-p-111')).toBe(false);
    expect(await h.service.status(PROJECT)).toMatchObject({ status: 'absent', busy: false });
    // Only the failure kind is logged.
    expect(h.logs.find((l) => l.message === 'project vm: create failed')?.fields).toEqual({
      projectId: PROJECT,
      failure: 'exit',
    });
  });

  it('removes the VM again when the record cannot be inserted (the project went away)', async () => {
    const h = setupVm();
    h.repo.known.delete(PROJECT);
    await expect(h.service.create(PROJECT, {})).rejects.toThrow('not_found');
    expect(h.sbx.calls).toContain('remove acp-p-p-111');
    expect(h.sbx.sandboxes.size).toBe(0);
  });

  it('stops the other running VMs that have a record, and nothing else', async () => {
    const h = setupVm({ projectIds: [PROJECT, OTHER, 'p-333', 'p-444'] });
    withVm(h, OTHER, 'running');
    withVm(h, 'p-333', 'stopped');
    // Running, but not one this app has a record of: never touched.
    h.sbx.add('acp-p-stranger', 'running', ['/somewhere']);
    h.sbx.add('my-own-sandbox', 'running', ['/somewhere']);
    await h.service.create(PROJECT, {});
    expect(nonList(h)).toEqual(['stop acp-p-p-222', 'create acp-p-p-111']);
    expect(h.sbx.sandboxes.get('acp-p-p-222')?.status).toBe('stopped');
    expect(h.sbx.sandboxes.get('acp-p-stranger')?.status).toBe('running');
  });

  it('also stops a running ACP-owned VM that has no record, and no other kind of sandbox', async () => {
    const h = setupVm();
    const real = realpathSync(h.dataDir);
    // A leftover of a crash: the right name, one workspace in this data folder, no record.
    h.sbx.add('acp-p-leftover', 'running', [join(real, 'projects', 'leftover')]);
    // Not ours: two workspaces, a workspace in another data folder, and another id's folder.
    h.sbx.add('acp-p-two', 'running', [join(real, 'projects', 'two'), '/elsewhere']);
    h.sbx.add('acp-p-abroad', 'running', ['/Users/someone/.agent-control-plane/projects/abroad']);
    h.sbx.add('acp-p-swapped', 'running', [join(real, 'projects', 'other-id')]);
    mkdirSync(h.projectsDir, { recursive: true });
    await h.service.create(PROJECT, {});
    expect(nonList(h)).toEqual(['stop acp-p-leftover', 'create acp-p-p-111']);
    expect(h.sbx.sandboxes.get('acp-p-leftover')?.status).toBe('stopped');
    for (const name of ['acp-p-two', 'acp-p-abroad', 'acp-p-swapped']) {
      expect(h.sbx.sandboxes.get(name)?.status).toBe('running');
    }
  });

  it('start also stops a running ACP-owned VM that has no record', async () => {
    const h = setupVm();
    const real = realpathSync(h.dataDir);
    withVm(h, PROJECT, 'stopped');
    h.sbx.add('acp-p-leftover', 'running', [join(real, 'projects', 'leftover')]);
    await h.service.start(PROJECT);
    expect(nonList(h)).toEqual(['stop acp-p-leftover', 'start acp-p-p-111']);
  });

  it('does not create when another VM cannot be stopped', async () => {
    const h = setupVm();
    withVm(h, OTHER, 'running');
    h.sbx.fail.stop = 'timeout';
    await rejects(h.service.create(PROJECT, {}), 502, 'vm_stop_failed');
    expect(h.sbx.calls.some((c) => c.startsWith('create'))).toBe(false);
    expect(h.repo.get(PROJECT)).toBeUndefined();
  });
});

describe('the busy lock', () => {
  it('answers 409 vm_busy to a second action on the project, then releases', async () => {
    const h = setupVm();
    const release = h.sbx.hold('create');
    const first = h.service.create(PROJECT, {});
    await waitFor(() => h.sbx.calls.includes('create acp-p-p-111'));
    await rejects(h.service.create(PROJECT, {}), 409, 'vm_busy');
    await rejects(h.service.start(PROJECT), 409, 'vm_busy');
    await rejects(h.service.stop(PROJECT), 409, 'vm_busy');
    await rejects(h.service.remove(PROJECT), 409, 'vm_busy');
    release();
    await first;
    await h.service.stop(PROJECT); // free again
  });

  it('releases the lock after a failure', async () => {
    const h = setupVm();
    h.sbx.fail.create = 'spawn';
    await rejects(h.service.create(PROJECT, {}), 502, 'vm_create_failed');
    delete h.sbx.fail.create;
    await h.service.create(PROJECT, {});
    expect(h.repo.get(PROJECT)).toBeDefined();
  });

  it('keeps another project from creating or starting while one is being created or started', async () => {
    const h = setupVm();
    withVm(h, OTHER, 'stopped');
    const release = h.sbx.hold('create');
    const first = h.service.create(PROJECT, {});
    await waitFor(() => h.sbx.calls.includes('create acp-p-p-111'));
    await rejects(h.service.start(OTHER), 409, 'vm_busy');
    await rejects(
      (async () => {
        // A third project would be refused the same way.
        h.projectIds.add('p-333');
        h.repo.known.add('p-333');
        return h.service.create('p-333', {});
      })(),
      409,
      'vm_busy',
    );
    release();
    await first;
  });

  it('lets a stop or a remove of another project run meanwhile', async () => {
    const h = setupVm();
    withVm(h, OTHER, 'running');
    const release = h.sbx.hold('create');
    const first = h.service.create(PROJECT, {});
    await waitFor(() => h.sbx.calls.includes('create acp-p-p-111'));
    expect((await h.service.stop(OTHER)).status).toBe('stopped');
    release();
    await first;
  });
});

describe('start', () => {
  it('404 vm_absent without a record, and 404 for an unknown project', async () => {
    const h = setupVm();
    await rejects(h.service.start(PROJECT), 404, 'vm_absent');
    await rejects(h.service.start('nope'), 404, 'not_found');
    expect(nonList(h)).toEqual([]);
  });

  it('503 sbx_unavailable when sbx cannot be asked', async () => {
    const h = setupVm();
    withVm(h, PROJECT, 'stopped');
    h.sbx.fail.available = 'not-installed';
    await rejects(h.service.start(PROJECT), 503, 'sbx_unavailable');
  });

  it('stops the other running VM first, then starts, and clears the last error', async () => {
    const h = setupVm();
    withVm(h, OTHER, 'running');
    withVm(h, PROJECT, 'stopped');
    h.repo.setLastError(PROJECT, 'The VM could not be started.');
    const dto = await h.service.start(PROJECT);
    expect(nonList(h)).toEqual(['stop acp-p-p-222', 'start acp-p-p-111']);
    expect(dto).toMatchObject({ status: 'running', lastError: null });
    expect(h.repo.get(PROJECT)?.lastError).toBeNull();
  });

  it('does not stop its own VM, and asks sbx for a fresh list even right after a status', async () => {
    const h = setupVm();
    withVm(h, PROJECT, 'stopped');
    withVm(h, OTHER, 'stopped');
    await h.service.status(PROJECT); // caches a list in which OTHER is stopped
    h.sbx.sandboxes.set('acp-p-p-222', {
      ...h.sbx.sandboxes.get('acp-p-p-222')!,
      status: 'running',
    });
    await h.service.start(PROJECT);
    expect(nonList(h)).toEqual(['stop acp-p-p-222', 'start acp-p-p-111']);
  });

  it('502 vm_start_failed sets the last error to the app’s own sentence', async () => {
    const h = setupVm();
    withVm(h, PROJECT, 'stopped');
    h.sbx.fail.start = 'timeout';
    await rejects(h.service.start(PROJECT), 502, 'vm_start_failed');
    expect(h.repo.get(PROJECT)?.lastError).toBe(
      'The VM could not be started. Docker Sandboxes (sbx) did not answer in time.',
    );
    expect((await h.service.status(PROJECT)).lastError).toContain('could not be started');
  });

  it('502 vm_stop_failed when the other VM cannot be stopped, and does not start', async () => {
    const h = setupVm();
    withVm(h, OTHER, 'running');
    withVm(h, PROJECT, 'stopped');
    h.sbx.fail.stop = 'exit';
    await rejects(h.service.start(PROJECT), 502, 'vm_stop_failed');
    expect(h.sbx.calls.some((c) => c.startsWith('start'))).toBe(false);
  });
});

describe('stop and remove', () => {
  it('stop: 404 vm_absent without a record; success; 502 vm_stop_failed with the last error', async () => {
    const h = setupVm();
    await rejects(h.service.stop(PROJECT), 404, 'vm_absent');
    withVm(h);
    expect((await h.service.stop(PROJECT)).status).toBe('stopped');
    h.sbx.fail.stop = 'exit';
    await rejects(h.service.stop(PROJECT), 502, 'vm_stop_failed');
    expect(h.repo.get(PROJECT)?.lastError).toBe(
      'The VM could not be stopped. Docker Sandboxes (sbx) reported an error.',
    );
  });

  it('remove: removes the VM and the record, and keeps the project folder', async () => {
    const h = setupVm();
    const { workspace } = withVm(h);
    writeFileSync(join(workspace, 'work.txt'), 'x');
    const dto = await h.service.remove(PROJECT);
    expect(dto).toMatchObject({ status: 'absent', memoryMiB: null });
    expect(h.repo.get(PROJECT)).toBeUndefined();
    expect(h.sbx.sandboxes.size).toBe(0);
    expect(existsSync(join(workspace, 'work.txt'))).toBe(true);
  });

  it('remove: 404 vm_absent without a record', async () => {
    const h = setupVm();
    await rejects(h.service.remove(PROJECT), 404, 'vm_absent');
    await rejects(h.service.remove('nope'), 404, 'not_found');
  });

  it('remove: 502 vm_remove_failed keeps the record', async () => {
    const h = setupVm();
    withVm(h);
    h.sbx.fail.remove = 'timeout';
    await rejects(h.service.remove(PROJECT), 502, 'vm_remove_failed');
    expect(h.repo.get(PROJECT)).toBeDefined();
    expect(h.repo.get(PROJECT)?.lastError).toContain('could not be removed');
  });
});

describe('removeForProject', () => {
  it('removes the VM by name (record or not), the record and the real project folder', async () => {
    const h = setupVm();
    const { workspace } = withVm(h);
    writeFileSync(join(workspace, 'work.txt'), 'x');
    await h.service.removeForProject(PROJECT, []);
    expect(h.sbx.calls).toContain('remove acp-p-p-111');
    expect(h.repo.get(PROJECT)).toBeUndefined();
    expect(existsSync(workspace)).toBe(false);
    expect(existsSync(h.projectsDir)).toBe(true);
    // Another project's folder stays.
    mkdirSync(join(h.projectsDir, OTHER), { recursive: true });
    await h.service.removeForProject(PROJECT, []);
    expect(existsSync(join(h.projectsDir, OTHER))).toBe(true);
  });

  it('removes an ACP-owned VM that has no record', async () => {
    const h = setupVm();
    mkdirSync(join(h.projectsDir, PROJECT), { recursive: true });
    h.sbx.add('acp-p-p-111', 'running', [realpathSync(join(h.projectsDir, PROJECT))]);
    await h.service.removeForProject(PROJECT, []);
    expect(h.sbx.sandboxes.size).toBe(0);
    expect(existsSync(join(h.projectsDir, PROJECT))).toBe(false);
  });

  it('removes the VM of a record without asking whose workspace it has', async () => {
    const h = setupVm();
    withVm(h);
    h.sbx.sandboxes.set('acp-p-p-111', {
      ...h.sbx.sandboxes.get('acp-p-p-111')!,
      workspaces: ['/moved', '/elsewhere'],
    });
    await h.service.removeForProject(PROJECT, []);
    expect(h.sbx.sandboxes.size).toBe(0);
  });

  it('leaves a sandbox that only has the name: no record, and not ACP-owned', async () => {
    const real = (h: VmHarness) => realpathSync(h.dataDir);
    const lookalikes: [string, (h: VmHarness) => string[]][] = [
      ['a workspace elsewhere', () => ['/x']],
      ['another data folder', () => ['/Users/someone/.agent-control-plane/projects/p-111']],
      ['a second workspace', (h) => [join(real(h), 'projects', PROJECT), '/x']],
      ['no workspace', () => []],
      ['another id’s folder', (h) => [join(real(h), 'projects', OTHER)]],
      ['the projects folder itself', (h) => [join(real(h), 'projects')]],
    ];
    for (const [label, workspaces] of lookalikes) {
      const h = setupVm();
      mkdirSync(join(h.projectsDir, PROJECT), { recursive: true });
      h.sbx.add('acp-p-p-111', 'running', workspaces(h));
      await h.service.removeForProject(PROJECT, []);
      expect(h.sbx.calls, label).not.toContain('remove acp-p-p-111');
      expect(h.sbx.sandboxes.has('acp-p-p-111'), label).toBe(true);
      expect(h.logs.find((l) => l.message.includes('not ours'))?.fields, label).toEqual({
        projectId: PROJECT,
      });
      expect(
        h.logs.find((l) => l.message === 'project vm removed with its project')?.fields,
        label,
      ).toMatchObject({ vm: 'skipped' });
    }
  });

  it('leaves a same-named sandbox whose project folder is now a symbolic link', async () => {
    const h = setupVm();
    const outside = tempFolder('acp-vm-outside-');
    mkdirSync(h.projectsDir, { recursive: true });
    symlinkSync(outside, join(h.projectsDir, PROJECT));
    // sbx recorded the path as it was before the folder was swapped for a link.
    h.sbx.add('acp-p-p-111', 'running', [join(realpathSync(h.projectsDir), PROJECT)]);
    await h.service.removeForProject(PROJECT, []);
    expect(h.sbx.sandboxes.has('acp-p-p-111')).toBe(true);
    expect(existsSync(outside)).toBe(true);
  });

  it('leaves a same-named sandbox, with no record, when the projects folder is a symbolic link', async () => {
    const h = setupVm();
    const other = tempFolder('acp-vm-other-data-');
    mkdirSync(join(other, PROJECT));
    symlinkSync(other, h.projectsDir);
    h.sbx.add('acp-p-p-111', 'running', [join(realpathSync(other), PROJECT)]);
    await h.service.removeForProject(PROJECT, []);
    expect(h.sbx.calls).not.toContain('remove acp-p-p-111');
    expect(existsSync(join(other, PROJECT))).toBe(true);
  });

  describe('the protect list', () => {
    /** One project with a VM and a work file; returns what the test needs to look at. */
    function protectedCase() {
      const h = setupVm();
      const { workspace } = withVm(h);
      writeFileSync(join(workspace, 'work.txt'), 'x');
      return { h, workspace };
    }

    it('keeps the folder when a protected path is the folder, contains it or lies inside it', async () => {
      const cases = (workspace: string, projects: string) => ({
        equal: [workspace],
        contains: [projects],
        inside: [join(workspace, 'repo')],
      });
      for (const kind of ['equal', 'contains', 'inside'] as const) {
        const { h, workspace } = protectedCase();
        const protect = cases(workspace, realpathSync(h.projectsDir))[kind];
        await h.service.removeForProject(PROJECT, protect);
        // The VM and its record still go; only the folder is spared.
        expect(h.sbx.sandboxes.size, kind).toBe(0);
        expect(h.repo.get(PROJECT), kind).toBeUndefined();
        expect(existsSync(join(workspace, 'work.txt')), kind).toBe(true);
        expect(
          h.logs.find((l) => l.message === 'project vm removed with its project')?.fields,
          kind,
        ).toMatchObject({ folder: 'refused' });
      }
    });

    it('resolves a protected path that is a symbolic link to the folder', async () => {
      const { h, workspace } = protectedCase();
      const link = join(tempFolder('acp-vm-link-'), 'repo-link');
      symlinkSync(workspace, link);
      await h.service.removeForProject(PROJECT, [link]);
      expect(existsSync(join(workspace, 'work.txt'))).toBe(true);
    });

    it('removes the folder when the protected paths are elsewhere', async () => {
      const { h, workspace } = protectedCase();
      const repo = tempFolder('acp-vm-repo-');
      await h.service.removeForProject(PROJECT, [repo, join(repo, 'x'), '/nonexistent/repo']);
      expect(existsSync(workspace)).toBe(false);
    });
  });

  describe('against an action in flight', () => {
    it('waits for a create and then removes everything it made', async () => {
      const h = setupVm();
      const release = h.sbx.hold('create');
      const creating = h.service.create(PROJECT, {});
      await waitFor(() => h.sbx.calls.includes('create acp-p-p-111'));
      const removing = h.service.removeForProject(PROJECT, []);
      // The removal has not run behind the create's back.
      await new Promise((r) => setTimeout(r, 20));
      expect(h.sbx.calls).not.toContain('remove acp-p-p-111');
      expect((await h.service.status(PROJECT)).busy).toBe(true);
      release();
      await creating;
      await removing;
      expect(h.sbx.sandboxes.size).toBe(0);
      expect(h.repo.get(PROJECT)).toBeUndefined();
      expect(existsSync(join(h.projectsDir, PROJECT))).toBe(false);
      expect((await h.service.status(PROJECT)).busy).toBe(false);
    });

    it('waits for a create that then fails, and still cleans up', async () => {
      const h = setupVm();
      const release = h.sbx.hold('create');
      h.sbx.fail.create = 'exit';
      const creating = h.service.create(PROJECT, {});
      await waitFor(() => h.sbx.calls.includes('create acp-p-p-111'));
      const removing = h.service.removeForProject(PROJECT, []);
      release();
      await rejects(creating, 502, 'vm_create_failed');
      await expect(removing).resolves.toBeUndefined();
      expect(existsSync(join(h.projectsDir, PROJECT))).toBe(false);
    });

    it('answers 409 vm_busy to every new action while it removes, then lets them be judged again', async () => {
      const h = setupVm();
      withVm(h);
      const release = h.sbx.hold('remove');
      const removing = h.service.removeForProject(PROJECT, []);
      await waitFor(() => h.sbx.calls.includes('remove acp-p-p-111'));
      expect(await h.service.status(PROJECT)).toMatchObject({ busy: true });
      await rejects(h.service.create(PROJECT, {}), 409, 'vm_busy');
      await rejects(h.service.start(PROJECT), 409, 'vm_busy');
      await rejects(h.service.stop(PROJECT), 409, 'vm_busy');
      await rejects(h.service.remove(PROJECT), 409, 'vm_busy');
      release();
      await removing;
      expect((await h.service.status(PROJECT)).busy).toBe(false);
      await rejects(h.service.start(PROJECT), 404, 'vm_absent');
    });

    it('does not keep the mark when the cleanup fails', async () => {
      const h = setupVm();
      withVm(h);
      h.sbx.explode.remove = true;
      await h.service.removeForProject(PROJECT, []);
      expect((await h.service.status(PROJECT)).busy).toBe(false);
    });
  });

  it('does not follow a symbolic link that points outside the projects folder', async () => {
    const h = setupVm();
    const outside = tempFolder('acp-vm-outside-');
    writeFileSync(join(outside, 'precious.txt'), 'x');
    mkdirSync(h.projectsDir, { recursive: true });
    symlinkSync(outside, join(h.projectsDir, PROJECT));
    await h.service.removeForProject(PROJECT, []);
    expect(existsSync(join(outside, 'precious.txt'))).toBe(true);
    expect(existsSync(outside)).toBe(true);
  });

  it('does not follow a symbolic link inside the project folder either', async () => {
    const h = setupVm();
    const outside = tempFolder('acp-vm-outside-');
    writeFileSync(join(outside, 'precious.txt'), 'x');
    mkdirSync(join(h.projectsDir, PROJECT), { recursive: true });
    symlinkSync(outside, join(h.projectsDir, PROJECT, 'link'));
    await h.service.removeForProject(PROJECT, []);
    expect(existsSync(join(h.projectsDir, PROJECT))).toBe(false);
    expect(existsSync(join(outside, 'precious.txt'))).toBe(true);
  });

  it('refuses a projects folder that is a symbolic link', async () => {
    const h = setupVm();
    const outside = tempFolder('acp-vm-outside-');
    mkdirSync(join(outside, PROJECT));
    writeFileSync(join(outside, PROJECT, 'precious.txt'), 'x');
    symlinkSync(outside, h.projectsDir);
    await h.service.removeForProject(PROJECT, []);
    expect(existsSync(join(outside, PROJECT, 'precious.txt'))).toBe(true);
  });

  it('never deletes the projects folder itself or anything for an id that is not a plain id', async () => {
    const h = setupVm();
    mkdirSync(join(h.projectsDir, 'x'), { recursive: true });
    for (const id of ['', '.', '..', '../x', 'a/b', '/']) await h.service.removeForProject(id, []);
    expect(existsSync(join(h.projectsDir, 'x'))).toBe(true);
    expect(existsSync(h.dataDir)).toBe(true);
  });

  it('never throws: sbx throws, sbx fails, the repository throws', async () => {
    const h = setupVm();
    const { workspace } = withVm(h);
    h.sbx.explode.remove = true;
    h.repo.failRemove = true;
    await expect(h.service.removeForProject(PROJECT, [])).resolves.toBeUndefined();
    // The folder was still deleted; the leftover VM is the reconcile's.
    expect(existsSync(workspace)).toBe(false);
    h.sbx.explode.remove = false;
    h.sbx.fail.remove = 'exit';
    await expect(h.service.removeForProject(PROJECT, [])).resolves.toBeUndefined();
    await expect(h.service.removeForProject('x'.repeat(200), [])).resolves.toBeUndefined();
  });
});

describe('reconcile', () => {
  it('removes only ACP-owned VMs of this data folder that have no record', async () => {
    const h = setupVm();
    const real = realpathSync(h.dataDir);
    const mine = (id: string) => [join(real, 'projects', id)];
    withVm(h, PROJECT, 'running'); // has a record: kept
    h.sbx.add('acp-p-orphan-a', 'running', mine('orphan-a'));
    h.sbx.add('acp-p-orphan-b', 'stopped', mine('orphan-b'));
    // Not ACP-owned: another data folder, a lookalike path, a non-ACP sandbox, an ACP name outside
    // `projects`, a name that is no project VM name.
    h.sbx.add('acp-p-other-folder', 'running', ['/Users/someone/.agent-control-plane/projects/x']);
    h.sbx.add('acp-p-lookalike', 'running', [`${real}/projects-evil/x`]);
    h.sbx.add('acp-p-the-folder-itself', 'running', [join(real, 'projects')]);
    h.sbx.add('acp-p-elsewhere', 'running', ['/elsewhere']);
    h.sbx.add('my-own-sandbox', 'running', mine('mine'));
    h.sbx.add('acp-p-', 'running', mine('x'));
    expect(await h.service.reconcile()).toEqual({ removed: 2 });
    expect(nonList(h).sort()).toEqual(['remove acp-p-orphan-a', 'remove acp-p-orphan-b']);
    expect(h.sbx.sandboxes.has('acp-p-p-111')).toBe(true);
    expect(h.sbx.sandboxes.has('my-own-sandbox')).toBe(true);
    expect(h.sbx.sandboxes.has('acp-p-other-folder')).toBe(true);
  });

  it('keeps a VM that is not exactly one workspace, in the folder its name says', async () => {
    const h = setupVm();
    const real = realpathSync(h.dataDir);
    mkdirSync(join(h.projectsDir, 'real-folder'), { recursive: true });
    h.sbx.add('acp-p-two', 'running', [join(real, 'projects', 'two'), '/elsewhere']);
    h.sbx.add('acp-p-two-ours', 'running', [
      join(real, 'projects', 'a'),
      join(real, 'projects', 'b'),
    ]);
    h.sbx.add('acp-p-none', 'running', []);
    // The name says `a-id`, the workspace is another id's folder in this data folder.
    h.sbx.add('acp-p-a-id', 'running', [join(real, 'projects', 'b-id')]);
    // A folder below the project's own folder is not the project's folder.
    h.sbx.add('acp-p-deep', 'running', [join(real, 'projects', 'deep', 'sub')]);
    expect(await h.service.reconcile()).toEqual({ removed: 0 });
    expect(nonList(h)).toEqual([]);
  });

  it('keeps a VM whose project folder is now a symbolic link', async () => {
    const h = setupVm();
    const outside = tempFolder('acp-vm-outside-');
    mkdirSync(h.projectsDir, { recursive: true });
    symlinkSync(outside, join(h.projectsDir, 'swapped'));
    h.sbx.add('acp-p-swapped', 'running', [join(realpathSync(h.projectsDir), 'swapped')]);
    expect(await h.service.reconcile()).toEqual({ removed: 0 });
    expect(nonList(h)).toEqual([]);
  });

  it('is skipped when projects/ is a symbolic link into another data folder', async () => {
    const h = setupVm();
    const other = tempFolder('acp-vm-other-data-');
    // The other data folder's `projects/` (the link's target), with its VM: sbx records real paths.
    symlinkSync(other, h.projectsDir);
    h.sbx.add('acp-p-theirs', 'running', [join(realpathSync(other), 'theirs')]);
    expect(await h.service.reconcile()).toEqual({ removed: 0 });
    expect(nonList(h)).toEqual([]);
    expect(h.sbx.sandboxes.has('acp-p-theirs')).toBe(true);
    // Counts and a fixed reason only: no path.
    expect(h.logs.find((l) => l.message === 'project vm: reconcile skipped')).toMatchObject({
      level: 'warn',
      fields: { reason: 'not-a-real-folder', sandboxes: 1 },
    });
  });

  it('is skipped when projects/ is not a folder, and quietly when it does not exist', async () => {
    const h = setupVm();
    writeFileSync(h.projectsDir, 'x');
    h.sbx.add('acp-p-a', 'running', [join(realpathSync(h.dataDir), 'projects', 'a')]);
    expect(await h.service.reconcile()).toEqual({ removed: 0 });
    expect(nonList(h)).toEqual([]);
    const g = setupVm();
    g.sbx.add('acp-p-a', 'running', [join(realpathSync(g.dataDir), 'projects', 'a')]);
    expect(await g.service.reconcile()).toEqual({ removed: 0 });
    expect(g.logs.find((l) => l.message === 'project vm: reconcile skipped')).toMatchObject({
      level: 'info',
      fields: { reason: 'missing' },
    });
  });

  it('reads the record again before each removal, not from a snapshot taken at the start', async () => {
    const h = setupVm({ projectIds: [PROJECT, OTHER, 'orphan-a', 'orphan-b'] });
    const real = realpathSync(h.dataDir);
    mkdirSync(h.projectsDir, { recursive: true });
    h.sbx.add('acp-p-orphan-a', 'running', [join(real, 'projects', 'orphan-a')]);
    h.sbx.add('acp-p-orphan-b', 'running', [join(real, 'projects', 'orphan-b')]);
    const release = h.sbx.hold('remove');
    const reconciling = h.service.reconcile();
    await waitFor(() => h.sbx.calls.includes('remove acp-p-orphan-a'));
    // While the first removal runs, the second project's VM is recorded (e.g. a create finished).
    h.repo.insert({
      projectId: 'orphan-b',
      name: 'acp-p-orphan-b',
      memoryMiB: 3072,
      workspace: join(real, 'projects', 'orphan-b'),
    });
    release();
    expect(await reconciling).toEqual({ removed: 1 });
    expect(h.sbx.calls).not.toContain('remove acp-p-orphan-b');
    expect(h.sbx.sandboxes.has('acp-p-orphan-b')).toBe(true);
  });

  it('does not remove the VM of a project that is being removed or acted on', async () => {
    const h = setupVm();
    const real = realpathSync(h.dataDir);
    mkdirSync(h.projectsDir, { recursive: true });
    h.sbx.add('acp-p-p-111', 'running', [join(real, 'projects', PROJECT)]);
    // The project's own removal marks it, and the reconcile must not act under that.
    const releaseRemove = h.sbx.hold('remove');
    const removing = h.service.removeForProject(PROJECT, []);
    await waitFor(() => h.sbx.calls.includes('remove acp-p-p-111'));
    const callsBefore = h.sbx.calls.filter((c) => c.startsWith('remove')).length;
    expect(await h.service.reconcile()).toEqual({ removed: 0 });
    // The reconcile issued no removal of its own, and said it skipped one.
    expect(h.sbx.calls.filter((c) => c.startsWith('remove')).length).toBe(callsBefore);
    expect(h.logs.find((l) => l.message === 'project vm reconcile')?.fields).toMatchObject({
      skipped: 1,
    });
    releaseRemove();
    await removing;
    expect(h.sbx.sandboxes.size).toBe(0);
  });

  it('does not remove the VM of a create that has not recorded yet', async () => {
    const h = setupVm();
    const release = h.sbx.hold('create');
    const creating = h.service.create(PROJECT, {});
    await waitFor(() => h.sbx.calls.includes('create acp-p-p-111'));
    h.sbx.sandboxes.set('acp-p-p-111', {
      name: 'acp-p-p-111',
      status: 'running',
      memoryMiB: 3072,
      workspaces: [realpathSync(join(h.projectsDir, PROJECT))],
      createdAt: null,
    });
    expect(await h.service.reconcile()).toEqual({ removed: 0 });
    release();
    await creating;
    expect(h.sbx.sandboxes.has('acp-p-p-111')).toBe(true);
  });

  it('does nothing when sbx cannot list, logs only a failure kind, and never throws', async () => {
    const h = setupVm();
    h.sbx.fail.list = 'not-installed';
    expect(await h.service.reconcile()).toEqual({ removed: 0 });
    expect(h.logs.find((l) => l.message === 'project vm: reconcile could not list')).toMatchObject({
      level: 'info',
      fields: { failure: 'not-installed' },
    });
    delete h.sbx.fail.list;
    h.sbx.explode.list = true;
    await expect(h.service.reconcile()).resolves.toEqual({ removed: 0 });
  });

  it('counts a failed removal and goes on', async () => {
    const h = setupVm();
    const real = realpathSync(h.dataDir);
    mkdirSync(h.projectsDir, { recursive: true });
    h.sbx.add('acp-p-orphan-a', 'running', [join(real, 'projects', 'orphan-a')]);
    h.sbx.add('acp-p-orphan-b', 'running', [join(real, 'projects', 'orphan-b')]);
    h.sbx.fail.remove = 'exit';
    expect(await h.service.reconcile()).toEqual({ removed: 0 });
    expect(nonList(h)).toHaveLength(2);
    expect(h.logs.find((l) => l.message === 'project vm reconcile')?.fields).toEqual({
      removed: 0,
      failed: 2,
      skipped: 0,
    });
  });
});

describe('logging', () => {
  it('logs identifiers, failure kinds and counts only', async () => {
    const h = setupVm();
    await h.service.create(PROJECT, {});
    h.sbx.fail.stop = 'exit';
    await failure(h.service.stop(PROJECT));
    for (const l of h.logs) {
      for (const value of Object.values(l.fields)) {
        expect(['string', 'number', 'boolean']).toContain(typeof value);
      }
      expect(JSON.stringify(l)).not.toContain(h.dataDir);
    }
  });
});

async function waitFor(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !condition(); i++) await new Promise((r) => setTimeout(r, 5));
  expect(condition()).toBe(true);
}
