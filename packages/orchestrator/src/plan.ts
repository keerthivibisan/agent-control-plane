import type {
  PlanStep,
  ProjectWorkflow,
  Ticket,
  TicketPlan,
  TicketPlanDecider,
  WorkflowNodeId,
  WorkflowProgram,
} from '@acp/core';
import { helperBriefLines } from './briefs.js';
import { planNote, recordOutputNote, researcherBriefLines, withHandoffs } from './handoffs.js';
import { isMultiPlanner, proposedOptions, submitPlanOption } from './plan-options.js';
import { applyCommand } from './commands.js';
import type { Draft } from './draft.js';
import { refusal } from './errors.js';
import type { Refusal } from './errors.js';
import { runLimits } from './limits.js';
import { PLAN_BRANCH_REFUSAL, planBranchCommand } from './plan-branch-check.js';
import { isAgentOverBudget } from './policy.js';
import { hasNamedHelpers, programFullAuto, resolveHelper } from './program.js';
import { isSeparatePlanner, launchFieldsFor } from './stages.js';
import { ticketDataBlock } from './ticket-text.js';
import type { EngineContext, EngineResult, PlanOption, RunLimits, RunState } from './state.js';
import { isLiveAgentStatus } from './transitions.js';

/**
 * Plan-first runs (ADR-0016, README §4.2): PLANNING → `submit_plan` → PLAN_REVIEW → the owner
 * approves (→ RUNNING) or requests changes (→ PLANNING, the comment goes to the lead, a new plan
 * version follows). Plans are owner-facing text and are stored (ADR-0016); they live in
 * `RunState.plans`, oldest first.
 *
 * Separate planner mode (ADR-0019): the planner, not the lead, submits and revises the plan. On
 * approval the planner stops and the lead starts with its brief plus the approved plan; the lead
 * cannot submit or change a plan.
 */

/** The role name for steps the lead does itself; not counted as a helper. */
export const LEAD_ROLE = 'Lead';

/**
 * Roles a plan step may not name: the lead and the planner are read-only coordinators, so a step
 * given to them would never be done (owner report, 2026-10-17). Compared trimmed, ignoring case.
 */
const NON_HELPER_ROLES: ReadonlySet<string> = new Set([
  'lead',
  'the lead',
  'lead agent',
  'planner',
  'orchestrator',
]);

/** True when a plan step names a coordinator instead of a helper role. */
export function isNonHelperRole(role: string): boolean {
  return NON_HELPER_ROLES.has(role.trim().toLowerCase());
}

/** Distinct helper roles in the steps, ignoring case and the lead's own steps (older plans). */
export function plannedHelpers(steps: readonly Pick<PlanStep, 'role'>[]): number {
  const roles = new Set(
    steps.map((s) => s.role.trim().toLowerCase()).filter((r) => r !== LEAD_ROLE.toLowerCase()),
  );
  return roles.size;
}

export { approvedPlan, pendingPlan } from './plan-read.js';

/** ADR-0046 §7.2: no plan exists or is decided while the run waits for the playbook choice. */
const HOLD_PLAN_REFUSAL =
  'The run waits for the choice of playbook: no plan can be made or decided until it starts.';

/**
 * The lead's `submit_plan` (input already validated with `LeadToolInputs.submit_plan`). Allowed only
 * while the run is PLANNING; files the next plan version and moves the run to PLAN_REVIEW.
 */
