import type { ProjectLeadResumeRecord } from '@acp/db';
import { StartRefusal } from './start-queue.js';

/**
 * ADR-0048 §2 (lead decision on the P5 review, finding 1): carries out an owner action that waited
 * for a slot, through the same service call the owner's click made, so every check of that call
 * applies again (a plan no longer pending, a change already merged: it is refused, and the queue
 * ends the action with the reason). Only ids, a decision and the owner's own words pass.
 */
export interface ResumeReplayDeps {
  decidePlan(ticketId: string, planId: string, body: unknown): Promise<unknown>;
  decidePlanOption(ticketId: string, body: unknown): Promise<unknown>;
  reviewAction(runId: string, body: unknown): Promise<unknown>;
  continueRun(runId: string): Promise<unknown>;
}

function stillQueued(value: unknown): boolean {
  return (
    typeof value === 'object' && value !== null && (value as { queued?: unknown }).queued === true
  );
}

export function createResumeReplay(
  deps: ResumeReplayDeps,
): (resume: ProjectLeadResumeRecord) => Promise<void> {
  return async (resume) => {
    const a = resume.action;
    let out: unknown;
    switch (a.type) {
      case 'plan':
        out = await deps.decidePlan(resume.ticketId, a.planId, {
          decision: a.decision,
          ...(a.comment !== undefined && { comment: a.comment }),
        });
        break;
      case 'plan-option':
        out = await deps.decidePlanOption(resume.ticketId, {
          decision: a.decision,
          ...(a.planOptionId !== undefined && { planOptionId: a.planOptionId }),
          ...(a.comment !== undefined && { comment: a.comment }),
        });
        break;
      case 'review':
        out = await deps.reviewAction(resume.runId, {
          agentRunId: a.agentRunId,
          action: a.action,
          ...(a.reason !== undefined && { reason: a.reason }),
          ...(a.comment !== undefined && { comment: a.comment }),
        });
        break;
      case 'continue':
        out = await deps.continueRun(resume.runId);
        break;
    }
    // The queue took the slot before it called: an answer that waits again is a slip, not a pass.
    if (stillQueued(out)) throw new StartRefusal('no-slot', 'No slot is free.');
  };
}
