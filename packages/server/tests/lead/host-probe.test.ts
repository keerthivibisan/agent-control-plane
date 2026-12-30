import { describe, expect, it } from 'vitest';
import { createHostProbe } from '../../src/lead/host-probe.js';
import { runHoldsSlot } from '../../src/lead/start-queue.js';

/*
 * ADR-0048 §2: the host facts and which runs hold a slot. Every system figure is injected, so
 * nothing here reads the real machine.
 */

const GIB = 1024 ** 3;
const NOW = new Date('2026-10-16T09:00:00.000Z');

function probe(over: Partial<Parameters<typeof createHostProbe>[0]> = {}) {
  return createHostProbe({
    dataDir: '/data',
    now: () => NOW,
    totalmem: () => 16 * GIB,
    freemem: () => 1 * GIB,
    cpus: () => Array.from({ length: 8 }, () => ({ speed: 3200 })),
    loadavg: () => [0.5, 0.4, 0.3],
    platform: 'linux',
    freeDisk: () => Promise.resolve(200 * GIB),
    readMeminfo: () => Promise.resolve('MemTotal: 16777216 kB\nMemAvailable: 12582912 kB\n'),
    runVmStat: () => Promise.resolve(undefined),
    ...over,
  });
}

describe('the host probe', () => {
  it('reads memory, cores, load and free disk into host facts', async () => {
    expect(await probe()()).toEqual({
      totalMemoryBytes: 16 * GIB,
      availableMemoryBytes: 12 * GIB,
      cpuCount: 8,
      cpuSpeedMhz: 3200,
      load1: 0.5,
      freeDiskBytes: 200 * GIB,
      measuredAt: NOW.toISOString(),
    });
  });

  it('counts a memory fallback and an unreadable disk in the diagnostics', async () => {
    const counted: string[] = [];
    await probe({
      count: (name) => counted.push(name),
      freeDisk: () => Promise.reject(new Error('no disk')),
      readMeminfo: () => Promise.resolve(undefined),
    })();
    expect(counted.sort()).toEqual(['capacity-disk-unreadable', 'capacity-memory-fallback']);
    const none: string[] = [];
    await probe({ count: (name) => none.push(name) })();
    expect(none).toEqual([]);
  });

  it('never reports more available memory than the total', async () => {
    const facts = await probe({ totalmem: () => 8 * GIB })();
    expect(facts.availableMemoryBytes).toBe(8 * GIB);
  });

  it('is cautious when a reading fails: 0 free disk, os free memory, unknown speed', async () => {
    const facts = await probe({
      freeDisk: () => Promise.reject(new Error('no disk')),
      readMeminfo: () => Promise.resolve(undefined),
      cpus: () => [{ speed: 0 }],
      loadavg: () => [Number.NaN],
    })();
    expect(facts).toMatchObject({
      freeDiskBytes: 0,
      availableMemoryBytes: 1 * GIB,
      cpuCount: 1,
      cpuSpeedMhz: null,
      load1: 0,
    });
  });
});

describe('which runs hold a slot', () => {
  it('a working run holds one; an ended run never does', () => {
    for (const status of ['QUEUED', 'PLANNING', 'RUNNING', 'BLOCKED', 'CANCELLING'] as const) {
      expect(runHoldsSlot({ status })).toBe(true);
    }
    for (const status of ['COMPLETED', 'FAILED', 'CANCELLED'] as const) {
      expect(runHoldsSlot({ status, hold: { id: 'h' } })).toBe(false);
    }
  });

  it('a run waiting for the owner holds none, unless a hold or an active specialist is open', () => {
    expect(runHoldsSlot({ status: 'REVIEW', agents: [{ kind: 'lead', status: 'RUNNING' }] })).toBe(
      false,
    );
    expect(runHoldsSlot({ status: 'NEEDS_REVIEW' })).toBe(false);
    expect(runHoldsSlot({ status: 'REVIEW', hold: { id: 'h' } })).toBe(true);
    expect(
      runHoldsSlot({ status: 'REVIEW', agents: [{ kind: 'reviewer', status: 'RUNNING' }] }),
    ).toBe(true);
    expect(
      runHoldsSlot({ status: 'REVIEW', agents: [{ kind: 'helper', status: 'COMPLETED' }] }),
    ).toBe(false);
  });

  it('the planners of a run in plan review only wait for the owner, so they hold no slot', () => {
    expect(
      runHoldsSlot({ status: 'PLAN_REVIEW', agents: [{ kind: 'planner', status: 'RUNNING' }] }),
    ).toBe(false);
    expect(
      runHoldsSlot({ status: 'PLAN_REVIEW', agents: [{ kind: 'researcher', status: 'RUNNING' }] }),
    ).toBe(true);
  });
});
