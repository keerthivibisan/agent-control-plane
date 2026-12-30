import { z } from 'zod';
import { IsoTimestampSchema } from '../domain/time.js';

/**
 * ADR-0048 §2: how many tickets may run at once on this machine. The server measures the host
 * (`HostFacts`, from `os` and `statfs`; no command, no network) and this pure function turns the
 * facts into a ceiling, the owner's cap and a pressure hold, with the reason in words. The lead
 * decides which tickets start within the slots; the engine refuses a start over them. The
 * capacity bounds resources and grants nothing.
 *
 * The constants are estimates, to be corrected after one real run on the owner's machine
 * (ADR-0048 Consequences). They live here only.
 */

const GIB = 1024 ** 3;

/** Memory kept for the system, the server and the browser. */
export const HOST_RESERVE_BYTES = 2 * GIB;
/** Free disk kept on the data folder's disk. */
export const DISK_RESERVE_BYTES = 5 * GIB;
/** Worktrees and setup output of one ticket. */
export const RUN_DISK_BYTES = 2 * GIB;
/** Logical cores one ticket needs. */
export const CORES_PER_RUN = 2;
/** The most tickets the formula may give, whatever the machine. */
export const MAX_CONCURRENT_TICKETS = 8;
/** One-minute load per core above which new starts hold. */
export const LOAD_HOLD_RATIO = 1.5;

/** Where a ticket's agents run: on the host, with Docker harness containers, or in a project VM. */
export const CapacityBackendSchema = z.enum(['host', 'docker', 'vm']);
export type CapacityBackend = z.infer<typeof CapacityBackendSchema>;

/** One ticket's memory, by backend. */
export const RUN_MEMORY_BYTES: Readonly<Record<CapacityBackend, number>> = Object.freeze({
  host: 2 * GIB,
  docker: 3 * GIB,
  vm: 4 * GIB,
});

const bytes = z.number().int().nonnegative();

/** What the server measured. `cpuSpeedMhz` is null when the system reports no speed (0). */
export const HostFactsSchema = z.strictObject({
  totalMemoryBytes: bytes,
  freeMemoryBytes: bytes,
  cpuCount: z.number().int().min(1),
  cpuSpeedMhz: z.number().int().positive().nullable(),
  /** `os.loadavg()[0]`; 0 on systems that do not report it. */
  load1: z.number().nonnegative(),
  /** Free bytes for this user on the disk that holds the data folder. */
  freeDiskBytes: bytes,
  measuredAt: IsoTimestampSchema,
});
export type HostFacts = z.infer<typeof HostFactsSchema>;

/** The owner's cap (ADR-0048 §2): `auto` (default) or a whole number from 1 to 8. */
export const ConcurrentTicketsSettingSchema = z.union([
  z.literal('auto'),
  z.number().int().min(1).max(MAX_CONCURRENT_TICKETS),
]);
export type ConcurrentTicketsSetting = z.infer<typeof ConcurrentTicketsSettingSchema>;

/** Which bound gave the slots: the smallest wins, and the owner's cap last. */
export const CapacityBoundSchema = z.enum(['memory', 'cores', 'disk', 'vm', 'max', 'owner']);
export type CapacityBound = z.infer<typeof CapacityBoundSchema>;

/** Why new starts hold right now. Running tickets are never stopped by it. */
export const CapacityHoldSchema = z.enum(['memory', 'disk', 'load']);
export type CapacityHold = z.infer<typeof CapacityHoldSchema>;

export interface CapacityInput {
  facts: HostFacts;
  backend: CapacityBackend;
  /** The project VM's memory, for a `vm` project; ignored otherwise. */
  vmMemoryBytes?: number | null;
  setting: ConcurrentTicketsSetting;
  /** Tickets that hold a slot now, on the whole machine (agents starting, running or stopping). */
  used: number;
}

export interface TicketCapacity {
  /** What the machine allows, before the owner's cap. */
  ceiling: number;
  /** min(ceiling, the owner's cap). */
  slots: number;
  used: number;
  /** Slots open to a new start now: 0 while a hold is on. */
  free: number;
  bound: CapacityBound;
  hold: CapacityHold | null;
  /** The facts in words, for the owner, e.g. "3 of 4 slots in use: 16 GB memory, 8 cores, Docker". */
  summary: string;
}