export function submitPlan(
  state: RunState,
  callerAgentRunId: string,
  input: { summary: string; steps: readonly (PlanStep & { helper?: string | undefined })[] },
  ctx: EngineContext,
): EngineResult<string> {
  return applyCommand(state, ctx, (d) => {
    if (d.hold !== undefined) return refusal('run-not-active', HOLD_PLAN_REFUSAL);
    // ADR-0037 §4: with several planners, each live planner submits its own plan option.
    const multi = isMultiPlanner(d);
    const caller = d.agent(callerAgentRunId);
    const author =
      multi && caller?.kind === 'planner' && isLiveAgentStatus(caller.status)
        ? caller
        : multi
          ? undefined
          : d.planningAgent();
    if (author === undefined || author.id !== callerAgentRunId) {
      if (!isSeparatePlanner(d)) {
        return refusal('not-lead', 'Only the lead agent can submit a plan.');
      }
      return refusal(
        'not-lead',
        d.lead()?.id === callerAgentRunId
          ? 'The planner writes the plan in this project; the approved plan cannot be changed.'
          : 'Only the planner can submit a plan.',
      );
    }
    if (d.run.status === 'CANCELLING' || d.run.status === 'CANCELLED') {
      return refusal('run-cancelling', 'The run is being stopped.');
    }
    if (d.run.status === 'PLAN_REVIEW') {
      return refusal(
        'run-not-active',
        multi
          ? 'The plans are waiting for the owner; wait for their decision.'
          : 'A plan is already waiting for the owner; wait for their decision.',
      );
    }
    const ticketId = d.run.ticketId;
    if (d.run.status !== 'PLANNING' || ticketId === null) {
      return refusal('run-not-active', 'This run is not planning; there is no plan to submit.');
    }
    const coordinatorStep = input.steps.find((s) => isNonHelperRole(s.role));
    if (coordinatorStep !== undefined) {
      return refusal(
        'invalid-input',
        `Step "${coordinatorStep.title}" is given to "${coordinatorStep.role.trim()}". The lead and the planner only coordinate and cannot edit files: give every step the helper role that will do it, then submit the plan again.`,
      );
    }
    // F-1: the app owns branches and commits; checked before anyone (owner or Full auto) approves.
    const branchStep = planBranchCommand(input.steps);
    if (branchStep !== null) {
      return refusal(
        'invalid-input',
        `Step "${branchStep.step}" asks a helper to run \`${branchStep.command}\`. ${PLAN_BRANCH_REFUSAL}`,
      );
    }
    // ADR-0023 §7: every step must go to a helper node of the workflow.
    const program = d.program();
    const stepHelpers: WorkflowNodeId[] = [];
    for (const step of input.steps) {
      const resolved = resolveHelper(program, { helper: step.helper, role: step.role });
      if (!resolved.ok) {
        return refusal(
          'invalid-input',
          `Step "${step.title}" has no helper node to do it. ${resolved.message}\nFix the step, then submit the plan again.`,
        );
      }
      stepHelpers.push(resolved.node.id);
    }
    if (multi) {
      // Never approved automatically: with several plans the owner must pick (ADR-0037 §4).
      const value = submitPlanOption(
        d,
        author,
        {
          summary: input.summary,
          steps: planSteps(input.steps),
          plannedHelpers: plannedHelpers(input.steps),
        },
        stepHelpers,
      );
      return { value };
    }
    // Defensive: a leftover proposal would make two plans wait at once.
    for (const p of d.plans) {
      if (p.status === 'proposed') {
        p.status = 'superseded';
        p.decidedAt = d.now;
      }
    }
    const version = d.plans.reduce((max, p) => Math.max(max, p.version), 0) + 1;
    const plan: TicketPlan = {
      id: d.freshId(),
      ticketId,
      runId: d.run.id,
      version,
      summary: input.summary,
      steps: planSteps(input.steps),
      plannedHelpers: plannedHelpers(input.steps),
      status: 'proposed',
      createdAt: d.now,
      decidedAt: null,
    };
    d.plans.push(plan);
    // ADR-0037 §2: the plan is the planner's output note for its custom arrows.
    recordOutputNote(d, author, planNote(plan.summary, plan.steps));
    if (hasNamedHelpers(program)) {
      d.planStepHelpers = { ...(d.planStepHelpers ?? {}), [plan.id]: stepHelpers };
    }
    d.setRunStatus('PLAN_REVIEW');
    // ADR-0022, ADR-0023 §6: the plan gate's switch (with no stricter ticket or run mode)
    // approves the plan at once. If it cannot be approved now (the author is over budget), it
    // waits for the owner as usual.
    if (program.planAutoApprove && approvalRefusal(d) === null) {
      approvePlan(d, plan, '', 'auto');
      return {
        value: isSeparatePlanner(d)
          ? `Plan v${version} submitted and approved automatically (Full auto). A lead agent now carries it out; your work is done.`
          : `Plan v${version} submitted and approved automatically (Full auto): the owner is not asked during this run. Wait for the next message, which tells you when helpers can start.`,
      };
    }
    d.effects.push({ type: 'plan-submitted', planId: plan.id });
    return {
      value: `Plan v${version} submitted. Wait for the owner: you will get a message when they approve it or ask for changes.`,
    };
  });
}

