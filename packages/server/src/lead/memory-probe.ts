/**
 * ADR-0048 §2, P1 review finding 10: memory a new ticket can really use. `os.freemem()` counts free
 * pages only; on macOS that leaves out inactive, purgeable and speculative pages, which the system
 * hands out on demand, so an idle 8 GiB Mac often reports under 2 GiB "free" and the pressure hold
 * would hold every start. This module reads the platform's own figure instead:
 *
 * - Linux: `MemAvailable` from `/proc/meminfo` (a file read, no command);
 * - macOS: `vm_stat`, run as an argument array with no shell and no input of anyone's, and only
 *   the page counts of free, inactive, purgeable and speculative memory are read from it;
 * - anything else, or a probe that fails: `os.freemem()`, as before.
 *
 * Every reader is injected, so tests use fixed text and never run a command. Nothing reaches the
 * network, and nothing read here is logged.
 */

export interface MemoryProbeDeps {
  platform: NodeJS.Platform;
  freemem: () => number;
  /** Reads `/proc/meminfo`; undefined when it cannot be read. */
  readMeminfo?: () => Promise<string | undefined>;
  /** Runs `vm_stat` with no arguments; undefined when it cannot be run. */
  runVmStat?: () => Promise<string | undefined>;
  /** The figure could not be read and `os.freemem()` stands in: counted in diagnostics. */
  onFallback?: () => void;
}

/** `MemAvailable` in bytes, or undefined when the text has no such line. */
export function parseMemAvailable(text: string): number | undefined {
  const match = /^MemAvailable:\s+(\d+)\s*kB\s*$/m.exec(text);
  if (match?.[1] === undefined) return undefined;
  const kib = Number(match[1]);
  return Number.isSafeInteger(kib) ? kib * 1024 : undefined;
}

const VM_STAT_PAGES = ['free', 'inactive', 'purgeable', 'speculative'] as const;

/**
 * Free, inactive, purgeable and speculative pages times the page size `vm_stat` reports, in bytes;
 * undefined unless the header and all four lines are there.
 */
export function parseVmStat(text: string): number | undefined {
  const size = /page size of (\d+) bytes/.exec(text)?.[1];
  if (size === undefined) return undefined;
  const pageBytes = Number(size);
  if (!Number.isSafeInteger(pageBytes) || pageBytes <= 0) return undefined;
  let pages = 0;
  for (const name of VM_STAT_PAGES) {
    const value = new RegExp(`^Pages ${name}:\\s+(\\d+)\\.?\\s*$`, 'm').exec(text)?.[1];
    if (value === undefined) return undefined;
    pages += Number(value);
  }
  const bytes = pages * pageBytes;
  return Number.isSafeInteger(bytes) ? bytes : undefined;
}

/** Available memory in bytes, never below `os.freemem()` and never throwing. */
export async function availableMemoryBytes(deps: MemoryProbeDeps): Promise<number> {
  const free = Math.max(0, Math.floor(deps.freemem()));
  let measured: number | undefined;
  try {
    if (deps.platform === 'linux' && deps.readMeminfo !== undefined) {
      const text = await deps.readMeminfo();
      measured = text === undefined ? undefined : parseMemAvailable(text);
    } else if (deps.platform === 'darwin' && deps.runVmStat !== undefined) {
      const text = await deps.runVmStat();
      measured = text === undefined ? undefined : parseVmStat(text);
    }
  } catch {
    measured = undefined;
  }
  if (measured === undefined) {
    deps.onFallback?.();
    return free;
  }
  return Math.max(free, measured);
}
