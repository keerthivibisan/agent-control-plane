import { createSessionScheduler } from '../../src/control/session-scheduler.js';

/** Far above anything a test starts at once. */
export const ROOMY_SESSION_CAP = 16;

/**
 * A scheduler with room for everything a test starts: most tests exercise the engine's own limits
 * (a lead and three helpers is its maximum, two tickets with two planners each more), not the
 * machine's cap of three. `session-scheduler.test.ts` and `session-slots.test.ts` test the real
 * one.
 */
export function roomySessions() {
  return createSessionScheduler({ cap: ROOMY_SESSION_CAP });
}
