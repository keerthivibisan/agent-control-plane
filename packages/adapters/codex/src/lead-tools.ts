import {
  isLeadChatOwnTool,
  isStandingLeadOwnTool,
  LEAD_CHAT_OWN_TOOL_DESCRIPTIONS,
  leadChatToolsOf,
  LeadChatToolInputs,
  LeadToolInputs,
  standingLeadOwnToolDescriptionOf,
  standingLeadToolInputOf,
  standingLeadToolsOf,
  standingTicketToolDescription,
  managedToolNames,
} from '@acp/core';
import type {
  LeadChatToolName,
  LeadToolName,
  ManagedAgentSpec,
  StandingLeadTicketToolName,
  StandingLeadToolName,
  StartTicketMode,
} from '@acp/core';
import { z } from 'zod';
import { cleanFreeText } from './summary.js';

/**
 * ACP's control-plane tools for Codex: app-server dynamic tools given on `thread/start` and called
 * through `item/tool/call` (CX-1 result 5; `initialize` declares `experimentalApi`). The set is the
 * role's, from core (`managedToolNames`), exactly as the Claude adapter's MCP server offers it.
 */

/**
 * What the model is told about each tool; the engine decides. The same wording as the Claude
 * adapter's (adapters never import each other, so it is copied).
 */