/** A submitted plan's steps as stored, without the step's `helper` id. */
function planSteps(steps: readonly (PlanStep & { helper?: string | undefined })[]): PlanStep[] {
  return steps.map((s) => ({
    title: s.title,
    role: s.role,
    detail: s.detail,
    // ADR-0034 §4 (CM-3): the step's starting points, kept with the plan.
    ...(s.files !== undefined && s.files.length > 0 ? { files: [...new Set(s.files)] } : {}),
    ...(s.notes !== undefined && s.notes.trim() !== '' ? { notes: s.notes.trim() } : {}),
  }));
}

/** True for a run whose snapshotted approval mode is Full auto (ADR-0022). */
export function isFullAuto(d: {
  readonly approvalPolicy?: RunState['approvalPolicy'] | undefined;
}): boolean {
  return d.approvalPolicy?.mode === 'full-auto';
}

/**
 * Why the plan waiting in PLAN_REVIEW cannot be decided now, or null: the author has ended or is
 * over budget, or (separate mode) the lead is no longer waiting to start.
 */
function approvalRefusal(d: Draft): Refusal | null {
  const separate = isSeparatePlanner(d);
  const author = d.planningAgent();
  const who = separate ? 'planner' : 'lead';
  if (author === undefined || !isLiveAgentStatus(author.status)) {
    return refusal(
      'agent-not-live',
      separate ? 'The planner has ended.' : 'The lead agent has ended.',
    );
  }
  if (isAgentOverBudget(author)) {
    return refusal('over-budget', `The ${who} reached its budget; raise it before deciding.`);
  }
  const lead = d.lead();
  if (separate && (lead === undefined || lead.status !== 'QUEUED')) {
    return refusal('agent-not-live', 'The lead agent has ended.');
  }
  return null;
}

export type PlanDecision = 'approve' | 'request-changes';

/**
 * The owner's decision on the plan waiting in PLAN_REVIEW. Approve → RUNNING and the lead is told
 * to start; request changes (a comment is required) → PLANNING and the comment is sent to the lead.
 * The server stores the owner's comment as a ticket comment; the engine only sends it.
 */
