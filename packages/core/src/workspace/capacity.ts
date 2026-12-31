import { z } from 'zod';
import { IsoTimestampSchema } from '../domain/time.js';

/**
 * ADR-0048 §2: how many tickets may run at once on this machine. The server measures the host
 * (`HostFacts`, from `os`, `statfs` and, on macOS only, `/usr/bin/vm_stat`; nothing reaches the
 * network) and this pure function turns the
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

/**
 * The hold's hysteresis (lead decision on the P5 review, finding 4): a hold starts below the
 * thresholds above, and lifts only when every figure is past them by a margin, and not before it
 * has lasted `MIN_HOLD_MS`. So a figure that hovers at a threshold does not flip it on every look.
 */
export const HOLD_RELEASE_MEMORY_RATIO = 1.25;
export const HOLD_RELEASE_DISK_MARGIN_BYTES = 1 * 1024 ** 3;
export const HOLD_RELEASE_LOAD_RATIO = 0.9 * LOAD_HOLD_RATIO;
export const MIN_HOLD_MS = 2 * 60 * 1000;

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

/**
 * What the server measured. `cpuSpeedMhz` is null when the system reports no speed (0).
 *
 * `availableMemoryBytes` is the memory a new process can get without the system swapping, not the
 * raw free pages: on Linux `MemAvailable` from `/proc/meminfo`; on macOS free + inactive +
 * purgeable + speculative pages, from the output of `/usr/bin/vm_stat`, run by its absolute path
 * with no arguments, no shell, an empty environment and a 2 s time limit (ADR-0048 §2). The
 * server caches the facts for a few seconds and measures only while a queue waits.
 * `os.freemem()` on macOS counts free pages only and is often far below what is
 * usable, which would hold every start (review of P1, finding 10). Where neither figure can be
 * read, the server reports `os.freemem()` and says so in its diagnostics; the estimate is then
 * cautious, never generous.
 */
