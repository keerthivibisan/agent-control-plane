import {
  ASSISTANT_CONTROL_TOOL_NAMES,
  CHANGE_DECISION_TOOL_NAMES,
  GIT_BROKER_TOOL_NAMES,
  LEAD_TOOL_NAMES,
  LeadToolInputs,
  leadMayDecide,
} from '@acp/core';
import type { LeadToolName, RunAgentKind } from '@acp/core';
import type { z } from 'zod';
import { repeatLoop, skipBlock } from './autonomy.js';
import { beginChangeMerge, recordChangeDecision } from './change-commands.js';
import { applyCommand, requestReview, stopAgent } from './commands.js';
import { formatTokens } from './draft.js';
import { refusal } from './errors.js';
import { changeSummary } from './loop.js';
import { agentsOfNode, researcherForStart, startResearcher, withHandoffs } from './handoffs.js';
import { checkStepAttempts } from './step-attempts.js';
import { planStepStartingPoints, startingPointsOf } from './starting-points.js';
import { submitPlan } from './plan.js';
import {
  checkNodeInstances,
  checkRunActive,
  checkStartAgent,
  isAgentOverBudget,
  mayStartHelpers,
} from './policy.js';
import { helperNodeOf, programOf, resolveHelper } from './program.js';
import { helperBrief } from './agent-note.js';
import { editorNoteBlocks, withOwnerNotes } from './arrow-notes.js';
import { reportWork } from './report-tool.js';
import { reportFindings } from './findings-tool.js';
import { reportTestResults } from './test-results-tool.js';
import { rerouteFix } from './failure-router.js';
import { workflowWords } from './briefs.js';
import { askLead, parentOf } from './messaging.js';
import { postReview, submitReview } from './review-tool.js';
import { cleanSummary } from './summary.js';
import {
  hasReviewableChange,
  isChangeReviewer,
  isSeparatePlanner,
  launchFieldsFor,
  nodeProvider,
} from './stages.js';
import type { Draft } from './draft.js';
import type { EngineAgent, EngineContext, EngineResult, RunState } from './state.js';
import { isActiveAgentStatus, isLiveAgentStatus } from './transitions.js';
import { runLimits } from './limits.js';
import { agentDepth } from './tree.js';

export interface LeadToolCall {
  /**
   * The agent that made the call: the lead, or a helper allowed to start helpers (depth 2), which
   * gets the child-management tools for its own children only (ADR-0013 amendment). Also the
   * planner (`submit_plan` only) and the reviewer (`post_review` only), ADR-0019; and a change
   * reviewer (`submit_review` only), ADR-0021.
   */
  callerAgentRunId: string;
  /** Tool name as the model sent it; anything outside `LeadToolInputs` is refused. */
  name: string;
  /** Raw tool input; validated here with `LeadToolInputs` (ADR-0013). */
  input: unknown;
  /** Projects registered right now; `start_agent` is refused if the run's project is not among them. */
  registeredProjectIds: Iterable<string>;
}

function isLeadToolName(name: string): name is LeadToolName {
  return Object.hasOwn(LeadToolInputs, name);
}

/** Tools a depth-2 parent helper gets (`ManagedAgentSpec.canStartHelpers`); never plan or review. */
export const CHILD_MANAGEMENT_TOOLS: readonly LeadToolName[] = Object.freeze([
  'start_agent',
  'list_agents',
  'message_agent',
  'stop_agent',
  'agent_status',
]);

/** What the planner, reviewer and tester are told when they call a tool that is not theirs. */
const NOT_YOUR_TOOL: Readonly<Record<'planner' | 'reviewer' | 'tester' | 'researcher', string>> =
  Object.freeze({
    planner: 'The planner can only submit the plan (submit_plan).',
    researcher: 'The researcher can only report its findings (report_findings) or ask the lead.',
    reviewer: 'The reviewer can only post its findings (post_review).',
    tester:
      'The tester can only report its test results (report_test_results) and its work (report_work).',
  });