export function decidePlan(
  state: RunState,
  planId: string,
  decision: PlanDecision,
  ctx: EngineContext,
  comment?: string,
): EngineResult<TicketPlan> {
  return applyCommand(state, ctx, (d) => {
    if (d.hold !== undefined) return refusal('run-not-active', HOLD_PLAN_REFUSAL);
    if (isMultiPlanner(d)) {
      return refusal(
        'plan-not-found',
        'This run has several planners: decide on their plan options (decidePlanOption).',
      );
    }
    const plan = d.plans.find((p) => p.id === planId);
    if (plan === undefined) return refusal('plan-not-found', 'Unknown plan.');
    if (d.run.status === 'CANCELLING' || d.run.status === 'CANCELLED') {
      return refusal('run-cancelling', 'The run is being stopped.');
    }
    if (plan.status !== 'proposed' || d.run.status !== 'PLAN_REVIEW') {
      return refusal(
        'plan-not-pending',
        plan.status === 'proposed'
          ? 'This plan is not waiting for a decision.'
          : `This plan was already ${plan.status === 'changes-requested' ? 'sent back' : plan.status}.`,
      );
    }
    // Separate mode: the lead waits (QUEUED) for the approved plan and starts with it.
    const blocked = approvalRefusal(d);
    if (blocked !== null) return blocked;
    // Checked by `approvalRefusal`: the author is live.
    const author = d.planningAgent();
    if (author === undefined) return refusal('agent-not-live', 'The lead agent has ended.');
    const note = comment?.trim() ?? '';

    if (decision === 'request-changes') {
      if (note.length === 0) return refusal('invalid-input', 'Say what should change.');
      plan.status = 'changes-requested';
      plan.decidedAt = d.now;
      d.setRunStatus('PLANNING');
      d.effects.push({ type: 'plan-decided', planId: plan.id, status: 'changes-requested' });
      d.effects.push({
        type: 'send-to-agent',
        agentRunId: author.id,
        text: `The owner asked for changes to plan v${plan.version}:\n\n${note}\n\nRevise the plan and call submit_plan again.`,
      });
      return { value: { ...plan } };
    }

    approvePlan(d, plan, note, 'owner');
    return { value: { ...plan } };
  });
}

/**
 * ADR-0037 §4: the owner's decision on the plan options of a run with several planners, waiting in
 * PLAN_REVIEW. Approve: `planOptionId` names the option (required when more than one waits); it
 * becomes the run's next plan version, approved, with its step nodes, and the lead starts with it
 * as after any approval; the other waiting options become `not-chosen`. Request changes (a comment
 * is required): every waiting option is superseded, the run goes back to PLANNING, and each live
 * planner gets the comment and submits again. Returns the chosen option, or null.
 */
export function decidePlanOption(
  state: RunState,
  decision: PlanDecision,
  ctx: EngineContext,
  input: { planOptionId?: string | undefined; comment?: string | undefined } = {},
): EngineResult<PlanOption | null> {
  return applyCommand(state, ctx, (d) => {
    if (d.hold !== undefined) return refusal('run-not-active', HOLD_PLAN_REFUSAL);
    if (!isMultiPlanner(d)) {
      return refusal('plan-not-found', 'This run has one planner: decide its plan (decidePlan).');
    }
    if (d.run.status === 'CANCELLING' || d.run.status === 'CANCELLED') {
      return refusal('run-cancelling', 'The run is being stopped.');
    }
    const ticketId = d.run.ticketId;
    const waiting = proposedOptions(d);
    if (d.run.status !== 'PLAN_REVIEW' || ticketId === null || waiting.length === 0) {
      return refusal('plan-not-pending', 'No plans are waiting for a decision.');
    }
    const lead = d.lead();
    if (lead === undefined || lead.status !== 'QUEUED') {
      return refusal('agent-not-live', 'The lead agent has ended.');
    }
    const note = input.comment?.trim() ?? '';
    const options = d.planOptions ?? [];

    if (decision === 'request-changes') {
      if (note.length === 0) return refusal('invalid-input', 'Say what should change.');
      const planners = d.agents.filter((a) => a.kind === 'planner' && isLiveAgentStatus(a.status));
      if (planners.length === 0) {
        return refusal(
          'agent-not-live',
          'Every planner has ended, so none can revise its plan; approve one of the plans.',
        );
      }
      d.planOptions = options.map((o) =>
        o.status === 'proposed' ? { ...o, status: 'superseded' as const } : o,
      );
      d.setRunStatus('PLANNING');
      d.effects.push({
        type: 'plan-option-decided',
        status: 'changes-requested',
        planOptionId: null,
        planId: null,
        notChosen: [],
      });
      for (const planner of planners) {
        d.effects.push({
          type: 'send-to-agent',
          agentRunId: planner.id,
          text: `The owner asked for changes to the plans:\n\n${note}\n\nRevise your plan and call submit_plan again.`,
        });
      }
      return { value: null };
    }

    let option: PlanOption | undefined;
    if (input.planOptionId === undefined) {
      if (waiting.length > 1) {
        return refusal(
          'invalid-input',
          `${waiting.length} plans are waiting: say which one to approve (planOptionId).`,
        );
      }
      option = waiting[0];
    } else {
      option = options.find((o) => o.id === input.planOptionId);
      if (option === undefined) return refusal('plan-not-found', 'Unknown plan option.');
      if (option.status !== 'proposed') {
        return refusal('plan-not-pending', `This plan option is ${option.status}.`);
      }
    }
    if (option === undefined) return refusal('plan-not-found', 'Unknown plan option.');
    const chosen = option;
    const plan: TicketPlan = {
      id: d.freshId(),
      ticketId,
      runId: d.run.id,
      version: d.plans.reduce((max, p) => Math.max(max, p.version), 0) + 1,
      summary: chosen.summary,
      steps: chosen.steps.map((s) => ({ ...s })),
      plannedHelpers: chosen.plannedHelpers,
      status: 'proposed',
      createdAt: d.now,
      decidedAt: null,
    };
    d.plans.push(plan);
    if (chosen.stepHelpers !== undefined) {
      d.planStepHelpers = { ...(d.planStepHelpers ?? {}), [plan.id]: chosen.stepHelpers };
    }
    const notChosen = waiting.filter((o) => o.id !== chosen.id).map((o) => o.id);
    d.planOptions = options.map((o) =>
      o.id === chosen.id
        ? { ...o, status: 'chosen' as const }
        : o.status === 'proposed'
          ? { ...o, status: 'not-chosen' as const }
          : o,
    );
    d.effects.push({
      type: 'plan-option-decided',
      status: 'chosen',
      planOptionId: chosen.id,
      planId: plan.id,
      notChosen,
    });
    approvePlan(d, plan, note, 'owner');
    return { value: { ...chosen, status: 'chosen' } };
  });
}

