import { describe, expect, it } from 'vitest';
import { ProjectAgentSetupDtoSchema } from '@acp/core/api';
import { expectError } from '../control/helpers.js';
import { setupBoard } from './helpers.js';

/**
 * ADR-0048 §2: the owner's cap on tickets at once, stored with the project setup. Absent keeps
 * it, `null` or `auto` resets it, an invalid value is refused. Synthetic project.
 */

const BODY = {
  projectKey: 'WEB',
  maxConcurrentHelpers: 3,
  maxDepth: 1,
  defaultBudgetTokensPerAgent: 100_000,
  model: null,
  contextFiles: [],
};

describe('the owner’s cap on concurrent tickets', () => {
  it('stores a cap, keeps it when absent, resets it with null or auto, and refuses an invalid one', async () => {
    const s = await setupBoard();
    const url = `/api/projects/${s.project.id}/setup`;
    const capOf = async () => (await s.board.getSetup(s.project.id)).concurrentTickets;
    const three = await s.send('put', url, { ...BODY, concurrentTickets: 3 });
    expect(three.status).toBe(200);
    expect(ProjectAgentSetupDtoSchema.parse(three.body).concurrentTickets).toBe(3);
    // A save that does not name it keeps it.
    expect((await s.send('put', url, BODY)).status).toBe(200);
    expect(await capOf()).toBe(3);
    expect((await s.send('put', url, { ...BODY, concurrentTickets: null })).status).toBe(200);
    expect(await capOf()).toBeUndefined();
    await s.send('put', url, { ...BODY, concurrentTickets: 8 });
    expect(await capOf()).toBe(8);
    await s.send('put', url, { ...BODY, concurrentTickets: 'auto' });
    expect(await capOf()).toBeUndefined();
    for (const bad of [0, 9, 'max', 2.5]) {
      expectError(
        await s.send('put', url, { ...BODY, concurrentTickets: bad }),
        400,
        'invalid_request',
      );
    }
    expect(await capOf()).toBeUndefined();
  });
});
