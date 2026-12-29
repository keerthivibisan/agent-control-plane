import {
  ADDED_BLOCK_REASON,
  MAX_OPEN_ADDED_BLOCKS,
  WorkflowGraphInvalidError,
  WorkflowGraphV3Schema,
  deriveRoles,
  floorIssues,
  isRequiredBlock,
  leadMayDecide,
  skipBlocks,
  validateWorkflowGraphV3,
} from '@acp/core';
import type {
  CompileContext,
  HoldCloser,
  RunPlaybook,
  TicketType,
  WorkflowGraphV3,
  WorkflowNodeId,
} from '@acp/core';
import { recordChangeDecision } from './change-commands.js';
import { applyCommand, startFromHold } from './commands.js';
import { refusal } from './errors.js';
import type { Refusal } from './errors.js';
import { lineageOf, roundsKeyOf, routeFailure, whenRouteFor } from './failure-router.js';
import { isFinalChangeState, leadRoundsUsed } from './loop.js';
import { checkRunActive } from './policy.js';
import { programOf } from './program.js';
import { hasReviewableChange, stageOf } from './stages.js';
import { isTerminalRunStatus } from './transitions.js';
import type { EngineAgent, EngineContext, EngineResult, RunHold, RunState } from './state.js';

/**
 * ADR-0046 step D: what the lead may decide in a guided or open project (§3), and the engine's
 * side of the hold (§7) and of each decision (§6, §8, §9). Pure and deterministic: the server
 * resolves names to graphs (`chooseRunPlaybook` gets the candidate), the engine checks the run's
 * state, the floor and the compile, and records the decision with the state change in one
 * transition, so a decision is never recorded without its effect nor the other way round.
 */

/** A plain sentence for the model when the mode gives the lead no such choice (§3). */
const STRICT_REFUSAL =
  "This project's lead autonomy is strict: the playbook runs as the owner set it, and you cannot change it.";

/** The run's graph when it is a version 3 graph, else undefined (the only kind a lead may shrink). */
export function v3GraphOf(view: { graph?: RunState['graph'] }): WorkflowGraphV3 | undefined {
  return view.graph?.version === 3 ? view.graph : undefined;
}

/** What a lead tool needs before it may decide anything: the mode, a ticket run, a v3 graph. */
function checkMayDecide(state: RunState, o: { planning?: boolean } = {}): Refusal | null {
  if (!leadMayDecide(state.leadAutonomy)) return refusal('not-lead', STRICT_REFUSAL);
  if (state.run.ticketId === null || v3GraphOf(state) === undefined) {
    return refusal('invalid-input', "This run's workflow cannot be changed by a decision.");
  }
  // A skip may come in the turn that chose the playbook, while the run still plans (§7.3).
  return o.planning === true && state.run.status === 'PLANNING'
    ? null
    : checkRunActive(state.run.status);
}

// ------------------------------------------------------------------------ the hold (§7)

/** A run that is being stopped or has ended has no choice left to make. */
const isStopped = (status: RunState['run']['status']): boolean =>
  status === 'CANCELLING' || isTerminalRunStatus(status);

/** What the server resolved for one playbook choice: the graph and what compiles with it. */
export interface PlaybookChoice {
  playbook: RunPlaybook;
  graph: WorkflowGraphV3;
  graphContext: CompileContext;
  /** The briefs for this graph (the planner prompt is present exactly when it has a planner). */
  ticket: RunHold['ticket'];
  /** Open mode: the blocks added to the playbook, for the decision's words. */
  added?: readonly { id: string; label: string }[];
}

function compileRefusal(state: RunState, choice: PlaybookChoice): Refusal | null {
  if (choice.graphContext.maxConcurrentHelpers !== (state.limits?.maxConcurrentHelpers ?? NaN)) {
    return refusal('invalid-input', "The playbook's helper limit is not the run's.");
  }
  const parsed = WorkflowGraphV3Schema.safeParse(choice.graph);
  if (!parsed.success) return refusal('invalid-input', 'The playbook graph is not valid.');
  try {
    programOf({
      ...state,
      graph: parsed.data,
      graphContext: choice.graphContext,
    });
  } catch (error) {
    if (error instanceof WorkflowGraphInvalidError) {
      return refusal('invalid-input', `The playbook does not compile: ${error.message}`);
    }
    throw error;
  }
  const planner = deriveRoles(parsed.data);
  const hasPlanner = [...planner.values()].some((r) => r.claims.includes('planner'));
  const prompt = choice.ticket.plannerPrompt;
  if (hasPlanner !== (prompt !== undefined && prompt.trim().length > 0)) {
    return refusal('invalid-input', 'The planner prompt does not match the playbook.');
  }
  return null;
}

