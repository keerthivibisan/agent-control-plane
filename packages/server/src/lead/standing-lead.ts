import type { ProjectLeadEventKind } from '@acp/core';
import type { ProjectLeadRepositories, RunLeadMode } from '@acp/db';
import {
  isActiveAgentStatus,
  isTerminalRunStatus,
  TERMINAL_AGENT_STATUSES,
  type EngineEffect,
  type RunState,
} from '@acp/orchestrator';
import { errorFields, type Logger } from '../logger.js';

/**
 * ADR-0044 §8 step 4: the one place that decides whether the standing lead serves a run, and the
 * one place that turns run milestones into lead events. Both are behind `dispatch`, a server-internal
 * flag that no owner action can set (step 6 turns it on). With the flag off every method here is a
 * no-op: no row is written, nothing is read, and a run is made exactly as before.
 *
 * Events carry a kind, the run and ticket ids and a source key. Never a message, a name or a path
 * (ADR-0009, ADR-0044 §2).
 */

/** A fact about a run the lead is told about. `sourceKey` makes recording it idempotent. */
export interface LeadMilestone {
  kind: ProjectLeadEventKind;
  sourceKey: string;
}

/** Keys use only ids, statuses and counters: they must pass `ProjectLeadSourceKeySchema`. */
const plain = (text: string): string => text.replace(/[^A-Za-z0-9:._\-/]/g, '_');

/**
 * The milestones one engine transition made, from the two states and its effects (pure). `prev` is
 * null for a run that was just created. Helper finished (any agent: a researcher, a planner, a
 * tester or a final reviewer too), review result, check result, a question answered and the run's
 * end; and, from the effects, a plan the owner decided and a failure the workflow routed (a fix
 * started or moved, or one that waits for the lead). The owner's own messages come from the chat
 * call (`ownerMessage`). ADR-0046 §12: none of these is new as a kind; each keeps a source key of
 * ids only.
 */
export function milestonesOf(
  prev: RunState | null,
  next: RunState,
  effects: readonly EngineEffect[] = [],
): LeadMilestone[] {
  const out: LeadMilestone[] = [];
  const runId = next.run.id;
  if (prev === null) {
    out.push({ kind: 'run_started', sourceKey: `run:${runId}:started` });
    return out;
  }
  const before = new Map(prev.agents.map((a) => [a.id, a]));
  for (const agent of next.agents) {
    const was = before.get(agent.id);
    if (was === undefined || agent.kind === 'lead') continue;
    const round = agent.change?.round ?? 0;
    // A helper's turn ended: its process is gone (AWAITING_REVIEW) or the agent is over. A move
    // from AWAITING_REVIEW to a final state was already told when the turn ended.
    const ended =
      agent.status === 'AWAITING_REVIEW' || TERMINAL_AGENT_STATUSES.includes(agent.status);
    if (ended && isActiveAgentStatus(was.status) && agent.status !== was.status) {
      out.push({
        kind: 'specialist_finished',
        sourceKey: `agent-run:${agent.id}:finished:${round}`,
      });
    }
    const verdict = agent.change?.verdict ?? null;
    if (verdict !== null && verdict !== (was.change?.verdict ?? null)) {
      out.push({
        kind: verdict === 'rework' ? 'review_failed' : 'handover_milestone',
        sourceKey: `review:${agent.id}:${round}:${verdict}`,
      });
    }
    const checks = agent.change?.checks ?? null;
    if (checks !== null && checks !== 'pending' && checks !== (was.change?.checks ?? null)) {
      out.push({
        kind: checks === 'failed' ? 'checks_failed' : 'handover_milestone',
        sourceKey: `checks:${agent.id}:${round}:${checks}:${agent.change?.headCommit ?? 'unsealed'}`,
      });
    }
    const block = agent.change?.blockChecks;
    if (block !== undefined && block !== 'pending' && block !== was.change?.blockChecks) {
      out.push({
        kind: block === 'failed' ? 'checks_failed' : 'handover_milestone',
        sourceKey: `block-checks:${agent.id}:${round}:${block}:${agent.change?.headCommit ?? 'unsealed'}`,
      });
    }
    // A specialist (a helper, a researcher, a tester, a reviewer) asked its parent, the lead, a
    // question: its count of open questions rose. The text reaches the lead's next brief from the
    // engine's own notice; the event wakes it. The count and the time tell two questions apart.
    if ((agent.openQuestions ?? 0) > (was.openQuestions ?? 0)) {
      out.push({
        kind: 'specialist_question',
        sourceKey: plain(
          `question:${agent.id}:asked:${agent.openQuestions ?? 0}:${next.run.updatedAt}`,
        ),
      });
    }
    // A question the agent asked was answered: its count of open questions fell to none. The
    // transition's own time tells two answers apart.
    if ((was.openQuestions ?? 0) > 0 && (agent.openQuestions ?? 0) === 0) {
      out.push({
        kind: 'owner_reply',
        sourceKey: plain(`question:${agent.id}:answered:${next.run.updatedAt}`),
      });
    }
  }
  for (const effect of effects) {
    // A plan the owner approved or sent back (or Full auto approved): a lead that writes the plan
    // itself, or starts helpers once it is approved, has no other word of it (its engine notice
    // goes to a lead that has no session of its own).
    if (effect.type === 'plan-decided') {
      out.push({
        kind: 'plan_decided',
        sourceKey: `plan:${effect.planId}:decided:${effect.status}`,
      });
    }
    if (effect.type === 'failure-routed') {
      if (effect.kind === 'to-lead') {
        // The workflow sends this failure to the lead, who decides: nobody works on it until then.
        out.push({
          kind: effect.event === 'review-rework' ? 'review_failed' : 'checks_failed',
          sourceKey: plain(
            `failure:${runId}:to-lead:${effect.event}:${effect.sourceNodeId ?? 'ticket'}:${effect.reason ?? 'none'}:${effect.round ?? 0}:${next.run.updatedAt}`,
          ),
        });
      } else {
        // A fix the workflow started or moved: the lead may still move it (`reroute_fix`).
        out.push({
          kind: 'handover_milestone',
          sourceKey: plain(
            `fix:${effect.fixId ?? 'none'}:${effect.kind}:${effect.fixerAgentRunId ?? 'lead'}`,
          ),
        });
      }
    }
  }
  if (isTerminalRunStatus(next.run.status) && !isTerminalRunStatus(prev.run.status)) {
    out.push({
      kind: 'handover_milestone',
      sourceKey: `run:${runId}:ended:${next.run.status}`,
    });
  }
  return out;
}

