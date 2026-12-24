// Fakes only: a fake VM record list, a fake service `stop` and a fake `sbx ls`. Never sbx.
import { mkdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { projectVmName, type SbxSandbox } from '@acp/core';
import { createVmStartupSweep } from '../../src/vm/startup-sweep.js';
import type { SbxResult } from '../../src/vm/types.js';
import { tempFolder } from './fakes.js';

/*
 * ADR-0043 (proposed): the start-up cleanup enters a project folder only when no VM can run on it:
 * a recorded VM that was stopped first, or a folder with neither a VM record nor a sandbox in
 * `sbx ls` (a removed VM, a project that is gone). Otherwise the folder is left this time.
 */

const sandbox = (id: string): SbxSandbox => ({
  name: projectVmName(id),
  status: 'running',
  memoryMiB: 3072,
  workspaces: [],
  createdAt: null,
});

function setup(options: { list: SbxResult<SbxSandbox[]> | 'throws'; stopFails?: string[] }) {
  const dataDir = tempFolder('acp-sweep-');
  const ids = ['p-stopped', 'p-stuck', 'p-novm', 'p-leftover-vm', 'p-gone'];
  for (const id of ids) mkdirSync(join(dataDir, 'projects', id), { recursive: true });
  // A link is never a project folder.
  symlinkSync(tempFolder('acp-sweep-out-'), join(dataDir, 'projects', 'p-link'));
  const records = ['p-stopped', 'p-stuck'].map((projectId) => ({ projectId }));
  const stops: string[] = [];
  let listed = 0;
  const sweep = createVmStartupSweep({
    dataDir,
    repo: {
      list: () => records as never,
      get: (id: string) => records.find((r) => r.projectId === id) as never,
    },
    service: {
      stop: (id: string) => {
        stops.push(id);
        return (options.stopFails ?? []).includes(id)
          ? Promise.reject(new Error('sbx stop failed'))
          : Promise.resolve({} as never);
      },
    },
    sbx: {
      list: () => {
        listed++;
        return options.list === 'throws'
          ? Promise.reject(new Error('boom'))
          : Promise.resolve(options.list);
      },
    },
    logger: { log() {} },
  });
  return { sweep, stops, listed: () => listed };
}

describe('start-up sweep of project folders (ADR-0043)', () => {
  it('sweeps stopped VMs and folders with no VM anywhere; leaves the rest', async () => {
    const s = setup({
      list: { ok: true, value: [sandbox('p-leftover-vm')] },
      stopFails: ['p-stuck'],
    });
    await s.sweep.prepare();
    expect(s.stops.sort()).toEqual(['p-stopped', 'p-stuck']);
    expect(s.sweep.sweepable('p-stopped')).toBe(true);
    expect(s.sweep.sweepable('p-stuck')).toBe(false);
    // No record and not in `sbx ls`: no VM can run on it (a project that is gone included).
    expect(s.sweep.sweepable('p-novm')).toBe(true);
    expect(s.sweep.sweepable('p-gone')).toBe(true);
    // No record, but a sandbox of that name exists: left for the reconcile.
    expect(s.sweep.sweepable('p-leftover-vm')).toBe(false);
    expect(s.sweep.sweepable('p-link')).toBe(false);
  });

  it('leaves every folder without a record when sbx cannot be asked', async () => {
    for (const list of [{ ok: false, failure: 'timeout' } as const, 'throws' as const]) {
      const s = setup({ list });
      await s.sweep.prepare();
      expect(s.listed()).toBe(1);
      expect(s.sweep.sweepable('p-stopped')).toBe(true);
      expect(s.sweep.sweepable('p-novm')).toBe(false);
    }
  });

  it('sweeps nothing without a VM service (demo mode)', async () => {
    const dataDir = tempFolder('acp-sweep-');
    mkdirSync(join(dataDir, 'projects', 'p-novm'), { recursive: true });
    const sweep = createVmStartupSweep({
      dataDir,
      repo: { list: () => [], get: () => undefined },
      service: undefined,
      sbx: undefined,
      logger: { log() {} },
    });
    await sweep.prepare();
    expect(sweep.sweepable('p-novm')).toBe(false);
  });
});