/**
 * Approves the plan waiting in PLAN_REVIEW (checked by the caller with `approvalRefusal`): the run
 * goes RUNNING, the ticket branch is created (loop runs), and the lead is told to start, or, in
 * separate mode, the planner ends and the lead starts with the plan. `by: 'auto'` is Full auto's
 * automatic approval (ADR-0022), recorded on the plan (`decidedBy`); an owner's approval leaves
 * `decidedBy` absent, as before.
 */
function approvePlan(d: Draft, plan: TicketPlan, note: string, by: TicketPlanDecider): void {
  const separate = isSeparatePlanner(d);
  const author = d.planningAgent();
  const lead = d.lead();
  plan.status = 'approved';
  plan.decidedAt = d.now;
  if (by === 'auto') plan.decidedBy = 'auto';
  d.setRunStatus('RUNNING');
  d.effects.push({ type: 'plan-decided', planId: plan.id, status: 'approved' });
  const limits = runLimits(d);
  const { maxConcurrentHelpers } = limits;
  // ADR-0021 §4: the ticket branch is created at approval, before any helper can start (in
  // both planner modes; `start_agent` waits for `ticketBranchCreated`).
  const loop = d.integration !== undefined;
  if (d.integration !== undefined) {
    d.effects.push({ type: 'create-ticket-branch', ticketKey: d.integration.ticketKey });
  }
  const program = d.program();
  const fullAuto = d.approvalPolicy !== undefined && programFullAuto(program);
  if (separate && lead !== undefined) {
    // The planners' work is done (they are read-only, so they never wait for a tool decision).
    // ADR-0037 §4: with several planners every one ends, the chosen plan's author too.
    for (const planner of d.agents) {
      if (planner.kind !== 'planner' || !isLiveAgentStatus(planner.status)) continue;
      const done = planner.status === 'WAITING_APPROVAL' || planner.status === 'QUEUED';
      d.endAgent(planner, done ? 'CANCELLED' : 'SUCCEEDED', planner.status !== 'QUEUED');
    }
    d.setAgentStatus(lead, 'STARTING');
    const brief = d.leadBrief ?? `Ticket run: ${d.run.title}`;
    d.leadBrief = undefined;
    d.effects.push({
      type: 'start-agent',
      agentRunId: lead.id,
      kind: 'lead',
      role: lead.role,
      ...launchFieldsFor(
        program,
        program.lead.id,
        // ADR-0037 §2: plus the hand-offs to the lead (research findings, for example).
        withHandoffs(
          d,
          lead,
          approvedPlanBrief(brief, plan, note, limits, loop, fullAuto, {
            program,
            stepHelpers: d.planStepHelpers?.[plan.id],
          }),
        ),
      ),
    });
    return;
  }
  if (author === undefined) return;
  d.effects.push({
    type: 'send-to-agent',
    agentRunId: author.id,
    text: [
      by === 'auto'
        ? `Plan v${plan.version} was approved automatically (Full auto).`
        : `The owner approved plan v${plan.version}.`,
      note.length > 0 ? `Owner's note: ${note}` : null,
      startLine(maxConcurrentHelpers, loop, fullAuto),
    ]
      .filter((l) => l !== null)
      .join('\n\n'),
  });
}