export interface StandingLeadDeps {
  repos: Pick<ProjectLeadRepositories, 'leads' | 'events'>;
  /** Mode of a run, read from the database (`runs.getLeadMode`). */
  modeOf: (runId: string) => RunLeadMode | null | undefined;
  /** Whether the project has a VM now. The lead works in the VM only (ADR-0044 §6). */
  vmOf: (projectId: string) => boolean;
  /**
   * Why the project's workflow is not one the lead supports now (`projectLeadFlowIssues` over the
   * effective graph); empty when it is, `undefined` when it cannot be read (then nothing is served).
   */
  flowIssuesOf: (projectId: string) => readonly string[] | undefined;
  /** The dispatch switch. A server-internal flag; false by default and never the owner's. */
  dispatch: () => boolean;
  /** Called after an event was newly recorded: the wake loop looks again. */
  onRecorded?: () => void;
  logger: Logger;
}

export interface StandingLead {
  /**
   * Whether a run created now for the project is served by the standing lead: dispatch is on, the
   * project's lead is on, and the project still has a VM and a workflow the lead supports (the
   * owner's opt-in checked both once; an opted-in project that lost either fails safe and its
   * runs get a lead of their own). Decided once, at creation; the run keeps the answer
   * (ADR-0044 §6).
   */
  serves(projectId: string): boolean;
  /** Whether the run was created in standing mode (a stored fact, read without the flag). */
  isStanding(runId: string): boolean;
  /** Records the milestones of one engine transition. Never throws. */
  observe(prev: RunState | null, next: RunState, effects?: readonly EngineEffect[]): void;
  /** The owner wrote to the run. `messageId` is the stored message's id, never its text. */
  ownerMessage(run: { id: string; projectId: string; ticketId: string | null }, id: string): void;
}

export function createStandingLead(deps: StandingLeadDeps): StandingLead {
  function recordAll(
    run: { id: string; projectId: string; ticketId: string | null },
    milestones: readonly LeadMilestone[],
    options: { wake: boolean } = { wake: true },
  ): void {
    if (milestones.length === 0 || !deps.dispatch() || run.ticketId === null) return;
    if (deps.modeOf(run.id) !== 'standing') return;
    const lead = deps.repos.leads.get(run.projectId);
    // A lead that was switched off hears nothing new; what it already has stays queued.
    if (lead === undefined || !lead.enabled) return;
    let created = 0;
    for (const milestone of milestones) {
      const result = deps.repos.events.record(lead.id, {
        runId: run.id,
        ticketId: run.ticketId,
        kind: milestone.kind,
        sourceKey: milestone.sourceKey,
      });
      if (result.created) created++;
    }
    if (created > 0) {
      deps.logger.log('info', 'lead events recorded', {
        projectId: run.projectId,
        runId: run.id,
        created,
      });
      // A recorded event is queued for the lead either way; only some of them start a turn.
      if (options.wake) deps.onRecorded?.();
    }
  }

  return {
    serves(projectId) {
      if (!deps.dispatch()) return false;
      if (deps.repos.leads.get(projectId)?.enabled !== true) return false;
      if (!deps.vmOf(projectId)) return false;
      const issues = deps.flowIssuesOf(projectId);
      return issues !== undefined && issues.length === 0;
    },
    // The stored mode, not the flag: a run never changes mode (ADR-0044 §6), so a standing run
    // never gets a lead of its own, even if dispatch is later off.
    isStanding(runId) {
      return deps.modeOf(runId) === 'standing';
    },
    observe(prev, next, effects) {
      if (!deps.dispatch()) return;
      try {
        // A run the owner stopped records its end like any other, but it does not wake a turn by
        // itself: the lead reads it on its next wake (ADR-0044 step 6 fix). Waking one costs a
        // session that holds the project's VM, for a run that has nothing left to do.
        const stopped = next.run.status === 'CANCELLING' || next.run.status === 'CANCELLED';
        recordAll(next.run, milestonesOf(prev, next, effects), { wake: !stopped });
      } catch (error) {
        deps.logger.log('error', 'lead events not recorded', {
          runId: next.run.id,
          ...errorFields(error),
        });
      }
    },
    ownerMessage(run, id) {
      if (!deps.dispatch()) return;
      try {
        recordAll(run, [{ kind: 'owner_reply', sourceKey: plain(`owner-message:${id}`) }]);
      } catch (error) {
        deps.logger.log('error', 'lead events not recorded', {
          runId: run.id,
          ...errorFields(error),
        });
      }
    },
  };
}