export const HostFactsSchema = z.strictObject({
  totalMemoryBytes: bytes,
  availableMemoryBytes: bytes,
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

/**
 * Which bound limits a new start: `memory`, `cores`, `disk` and `max` are the machine's (shared by
 * every project); `vm` (the project's own VM) and `owner` (the project's setting) are the
 * project's.
 */
export const CapacityBoundSchema = z.enum(['memory', 'cores', 'disk', 'vm', 'max', 'owner']);
export type CapacityBound = z.infer<typeof CapacityBoundSchema>;

/** Why new starts hold right now. Running tickets are never stopped by it. */
export const CapacityHoldSchema = z.enum(['memory', 'disk', 'load']);
export type CapacityHold = z.infer<typeof CapacityHoldSchema>;

/** Tickets that hold a slot, counted by the backend their agents run on. */
export const CapacityInUseSchema = z.strictObject({
  host: z.number().int().nonnegative(),
  docker: z.number().int().nonnegative(),
  vm: z.number().int().nonnegative(),
});
export type CapacityInUse = z.infer<typeof CapacityInUseSchema>;

export const NO_TICKETS_IN_USE: Readonly<CapacityInUse> = Object.freeze({
  host: 0,
  docker: 0,
  vm: 0,
});

export interface CapacityInput {
  facts: HostFacts;
  /** The backend of the project asking: what its next ticket would cost. */
  backend: CapacityBackend;
  /** The project VM's memory, for a `vm` project; ignored otherwise. */
  vmMemoryBytes?: number | null;
  /** The project's own setting. */
  setting: ConcurrentTicketsSetting;
  /**
   * Tickets that hold a slot now on the whole machine (agents starting, running or stopping), of
   * every project, by backend.
   */
  inUse: CapacityInUse;
  /** Of those, the tickets of the project asking. Compared with its VM and its setting only. */
  usedInProject: number;
  /**
   * The hold this project's last look gave, and since when: a hold lifts only past the release
   * margins and after `MIN_HOLD_MS` (measured to `facts.measuredAt`). Absent or null: no hold on.
   */
  holdBefore?: { hold: CapacityHold; since: string } | null;
}

export interface TicketCapacity {
  /**
   * The machine's ceiling: how many tickets may hold a slot on the machine at once, counting the
   * ones in use at their own backend's cost and the rest at this project's.
   */
  ceiling: number;
  /** The bound that gave `ceiling` (`memory`, `cores`, `disk` or `max`). */
  machineBound: CapacityBound;
  /** The project's own cap: min(its VM's bound, its setting); null when neither applies. */
  projectCap: number | null;
  /** min(ceiling, projectCap). */
  slots: number;
  usedOnMachine: number;
  usedInProject: number;
  /**
   * Starts open to this project now: min(ceiling − usedOnMachine, projectCap − usedInProject),
   * never below 0, and 0 while a hold is on.
   */
  free: number;
  /** The bound that limits `free`: the project's when it is the tighter one, else the machine's. */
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

function whole(n: number): number {
  return Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 0;
}

/**
 * The capacity for the next ticket of a project of `backend` (ADR-0048 §2). Pure and
 * deterministic. The machine's bounds are shared by every project and count every ticket in use,
 * each at its own backend's cost:
 * - memory: the memory left after the reserve and the tickets in use (Σ n × their run memory),
 *   divided by this backend's run memory, on top of the tickets in use;
 * - cores: ⌊cores ÷ `CORES_PER_RUN`⌋ tickets of any backend;
 * - disk: the free disk now, less the reserve, room for ⌊… ÷ `RUN_DISK_BYTES`⌋ more tickets on top
 *   of those in use (the free disk already reflects them);
 * - at most `MAX_CONCURRENT_TICKETS`.
 * The project's own bounds count only its own tickets: a VM project's VM (⌊VM memory ÷ the VM run
 * memory⌋, at least 1) and the owner's setting. A tie between bounds names the first in that order.
 * The hold checks available memory, free disk and the one-minute load before a new start.
 */
export function ticketCapacity(input: CapacityInput): TicketCapacity {
  const { facts, backend, setting } = input;
  const inUse: CapacityInUse = {
    host: whole(input.inUse.host),
    docker: whole(input.inUse.docker),
    vm: whole(input.inUse.vm),
  };
  const usedOnMachine = inUse.host + inUse.docker + inUse.vm;
  const usedInProject = Math.min(whole(input.usedInProject), usedOnMachine);
  const runMemory = RUN_MEMORY_BYTES[backend];
  const memoryInUse =
    inUse.host * RUN_MEMORY_BYTES.host +
    inUse.docker * RUN_MEMORY_BYTES.docker +
    inUse.vm * RUN_MEMORY_BYTES.vm;
  const memoryLeft = facts.totalMemoryBytes - HOST_RESERVE_BYTES - memoryInUse;
  const machine: [CapacityBound, number][] = [
    ['memory', usedOnMachine + floorAtZero(memoryLeft / runMemory)],
    ['cores', floorAtZero(facts.cpuCount / CORES_PER_RUN)],
    [
      'disk',
      usedOnMachine + floorAtZero((facts.freeDiskBytes - DISK_RESERVE_BYTES) / RUN_DISK_BYTES),
    ],
  ];
  let machineBound: CapacityBound = 'max';
  let ceiling = MAX_CONCURRENT_TICKETS;
  for (const [name, value] of machine) {
    if (value <= ceiling && (value < ceiling || machineBound === 'max')) {
      [machineBound, ceiling] = [name, value];
    }
  }

  let projectBound: CapacityBound | null = null;
  let projectCap: number | null = null;
  if (backend === 'vm' && input.vmMemoryBytes !== undefined && input.vmMemoryBytes !== null) {
    projectBound = 'vm';
    projectCap = Math.max(1, Math.floor(input.vmMemoryBytes / RUN_MEMORY_BYTES.vm));
  }
  if (setting !== 'auto' && (projectCap === null || setting < projectCap)) {
    projectBound = 'owner';
    projectCap = setting;
  }

  const machineFree = Math.max(0, ceiling - usedOnMachine);
  const projectFree = projectCap === null ? Infinity : Math.max(0, projectCap - usedInProject);
  const projectTighter = projectBound !== null && projectFree < machineFree;
  const bound = projectTighter && projectBound !== null ? projectBound : machineBound;
  const slots = projectCap === null ? ceiling : Math.min(ceiling, projectCap);
  const hold = holdOf(facts, runMemory, input.holdBefore ?? null);
  const free = hold === null ? Math.min(machineFree, projectFree) : 0;
  return {
    ceiling,
    machineBound,
    projectCap,
    slots,
    usedOnMachine,
    usedInProject,
    free,
    bound,
    hold,
    summary: summaryOf(input, {
      ceiling,
      projectCap,
      projectBound,
      usedOnMachine,
      usedInProject,
      hold,
    }),
  };
}

/** The hold now: the entry thresholds, then, while one was on, the release margins and time. */
function holdOf(
  facts: HostFacts,
  runMemory: number,
  before: { hold: CapacityHold; since: string } | null,
): CapacityHold | null {
  const entered: CapacityHold | null =
    facts.availableMemoryBytes < runMemory
      ? 'memory'
      : facts.freeDiskBytes < DISK_RESERVE_BYTES + RUN_DISK_BYTES
        ? 'disk'
        : facts.load1 / facts.cpuCount > LOAD_HOLD_RATIO
          ? 'load'
          : null;
  if (entered !== null || before === null) return entered;
  const held = Date.parse(facts.measuredAt) - Date.parse(before.since);
  if (!(held >= MIN_HOLD_MS)) return before.hold;
  if (facts.availableMemoryBytes < runMemory * HOLD_RELEASE_MEMORY_RATIO) return 'memory';
  if (facts.freeDiskBytes < DISK_RESERVE_BYTES + RUN_DISK_BYTES + HOLD_RELEASE_DISK_MARGIN_BYTES) {
    return 'disk';
  }
  if (facts.load1 / facts.cpuCount > HOLD_RELEASE_LOAD_RATIO) return 'load';
  return null;
}

function summaryOf(
  input: CapacityInput,
  c: {
    ceiling: number;
    projectCap: number | null;
    projectBound: CapacityBound | null;
    usedOnMachine: number;
    usedInProject: number;
    hold: CapacityHold | null;
  },
): string {
  const { facts } = input;
  const cores =
    facts.cpuSpeedMhz === null
      ? `${facts.cpuCount} cores`
      : `${facts.cpuCount} cores at ${Math.round(facts.cpuSpeedMhz / 100) / 10} GHz`;
  const machine = `${gb(facts.totalMemoryBytes)} memory, ${cores}, ${BACKEND_WORDS[input.backend]}`;
  if (c.hold === 'memory') {
    return `New starts on hold: ${gb(facts.availableMemoryBytes)} memory available.`;
  }
  if (c.hold === 'disk') return `New starts on hold: ${gb(facts.freeDiskBytes)} disk free.`;
  if (c.hold === 'load') {
    return `New starts on hold: the machine is busy (load ${facts.load1.toFixed(1)} on ${facts.cpuCount} cores).`;
  }
  if (c.ceiling === 0) return `No ticket can start: ${machine}.`;
  const slots = (n: number) => `${n} slot${n === 1 ? '' : 's'}`;
  const line = `${c.usedOnMachine} of ${slots(c.ceiling)} in use: ${machine}.`;
  if (c.projectCap === null) return line;
  const why = c.projectBound === 'vm' ? "the project VM's size" : 'the project setting';
  return `${line} This project: ${c.usedInProject} of ${c.projectCap} (${why}).`;
}
