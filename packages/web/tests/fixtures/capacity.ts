/**
 * Synthetic, test-only start-queue answers (ADR-0048). Every builder parses its output with the
 * @acp/core/api schema, so a fixture that drifts from the contract fails loudly. Never import this
 * from src/.
 */
import {
  ResumeQueuedDtoSchema,
  StartQueuedDtoSchema,
  type ResumeQueuedDto,
  type StartQueuedDto,
} from '@acp/core/api';

const AT = '2026-12-31T09:00:00.000Z';
const GIB = 1024 ** 3;

const capacity = {
  backend: 'host',
  ceiling: 2,
  machineBound: 'memory',
  projectCap: null,
  slots: 2,
  usedOnMachine: 2,
  inUse: { host: 2, docker: 0, vm: 0 },
  usedInProject: 2,
  free: 0,
  resumesWaiting: 0,
  bound: 'memory',
  hold: null,
  setting: 'auto',
  summary: 'Both slots are in use.',
  facts: {
    totalMemoryBytes: 16 * GIB,
    availableMemoryBytes: 6 * GIB,
    cpuCount: 8,
    cpuSpeedMhz: null,
    load1: 0.5,
    freeDiskBytes: 100 * GIB,
  },
  measuredAt: AT,
};

/** The `202` answer to Start while no slot is free. */
export function startQueued(key = 'WEB-13'): StartQueuedDto {
  return StartQueuedDtoSchema.parse({
    queued: true,
    request: {
      id: 'sr-1',
      ticketId: 't-13',
      ticketKey: key,
      ticketTitle: 'Queued ticket',
      state: 'queued',
      origin: 'board',
      runId: null,
      admittedBy: null,
      reason: null,
      createdAt: AT,
    },
    capacity: { ...capacity, resumesWaiting: 0 },
  });
}

/** The `202` answer to an owner action on a waiting run while no slot is free. */
export function resumeQueued(
  action: ResumeQueuedDto['resume']['action'] = 'plan',
  key = 'WEB-13',
): ResumeQueuedDto {
  return ResumeQueuedDtoSchema.parse({
    queued: true,
    resume: {
      id: 'rr-1',
      runId: 'run-1',
      ticketId: 't-13',
      ticketKey: key,
      ticketTitle: 'Queued ticket',
      action,
      summary: 'Approve the plan',
      state: 'queued',
      reason: null,
      createdAt: AT,
    },
    capacity: { ...capacity, resumesWaiting: 1 },
  });
}
