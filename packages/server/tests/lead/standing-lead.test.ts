import { describe, expect, it } from 'vitest';
import { ProjectLeadSourceKeySchema } from '@acp/core';
import type { RunState } from '@acp/orchestrator';
import { createStandingLead, milestonesOf } from '../../src/lead/standing-lead.js';
import { collectingLogger, engineSetup } from './engine-setup.js';

/*
 * ADR-0044 §3, §8 step 4: run milestones become lead events in one place, behind the dispatch
 * switch, only for a run that was made for the standing lead and a lead that is on. Events carry
 * kinds, ids and source keys, never text. Synthetic states and ids only.
 */

interface AgentShape {
  id: string;
  kind?: string;
  status?: string;
  openQuestions?: number;
  change?: Record<string, unknown>;
}

/** A run state with only the fields `milestonesOf` reads. */
function state(
  agents: AgentShape[],
  options: { status?: string; updatedAt?: string; id?: string } = {},
): RunState {
  return {
    run: {
      id: options.id ?? 'run-1',
      status: options.status ?? 'RUNNING',
      updatedAt: options.updatedAt ?? '2026-12-26T10:00:00.000Z',
    },
    agents: agents.map((a) => ({ kind: 'worker', status: 'RUNNING', ...a })),
  } as unknown as RunState;
}

const LEAD = { id: 'lead-1', kind: 'lead' };

