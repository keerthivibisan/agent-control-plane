import { execFile } from 'node:child_process';
import { readFile, statfs } from 'node:fs/promises';
import os from 'node:os';
import { HostFactsSchema, type HostFacts } from '@acp/core';
import { availableMemoryBytes, type MemoryProbeDeps } from './memory-probe.js';

/**
 * ADR-0048 §2: the host facts the capacity is computed from. Memory, cores, the one-minute load
 * and the free disk of the data folder's disk, read from `os`, `statfs` and the available-memory
 * probe (`memory-probe.ts`). Nothing reaches the network. On macOS the probe runs `vm_stat` with no
 * arguments, as an argument array, never through a shell; every other figure is a system call.
 *
 * Everything is injected so tests pass fixed facts; a probe failure never throws (the facts are
 * then the cautious ones: `os.freemem()`, and 0 free disk, which holds new starts).
 */

export interface HostProbeDeps {
  /** The folder whose disk is measured (the data folder). */
  dataDir: string;
  now: () => Date;
  totalmem?: () => number;
  freemem?: () => number;
  cpus?: () => { speed: number }[];
  loadavg?: () => number[];
  platform?: NodeJS.Platform;
  /** Free bytes for this user on the disk that holds `path`. */
  freeDisk?: (path: string) => Promise<number>;
  readMeminfo?: MemoryProbeDeps['readMeminfo'];
  runVmStat?: MemoryProbeDeps['runVmStat'];
}

export type HostProbe = () => Promise<HostFacts>;

async function statfsFree(path: string): Promise<number> {
  const stats = await statfs(path);
  return stats.bavail * stats.bsize;
}

function readMeminfo(): Promise<string | undefined> {
  return readFile('/proc/meminfo', 'utf8').catch(() => undefined);
}

/** `vm_stat` from the system's own folder, no shell, a short time limit, a small output cap. */
function runVmStat(): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(
      '/usr/bin/vm_stat',
      [],
      { timeout: 2000, maxBuffer: 64 * 1024, env: {} },
      (error, stdout) => resolve(error === null ? stdout : undefined),
    );
  });
}

export function createHostProbe(deps: HostProbeDeps): HostProbe {
  const totalmem = deps.totalmem ?? os.totalmem;
  const freemem = deps.freemem ?? os.freemem;
  const cpus = deps.cpus ?? os.cpus;
  const loadavg = deps.loadavg ?? os.loadavg;
  const freeDisk = deps.freeDisk ?? statfsFree;
  const memory: MemoryProbeDeps = {
    platform: deps.platform ?? process.platform,
    freemem,
    readMeminfo: deps.readMeminfo ?? readMeminfo,
    runVmStat: deps.runVmStat ?? runVmStat,
  };
  return async () => {
    const list = cpus();
    // Some systems report a speed of 0: that is "unknown", not slow.
    const speed = list[0]?.speed ?? 0;
    const disk = await freeDisk(deps.dataDir).catch(() => 0);
    const total = Math.max(0, Math.floor(totalmem()));
    const available = Math.min(total, await availableMemoryBytes(memory));
    const load = loadavg()[0] ?? 0;
    return HostFactsSchema.parse({
      totalMemoryBytes: total,
      availableMemoryBytes: available,
      cpuCount: Math.max(1, list.length),
      cpuSpeedMhz: speed > 0 ? Math.round(speed) : null,
      load1: Number.isFinite(load) && load > 0 ? load : 0,
      freeDiskBytes: Math.max(0, Math.floor(disk)),
      measuredAt: deps.now().toISOString(),
    });
  };
}
