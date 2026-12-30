import { describe, expect, it } from 'vitest';
import {
  availableMemoryBytes,
  parseMemAvailable,
  parseVmStat,
} from '../../src/lead/memory-probe.js';

/*
 * ADR-0048 §2, P1 review finding 10: fixed text only; no command runs and no file is read (the
 * server runs `/usr/bin/vm_stat` through `host-probe`, faked in its own tests).
 */

const VM_STAT = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                               10000.
Pages active:                            200000.
Pages inactive:                          150000.
Pages speculative:                         5000.
Pages throttled:                              0.
Pages wired down:                         90000.
Pages purgeable:                           2000.
`;

const MEMINFO = `MemTotal:       16303428 kB
MemFree:          812344 kB
MemAvailable:   10485760 kB
Buffers:          102400 kB
`;

describe('the available-memory probe', () => {
  it('sums free, inactive, purgeable and speculative pages from vm_stat', () => {
    expect(parseVmStat(VM_STAT)).toBe((10000 + 150000 + 2000 + 5000) * 16384);
  });

  it('refuses vm_stat text without the page size or one of the lines', () => {
    expect(parseVmStat(VM_STAT.replace(/page size of \d+ bytes/, ''))).toBeUndefined();
    expect(parseVmStat(VM_STAT.replace(/^Pages purgeable.*$/m, ''))).toBeUndefined();
    expect(parseVmStat('')).toBeUndefined();
  });

  it('reads MemAvailable from /proc/meminfo', () => {
    expect(parseMemAvailable(MEMINFO)).toBe(10485760 * 1024);
    expect(parseMemAvailable('MemFree: 1 kB\n')).toBeUndefined();
  });

  it('uses the platform figure on macOS and Linux, and freemem anywhere else', async () => {
    const freemem = () => 1024;
    await expect(
      availableMemoryBytes({
        platform: 'darwin',
        freemem,
        runVmStat: () => Promise.resolve(VM_STAT),
      }),
    ).resolves.toBe(167000 * 16384);
    await expect(
      availableMemoryBytes({
        platform: 'linux',
        freemem,
        readMeminfo: () => Promise.resolve(MEMINFO),
      }),
    ).resolves.toBe(10485760 * 1024);
    await expect(
      availableMemoryBytes({
        platform: 'win32',
        freemem,
        runVmStat: () => Promise.resolve(VM_STAT),
      }),
    ).resolves.toBe(1024);
  });

  it('falls back to freemem when the probe fails or reads garbage, and never goes below it', async () => {
    const freemem = () => 5000;
    await expect(
      availableMemoryBytes({
        platform: 'darwin',
        freemem,
        runVmStat: () => Promise.reject(new Error('no vm_stat')),
      }),
    ).resolves.toBe(5000);
    await expect(
      availableMemoryBytes({
        platform: 'darwin',
        freemem,
        runVmStat: () => Promise.resolve('garbage'),
      }),
    ).resolves.toBe(5000);
    await expect(
      availableMemoryBytes({
        platform: 'linux',
        freemem,
        readMeminfo: () => Promise.resolve('MemAvailable: 1 kB\n'),
      }),
    ).resolves.toBe(5000);
  });

  it('reports each fallback to freemem, and only a fallback', async () => {
    let fallbacks = 0;
    const onFallback = () => (fallbacks += 1);
    await availableMemoryBytes({
      platform: 'darwin',
      freemem: () => 5000,
      runVmStat: () => Promise.resolve('garbage'),
      onFallback,
    });
    expect(fallbacks).toBe(1);
    await availableMemoryBytes({
      platform: 'darwin',
      freemem: () => 5000,
      runVmStat: () => Promise.resolve(VM_STAT),
      onFallback,
    });
    expect(fallbacks).toBe(1);
  });
});
