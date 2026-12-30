import { describe, expect, it } from 'vitest';
import { ProjectAgentSetupDtoSchema } from '@acp/core/api';
import { expectError } from '../control/helpers.js';
import { setupBoard } from './helpers.js';

/**
 * ADR-0048 §2, 0.7.0 P1: the setup's `concurrentTickets` is in the contract, and the server
 * stores it from P5 (the start queue). Until then a save that sends it is refused, and the setup
 * stays exactly as before. Synthetic project.
 */

const BODY = {
  projectKey: 'WEB',
  maxConcurrentHelpers: 3,
  maxDepth: 1,
  defaultBudgetTokensPerAgent: 100_000,
  model: null,
  contextFiles: [],
};

describe('the owner’s cap on concurrent tickets (contract only)', () => {
  it('refuses a valid cap as not supported yet, stores nothing, and refuses an invalid one', async () => {
    const s = await setupBoard();
    const url = `/api/projects/${s.project.id}/setup`;
    expectError(
      await s.send('put', url, { ...BODY, concurrentTickets: 3 }),
      400,
      'not_supported_yet',
    );
    expect((await s.board.getSetup(s.project.id)).concurrentTickets).toBeUndefined();
    const saved = await s.send('put', url, BODY);
    expect(saved.status).toBe(200);
    expect(ProjectAgentSetupDtoSchema.parse(saved.body).concurrentTickets).toBeUndefined();
    for (const bad of [0, 9, 'max']) {
      expectError(
        await s.send('put', url, { ...BODY, concurrentTickets: bad }),
        400,
        'invalid_request',
      );
    }
  });
});
