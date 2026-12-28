import { describe, it } from 'vitest';
import { expectClean, smallGraphShard } from './small-graphs.js';

/**
 * Layer 4, shard 2 of 4: every small graph the validator accepts runs with no invariant
 * violation or deadlock in any explored behaviour (soundness); every graph it rejects is refused
 * by compile (completeness). A flagged accepted graph is a validator gap. Synthetic data only.
 */
describe('layer 4: small graphs (shard 2/4)', () => {
  it('accepted graphs are sound, rejected graphs never compile', () => {
    expectClean(smallGraphShard(1, 4));
    // 300 s, not 120 s: CI runs every package's tests at once, and ticket types made each shard
    // about a third slower (CI hit 121 s; about 19 s alone on a laptop).
  }, 300_000);
});
