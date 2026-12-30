import {
  isStandingLeadOwnTool,
  LEAD_CHAT_OWN_TOOL_DESCRIPTIONS,
  LEAD_CHAT_TOOL_NAMES,
  LEAD_TOOL_NAMES,
  isLeadChatOwnTool,
  LeadChatToolInputs,
  LeadToolInputs,
  STANDING_LEAD_TOOL_NAMES,
  standingLeadOwnToolDescriptionOf,
  standingLeadToolInputOf,
  standingLeadToolsFor,
  standingTicketToolDescription,
} from '@acp/core';
import type {
  LeadChatToolHandler,
  LeadChatToolName,
  LeadToolHandler,
  LeadToolName,
  StandingLeadToolHandler,
  StandingLeadToolName,
  StartTicketMode,
} from '@acp/core';
import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import type {
  McpSdkServerConfigWithInstance,
  SdkMcpToolDefinition,
} from '@anthropic-ai/claude-agent-sdk';
import { cleanFreeText } from '../redact.js';
import { LEAD_MCP_SERVER_NAME, LEAD_ROLE_TOOL_NAMES } from './permissions.js';

type CallToolResult = Awaited<ReturnType<SdkMcpToolDefinition['handler']>>;
/** The server option's own element type (the SDK declares it with an `any` schema). */
type LeadToolDefinitions = NonNullable<Parameters<typeof createSdkMcpServer>[0]['tools']>;

/**
 * What the model is told about each tool. The engine decides; these only describe. The wording
 * fits both the lead and a depth-2 parent helper ("your" workers: the engine scopes each call).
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
  // ADR-0021 review loop: the lead's change tools and the change reviewer's one tool.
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

const REFUSED = 'The control plane could not run this tool';

function text(value: string, isError = false): CallToolResult {
  return { content: [{ type: 'text', text: value }], ...(isError ? { isError: true } : {}) };
}

/**
 * Wraps the engine's handler for one tool. The handler validates and decides (ADR-0013); a throw
 * becomes an MCP error result for the model, with a redacted message, never a crashed server.
 */
function run(handler: LeadToolHandler, name: LeadToolName) {
  return async (args: unknown): Promise<CallToolResult> => {
    try {
      return text(await handler(name, args));
    } catch (error) {
      const detail = error instanceof Error ? cleanFreeText(error.message, 300) : null;
      return text(detail === null ? `${REFUSED}.` : `${REFUSED}: ${detail}`, true);
    }
  };
}

/**
 * The tool definitions for `names` (default: every name in `LeadToolInputs`, the lead's set,
 * ADR-0012), in contract order, with the contract schemas as input schemas. A depth-2 parent helper
 * gets `HELPER_PARENT_TOOL_NAMES`. Exported for tests; production code uses `createLeadToolServer`.
 */