describe('milestonesOf', () => {
  it('tells the lead a run started, once, under a stable key', () => {
    const next = state([LEAD]);
    expect(milestonesOf(null, next)).toEqual([
      { kind: 'run_started', sourceKey: 'run:run-1:started' },
    ]);
    expect(milestonesOf(null, next)).toEqual(milestonesOf(null, next));
  });

  it('tells it a helper finished its turn, for the turn that ended and never for the lead', () => {
    const before = state([LEAD, { id: 'h1' }]);
    const waiting = state([LEAD, { id: 'h1', status: 'AWAITING_REVIEW', change: { round: 1 } }]);
    expect(milestonesOf(before, waiting)).toEqual([
      { kind: 'specialist_finished', sourceKey: 'agent-run:h1:finished:1' },
    ]);
    // Merged afterwards: the end was already told when the turn ended.
    const merged = state([LEAD, { id: 'h1', status: 'SUCCEEDED', change: { round: 1 } }]);
    expect(milestonesOf(waiting, merged)).toEqual([]);
    // The lead's own end is the lead's business.
    expect(milestonesOf(state([LEAD]), state([{ ...LEAD, status: 'SUCCEEDED' }]))).toEqual([]);
    // An agent that ends without a review (a failure) is a finish too.
    expect(milestonesOf(before, state([LEAD, { id: 'h1', status: 'FAILED' }]))).toEqual([
      { kind: 'specialist_finished', sourceKey: 'agent-run:h1:finished:0' },
    ]);
  });

  it('tells it a review result and a check result, failures as such', () => {
    const before = state([LEAD, { id: 'h1', status: 'AWAITING_REVIEW', change: { round: 0 } }]);
    const sent = state([
      LEAD,
      {
        id: 'h1',
        status: 'AWAITING_REVIEW',
        change: { round: 0, verdict: 'rework', checks: 'failed', headCommit: 'abc123' },
      },
    ]);
    expect(milestonesOf(before, sent)).toEqual([
      { kind: 'review_failed', sourceKey: 'review:h1:0:rework' },
      { kind: 'checks_failed', sourceKey: 'checks:h1:0:failed:abc123' },
    ]);
    const good = state([
      LEAD,
      {
        id: 'h1',
        status: 'AWAITING_REVIEW',
        change: { round: 0, verdict: 'approve', checks: 'passed', blockChecks: 'passed' },
      },
    ]);
    expect(milestonesOf(before, good).map((m) => m.kind)).toEqual([
      'handover_milestone',
      'handover_milestone',
      'handover_milestone',
    ]);
    // A check that is still pending, and one that did not change, tell nothing.
    const pending = state([
      LEAD,
      { id: 'h1', status: 'AWAITING_REVIEW', change: { round: 0, checks: 'pending' } },
    ]);
    expect(milestonesOf(before, pending)).toEqual([]);
    expect(milestonesOf(sent, sent)).toEqual([]);
  });

  it('tells it a question was answered, and when the run ended', () => {
    const asking = state([LEAD, { id: 'h1', openQuestions: 2 }]);
    const answered = state([LEAD, { id: 'h1', openQuestions: 0 }], {
      updatedAt: '2026-12-26T11:00:00.000Z',
    });
    const [reply] = milestonesOf(asking, answered);
    expect(reply?.kind).toBe('owner_reply');
    // Two answers at different times are two events.
    const later = state([LEAD, { id: 'h1', openQuestions: 0 }], {
      updatedAt: '2026-12-26T12:00:00.000Z',
    });
    expect(milestonesOf(asking, later)[0]?.sourceKey).not.toBe(reply?.sourceKey);
    const done = state([LEAD], { status: 'COMPLETED' });
    expect(milestonesOf(state([LEAD]), done)).toEqual([
      { kind: 'handover_milestone', sourceKey: 'run:run-1:ended:COMPLETED' },
    ]);
    expect(milestonesOf(done, done)).toEqual([]);
  });

  // ADR-0046 §12: the milestones of the blocks the simple flow did not have.
  it('tells it a researcher, a planner, a tester and a final reviewer ended, by agent id', () => {
    const kinds = ['researcher', 'planner', 'tester', 'reviewer'];
    const before = state([LEAD, ...kinds.map((kind) => ({ id: `${kind}-1`, kind }))]);
    const after = state([
      LEAD,
      ...kinds.map((kind) => ({ id: `${kind}-1`, kind, status: 'SUCCEEDED' })),
    ]);
    expect(milestonesOf(before, after)).toEqual(
      kinds.map((kind) => ({
        kind: 'specialist_finished',
        sourceKey: `agent-run:${kind}-1:finished:0`,
      })),
    );
  });

  it('tells it two helper blocks apart: each helper has its own keys', () => {
    const before = state([
      LEAD,
      { id: 'h1', status: 'AWAITING_REVIEW', change: { round: 0 } },
      { id: 'h2', status: 'AWAITING_REVIEW', change: { round: 0 } },
    ]);
    const after = state([
      LEAD,
      { id: 'h1', status: 'AWAITING_REVIEW', change: { round: 0, verdict: 'approve' } },
      { id: 'h2', status: 'AWAITING_REVIEW', change: { round: 0, verdict: 'rework' } },
    ]);
    expect(milestonesOf(before, after)).toEqual([
      { kind: 'handover_milestone', sourceKey: 'review:h1:0:approve' },
      { kind: 'review_failed', sourceKey: 'review:h2:0:rework' },
    ]);
  });

  it('tells it a specialist asked it a question, once per question', () => {
    const quiet = state([LEAD, { id: 'qa', kind: 'tester' }]);
    const asked = state([LEAD, { id: 'qa', kind: 'tester', openQuestions: 1 }], {
      updatedAt: '2026-12-26T10:05:00.000Z',
    });
    const [question] = milestonesOf(quiet, asked);
    expect(question).toEqual({
      kind: 'specialist_question',
      sourceKey: 'question:qa:asked:1:2026-12-26T10:05:00.000Z',
    });
    // A second question is a second event; the same state again tells nothing.
    const again = state([LEAD, { id: 'qa', kind: 'tester', openQuestions: 2 }], {
      updatedAt: '2026-12-26T10:06:00.000Z',
    });
    expect(milestonesOf(asked, again)[0]?.sourceKey).not.toBe(question?.sourceKey);
    expect(milestonesOf(asked, asked)).toEqual([]);
  });

  it('tells it a plan the owner decided, from the effect, once per plan and decision', () => {
    const run = state([LEAD]);
    const approved = [{ type: 'plan-decided', planId: 'plan-1', status: 'approved' }] as never;
    const back = [{ type: 'plan-decided', planId: 'plan-1', status: 'changes-requested' }] as never;
    expect(milestonesOf(run, run, approved)).toEqual([
      { kind: 'plan_decided', sourceKey: 'plan:plan-1:decided:approved' },
    ]);
    expect(milestonesOf(run, run, back)).toEqual([
      { kind: 'plan_decided', sourceKey: 'plan:plan-1:decided:changes-requested' },
    ]);
    // No effect, no event: the plan being submitted is the owner's to decide, not the lead's news.
    expect(milestonesOf(run, run, [{ type: 'plan-submitted', planId: 'plan-1' }] as never)).toEqual(
      [],
    );
  });

  it('tells it a failure the workflow sent to it, and a fix the workflow started or moved', () => {
    const run = state([LEAD], { updatedAt: '2026-12-26T10:30:00.000Z' });
    const toLead = (event: string) =>
      [
        {
          type: 'failure-routed',
          kind: 'to-lead',
          event,
          fixId: null,
          fixerAgentRunId: null,
          targetNodeId: null,
          sourceNodeId: 'qa',
          round: 2,
          maxRounds: 2,
          reason: 'rounds-used',
        },
      ] as never;
    const [tests] = milestonesOf(run, run, toLead('tests-failed'));
    expect(tests?.kind).toBe('checks_failed');
    expect(tests?.sourceKey).toBe(
      'failure:run-1:to-lead:tests-failed:qa:rounds-used:2:2026-12-26T10:30:00.000Z',
    );
    expect(milestonesOf(run, run, toLead('review-rework'))[0]?.kind).toBe('review_failed');
    // The same failure at another time is another event.
    const later = state([LEAD], { updatedAt: '2026-12-26T11:30:00.000Z' });
    expect(milestonesOf(later, later, toLead('tests-failed'))[0]?.sourceKey).not.toBe(
      tests?.sourceKey,
    );
    const fix = (kind: string, fixerAgentRunId: string | null) =>
      [
        {
          type: 'failure-routed',
          kind,
          event: 'tests-failed',
          fixId: 'fix-1',
          fixerAgentRunId,
          targetNodeId: 'helpers',
          sourceNodeId: 'qa',
          round: 1,
          maxRounds: 2,
          reason: null,
        },
      ] as never;
    expect(milestonesOf(run, run, fix('fix-started', 'h9'))).toEqual([
      { kind: 'handover_milestone', sourceKey: 'fix:fix-1:fix-started:h9' },
    ]);
    expect(milestonesOf(run, run, fix('rerouted', null))).toEqual([
      { kind: 'handover_milestone', sourceKey: 'fix:fix-1:rerouted:lead' },
    ]);
  });

  it('only makes keys the event table accepts', () => {
    const before = state([LEAD, { id: 'h1', openQuestions: 1 }]);
    const after = state(
      [
        LEAD,
        {
          id: 'h1',
          status: 'AWAITING_REVIEW',
          openQuestions: 0,
          change: { round: 2, verdict: 'rework', checks: 'failed', headCommit: null },
        },
      ],
      { status: 'FAILED' },
    );
    const effects = [
      { type: 'plan-decided', planId: 'p1', status: 'approved' },
      {
        type: 'failure-routed',
        kind: 'to-lead',
        event: 'merge-conflict',
        fixId: null,
        fixerAgentRunId: null,
        targetNodeId: null,
        sourceNodeId: null,
        round: null,
        maxRounds: null,
        reason: null,
      },
    ] as never;
    const all = [
      ...milestonesOf(null, after),
      ...milestonesOf(before, after),
      ...milestonesOf(before, after, effects),
    ];
    expect(all.length).toBeGreaterThan(3);
    for (const m of all)
      expect(ProjectLeadSourceKeySchema.safeParse(m.sourceKey).success).toBe(true);
  });
});