/**
 * The lead's or the owner's choice of playbook while the hold is open (§6.1, §7.4, §8). The
 * lead's choice must keep the floor (§4.4) and, in `open`, add at most 4 blocks; the owner's
 * "Start with" may name any playbook (the owner's own settings are not a floor for the owner).
 * Accepted: the run's graph snapshot is replaced, the playbook and the decision recorded, the
 * hold closed and the agents started, in this one transition.
 */
export function chooseRunPlaybook(
  state: RunState,
  input: { by: 'lead' | 'owner'; choice: PlaybookChoice; reason: string },
  ctx: EngineContext,
): EngineResult {
  return applyCommand(state, ctx, (d) => {
    const hold = d.hold;
    if (hold === undefined || hold.recovered === true || isStopped(d.run.status)) {
      return refusal(
        'invalid-input',
        'The playbook can only be chosen while the run waits for the choice; that time is over.',
      );
    }
    const { choice } = input;
    if (input.by === 'lead') {
      if (!leadMayDecide(d.leadAutonomy)) return refusal('not-lead', STRICT_REFUSAL);
      const added = choice.added ?? [];
      if (added.length > 0 && d.leadAutonomy !== 'open') {
        return refusal('invalid-input', 'Only an open project lets the lead add blocks.');
      }
      if (added.length > MAX_OPEN_ADDED_BLOCKS) {
        return refusal('invalid-input', `At most ${MAX_OPEN_ADDED_BLOCKS} blocks can be added.`);
      }
      const issues = floorIssues(hold.floor, choice.graph, choice.graphContext.projectMode);
      if (issues.length > 0) {
        return refusal(
          'invalid-input',
          `That playbook is weaker than the project's own flow: ${issues
            .slice(0, 3)
            .map((i) => i.message)
            .join(' ')}`,
        );
      }
    }
    const invalid = compileRefusal(state, choice);
    if (invalid !== null) return invalid;
    d.graph = choice.graph;
    d.graphContext = choice.graphContext;
    d.playbook = choice.playbook;
    d.hold = { ...hold, ticket: choice.ticket };
    d.decide(
      'playbook',
      input.by,
      { id: choice.playbook.id, label: choice.playbook.name ?? 'Default workflow' },
      input.reason,
    );
    for (const block of choice.added ?? []) {
      d.decide('playbook', input.by, { id: block.id, label: block.label }, ADDED_BLOCK_REASON);
    }
    return startFromHold(d, d.hold);
  });
}

/**
 * The hold closes without a choice (§7.4): the owner started the run with its own playbook, the
 * lead is off or no longer serves, or the limit passed. The run proceeds with the playbook it was
 * created with, and the decision records who or what closed the hold.
 */
export function closeHold(
  state: RunState,
  closer: Exclude<HoldCloser, 'restart' | 'stopped'>,
  ctx: EngineContext,
): EngineResult {
  return applyCommand(state, ctx, (d) => {
    const hold = d.hold;
    if (hold === undefined || hold.recovered === true || isStopped(d.run.status)) {
      return refusal('invalid-input', 'The run does not wait for a playbook choice.');
    }
    d.decide('hold-closed', closer === 'owner' ? 'owner' : 'app', { id: null, label: closer }, '');
    return startFromHold(d, hold);
  });
}

/** True when the hold's limit has passed (§7.4); the sweep closes it as `timeout`. */
export function isHoldOverdue(state: RunState, now: Date, holdMs: number): boolean {
  const hold = state.hold;
  return (
    hold !== undefined &&
    hold.recovered !== true &&
    now.getTime() - Date.parse(hold.openedAt) >= holdMs
  );
}

/**
 * ADR-0046 §6.4: the standing lead's proposal of the ticket's type is recorded as a decision, and
 * only while the hold is open, in a guided or open project (a held run exists in no other). The
 * control plane has already checked that the ticket's type is still the app's default and wrote
 * the type; this transition is the engine's own check of the run and its record. It changes
 * nothing else: the run's graph and its floor playbook were fixed at Start (§4.4), so the type
 * cannot weaken the run.
 */