export type TicketBriefFields = Pick<
  Ticket,
  'key' | 'title' | 'type' | 'priority' | 'description'
> & {
  /** The GitHub issue the ticket came from (the stored link), for the brief's source line. */
  source?: { repo: string; number: number } | null | undefined;
};

/** The ticket's data block (`ticket-text.ts`): title and description under a per-brief fence. */
function ticketHeader(ticket: TicketBriefFields, options: PromptOptions = {}): string[] {
  return [
    ticketDataBlock(ticket, options.newFence === undefined ? {} : { newFence: options.newFence }),
  ];
}

function depthLine(limits: RunLimits): string {
  return limits.maxDepth >= 2
    ? 'Helpers may start helpers of their own.'
    : 'Helpers cannot start helpers of their own.';
}

/**
 * The planner's first message in separate planner mode (ADR-0019): the ticket, then how to plan.
 * The planner only reads and only has `submit_plan`.
 */
export function ticketPlannerPrompt(
  ticket: TicketBriefFields,
  limits: RunLimits,
  options: PromptOptions = {},
): string {
  return [
    ...ticketHeader(ticket, options),
    [
      'You are the planner. Read the code you need; you cannot edit files, run commands or start helpers.',
      `Call submit_plan with a short summary and 1 to 12 steps. Give every step the helper role that will do it (for example "API builder" or "Tests"). The lead only coordinates and cannot edit files, so reading the code and coordinating are not steps, and no step may be given to "${LEAD_ROLE}".`,
      PLAN_BRANCH_LINE,
      options.fullAuto === true
        ? FULL_AUTO_PLAN_LINE
        : 'If the owner asks for changes, you will get their comment: revise the plan and call submit_plan again.',
      'Once the owner approves the plan, a lead agent carries it out and your work is done.',
      `Up to ${limits.maxConcurrentHelpers} helpers can work at once.`,
      depthLine(limits),
    ].join(' '),
  ].join('\n\n');
}

/**
 * ADR-0037 §3: the ticket part of every researcher's brief (`CreateRunInput.ticket.researcherPrompt`).
 * The engine adds the researcher's role, who gets its findings and how to report them.
 */
export function ticketResearcherPrompt(
  ticket: TicketBriefFields,
  options: PromptOptions = {},
): string {
  return ticketHeader(ticket, options).join('\n\n');
}

/**
 * The lead's brief in separate planner mode (ADR-0019), kept until approval. The engine adds the
 * approved plan and the owner's note when it starts the lead.
 */