/**
 * The control-plane tools one agent may use, for its `ManagedAgentSpec` (ADR-0019; the engine
 * still checks every call):
 * - lead: every lead tool; in separate planner mode, without `submit_plan`; the change tools
 *   (ADR-0021) only in a run with the review loop;
 * - planner: `submit_plan`; reviewer: `post_review`; change reviewer: `submit_review`; both
 *   reviewers also `ask_lead` (ADR-0033 §3);
 * - worker: the child-management tools when it may start helpers (depth 2), else none; none in a
 *   rework turn (ADR-0021); plus `report_work` in a ticket run (ADR-0026 §3); plus `ask_lead`;
 * - tester: `report_test_results` (ADR-0038 §1) and `report_work` in a ticket run, and `ask_lead`;
 * - researcher (ADR-0037 §3): `report_findings` in a ticket run, and `ask_lead`;
 * - every agent: the read-only `code_map` (ADR-0034 §4).
 */
export function controlToolsFor(state: RunState, agentRunId: string): readonly string[] {
  const agent = state.agents.find((a) => a.id === agentRunId);
  if (agent === undefined) return [];
  return [...roleControlTools(state, agent), 'code_map'];
}

/** The role's own tools, without the read-only `code_map` every agent has (ADR-0034 §4). */
function roleControlTools(state: RunState, agent: EngineAgent): readonly string[] {
  const kind: RunAgentKind = agent.kind;
  switch (kind) {
    case 'lead':
      return LEAD_TOOL_NAMES.filter(
        (n) =>
          n !== 'post_review' &&
          n !== 'submit_review' &&
          n !== 'report_work' &&
          n !== 'report_findings' &&
          n !== 'report_test_results' &&
          n !== 'ask_lead' &&
          n !== 'code_map' &&
          // ADR-0043: the git broker's tools depend on the VM, which the engine does not know.
          !GIT_BROKER_TOOL_NAMES.includes(n) &&
          !ASSISTANT_CONTROL_TOOL_NAMES.includes(n) &&
          (state.integration !== undefined || !CHANGE_DECISION_TOOL_NAMES.includes(n)) &&
          // ADR-0038 §4: fixes along When arrows exist only with the review loop.
          (state.integration !== undefined || n !== 'reroute_fix') &&
          // ADR-0038 §5: a ticket run's workflow; a chat run (Phase 3) has none to show.
          (state.run.ticketId !== null || n !== 'view_workflow') &&
          !(n === 'submit_plan' && isSeparatePlanner(state)) &&
          // ADR-0046 §6: the autonomy tools by the run's mode; `choose_playbook` only ever goes
          // to the standing lead (its own list), never to a run's own lead.
          n !== 'choose_playbook' &&
          n !== 'classify_ticket' &&
          (leadMayDecide(state.leadAutonomy) || (n !== 'skip_block' && n !== 'repeat_loop')),
      );
    case 'planner':
      return ['submit_plan'];
    case 'reviewer':
      return [isChangeReviewer(agent) ? 'submit_review' : 'post_review', 'ask_lead'];
    case 'worker': {
      const children =
        agent.change === undefined &&
        agent.resolution === undefined &&
        mayStartHelpers(state, agent)
          ? CHILD_MANAGEMENT_TOOLS
          : [];
      return state.run.ticketId === null
        ? [...children, 'ask_lead']
        : [...children, 'report_work', 'ask_lead'];
    }
    case 'tester':
      return state.run.ticketId === null
        ? ['ask_lead']
        : ['report_test_results', 'report_work', 'ask_lead'];
    case 'researcher':
      return state.run.ticketId === null ? ['ask_lead'] : ['report_findings', 'ask_lead'];
  }
}

/** Field paths and messages only; never echo input values (they may hold task text). */
function describeIssues(error: z.ZodError): string {
  return error.issues
    .slice(0, 3)
    .map((i) => `${i.path.length > 0 ? i.path.join('.') : 'input'}: ${i.message}`)
    .join('; ');
}

/**
 * Validates and executes one lead tool call. On success `value` is the text returned to the model;
 * on refusal the server returns `refusal.message` to the model instead. Refusals change nothing.
 */