const BACKEND_WORDS: Readonly<Record<CapacityBackend, string>> = {
  host: 'on this machine',
  docker: 'Docker',
  vm: 'project VM',
};

function gb(value: number): string {
  const n = value / GIB;
  return `${n >= 10 ? Math.round(n) : Math.round(n * 10) / 10} GB`;
}

function floorAtZero(n: number): number {
  return Math.max(0, Math.floor(n));
}

/**
 * The capacity for a project of `backend` (ADR-0048 §2). Pure and deterministic:
 * - memory slots = ⌊(total memory − reserve) ÷ the backend's run memory⌋;
 * - core slots = ⌊cores ÷ `CORES_PER_RUN`⌋;
 * - disk: the free disk now, less the reserve, room for ⌊… ÷ `RUN_DISK_BYTES`⌋ more tickets on top
 *   of those in use (free disk already reflects them);
 * - a VM project is also bounded by its VM: ⌊VM memory ÷ the VM run memory⌋, at least 1;
 * - at most `MAX_CONCURRENT_TICKETS`; then the owner's cap.
 * The hold checks free memory, free disk and the one-minute load before a new start.
 */
export function ticketCapacity(input: CapacityInput): TicketCapacity {
  const { facts, backend, setting } = input;
  const used = Math.max(0, Math.floor(input.used));
  const runMemory = RUN_MEMORY_BYTES[backend];
  const bounds: [CapacityBound, number][] = [
    ['memory', floorAtZero((facts.totalMemoryBytes - HOST_RESERVE_BYTES) / runMemory)],
    ['cores', floorAtZero(facts.cpuCount / CORES_PER_RUN)],
    ['disk', used + floorAtZero((facts.freeDiskBytes - DISK_RESERVE_BYTES) / RUN_DISK_BYTES)],
  ];
  if (backend === 'vm' && input.vmMemoryBytes !== undefined && input.vmMemoryBytes !== null) {
    bounds.push(['vm', Math.max(1, Math.floor(input.vmMemoryBytes / RUN_MEMORY_BYTES.vm))]);
  }
  bounds.push(['max', MAX_CONCURRENT_TICKETS]);
  let [bound, ceiling] = bounds[0] ?? ['max', MAX_CONCURRENT_TICKETS];
  for (const [name, value] of bounds) {
    if (value < ceiling) [bound, ceiling] = [name, value];
  }
  let slots = ceiling;
  if (setting !== 'auto' && setting < ceiling) {
    slots = setting;
    bound = 'owner';
  }
  const hold: CapacityHold | null =
    facts.freeMemoryBytes < runMemory
      ? 'memory'
      : facts.freeDiskBytes < DISK_RESERVE_BYTES + RUN_DISK_BYTES
        ? 'disk'
        : facts.load1 / facts.cpuCount > LOAD_HOLD_RATIO
          ? 'load'
          : null;
  const free = hold === null ? Math.max(0, slots - used) : 0;
  return { ceiling, slots, used, free, bound, hold, summary: summaryOf(input, slots, used, hold) };
}

function summaryOf(
  input: CapacityInput,
  slots: number,
  used: number,
  hold: CapacityHold | null,
): string {
  const { facts } = input;
  const cores =
    facts.cpuSpeedMhz === null
      ? `${facts.cpuCount} cores`
      : `${facts.cpuCount} cores at ${Math.round(facts.cpuSpeedMhz / 100) / 10} GHz`;
  const machine = `${gb(facts.totalMemoryBytes)} memory, ${cores}, ${BACKEND_WORDS[input.backend]}`;
  if (hold === 'memory') return `New starts on hold: ${gb(facts.freeMemoryBytes)} memory free.`;
  if (hold === 'disk') return `New starts on hold: ${gb(facts.freeDiskBytes)} disk free.`;
  if (hold === 'load') {
    return `New starts on hold: the machine is busy (load ${facts.load1.toFixed(1)} on ${facts.cpuCount} cores).`;
  }
  if (slots === 0) return `No ticket can start: ${machine}.`;
  return `${used} of ${slots} slot${slots === 1 ? '' : 's'} in use: ${machine}.`;
}