export function leadToolDefinitions(
  handler: LeadToolHandler,
  names: readonly LeadToolName[] = LEAD_TOOL_NAMES,
): LeadToolDefinitions {
  const d = DESCRIPTIONS;
  const i = LeadToolInputs;
  const all: Record<LeadToolName, LeadToolDefinitions[number]> = {
    start_agent: tool(
      'start_agent',
      d.start_agent,
      i.start_agent.shape,
      run(handler, 'start_agent'),
    ),
    list_agents: tool(
      'list_agents',
      d.list_agents,
      i.list_agents.shape,
      run(handler, 'list_agents'),
    ),
    message_agent: tool(
      'message_agent',
      d.message_agent,
      i.message_agent.shape,
      run(handler, 'message_agent'),
    ),
    stop_agent: tool('stop_agent', d.stop_agent, i.stop_agent.shape, run(handler, 'stop_agent')),
    agent_status: tool(
      'agent_status',
      d.agent_status,
      i.agent_status.shape,
      run(handler, 'agent_status'),
    ),
    request_review: tool(
      'request_review',
      d.request_review,
      i.request_review.shape,
      run(handler, 'request_review'),
    ),
    submit_plan: tool(
      'submit_plan',
      d.submit_plan,
      i.submit_plan.shape,
      run(handler, 'submit_plan'),
    ),
    post_review: tool(
      'post_review',
      d.post_review,
      i.post_review.shape,
      run(handler, 'post_review'),
    ),
    view_change: tool(
      'view_change',
      d.view_change,
      i.view_change.shape,
      run(handler, 'view_change'),
    ),
    merge_change: tool(
      'merge_change',
      d.merge_change,
      i.merge_change.shape,
      run(handler, 'merge_change'),
    ),
    request_rework: tool(
      'request_rework',
      d.request_rework,
      i.request_rework.shape,
      run(handler, 'request_rework'),
    ),
    discard_change: tool(
      'discard_change',
      d.discard_change,
      i.discard_change.shape,
      run(handler, 'discard_change'),
    ),
    ask_owner: tool('ask_owner', d.ask_owner, i.ask_owner.shape, run(handler, 'ask_owner')),
    submit_review: tool(
      'submit_review',
      d.submit_review,
      i.submit_review.shape,
      run(handler, 'submit_review'),
    ),
    report_work: tool(
      'report_work',
      d.report_work,
      i.report_work.shape,
      run(handler, 'report_work'),
    ),
    report_findings: tool(
      'report_findings',
      d.report_findings,
      i.report_findings.shape,
      run(handler, 'report_findings'),
    ),
    report_test_results: tool(
      'report_test_results',
      d.report_test_results,
      i.report_test_results.shape,
      run(handler, 'report_test_results'),
    ),
    ask_lead: tool('ask_lead', d.ask_lead, i.ask_lead.shape, run(handler, 'ask_lead')),
    get_review_findings: tool(
      'get_review_findings',
      d.get_review_findings,
      i.get_review_findings.shape,
      run(handler, 'get_review_findings'),
    ),
    code_map: tool('code_map', d.code_map, i.code_map.shape, run(handler, 'code_map')),
    git_status: tool('git_status', d.git_status, i.git_status.shape, run(handler, 'git_status')),
    git_diff: tool('git_diff', d.git_diff, i.git_diff.shape, run(handler, 'git_diff')),
    git_log: tool('git_log', d.git_log, i.git_log.shape, run(handler, 'git_log')),
    git_show: tool('git_show', d.git_show, i.git_show.shape, run(handler, 'git_show')),
    reroute_fix: tool(
      'reroute_fix',
      d.reroute_fix,
      i.reroute_fix.shape,
      run(handler, 'reroute_fix'),
    ),
    choose_playbook: tool(
      'choose_playbook',
      d.choose_playbook,
      i.choose_playbook.shape,
      run(handler, 'choose_playbook'),
    ),
    skip_block: tool('skip_block', d.skip_block, i.skip_block.shape, run(handler, 'skip_block')),
    repeat_loop: tool(
      'repeat_loop',
      d.repeat_loop,
      i.repeat_loop.shape,
      run(handler, 'repeat_loop'),
    ),
    classify_ticket: tool(
      'classify_ticket',
      d.classify_ticket,
      i.classify_ticket.shape,
      run(handler, 'classify_ticket'),
    ),
    view_workflow: tool(
      'view_workflow',
      d.view_workflow,
      i.view_workflow.shape,
      run(handler, 'view_workflow'),
    ),
    ticket_status: tool(
      'ticket_status',
      d.ticket_status,
      i.ticket_status.shape,
      run(handler, 'ticket_status'),
    ),
    project_info: tool(
      'project_info',
      d.project_info,
      i.project_info.shape,
      run(handler, 'project_info'),
    ),
    propose_skill: tool(
      'propose_skill',
      d.propose_skill,
      i.propose_skill.shape,
      run(handler, 'propose_skill'),
    ),
    propose_agent: tool(
      'propose_agent',
      d.propose_agent,
      i.propose_agent.shape,
      run(handler, 'propose_agent'),
    ),
  };
  return LEAD_TOOL_NAMES.filter((name) => names.includes(name)).map((name) => all[name]);
}

