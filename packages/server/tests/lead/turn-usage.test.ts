import { describe, expect, it } from 'vitest';
import { managedSessionEvents, managedUsageEvent } from '../../src/control/managed-usage.js';
import { createTurnUsage } from '../../src/lead/turn-usage.js';
import { setupApp } from '../helpers.js';

/*
 * ADR-0044 §8 step 6: a lead turn's usage is read from the usage pipeline's records for the
 * turn's own provider session. Synthetic events through the real pipeline and a temp database.
 */

async function setup() {
  const base = await setupApp({ ingestDemo: false });
  const usageOf = createTurnUsage({ sessions: base.repos.sessions, queries: base.queries });
  const at = { observedAt: '2026-12-26T10:00:00.000Z' };
  const open = (providerSessionId: string) =>
    base.pipeline.ingestEvents(
      managedSessionEvents({
        provider: 'claude-code',
        providerSessionId,
        ...at,
        cwd: '/work/web',
        model: 'claude-test',
      }),
    );
  const report = (
    providerSessionId: string,
    messageId: string,
    tokens: {
      input: number | null;
      output: number | null;
      cacheCreation: number | null;
      cacheRead: number | null;
    },
  ) =>
    base.pipeline.ingestEvents([
      managedUsageEvent({
        provider: 'claude-code',
        providerSessionId,
        ...at,
        messageId,
        model: 'claude-test',
        tokens,
      }),
    ]);
  return { usageOf, open, report };
}

describe('the usage of a lead turn’s session', () => {
  it('sums that session’s own records, keeps a category nobody reported as null, and says derived', async () => {
    const s = await setup();
    s.open('turn-a');
    s.open('turn-b');
    s.report('turn-a', 'm1', { input: 100, output: 10, cacheCreation: null, cacheRead: 500 });
    s.report('turn-a', 'm2', { input: 20, output: 5, cacheCreation: null, cacheRead: 400 });
    s.report('turn-b', 'm3', { input: 7, output: 1, cacheCreation: null, cacheRead: null });
    const a = s.usageOf('claude-code', 'turn-a');
    expect(a).toMatchObject({
      tokens: { input: 120, output: 15, cacheCreation: null, cacheRead: 900 },
      recordCount: 2,
      provenance: 'derived',
    });
    // Another turn's session is not mixed in.
    expect(s.usageOf('claude-code', 'turn-b')?.tokens.input).toBe(7);
  });

  it('is null, never 0, for a session the app does not know or one with no usage yet', async () => {
    const s = await setup();
    expect(s.usageOf('claude-code', 'never-seen')).toBeNull();
    s.open('no-usage-yet');
    expect(s.usageOf('claude-code', 'no-usage-yet')).toBeNull();
  });

  it('is null for a provider this app does not know', async () => {
    const s = await setup();
    s.open('turn-a');
    s.report('turn-a', 'm1', { input: 1, output: 1, cacheCreation: null, cacheRead: null });
    expect(s.usageOf('some-other-provider', 'turn-a')).toBeNull();
    expect(s.usageOf('codex', 'turn-a')).toBeNull();
  });
});