export function ticketOrchestratorPrompt(
  ticket: TicketBriefFields,
  limits: RunLimits,
  options: PromptOptions = {},
): string {
  return [
    ...ticketHeader(ticket, options),
    [
      'You are the lead. A planner wrote the plan below and the owner approved it: carry it out. You cannot change the plan.',
      `Up to ${limits.maxConcurrentHelpers} helpers can work at once.`,
      depthLine(limits),
    ].join(' '),
  ].join('\n\n');
}

/**
 * What the lead does after approval. With the review loop (ADR-0021 §3) it decides each change as
 * it is reviewed and hands over once every change is decided.
 */
function startLine(maxConcurrentHelpers: number, loop: boolean, fullAuto = false): string {
  if (!loop) {
    return `Start the helpers the plan needs with start_agent (at most ${maxConcurrentHelpers} at once), then call request_review when their work is done.`;
  }
  return [
    `Start the helpers the plan needs with start_agent (at most ${maxConcurrentHelpers} at once).`,
    'When a helper finishes, its change is reviewed and you get a message. Decide each change with merge_change (into the ticket branch), request_rework (with comments), discard_change (with a reason) or ask_owner; view_change shows a change.',
    'Call request_review once every change is decided (merged, discarded or with no changes): that hands the work over, and nothing goes on until you call it, so do not just end your turn and wait. If work is still missing, start helpers for it first. The owner then merges the ticket branch once.',
    HANDOVER_NOTE_LINE,
    fullAuto ? FULL_AUTO_LEAD_LINE : null,
  ]
    .filter((l) => l !== null)
    .join(' ');
}

/**
 * ADR-0024 §3 as amended by ADR-0026 §2: what the lead's `request_review.summary` should say. It
 * is the lead's summary of the whole ticket on its Comments tab, updated by later runs, so it reads
 * like a teammate's comment, not a log of phases. Kept to about 300 characters with a
 * two-sentence example: the brief is sent on every review-loop run. The app adds the run's facts
 * (plan, changes, checks, tokens) to the Conversation tab itself.
 */
export const HANDOVER_NOTE_LINE =
  'Pass request_review a summary of the whole ticket so far, like a teammate\'s comment: 3 to 6 short past-tense sentences on what was done, how it was tested, and anything left or risky. No code or step-by-step log. Example: "Added a dark mode switch to Settings. Tested it with three unit tests."';

/**
 * What a Full auto lead is told (ADR-0022): the owner is not asked during the run, so it decides
 * every change itself; `ask_owner` stays for the rare case it truly cannot.
 */
export const FULL_AUTO_LEAD_LINE =
  'This run is in Full auto: the owner is not asked anything during the run and reviews the whole ticket branch once, at the final merge. Decide every change yourself; use ask_owner only when you truly cannot decide, since that change then waits for the owner.';

/** The lead's first message after approval in separate mode: its brief and the approved plan. */
function approvedPlanBrief(
  brief: string,
  plan: TicketPlan,
  note: string,
  limits: RunLimits,
  loop: boolean,
  fullAuto: boolean,
  nodes: { program: WorkflowProgram; stepHelpers: readonly WorkflowNodeId[] | undefined },
): string {
  // ADR-0023 §7: with named helpers each step names the helper node it was given to.
  const named = hasNamedHelpers(nodes.program);
  const nodeOf = (i: number): string => {
    const id = nodes.stepHelpers?.[i];
    const node = nodes.program.helpers.find((h) => h.id === id);
    return named && node !== undefined ? ` \u2192 helper "${node.id}"` : '';
  };
  const helperLines = [
    ...helperBriefLines(nodes.program, 'lead'),
    ...researcherBriefLines(nodes.program),
  ];
  return [
    brief,
    `The approved plan (v${plan.version}${plan.decidedBy === 'auto' ? ', approved automatically (Full auto)' : ''}): ${plan.summary}`,
    plan.steps
      .map((s, i) => {
        const detail = s.detail.trim();
        return `${i + 1}. ${s.title} (${s.role}${nodeOf(i)})${detail.length > 0 ? `: ${detail}` : ''}`;
      })
      .join('\n'),
    note.length > 0 ? `Owner's note: ${note}` : null,
    helperLines.length > 0 ? helperLines.join('\n') : null,
    startLine(limits.maxConcurrentHelpers, loop, fullAuto),
  ]
    .filter((l) => l !== null)
    .join('\n\n');
}