export function leadToolCall(
  state: RunState,
  call: LeadToolCall,
  ctx: EngineContext,
): EngineResult<string> {
  if (!isLeadToolName(call.name)) {
    return { ok: false, refusal: refusal('unknown-tool', 'That is not one of the lead tools.') };
  }
  const caller = state.agents.find((a) => a.id === call.callerAgentRunId);
  if (caller === undefined) {
    return { ok: false, refusal: refusal('unknown-agent', 'Unknown calling agent.') };
  }
  // ADR-0035: the project assistant is never an agent of a run. Its tools are answered by the
  // server's assistant service, never by the engine; a stored row claiming the role is refused.
  if ((caller.kind as string) === 'assistant') {
    return {
      ok: false,
      refusal: refusal('not-lead', 'The project assistant is not part of a ticket run.'),
    };
  }
  if (ASSISTANT_CONTROL_TOOL_NAMES.includes(call.name)) {
    return {
      ok: false,
      refusal: refusal('not-lead', 'Only the project assistant has this tool.'),
    };
  }
  // ADR-0046 §7.2: while the hold is open nothing of the run starts or changes. The lead may read
  // the workflow and choose the playbook; every other tool of the run waits until the hold closes
  // (a plan, a skip or an agent made now would refer to a graph the choice replaces).
  if (
    state.hold !== undefined &&
    call.name !== 'choose_playbook' &&
    call.name !== 'view_workflow'
  ) {
    return {
      ok: false,
      refusal: refusal(
        'run-not-active',
        call.name === 'skip_block'
          ? 'Choose the playbook first; skip blocks after the wait for your choice has ended.'
          : 'The run waits for the choice of playbook: nothing else can be done until it is made.',
      ),
    };
  }
  const loop = state.integration !== undefined;
  if (call.name === 'code_map') {
    // ADR-0034 §4: any agent of the run may look up the code map; it changes no engine state.
    // The server answers from the map of the run's base commit, or refuses without one.
    const parsed = LeadToolInputs.code_map.safeParse(call.input);
    if (!parsed.success) return invalid(parsed.error);
    return readOnly(state, '');
  }
  if (GIT_BROKER_TOOL_NAMES.includes(call.name)) {
    // ADR-0043: the lead, a helper, the tester and a change reviewer of a project's VM ask the host about git.
    // The engine checks the role and the input; the server answers from the caller's own view
    // (and refuses an agent that does not run in a VM). No engine state changes.
    if (
      caller.kind !== 'lead' &&
      caller.kind !== 'worker' &&
      caller.kind !== 'tester' &&
      !isChangeReviewer(caller)
    ) {
      return {
        ok: false,
        refusal: refusal('not-lead', 'This agent has no git tools.'),
      };
    }
    const parsed = LeadToolInputs[call.name].safeParse(call.input);
    if (!parsed.success) return invalid(parsed.error);
    return readOnly(state, '');
  }
  if (call.name === 'ask_lead') {
    // ADR-0033 §3: helpers, the tester and reviewers ask their parent; the lead and planner don't.
    if (caller.kind === 'lead' || caller.kind === 'planner') {
      return {
        ok: false,
        refusal: refusal(
          'not-lead',
          caller.kind === 'lead'
            ? 'The lead has nobody to ask; use ask_owner for a change, or write to the owner in chat.'
            : NOT_YOUR_TOOL.planner,
        ),
      };
    }
    const parsed = LeadToolInputs.ask_lead.safeParse(call.input);
    if (!parsed.success) return invalid(parsed.error);
    return askLead(state, caller.id, parsed.data.question, ctx);
  }
  if (call.name === 'report_findings') {
    // ADR-0037 §3: the researcher's findings note; nobody else has it.
    if (caller.kind !== 'researcher') {
      return {
        ok: false,
        refusal: refusal('not-lead', 'Only a researcher reports findings.'),
      };
    }
    const parsed = LeadToolInputs.report_findings.safeParse(call.input);
    if (!parsed.success) return invalid(parsed.error);
    return reportFindings(state, caller.id, parsed.data.findings, ctx);
  }
  if (call.name === 'report_test_results') {
    // ADR-0038 §1: the tester's structured test results; nobody else has them.
    if (caller.kind !== 'tester') {
      return {
        ok: false,
        refusal: refusal('not-lead', 'Only the tester reports test results.'),
      };
    }
    const parsed = LeadToolInputs.report_test_results.safeParse(call.input);
    if (!parsed.success) return invalid(parsed.error);
    return reportTestResults(state, caller.id, parsed.data, ctx);
  }
  if (call.name === 'report_work') {
    // ADR-0026 §3: the helper's and tester's note; nobody else has it.
    if (caller.kind !== 'worker' && caller.kind !== 'tester') {
      return {
        ok: false,
        refusal: refusal(
          'not-lead',
          isChangeReviewer(caller)
            ? 'A change reviewer can only submit its review (submit_review).'
            : caller.kind === 'lead'
              ? 'Only helpers and the tester report their work.'
              : NOT_YOUR_TOOL[caller.kind],
        ),
      };
    }
    const parsed = LeadToolInputs.report_work.safeParse(call.input);
    if (!parsed.success) return invalid(parsed.error);
    return reportWork(state, caller.id, parsed.data, ctx);
  }
  if (
    caller.kind === 'planner' ||
    caller.kind === 'reviewer' ||
    caller.kind === 'tester' ||
    caller.kind === 'researcher'
  ) {
    // ADR-0019: the planner's one tool is submit_plan; the reviewer's is post_review; a change
    // reviewer's (ADR-0021) is submit_review. A researcher (ADR-0037 §3) has no tool left here:
    // `report_findings`, `ask_lead` and `code_map` were answered above, and the tester's
    // `report_test_results` and `report_work` (ADR-0038 §1).
    const changeReviewer = isChangeReviewer(caller);
    const own =
      (caller.kind === 'planner' && call.name === 'submit_plan') ||
      (caller.kind === 'reviewer' &&
        call.name === (changeReviewer ? 'submit_review' : 'post_review'));
    if (!own) {
      return {
        ok: false,
        refusal: refusal(
          'not-lead',
          changeReviewer
            ? 'A change reviewer can only submit its review (submit_review).'
            : NOT_YOUR_TOOL[caller.kind],
        ),
      };
    }
  } else if (call.name === 'post_review') {
    return { ok: false, refusal: refusal('not-lead', 'Only the reviewer can post a review.') };
  } else if (call.name === 'submit_review' && loop) {
    return {
      ok: false,
      refusal: refusal('not-lead', 'Only a change reviewer can submit a change review.'),
    };
  } else if (caller.kind !== 'lead') {
    // A helper may manage its own children only when the run allows depth 2 (ADR-0013 amendment),
    // and never in a rework turn (ADR-0021).
    const childTool = CHILD_MANAGEMENT_TOOLS.includes(call.name);
    if (!childTool || !mayStartHelpers(state, caller) || caller.change !== undefined) {
      return {
        ok: false,
        refusal:
          call.name === 'start_agent'
            ? refusal(
                'depth-exceeded',
                runLimits(state).maxDepth === 1
                  ? 'Only the lead agent can start agents.'
                  : 'Helpers of helpers cannot start more agents.',
              )
            : refusal('not-lead', 'Only the lead agent can use this tool.'),
      };
    }
  }
  /** The agents the caller manages: every helper for the lead, its own children for a helper. */
  const manages = (a: EngineAgent): boolean =>
    a.kind === 'worker' && (caller.kind === 'lead' || a.parentAgentRunId === caller.id);
  const findManaged = (agentId: string): EngineAgent | undefined =>
    state.agents.find((a) => a.id === agentId && manages(a));
  /**
   * ADR-0033 §3: `message_agent` also reaches an agent that asked the caller a question (the
   * tester or a reviewer asking the lead), so the question can be answered.
   */
  const findMessageTarget = (agentId: string): EngineAgent | undefined =>
    findManaged(agentId) ??
    state.agents.find(
      (a) => a.id === agentId && (a.openQuestions ?? 0) > 0 && parentOf(state, a)?.id === caller.id,
    );
  /** ADR-0021: the lead's change tools act on a helper's or the tester's change. */
  const findChangeOwner = (agentId: string): EngineAgent | undefined =>
    state.agents.find((a) => a.id === agentId && hasReviewableChange(a.kind));
  /** Loop runs: the caller's "Latest" line names what it did (ADR-0021 fix). */
  const humanized = (text: string) => (d: { agent: (id: string) => EngineAgent | undefined }) => {
    const self = d.agent(caller.id);
    if (self !== undefined) self.latestActivity = cleanSummary(text, 'Working');
  };

  switch (call.name) {
    case 'start_agent': {
      const parsed = LeadToolInputs.start_agent.safeParse(call.input);
      if (!parsed.success) return invalid(parsed.error);
      const { role, task, helper, files, notes } = parsed.data;
      const policyRefusal = checkStartAgent(state, caller.id, call.registeredProjectIds);
      if (policyRefusal !== null) return { ok: false, refusal: policyRefusal };
      // ADR-0023 §7: the helper node to start. A helper's own helpers belong to its node.
      const program = programOf(state);
      // ADR-0037 §3: the lead starts the researchers that do not run before planning.
      const research =
        caller.kind === 'lead' ? researcherForStart(program, { helper, role }) : null;
      if (research !== null) {
        if (!research.ok) {
          return { ok: false, refusal: refusal('invalid-input', research.message) };
        }
        const node = research.node;
        if (agentsOfNode(state, node.id).some((a) => isActiveAgentStatus(a.status))) {
          return {
            ok: false,
            refusal: refusal(
              'too-many-agents',
              `${node.label} is already researching; wait for its findings.`,
            ),
          };
        }
        return applyCommand(state, ctx, (d) => {
          const agent = startResearcher(d, node, { parentAgentRunId: caller.id, task });
          if (d.integration !== undefined) humanized(`Started ${node.label}`)(d);
          return {
            value: `Started researcher ${agent.id} (${node.label}). Its findings reach the agents it researches for${node.targets.some((t) => t.nodeId === program.lead.id) ? ', you included, as a message' : ''}.`,
          };
        });
      }
      const resolved =
        caller.kind === 'worker'
          ? (() => {
              const node = helperNodeOf(program, caller);
              return node === undefined
                ? ({ ok: false, message: 'This workflow has no helper node.' } as const)
                : ({ ok: true, node } as const);
            })()
          : resolveHelper(program, { helper, role });
      if (!resolved.ok) {
        return { ok: false, refusal: refusal('invalid-input', resolved.message) };
      }
      const node = resolved.node;
      const instanceRefusal = checkNodeInstances(state, node);
      if (instanceRefusal !== null) return { ok: false, refusal: instanceRefusal };
      // F-2: replacement helpers for a plan step are bounded.
      const attemptsRefusal = checkStepAttempts(state, node, role);
      if (attemptsRefusal !== null) return { ok: false, refusal: attemptsRefusal };
      // ADR-0034 §4 (CM-3): the call's own files and notes, else (the lead's starts only) those of
      // the approved plan's step for this node and role. Data for the prompt, never permissions.
      const fromStep =
        caller.kind === 'lead' ? planStepStartingPoints(state, node.id, role) : undefined;
      const startingPoints = startingPointsOf(files ?? fromStep?.files, notes ?? fromStep?.notes);
      return applyCommand(state, ctx, (d) => {
        const id = d.freshId();
        // Depth of the new helper: one below its caller; its node must allow helpers of its own.
        const canStartHelpers =
          node.canStartHelpers && agentDepth(d, caller) + 2 <= runLimits(d).maxDepth;
        const worker: EngineAgent = {
          id,
          runId: d.run.id,
          parentAgentRunId: caller.id,
          kind: 'worker',
          role,
          task,
          status: 'QUEUED',
          sessionId: null,
          budgetTokensUsed: 0,
          createdAt: d.now,
          endedAt: null,
          budgetLimit: d.run.budget.maxTokensPerAgent,
          latestActivity: null,
          review: null,
          reportedCostUsd: null,
          provider: nodeProvider(program, node.id),
          // Ticket runs record each agent's node (ADR-0019, ADR-0023).
          ...(d.run.ticketId !== null ? { stage: node.id } : {}),
          ...(startingPoints !== undefined ? { startingPoints } : {}),
        };
        d.agents.push(worker);
        d.setAgentStatus(worker, 'STARTING');
        // ADR-0021 §4: helpers of a loop run start from the ticket branch's tip.
        const branch = d.integration?.ticketBranch ?? null;
        d.effects.push({
          type: 'start-agent',
          agentRunId: id,
          kind: 'worker',
          role,
          // ADR-0026 §3: a ticket run's helper ends with its note (`report_work`).
          ...launchFieldsFor(
            program,
            node.id,
            // ADR-0037 §2: plus hand-offs to the helper's node from agents already done.
            // ADR-0037 §2 (amended 2026-11-14): with the owner's note on its implement arrow.
            withHandoffs(
              d,
              worker,
              withOwnerNotes(
                helperBrief(task, d.run.ticketId !== null),
                editorNoteBlocks(program, node.id),
              ),
            ),
          ),
          ...(canStartHelpers ? { canStartHelpers: true } : {}),
          ...(branch !== null ? { fromBranch: branch } : {}),
          ...d.launchModeFields(worker),
          ...(startingPoints !== undefined ? { startingPoints } : {}),
        });
        if (d.integration !== undefined) humanized(`Started ${role}`)(d);
        return { value: `Started agent ${id} (${role}).` };
      });
    }

    case 'list_agents': {
      const parsed = LeadToolInputs.list_agents.safeParse(call.input);
      if (!parsed.success) return invalid(parsed.error);
      const workers = state.agents.filter(manages);
      return readOnly(
        state,
        workers.length === 0
          ? 'No agents started yet.'
          : workers
              .map((w) => {
                const under =
                  caller.kind === 'lead' && w.parentAgentRunId !== caller.id
                    ? ` (helper of ${w.parentAgentRunId ?? 'unknown'})`
                    : '';
                return `- ${w.id}: ${w.role}, ${w.status}${under}`;
              })
              .join('\n'),
      );
    }

    case 'agent_status': {
      const parsed = LeadToolInputs.agent_status.safeParse(call.input);
      if (!parsed.success) return invalid(parsed.error);
      const target = findManaged(parsed.data.agentId);
      if (target === undefined) return unknownWorker();
      if (!loop) return readOnly(state, describeAgent(target));
      return applyCommand(state, ctx, (d) => {
        humanized(`Checked on ${target.role}`)(d);
        return { value: describeAgent(target) };
      });
    }

    case 'message_agent': {
      const parsed = LeadToolInputs.message_agent.safeParse(call.input);
      if (!parsed.success) return invalid(parsed.error);
      const runRefusal = checkRunActive(state.run.status);
      if (runRefusal !== null) return { ok: false, refusal: runRefusal };
      const target = findMessageTarget(parsed.data.agentId);
      if (target === undefined) return unknownWorker();
      const text = parsed.data.text;
      /** ADR-0033 §1: sent through the server, which reports the delivery state to the caller. */
      const send = (d: Draft): { value: string } => {
        const self = d.agent(target.id);
        // ADR-0033 §3: the parent's message answers the agent's open questions.
        if (self !== undefined && parentOf(d, self)?.id === caller.id) delete self.openQuestions;
        // Sent, never stored: lead-to-worker messages are worker conversation (ADR-0015).
        d.effects.push({
          type: 'send-to-agent',
          agentRunId: target.id,
          text,
          message: { from: caller.id, kind: 'message' },
        });
        if (d.integration !== undefined) humanized(`Messaged ${target.role}`)(d);
        return { value: `Message for ${target.role}.` };
      };
      // ADR-0033 §1: an ended agent is no refusal: the server reports the message as dropped.
      if (!isLiveAgentStatus(target.status)) return applyCommand(state, ctx, send);
      if (target.status === 'AWAITING_REVIEW') {
        return {
          ok: false,
          refusal: refusal(
            'agent-not-live',
            'That helper finished its turn; its change is under review. Use request_rework to send it back with comments.',
          ),
        };
      }
      if (target.awaitingHelpers === true) {
        return {
          ok: false,
          refusal: refusal(
            'agent-not-live',
            'That agent finished its own work and is waiting for its helpers.',
          ),
        };
      }
      if (isAgentOverBudget(target)) {
        return {
          ok: false,
          refusal: refusal(
            'over-budget',
            'That agent reached its budget; the owner must raise it.',
          ),
        };
      }
      return applyCommand(state, ctx, send);
    }

    case 'stop_agent': {
      const parsed = LeadToolInputs.stop_agent.safeParse(call.input);
      if (!parsed.success) return invalid(parsed.error);
      const target = findManaged(parsed.data.agentId);
      if (target === undefined) return unknownWorker();
      const stopped = stopAgent(state, target.id, ctx, caller.id);
      if (stopped.ok && loop) {
        const lead = stopped.state.agents.find((a) => a.id === caller.id);
        if (lead !== undefined)
          lead.latestActivity = cleanSummary(`Stopped ${target.role}`, 'Working');
      }
      return withReply(stopped, `Stopped ${target.role}.`);
    }

    case 'request_review': {
      const parsed = LeadToolInputs.request_review.safeParse(call.input);
      if (!parsed.success) return invalid(parsed.error);
      return withReply(
        requestReview(state, ctx, { summary: parsed.data.summary }),
        loop
          ? 'Handed over. The final review and tests, if the project runs them, work on the ticket branch and their findings come to you. Then the owner merges the ticket branch.'
          : 'The owner can now review the changes.',
      );
    }

    case 'submit_plan': {
      const parsed = LeadToolInputs.submit_plan.safeParse(call.input);
      if (!parsed.success) return invalid(parsed.error);
      return submitPlan(state, caller.id, parsed.data, ctx);
    }

    case 'post_review': {
      const parsed = LeadToolInputs.post_review.safeParse(call.input);
      if (!parsed.success) return invalid(parsed.error);
      return postReview(state, caller.id, parsed.data.text, ctx);
    }

    // ADR-0021 review loop. Runs without it never offer these tools; a call is refused.
    case 'view_change': {
      const parsed = LeadToolInputs.view_change.safeParse(call.input);
      if (!parsed.success) return invalid(parsed.error);
      if (!loop) return noLoopTool();
      const target = findChangeOwner(parsed.data.agentId);
      if (target?.change === undefined) return unknownChange();
      // The summary only; the server appends the diff (`viewChangeReply`, at most 32 KiB).
      const summary = changeSummary(state, target);
      return applyCommand(state, ctx, (d) => {
        humanized(`Looked at ${target.role}'s change`)(d);
        return { value: summary };
      });
    }

    case 'merge_change': {
      const parsed = LeadToolInputs.merge_change.safeParse(call.input);
      if (!parsed.success) return invalid(parsed.error);
      if (!loop) return noLoopTool();
      const target = findChangeOwner(parsed.data.agentId);
      if (target === undefined) return unknownChange();
      // The server merges on `merge-change`, then answers the lead with the result's text.
      return beginChangeMerge(state, target.id, { by: 'lead' }, ctx);
    }

    case 'request_rework': {
      const parsed = LeadToolInputs.request_rework.safeParse(call.input);
      if (!parsed.success) return invalid(parsed.error);
      if (!loop) return noLoopTool();
      const target = findChangeOwner(parsed.data.agentId);
      if (target === undefined) return unknownChange();
      return recordChangeDecision(
        state,
        target.id,
        { decision: 'rework', by: 'lead', comments: parsed.data.comments },
        ctx,
      );
    }

    case 'discard_change': {
      const parsed = LeadToolInputs.discard_change.safeParse(call.input);
      if (!parsed.success) return invalid(parsed.error);
      if (!loop) return noLoopTool();
      const target = findChangeOwner(parsed.data.agentId);
      if (target === undefined) return unknownChange();
      return recordChangeDecision(
        state,
        target.id,
        { decision: 'discard', by: 'lead', comments: parsed.data.reason },
        ctx,
      );
    }

    case 'ask_owner': {
      const parsed = LeadToolInputs.ask_owner.safeParse(call.input);
      if (!parsed.success) return invalid(parsed.error);
      if (!loop) return noLoopTool();
      const target = findChangeOwner(parsed.data.agentId);
      if (target === undefined) return unknownChange();
      return recordChangeDecision(
        state,
        target.id,
        { decision: 'ask-owner', by: 'lead', comments: parsed.data.question },
        ctx,
      );
    }

    case 'get_review_findings': {
      const parsed = LeadToolInputs.get_review_findings.safeParse(call.input);
      if (!parsed.success) return invalid(parsed.error);
      if (!loop) return noLoopTool();
      const target = findChangeOwner(parsed.data.agentId);
      if (target?.change === undefined) return unknownChange();
      // ADR-0033 §5: the server appends the stored findings (`reviewFindingsReply`), or refuses
      // when none are stored.
      const value = `${target.role}'s change (agentId ${target.id}).`;
      return applyCommand(state, ctx, (d) => {
        humanized(`Read the review of ${target.role}'s change`)(d);
        return { value };
      });
    }

    // ADR-0038 §4-§5 (FR-5): the lead's failure-routing tools.
    case 'reroute_fix': {
      if (caller.kind !== 'lead') return leadOnly();
      const parsed = LeadToolInputs.reroute_fix.safeParse(call.input);
      if (!parsed.success) return invalid(parsed.error);
      if (!loop) return noLoopTool();
      const moved = rerouteFix(state, parsed.data, ctx);
      if (moved.ok) {
        const lead = moved.state.agents.find((a) => a.id === caller.id);
        if (lead !== undefined) lead.latestActivity = cleanSummary('Moved a fix', 'Working');
      }
      return moved;
    }

    // ADR-0046 §6: what a guided or open project lets the lead decide.
    case 'skip_block': {
      if (caller.kind !== 'lead') return leadOnly();
      const parsed = LeadToolInputs.skip_block.safeParse(call.input);
      if (!parsed.success) return invalid(parsed.error);
      return skipBlock(state, parsed.data, ctx);
    }

    case 'repeat_loop': {
      if (caller.kind !== 'lead') return leadOnly();
      const parsed = LeadToolInputs.repeat_loop.safeParse(call.input);
      if (!parsed.success) return invalid(parsed.error);
      return repeatLoop(state, parsed.data, ctx);
    }

    // The standing lead's choice is answered by the server, which resolves the playbook first and
    // then asks the engine (`chooseRunPlaybook`); a call that reaches here is not that.
    case 'choose_playbook': {
      if (caller.kind !== 'lead') return leadOnly();
      const parsed = LeadToolInputs.choose_playbook.safeParse(call.input);
      if (!parsed.success) return invalid(parsed.error);
      return {
        ok: false,
        refusal: refusal(
          'not-lead',
          'Only the project lead can choose the playbook, and only while the run waits for it.',
        ),
      };
    }

    // ADR-0046 §6.4: the standing lead's proposal of the ticket's type is answered by the server,
    // which owns the ticket (`recordTicketType` is the engine's part). A run's own lead has none.
    case 'classify_ticket': {
      if (caller.kind !== 'lead') return leadOnly();
      const parsed = LeadToolInputs.classify_ticket.safeParse(call.input);
      if (!parsed.success) return invalid(parsed.error);
      return {
        ok: false,
        refusal: refusal(
          'not-lead',
          "Only the project lead can propose the ticket's type, and only while the run waits for the choice of playbook.",
        ),
      };
    }

    case 'view_workflow': {
      if (caller.kind !== 'lead') return leadOnly();
      const parsed = LeadToolInputs.view_workflow.safeParse(call.input);
      if (!parsed.success) return invalid(parsed.error);
      if (state.run.ticketId === null) {
        return {
          ok: false,
          refusal: refusal('invalid-input', 'This run follows no workflow; it is a chat run.'),
        };
      }
      return readOnly(state, workflowWords(state));
    }

    case 'submit_review': {
      if (!loop) return noLoopTool();
      const parsed = LeadToolInputs.submit_review.safeParse(call.input);
      if (!parsed.success) return invalid(parsed.error);
      return submitReview(state, caller.id, parsed.data, ctx);
    }

    // Answered above (ADR-0043): the git broker's tools; the server answers them.
    case 'git_status':
    case 'git_diff':
    case 'git_log':
    case 'git_show':
      return readOnly(state, '');

    // Refused above (ADR-0035): only the project assistant has these.
    case 'ticket_status':
    case 'project_info':
    case 'propose_skill':
    case 'propose_agent':
      return {
        ok: false,
        refusal: refusal('not-lead', 'Only the project assistant has this tool.'),
      };
  }
}

