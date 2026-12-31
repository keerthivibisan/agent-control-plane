import { describe, expect, it } from 'vitest';
import type { ProjectLeadResumeAction } from '@acp/core';
import type { ProjectLeadResumeRecord } from '@acp/db';
import { createResumeReplay, type ResumeReplayDeps } from '../../src/lead/resume-replay.js';
import { StartRefusal } from '../../src/lead/start-queue.js';

/*
 * ADR-0048 §2: a waiting owner action is carried out through the same service call the owner's
 * click made, with only ids, the decision and the owner's own words. Fakes only.
 */

function record(action: ProjectLeadResumeAction): ProjectLeadResumeRecord {
  return {
    id: 'resume-1',
    leadId: 'lead-1',
    runId: 'run-1',
    ticketId: 'ticket-1',
    action,
    state: 'queued',
    reason: null,
    createdAt: '2026-12-31T00:00:00.000Z',
    updatedAt: '2026-12-31T00:00:00.000Z',
  };
}

function fakes(answer: unknown = { ok: true }) {
  const calls: { name: string; args: unknown[] }[] = [];
  const deps: ResumeReplayDeps = {
    decidePlan: (...args) => {
      calls.push({ name: 'decidePlan', args });
      return Promise.resolve(answer);
    },
    decidePlanOption: (...args) => {
      calls.push({ name: 'decidePlanOption', args });
      return Promise.resolve(answer);
    },
    reviewAction: (...args) => {
      calls.push({ name: 'reviewAction', args });
      return Promise.resolve(answer);
    },
    continueRun: (...args) => {
      calls.push({ name: 'continueRun', args });
      return Promise.resolve(answer);
    },
  };
  return { calls, replay: createResumeReplay(deps) };
}

describe('the replay of a waiting owner action', () => {
  it('sends a plan decision to the ticket with its comment, and nothing else', async () => {
    const { calls, replay } = fakes();
    await replay(
      record({ type: 'plan', planId: 'plan-1', decision: 'request-changes', comment: 'Smaller.' }),
    );
    expect(calls).toEqual([
      {
        name: 'decidePlan',
        args: ['ticket-1', 'plan-1', { decision: 'request-changes', comment: 'Smaller.' }],
      },
    ]);
  });

  it('sends a plan option decision with the chosen option', async () => {
    const { calls, replay } = fakes();
    await replay(record({ type: 'plan-option', decision: 'approve', planOptionId: 'opt-2' }));
    expect(calls).toEqual([
      {
        name: 'decidePlanOption',
        args: ['ticket-1', { decision: 'approve', planOptionId: 'opt-2' }],
      },
    ]);
  });

  it('sends a review action to the run: rework with its comment, merge anyway with its reason', async () => {
    const { calls, replay } = fakes();
    await replay(
      record({ type: 'review', agentRunId: 'agent-1', action: 'rework', comment: 'Fix.' }),
    );
    await replay(
      record({ type: 'review', agentRunId: 'agent-1', action: 'merge-anyway', reason: 'Flaky.' }),
    );
    expect(calls).toEqual([
      {
        name: 'reviewAction',
        args: ['run-1', { agentRunId: 'agent-1', action: 'rework', comment: 'Fix.' }],
      },
      {
        name: 'reviewAction',
        args: ['run-1', { agentRunId: 'agent-1', action: 'merge-anyway', reason: 'Flaky.' }],
      },
    ]);
  });

  it('continues the run', async () => {
    const { calls, replay } = fakes();
    await replay(record({ type: 'continue' }));
    expect(calls).toEqual([{ name: 'continueRun', args: ['run-1'] }]);
  });

  it('treats an answer that waits again as a slip: no slot, so the queue keeps the action', async () => {
    for (const action of [
      { type: 'continue' },
      { type: 'plan', planId: 'p', decision: 'approve' },
    ] as const) {
      const { replay } = fakes({ queued: true });
      await expect(replay(record(action))).rejects.toMatchObject({
        constructor: StartRefusal,
        code: 'no-slot',
      });
    }
  });

  it('lets a refusal of the service through, so the queue ends the action with its reason', async () => {
    const replay = createResumeReplay({
      decidePlan: () => Promise.reject(new Error('plan_not_pending')),
      decidePlanOption: () => Promise.resolve(undefined),
      reviewAction: () => Promise.resolve(undefined),
      continueRun: () => Promise.resolve(undefined),
    });
    await expect(
      replay(record({ type: 'plan', planId: 'p', decision: 'approve' })),
    ).rejects.toThrow('plan_not_pending');
  });
});