/**
 * The prompts `createRun` needs for a ticket under a workflow: `leadPrompt` (and, in separate
 * planner mode, `plannerPrompt`). Without a workflow, or in `lead` mode, this is
 * `ticketLeadPrompt`, as in Phase 4.
 */
export function ticketRunPrompts(
  ticket: TicketBriefFields,
  limits: RunLimits,
  workflow?: Pick<ProjectWorkflow, 'plannerMode'>,
  options: PromptOptions = {},
): { leadPrompt: string; plannerPrompt?: string } {
  if (workflow?.plannerMode !== 'separate') {
    return { leadPrompt: ticketLeadPrompt(ticket, limits, options) };
  }
  return {
    leadPrompt: ticketOrchestratorPrompt(ticket, limits, options),
    plannerPrompt: ticketPlannerPrompt(ticket, limits, options),
  };
}

/** How a ticket run's first prompts are worded. */
export interface PromptOptions {
  /** The run is in Full auto (ADR-0022): the plan is approved automatically on submission. */
  fullAuto?: boolean;
  /** A fresh fence for the ticket's data block; tests inject one (`ticket-text.ts`). */
  newFence?: () => string;
}

/**
 * F-1 (2026-10-24, ticket ACPGIT-3): what the lead and the planner are told about branches. The
 * ticket said "checkout a branch from dev", and the plan told a helper to run `git checkout -b`
 * and commit; `submitPlan` now refuses such steps (`planBranchCommand`).
 */
export const PLAN_BRANCH_LINE =
  'Never put steps that create, switch, commit, push or reset branches into the plan: the app creates the ticket branch from its target and saves each helper’s work. If the ticket asks for that, say in the plan that the app does it.';

/** The plan-review sentence of a Full auto run's planning brief (ADR-0022). */
export const FULL_AUTO_PLAN_LINE =
  'This run is in Full auto: your plan is approved automatically when you submit it and the owner reviews the result once, at the end, so make the plan complete and concrete.';

/**
 * The lead's first message for a ticket run: the ticket, then the plan-first instructions with the
 * run's limits. The title and description go inside one data block (`ticket-text.ts`): they may come from an
 * imported issue, so they are never instructions.
 */
export function ticketLeadPrompt(
  ticket: TicketBriefFields,
  limits: RunLimits,
  options: PromptOptions = {},
): string {
  const fullAuto = options.fullAuto === true;
  return [
    ...ticketHeader(ticket, options),
    [
      fullAuto
        ? 'Plan first. Read the code you need; edits, commands and helpers are refused until your plan is approved.'
        : 'Plan first. Read the code you need; edits, commands and helpers are refused until the owner approves your plan.',
      `Then call submit_plan with a short summary and 1 to 12 steps. Give every step the helper role that will do it (for example "API builder" or "Tests"). You only coordinate and cannot edit files, so reading the code and coordinating are not steps, and no step may be given to "${LEAD_ROLE}".`,
      PLAN_BRANCH_LINE,
      fullAuto
        ? FULL_AUTO_PLAN_LINE
        : 'If the owner asks for changes, you will get their comment: revise the plan and call submit_plan again.',
      `After approval, up to ${limits.maxConcurrentHelpers} helpers can work at once.`,
      limits.maxDepth >= 2
        ? 'Helpers may start helpers of their own.'
        : 'Helpers cannot start helpers of their own.',
    ].join(' '),
  ].join('\n\n');
}
