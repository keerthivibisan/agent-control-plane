import { describe, expect, it } from 'vitest';
import {
  SERVED_BY_PROJECT_LEAD_ACTIVITY,
  agentEvent,
  ownerChat,
  serveLeadByProjectLead,
} from '../src/index.js';
import { LEAD, makeCtx, newRun, ok, refused, statusOf } from './helpers.js';

/** The run as a ticket run leaves it before the lead's start: the lead is STARTING. */
const startingRun = () => ok(ownerChat(newRun(), 'go', makeCtx(100))).state;

/*
 * ADR-0044 §6: a run made for the project's standing lead has no lead session of its own. Its
 * lead row says who serves it instead of staying `STARTING`.
 */

describe('serveLeadByProjectLead', () => {
  it('moves a starting lead to running and says who serves it, with no effect and no session', () => {
    const state = startingRun();
    expect(statusOf(state, LEAD)).toBe('STARTING');
    const result = ok(serveLeadByProjectLead(state, LEAD, makeCtx(1000, 's')));
    expect(statusOf(result.state, LEAD)).toBe('RUNNING');
    expect(result.state.agents.find((a) => a.id === LEAD)?.latestActivity).toBe(
      SERVED_BY_PROJECT_LEAD_ACTIVITY,
    );
    expect(result.effects).toEqual([]);
  });

  it('is idempotent, and leaves a lead that is already past STARTING alone', () => {
    const once = ok(serveLeadByProjectLead(startingRun(), LEAD, makeCtx(1000, 's'))).state;
    const twice = ok(serveLeadByProjectLead(once, LEAD, makeCtx(2000, 't')));
    expect(twice.state.agents).toEqual(once.agents);
    expect(twice.effects).toEqual([]);
    // A lead whose own session started (an event moved it on) keeps what it said.
    const started = ok(
      agentEvent(
        startingRun(),
        LEAD,
        { type: 'started', providerSessionId: 'sess-1' } as never,
        makeCtx(1000, 'e'),
      ),
    ).state;
    const kept = ok(serveLeadByProjectLead(started, LEAD, makeCtx(2000, 't')));
    expect(kept.state.agents.find((a) => a.id === LEAD)?.latestActivity).not.toBe(
      SERVED_BY_PROJECT_LEAD_ACTIVITY,
    );
  });

  it('refuses an agent that is not the run’s lead, and an unknown one', () => {
    expect(refused(serveLeadByProjectLead(newRun(), 'nobody', makeCtx()))).toBe('unknown-agent');
  });
});