const DESCRIPTIONS: Record<LeadToolName, string> = {
  start_agent:
    'Start a worker agent with a short role name and one task. It works in its own copy of the ' +
    'project. Optional files (up to 20 repository-relative paths) and notes (your findings: what ' +
    'you learned, where the code is, constraints) go into its first prompt as starting points; ' +
    'fill them from what you read or found with code_map. They are hints, not a limit on what it ' +
    "may change. Without them it gets the matching plan step's. The control plane may refuse " +
    '(limits, budget, run state) and says why.',
  list_agents: 'List the worker agents you manage, with their status.',
  message_agent:
    'Send a message to one of your worker agents, or answer an agent that asked you a question (ask_lead). The reply says whether it was delivered now, queued for its next turn, or dropped (the agent ended) and why.',
  stop_agent: 'Stop one of your worker agents.',
  agent_status: "Get one of your worker agents' status, latest activity and budget use.",
  request_review:
    "Hand the work over when you are done: no helper is working and, with change review, every helper's change is decided. With change review you must call it once every change is decided (merged, discarded or with no changes): nothing goes on until you do. The final review and the owner come next.",
  submit_plan:
    'Submit your plan for this ticket: a short summary and the steps (title, which helper role does it, detail). Give a step files (up to 20 repository-relative paths) and notes (your findings: what you learned, where the code is, constraints) from what you read or found with code_map: its helper starts from them instead of searching again. They are hints, not a limit on what the helper may change. The owner approves the plan or asks for changes before any helper can start.',
  post_review:
    'Post your code review findings as plain text. They become a comment on the ticket for the owner; they do not block or merge anything.',
  view_change:
    "See one helper's finished change: the files it changed, the diff (cut at 32 KiB), its checks and the review so far.",
  merge_change:
    "Merge one helper's change into the ticket branch. When the workflow has Checks before the merge, they must pass on it first; if they have not run yet, they start and you get a message when they finish.",
  request_rework:
    'Send one helper its change back with what to fix. It works on it again in its own copy. Refused once its rework rounds are used up.',
  discard_change: "Drop one helper's change, with a short reason the owner can read.",
  ask_owner: "Leave the decision about one helper's change to the owner, with your question.",
  submit_review:
    'Submit your review of this change: a verdict (approve or rework) and your findings as plain text. The lead decides what happens next.',
  report_work:
    'Report what you did, in 2 to 4 plain sentences (what changed, how you checked it). It becomes your note on the ticket; a later report replaces it.',
  report_findings:
    'Report your research findings once, as plain text (at most 16,384 characters): what you found, with the file paths that show it. They become a research note on the ticket and go to the agents you research for. Then end your turn.',
  report_test_results:
    'Report the result of your test run once per turn, before report_work: status passed or failed, the failing tests (up to 50, each with its name, the repository-relative file and a short message; none when passed, at least one when failed) and a short summary. It becomes the test results on the ticket and goes to the lead, which decides who fixes a failure.',
  ask_lead:
    'Ask the agent that started you (the lead, or your parent helper) one short question. It gets it as a message and answers with a message to you; keep working meanwhile. The reply says whether it was delivered, queued or dropped. At most 5 open questions at a time.',
  get_review_findings:
    "Get the stored review findings of one helper's change again: the review agent's verdict and findings text. Refused when no review agent has reviewed it.",
  reroute_fix:
    "Move a fix the workflow started along a When arrow: pass fixId (from the notice) or changeId (the agent whose change is being fixed, or the fixer), and to: a helper block's id or label, author (whoever wrote the failing code) or lead (you take it over). The running fix turn is stopped first; note is your own words for the new fixer. Refused for a fix that is not running.",
  choose_playbook:
    'Choose how the control plane processes this ticket, while the run waits for you at the start: a playbook of this project (by name or id) and a short reason. In an open project you may also add up to 4 helper, tester or final-review blocks from other playbooks (addBlocks, as playbook/block). A choice that would take away a required block, a Checks block, the Author, an owner gate or an approval mode is refused and says why. After this the playbook is fixed for the run.',
  skip_block:
    'Skip one block of this run that has not started yet, with a short reason the owner can read. Refused for a required block (a reviewer, a tester the playbook marks required, Checks), for the planner, for a block that has started, and for a skip that would take a required block or a Checks block with it. The owner sees every skip.',
  repeat_loop:
    'Run one more round of a loop: a rework arrow (the helper reworks its change) or a When arrow (the fix runs again after its failure), with a short reason. It counts against the same round cap as the arrow itself and is refused when the cap is used up, when the failure did not happen, or when the arrow leads to you.',
  classify_ticket:
    "Propose the type of this run's ticket (feature, bug, chore or harness) with a short reason, while the run waits for your choice of playbook and only when the owner left the type open (it says so in your brief). Call it before choose_playbook: once the playbook is chosen it is refused. It never changes this run's playbook level; the owner keeps or changes your proposal. Refused for a type the owner set, for another ticket, and outside the wait.",
  view_workflow:
    'Read this run\'s workflow in words: every agent block with its role, and every arrow as a sentence, the When arrows that route failures included. Read-only; the same text as the "Your workflow" part of your brief.',
  code_map:
    "Look up the project's code map at the run's base commit: paths, symbol names and line numbers, never file content. action find_symbol (query: a symbol name) says where it is declared; file (path) lists its exports, imports, importers and tests; neighbors (path, depth 1 or 2) lists files linked to it by imports; search (query) matches symbol names and paths. Use it before broad searches, then read only the files you need. Refused when no map is built yet.",
  // ADR-0043: the git broker's read-only tools, offered to an agent in a project's VM.
  git_status:
    "List the files you changed in your folder (also untracked ones): path, status, line counts, 200 per page; pass cursor from the answer's nextCursor for the next page. Read-only, answered by the host. Use it instead of git status.",
  git_diff:
    'Compare your files with git: comparison workspace-vs-head (your files against your branch head), workspace-vs-start (against the commit you started from), change-vs-ticket (your sealed change against the ticket branch) or ticket-vs-start (what the ticket branch gained). Optional paths (up to 20, repository-relative). The patch is cut at 32 KiB and says so. Read-only; use it instead of git diff.',
  git_log:
    'List commits from an anchor: workspace-head, workspace-start, ticket-tip or target. Optional path (only commits that changed it); at most 50 per page, pass cursor from nextCursor for the next page. Read-only; use it instead of git log.',
  git_show:
    'Show one commit (its full 40 or 64 hex id, one this view can reach): what it changed (what patch, the default) or one file as it was there (what file, with path). Cut at 32 KiB and says so. Read-only; use it instead of git show.',
  // ADR-0035: the project assistant's tools, answered by the server.
  ticket_status:
    "Get the project's tickets: status, current run, agents (role, provider, status, latest activity), approvals waiting for the owner and plan steps. Pass ticketKey (e.g. WEB-12) for one ticket; without it, every open ticket.",
  project_info:
    "Get the project's settings (provider, model, approval mode), its workflow nodes, harness checks, and the existing skills and agent definitions (slug, name, description). Look here before proposing a skill or agent.",
  propose_skill:
    'Propose a project skill: slug and the complete SKILL.md text, starting with front matter (name equal to the slug, and description). The owner sees it and applies it, or the app writes it at once in Auto mode. An existing skill is replaced only with replace: true, after the owner agreed.',
  propose_agent:
    'Propose a project agent definition: slug and the complete .claude/agents/<slug>.md text, starting with front matter (name equal to the slug, description, optional tools and model). The owner sees it and applies it, or the app writes it at once in Auto mode. An existing one is replaced only with replace: true, after the owner agreed.',
};