export function recordTicketType(
  state: RunState,
  input: { type: TicketType; reason: string },
  ctx: EngineContext,
): EngineResult {
  return applyCommand(state, ctx, (d) => {
    if (d.hold === undefined) {
      return refusal(
        'invalid-input',
        "The ticket's type can only be proposed while the run waits for the choice of playbook; that time is over.",
      );
    }
    if (!leadMayDecide(d.leadAutonomy)) return refusal('not-lead', STRICT_REFUSAL);
    d.decide(
      'classify',
      'lead',
      { id: input.type, label: `Ticket type: ${input.type}` },
      input.reason,
    );
    const lead = d.lead();
    if (lead !== undefined) lead.latestActivity = 'Proposed the ticket type';
    return { value: undefined };
  });
}

// ------------------------------------------------------------------------ skip_block (§6.2)

function labelOf(graph: WorkflowGraphV3, id: string): string {
  return graph.nodes.find((n) => n.id === id)?.label ?? id;
}

/** The agent rows of a block (any status): a block with one has started or is waiting to. */
function rowsOfBlock(state: RunState, id: WorkflowNodeId): EngineAgent[] {
  return state.agents.filter((a) => a.kind !== 'lead' && stageOf(a) === id);
}

/** Why `block` may not be skipped now, else null with the shrunk graph (§6.2). */
function skipPlan(
  state: RunState,
  graph: WorkflowGraphV3,
  block: WorkflowNodeId,
): Refusal | { shrunk: ReturnType<typeof skipBlocks> } {
  const node = graph.nodes.find((n) => n.id === block);
  if (node === undefined) {
    return refusal('invalid-input', 'No block of this run has that id; view_workflow lists them.');
  }
  if (node.type !== 'agent') {
    return refusal(
      'invalid-input',
      `"${node.label}" is not an agent block; only agent blocks can be skipped.`,
    );
  }
  if (isRequiredBlock(graph, block)) {
    return refusal(
      'invalid-input',
      `"${node.label}" is required: the owner does not let it be skipped.`,
    );
  }
  const role = deriveRoles(graph).get(block);
  if (role !== undefined && role.claims.includes('planner')) {
    return refusal(
      'invalid-input',
      `"${node.label}" plans the work: a run with no plan path cannot go on, so it cannot be skipped.`,
    );
  }
  if (rowsOfBlock(state, block).length > 0) {
    return refusal('invalid-input', `"${node.label}" has started, so it cannot be skipped.`);
  }
  const shrunk = skipBlocks(graph, [block]);
  const lost = shrunk.removed.filter((n) => n.id !== block);
  const required = shrunk.removed.find((n) => isRequiredBlock(graph, n.id));
  if (required !== undefined) {
    return refusal(
      'invalid-input',
      `Skipping "${node.label}" would also remove "${required.label}", which is required.`,
    );
  }
  const checks = shrunk.removed.find((n) => n.type === 'checks');
  if (checks !== undefined) {
    return refusal(
      'invalid-input',
      `Skipping "${node.label}" would also remove the Checks block "${checks.label}".`,
    );
  }
  if (shrunk.gateArrowsLost.length > 0) {
    return refusal('invalid-input', `Skipping "${node.label}" would change the arrows of a gate.`);
  }
  const started = lost.find((n) => rowsOfBlock(state, n.id).length > 0);
  if (started !== undefined) {
    return refusal(
      'invalid-input',
      `Skipping "${node.label}" would also remove "${started.label}", which has started.`,
    );
  }
  const inPlan =
    Object.values(state.planStepHelpers ?? {}).some((ids) =>
      shrunk.removed.some((n) => ids.includes(n.id)),
    ) && (state.plans ?? []).some((p) => p.status === 'proposed' || p.status === 'approved');
  if (inPlan) {
    return refusal(
      'invalid-input',
      `The plan has a step for "${node.label}" or what goes with it, so it cannot be skipped.`,
    );
  }
  const issues = validateWorkflowGraphV3(shrunk.graph, {
    projectMode: state.graphContext?.projectMode ?? 'manual',
    ...(state.limits !== undefined && { maxConcurrentHelpers: state.limits.maxConcurrentHelpers }),
  }).filter((i) => i.severity === 'error');
  if (issues.length > 0) {
    return refusal(
      'invalid-input',
      `Without "${node.label}" the workflow would not be valid: ${issues[0]?.message ?? ''}`,
    );
  }
  try {
    programOf({ ...state, graph: shrunk.graph });
  } catch (error) {
    if (error instanceof WorkflowGraphInvalidError) {
      return refusal('invalid-input', `Without "${node.label}" the workflow would not compile.`);
    }
    throw error;
  }
  return { shrunk };
}