/** A lead-only tool called by a helper allowed to start helpers (depth 2). */
function leadOnly(): EngineResult<string> {
  return { ok: false, refusal: refusal('not-lead', 'Only the lead agent can use this tool.') };
}

/** A review-loop tool called in a run without the loop (the same text since RL-0). */
function noLoopTool(): EngineResult<string> {
  return {
    ok: false,
    refusal: refusal('run-not-active', 'This run has no review loop, so this tool is unavailable.'),
  };
}

function unknownChange(): EngineResult<string> {
  return {
    ok: false,
    refusal: refusal('change-not-found', 'No helper with a change in this run has that id.'),
  };
}

function describeAgent(a: EngineAgent): string {
  const lines = [
    `${a.role}: ${a.status}`,
    `Budget: ${formatTokens(a.budgetTokensUsed)} of ${formatTokens(a.budgetLimit)} budget tokens`,
  ];
  if (a.latestActivity !== null) lines.push(`Latest activity: ${a.latestActivity}`);
  return lines.join('\n');
}

function invalid(error: z.ZodError): EngineResult<string> {
  return {
    ok: false,
    refusal: refusal('invalid-input', `Invalid input: ${describeIssues(error)}`),
  };
}

function unknownWorker(): EngineResult<string> {
  return { ok: false, refusal: refusal('unknown-agent', 'No agent with that id in this run.') };
}

/** Queries change nothing: the input state comes back as-is, with no effects. */
function readOnly(state: RunState, reply: string): EngineResult<string> {
  return { ok: true, state, effects: [], value: reply };
}

function withReply(result: EngineResult, reply: string): EngineResult<string> {
  return result.ok ? { ...result, value: reply } : result;
}