function standingOver(
  s: ReturnType<typeof engineSetup>,
  options: {
    dispatch?: boolean;
    vm?: boolean;
    issues?: readonly string[] | undefined;
  } = {},
) {
  const log = collectingLogger();
  const woke = { count: 0 };
  const standing = createStandingLead({
    repos: s.lead,
    modeOf: (runId) => s.orch.runs.getLeadMode(runId),
    vmOf: () => options.vm ?? true,
    flowIssuesOf: () => ('issues' in options ? options.issues : []),
    dispatch: () => options.dispatch ?? true,
    onRecorded: () => woke.count++,
    logger: log.logger,
  });
  return { standing, woke, log };
}

function stateOf(work: { run: { id: string }; agent: { id: string } }, projectId: string) {
  const next = state([{ id: work.agent.id, kind: 'lead' }], { id: work.run.id });
  return {
    ...next,
    run: { ...next.run, projectId, ticketId: 'set-by-test' },
  } as unknown as RunState;
}

describe('the standing lead’s recorder', () => {
  it('records nothing while dispatch is off, and serves no new run', () => {
    const s = engineSetup();
    const work = s.ticketRun();
    const { standing, woke } = standingOver(s, { dispatch: false });
    expect(standing.serves(s.project.id)).toBe(false);
    // A run already made as standing stays standing; the flag only gates recording.
    expect(standing.isStanding(work.run.id)).toBe(true);
    standing.observe(null, stateOf(work, s.project.id));
    standing.ownerMessage(work.run, 'm1');
    expect(s.lead.events.counts(s.record.id)).toEqual({ queued: 0, claimed: 0, blocked: 0 });
    expect(woke.count).toBe(0);
  });

  it('reads a run’s stored mode without the flag: a standing run never gets a lead of its own', () => {
    const s = engineSetup();
    const standing = s.ticketRun('Standing', true);
    const own = s.ticketRun('Own', false);
    const off = standingOver(s, { dispatch: false }).standing;
    expect(off.isStanding(standing.run.id)).toBe(true);
    expect(off.isStanding(own.run.id)).toBe(false);
    // The flag still decides only for runs not yet made.
    expect(off.serves(s.project.id)).toBe(false);
  });

  it('serves a run only when dispatch is on and the project’s lead is on', () => {
    const s = engineSetup({ enabled: false });
    const { standing } = standingOver(s);
    expect(standing.serves(s.project.id)).toBe(false);
    expect(standing.serves('unknown-project')).toBe(false);
    s.lead.leads.setEnabled(s.project.id, true);
    expect(standing.serves(s.project.id)).toBe(true);
  });

  it('serves nothing for a lead that is on but cannot work: no VM, or a workflow it does not support', () => {
    const s = engineSetup();
    s.lead.leads.setEnabled(s.project.id, true);
    expect(standingOver(s).standing.serves(s.project.id)).toBe(true);
    // No VM row: the lead works in the VM only.
    expect(standingOver(s, { vm: false }).standing.serves(s.project.id)).toBe(false);
    // A workflow with issues, and one that could not be read (unknown means no).
    expect(
      standingOver(s, {
        issues: ['The workflow has no planner; the standing lead needs one.'],
      }).standing.serves(s.project.id),
    ).toBe(false);
    expect(standingOver(s, { issues: undefined }).standing.serves(s.project.id)).toBe(false);
  });

  it('records a run’s milestones once, however often they are observed, and wakes the loop', () => {
    const s = engineSetup();
    const work = s.ticketRun();
    const { standing, woke } = standingOver(s);
    const run = { ...work.run, ticketId: work.ticket.id };
    const next = {
      ...state([{ id: work.agent.id, kind: 'lead' }], { id: work.run.id }),
      run,
    } as unknown as RunState;
    standing.observe(null, next);
    standing.observe(null, next);
    standing.ownerMessage(run, 'msg-1');
    standing.ownerMessage(run, 'msg-1');
    const events = s.lead.events.list(s.record.id);
    expect(events.map((e) => [e.kind, e.sourceKey])).toEqual([
      ['run_started', `run:${work.run.id}:started`],
      ['owner_reply', 'owner-message:msg-1'],
    ]);
    expect(events.every((e) => e.runId === work.run.id && e.ticketId === work.ticket.id)).toBe(
      true,
    );
    // Woken for the new events only, not for a repeat.
    expect(woke.count).toBe(2);
  });

  it('records the end of a run the owner stopped, but does not wake a turn for it', () => {
    const s = engineSetup();
    const work = s.ticketRun();
    const { standing, woke } = standingOver(s);
    const run = { ...work.run, ticketId: work.ticket.id };
    const at = (status: string) =>
      ({
        ...state([{ id: work.agent.id, kind: 'lead' }], { id: work.run.id, status }),
        run: { ...run, status },
      }) as unknown as RunState;
    standing.observe(null, at('PLANNING'));
    expect(woke.count).toBe(1);
    // The owner's Stop: the end is recorded for the lead to read on its next wake, no turn starts.
    standing.observe(at('PLANNING'), at('CANCELLING'));
    standing.observe(at('CANCELLING'), at('CANCELLED'));
    expect(s.lead.events.list(s.record.id).map((e) => e.sourceKey)).toEqual([
      `run:${work.run.id}:started`,
      `run:${work.run.id}:ended:CANCELLED`,
    ]);
    expect(woke.count).toBe(1);
    // Any other end still wakes it: the lead has the result to look at.
    const other = s.ticketRun('Other');
    const otherRun = { ...other.run, ticketId: other.ticket.id };
    const done = (status: string) =>
      ({
        ...state([{ id: other.agent.id, kind: 'lead' }], { id: other.run.id, status }),
        run: { ...otherRun, status },
      }) as unknown as RunState;
    standing.observe(done('RUNNING'), done('COMPLETED'));
    expect(woke.count).toBe(2);
  });

  it('records nothing for a run with its own lead, for a lead that is off, or for a run without a ticket', () => {
    const s = engineSetup();
    const { standing } = standingOver(s);
    const own = s.ticketRun('Own lead', false);
    standing.ownerMessage({ ...own.run, ticketId: own.ticket.id }, 'm');
    expect(standing.isStanding(own.run.id)).toBe(false);
    const work = s.ticketRun();
    standing.ownerMessage({ id: work.run.id, projectId: s.project.id, ticketId: null }, 'm');
    s.lead.leads.setEnabled(s.project.id, false);
    standing.ownerMessage({ ...work.run, ticketId: work.ticket.id }, 'm');
    expect(s.lead.events.list(s.record.id)).toEqual([]);
    // The run itself stays a standing run: a run never changes mode (it only hears nothing now).
    expect(standing.isStanding(work.run.id)).toBe(true);
  });

  it('never throws into the engine: a failed write is logged with ids only', () => {
    const s = engineSetup();
    const work = s.ticketRun();
    const { log } = standingOver(s);
    // A run of another project cannot be recorded: the repository refuses it.
    const other = { id: 'no-such-run', projectId: s.project.id, ticketId: work.ticket.id };
    const wrong = createStandingLead({
      repos: s.lead,
      modeOf: () => 'standing',
      vmOf: () => true,
      flowIssuesOf: () => [],
      dispatch: () => true,
      logger: log.logger,
    });
    expect(() => wrong.ownerMessage(other, 'secret-message-id')).not.toThrow();
    expect(log.lines.some((l) => l.message === 'lead events not recorded')).toBe(true);
    expect(JSON.stringify(log.lines)).not.toContain('secret-message-id');
  });
});