/**
 * ADR-0046 §6.2: the lead skips one optional agent block that has not started. The run's graph
 * snapshot becomes the shrunk graph and the skip is recorded (one decision for the block, one for
 * each block that went with it), in this transition.
 */
export function skipBlock(
  state: RunState,
  input: { block: WorkflowNodeId; reason: string },
  ctx: EngineContext,
): EngineResult<string> {
  // §7.3: a choice of playbook replaces the run's graph, so a skip made before it would be undone.
  if (state.hold !== undefined) {
    return {
      ok: false,
      refusal: refusal(
        'run-not-active',
        'Choose the playbook first; skip blocks after the wait for your choice has ended.',
      ),
    };
  }
  const mayDecide = checkMayDecide(state, { planning: true });
  if (mayDecide !== null) return { ok: false, refusal: mayDecide };
  const graph = v3GraphOf(state);
  if (graph === undefined) return { ok: false, refusal: refusal('invalid-input', 'No workflow.') };
  const plan = skipPlan(state, graph, input.block);
  if ('code' in plan) return { ok: false, refusal: plan };
  const { shrunk } = plan;
  return applyCommand(state, ctx, (d) => {
    d.graph = shrunk.graph;
    const label = labelOf(graph, input.block);
    d.decide('skip', 'lead', { id: input.block, label }, input.reason);
    const alsoGone = shrunk.removed.filter((n) => n.id !== input.block);
    for (const n of alsoGone) {
      d.decide(
        'skip',
        'app',
        { id: n.id, label: n.label },
        `Left out because "${label}" was skipped.`,
      );
    }
    const lead = d.lead();
    if (lead !== undefined) lead.latestActivity = 'Skipped a block';
    return {
      value: `Skipped "${label}"${alsoGone.length === 0 ? '' : ` and, with it, ${alsoGone.map((n) => `"${n.label}"`).join(', ')}`}. The run goes on without ${alsoGone.length === 0 ? 'it' : 'them'}.`,
    };
  });
}

// ------------------------------------------------------------------------ repeat_loop (§6.3)

/** The most rounds the owner's limits give a loop: the arrow's own, and the run's (never raised). */
function roundCap(state: RunState, arrowRounds: number): number {
  return Math.min(arrowRounds, state.integration?.maxReworkRounds ?? arrowRounds);
}

function noRounds(label: string, used: number, cap: number): Refusal {
  return refusal(
    'rework-limit',
    `${label} has no round left (${used} of ${cap} used). The limit is the owner's; you cannot raise it.`,
  );
}

/**
 * ADR-0046 §6.3: one more round of a loop. `loop` is the id of a `rework` arrow (the change of its
 * target block is sent back, exactly as `request_rework` does, with the same round count) or of a
 * `when` arrow (its last recorded failure goes to the fixer once more). Refused at the cap, when
 * the arrow's source has not run, and when the run is not active. The lead's reason is quoted as
 * data in the fixer's brief and recorded.
 */
export function repeatLoop(
  state: RunState,
  input: { loop: string; reason: string },
  ctx: EngineContext,
): EngineResult<string> {
  const mayDecide = checkMayDecide(state);
  if (mayDecide !== null) return { ok: false, refusal: mayDecide };
  const graph = v3GraphOf(state);
  const edge = graph?.edges.find((e) => e.id === input.loop);
  if (
    graph === undefined ||
    edge === undefined ||
    (edge.type !== 'rework' && edge.type !== 'when')
  ) {
    return {
      ok: false,
      refusal: refusal(
        'invalid-input',
        'No rework or When arrow of this run has that id; view_workflow lists them.',
      ),
    };
  }
  const source = graph.nodes.find((n) => n.id === edge.from);
  if (source?.type === 'agent' && rowsOfBlock(state, source.id).length === 0) {
    return {
      ok: false,
      refusal: refusal(
        'invalid-input',
        `"${source.label}" has not run yet, so its loop has nothing to repeat.`,
      ),
    };
  }
  const name = `The ${edge.type === 'when' ? 'When' : 'rework'} arrow from "${labelOf(graph, edge.from)}" to "${labelOf(graph, edge.to)}"`;
  return edge.type === 'when'
    ? repeatWhen(state, edge.id, name, input, ctx)
    : repeatRework(state, edge, name, input, ctx);
}