/**
 * The in-process MCP server (`mcpServers.acp`) given to the lead with every tool, or to a depth-2
 * parent helper with `HELPER_PARENT_TOOL_NAMES`, or to a worker or tester with `report_work`
 * (ADR-0026 §3). An agent without a handler gets no server.
 */
export function createLeadToolServer(
  handler: LeadToolHandler,
  names: readonly LeadToolName[] = LEAD_ROLE_TOOL_NAMES,
): McpSdkServerConfigWithInstance {
  return createSdkMcpServer({
    name: LEAD_MCP_SERVER_NAME,
    version: '1.0.0',
    tools: leadToolDefinitions(handler, names),
    alwaysLoad: true,
  });
}

/**
 * ADR-0044 §5: the standing lead's tools. Each ticket tool is the lead's own with a `runId`
 * field (the description of the lead's tool, plus the note about the run); `ask_owner` and
 * `yield_lead` are its own. The host checks every call against the turn before any handler runs.
 */
export function standingLeadToolDefinitions(
  handler: StandingLeadToolHandler,
  names: readonly StandingLeadToolName[] = standingLeadToolsFor(undefined),
  startTickets?: StartTicketMode,
): LeadToolDefinitions {
  const run = (name: StandingLeadToolName) => async (args: unknown) => {
    try {
      return text(await handler(name, args));
    } catch (error) {
      const detail = error instanceof Error ? cleanFreeText(error.message, 300) : null;
      return text(detail === null ? `${REFUSED}.` : `${REFUSED}: ${detail}`, true);
    }
  };
  return STANDING_LEAD_TOOL_NAMES.filter((name) => names.includes(name)).map((name) => {
    const description = isStandingLeadOwnTool(name)
      ? standingLeadOwnToolDescriptionOf(name, startTickets)
      : standingTicketToolDescription(name, DESCRIPTIONS[name]);
    // Shapes only: the handler parses the input again with the full schema (refinements).
    return tool(name, description, standingLeadToolInputOf(name, startTickets).shape, run(name));
  });
}

/** The in-process MCP server (`mcpServers.acp`) of a standing lead's turn. */
export function createStandingLeadToolServer(
  handler: StandingLeadToolHandler,
  names: readonly StandingLeadToolName[] = standingLeadToolsFor(undefined),
  startTickets?: StartTicketMode,
): McpSdkServerConfigWithInstance {
  return createSdkMcpServer({
    name: LEAD_MCP_SERVER_NAME,
    version: '1.0.0',
    tools: standingLeadToolDefinitions(handler, names, startTickets),
    alwaysLoad: true,
  });
}

/**
 * ADR-0047: the project lead's chat tools. The assistant's tools keep their descriptions and
 * schemas; the chat's own tools take theirs from core, so both adapters say the same.
 */
export function leadChatToolDefinitions(
  handler: LeadChatToolHandler,
  names: readonly LeadChatToolName[] = LEAD_CHAT_TOOL_NAMES,
): LeadToolDefinitions {
  const run = (name: LeadChatToolName) => async (args: unknown) => {
    try {
      return text(await handler(name, args));
    } catch (error) {
      const detail = error instanceof Error ? cleanFreeText(error.message, 300) : null;
      return text(detail === null ? `${REFUSED}.` : `${REFUSED}: ${detail}`, true);
    }
  };
  return LEAD_CHAT_TOOL_NAMES.filter((name) => names.includes(name)).map((name) => {
    const description = isLeadChatOwnTool(name)
      ? LEAD_CHAT_OWN_TOOL_DESCRIPTIONS[name]
      : DESCRIPTIONS[name];
    return tool(name, description, LeadChatToolInputs[name].shape, run(name));
  });
}

/** The in-process MCP server (`mcpServers.acp`) of the project lead's chat. */
export function createLeadChatToolServer(
  handler: LeadChatToolHandler,
  names: readonly LeadChatToolName[] = LEAD_CHAT_TOOL_NAMES,
): McpSdkServerConfigWithInstance {
  return createSdkMcpServer({
    name: LEAD_MCP_SERVER_NAME,
    version: '1.0.0',
    tools: leadChatToolDefinitions(handler, names),
    alwaysLoad: true,
  });
}