/** A `DynamicToolSpec` of the `function` kind (CLI 0.166.0). */
export interface DynamicToolSpec {
  type: 'function';
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/** What the lead-tools functions read of a spec. */
type ToolSpec = Pick<
  ManagedAgentSpec,
  | 'kind'
  | 'followUp'
  | 'reviewScope'
  | 'canStartHelpers'
  | 'leadTools'
  | 'standingLeadTools'
  | 'standingLeadStartTickets'
  | 'leadChatTools'
  | 'vm'
  | 'leadAutonomy'
>;

/**
 * The tools offered to this agent: none without a handler (`spec.leadTools`); a standing lead's
 * turn (ADR-0044 §5, `spec.standingLeadTools`) gets its own set instead of the lead's.
 */
export function offeredToolNames(spec: ToolSpec): readonly string[] {
  if (spec.standingLeadTools !== undefined) return standingLeadToolsOf(spec);
  // ADR-0047: the project lead's chat has its own set, in place of the assistant's.
  const chat = leadChatToolsOf(spec);
  if (chat.length > 0) return chat;
  return spec.leadTools === undefined ? [] : managedToolNames(spec);
}

/** Which tool set a spec is offered: its schemas and descriptions differ by set. */
export type ToolSet = 'standing' | 'chat' | 'lead';

function toolSetOf(spec: ToolSpec): ToolSet {
  if (spec.standingLeadTools !== undefined) return 'standing';
  return leadChatToolsOf(spec).length > 0 ? 'chat' : 'lead';
}

/**
 * The JSON Schema of one tool's input, from the contract schema of its set. Unknown properties are
 * refused (`additionalProperties: false`), and the `$schema` key is dropped: the model gets a plain
 * schema. JSON Schema carries no refinement, so the handler parses the input again.
 */
export function toolInputSchema(
  name: LeadToolName | StandingLeadToolName | LeadChatToolName,
  set: ToolSet = 'lead',
  startTickets?: StartTicketMode,
): Record<string, unknown> {
  // A standing turn's tools carry `runId` (ADR-0044 §5), and its `start_ticket` has the form of
  // the turn's mode (ADR-0048 §3); the lead's own tools of the same name do not. The chat's
  // `ask_owner` is its own (ADR-0047 §4), not the review loop's.
  const contract =
    set === 'chat'
      ? LeadChatToolInputs[name as LeadChatToolName]
      : set === 'standing'
        ? standingLeadToolInputOf(name as StandingLeadToolName, startTickets)
        : LeadToolInputs[name as LeadToolName];
  const { $schema: _ignored, ...schema } = z.toJSONSchema(contract) as Record<string, unknown>;
  return { ...schema, additionalProperties: false };
}

function descriptionOf(spec: ToolSpec, name: string): string {
  const set = toolSetOf(spec);
  if (set === 'chat' && isLeadChatOwnTool(name)) return LEAD_CHAT_OWN_TOOL_DESCRIPTIONS[name];
  if (set !== 'standing') return DESCRIPTIONS[name as LeadToolName];
  if (isStandingLeadOwnTool(name)) {
    return standingLeadOwnToolDescriptionOf(name, spec.standingLeadStartTickets);
  }
  return standingTicketToolDescription(
    name as StandingLeadTicketToolName,
    DESCRIPTIONS[name as LeadToolName],
  );
}

export function dynamicToolsFor(spec: ToolSpec): DynamicToolSpec[] {
  return offeredToolNames(spec).map((name) => ({
    type: 'function',
    name,
    description: descriptionOf(spec, name),
    inputSchema: toolInputSchema(
      name as LeadToolName | StandingLeadToolName | LeadChatToolName,
      toolSetOf(spec),
      spec.standingLeadStartTickets,
    ),
  }));
}

/** The answer to `item/tool/call` (`DynamicToolCallResponse`). */
export interface DynamicToolCallResult {
  contentItems: { type: 'inputText'; text: string }[];
  success: boolean;
}

const CallSchema = z.looseObject({
  tool: z.string(),
  namespace: z.string().nullable().catch(null),
  arguments: z.unknown(),
});

export const NOT_OFFERED = 'This control-plane tool is not available to this agent.';
const REFUSED = 'The control plane could not run this tool';

function answer(text: string, success: boolean): DynamicToolCallResult {
  return { contentItems: [{ type: 'inputText', text }], success };
}

/**
 * Runs one dynamic tool call through the engine's handler (which validates and decides, ADR-0013).
 * A tool this agent was not offered, a namespaced name or a bad call gives `success: false`; a
 * throw gives `success: false` with a redacted message, never a crashed agent.
 */
export async function callLeadTool(
  spec: ToolSpec,
  params: unknown,
): Promise<DynamicToolCallResult> {
  const call = CallSchema.safeParse(params);
  const handler =
    spec.standingLeadTools ??
    (toolSetOf(spec) === 'chat' ? spec.leadChatTools : undefined) ??
    spec.leadTools;
  if (!call.success || handler === undefined || call.data.namespace !== null) {
    return answer(NOT_OFFERED, false);
  }
  const name = offeredToolNames(spec).find((offered) => offered === call.data.tool);
  if (name === undefined) return answer(NOT_OFFERED, false);
  try {
    // The handler of a standing turn or a chat takes its own names; the lead's takes
    // `LeadToolName`s. The set offered above is the one the handler was made for.
    const reply = await (handler as (n: string, input: unknown) => Promise<string>)(
      name,
      call.data.arguments ?? {},
    );
    return answer(reply, true);
  } catch (error) {
    const detail = error instanceof Error ? cleanFreeText(error.message, 300) : null;
    return answer(detail === null ? `${REFUSED}.` : `${REFUSED}: ${detail}`, false);
  }
}