function repeatWhen(
  state: RunState,
  edgeId: string,
  name: string,
  input: { loop: string; reason: string },
  ctx: EngineContext,
): EngineResult<string> {
  const program = programOf(state);
  const route = program.failureRoutes?.find((r) => r.edgeId === edgeId && r.derived !== true);
  if (route === undefined) {
    return { ok: false, refusal: refusal('invalid-input', `${name} routes no failure.`) };
  }
  if (route.target.kind === 'lead') {
    return {
      ok: false,
      refusal: refusal(
        'invalid-input',
        `${name} sends the failure to you: you decide it yourself.`,
      ),
    };
  }
  const failure = state.lastFailures?.[edgeId];
  if (failure === undefined) {
    return {
      ok: false,
      refusal: refusal(
        'invalid-input',
        `No failure was routed along ${name.toLowerCase()}, so there is nothing to repeat.`,
      ),
    };
  }
  const cap = roundCap(state, route.maxRounds);
  return applyCommand(state, ctx, (d) => {
    const change = failure.changeAgentId === null ? undefined : d.agent(failure.changeAgentId);
    const failureInput = {
      context: failure.context,
      sourceNodeId: failure.sourceNodeId ?? undefined,
      ...(change !== undefined ? { change } : {}),
      lineage: failure.lineage,
      headline: 'The project lead asked for one more round of this loop.',
      decideLine: failure.decideLine,
      leadNote: input.reason,
    };
    const used = d.failureRounds?.[roundsKeyOf(route, lineageOf(d, failureInput))] ?? 0;
    if (used >= cap) return noRounds(name, used, cap);
    const whenRoute = whenRouteFor(
      d.program(),
      failure.context.event,
      failure.sourceNodeId ?? undefined,
    );
    if (whenRoute?.edgeId !== edgeId) {
      return refusal('invalid-input', `${name} no longer routes that failure.`);
    }
    const outcome = routeFailure(d, failureInput);
    if (outcome.kind !== 'fixing') {
      return refusal(
        'invalid-input',
        'The fix could not start now (no free helper, or its block cannot take it). Try again when a helper is free.',
      );
    }
    d.decide('repeat', 'lead', { id: edgeId, label: name.slice(0, 200) }, input.reason);
    const lead = d.lead();
    if (lead !== undefined) lead.latestActivity = 'Repeated a loop';
    return {
      value: `${name} runs once more: ${outcome.fixer.role} (agentId ${outcome.fixer.id}) is fixing it, round ${outcome.fix.round} of ${outcome.fix.maxRounds}.`,
    };
  });
}

function repeatRework(
  state: RunState,
  edge: { id: string; to: string; maxRounds: number },
  name: string,
  input: { loop: string; reason: string },
  ctx: EngineContext,
): EngineResult<string> {
  if (state.integration === undefined) {
    return {
      ok: false,
      refusal: refusal(
        'run-not-active',
        'This run has no review loop, so it has no rework to repeat.',
      ),
    };
  }
  const waiting = state.agents
    .filter(
      (a) =>
        hasReviewableChange(a.kind) &&
        stageOf(a) === edge.to &&
        a.status === 'AWAITING_REVIEW' &&
        a.change !== undefined &&
        !isFinalChangeState(a.change.state),
    )
    .at(-1);
  if (waiting?.change === undefined) {
    return {
      ok: false,
      refusal: refusal(
        'change-not-found',
        `No change of that block waits for your decision, so ${name.toLowerCase()} has nothing to send back.`,
      ),
    };
  }
  const cap = roundCap(state, edge.maxRounds);
  const used = leadRoundsUsed(waiting.change);
  if (used >= cap) return { ok: false, refusal: noRounds(name, used, cap) };
  const sent = recordChangeDecision(
    state,
    waiting.id,
    { decision: 'rework', by: 'lead', comments: input.reason },
    ctx,
  );
  if (!sent.ok) return sent;
  // The decision joins the same transition's result: the state changes once, with its record.
  const recorded = applyCommand(sent.state, ctx, (d) => {
    d.decide('repeat', 'lead', { id: edge.id, label: name.slice(0, 200) }, input.reason);
    return {
      value: `${name} runs once more: ${waiting.role}'s change goes back for rework (round ${used + 1} of ${cap}).`,
    };
  });
  if (!recorded.ok) return recorded;
  return { ...recorded, effects: [...sent.effects, ...recorded.effects] };
}
