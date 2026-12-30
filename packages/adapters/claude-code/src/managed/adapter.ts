import type {
  ManagedAgentEvent,
  ManagedAgentHandle,
  ManagedAgentSpec,
  ManagedCallbacks,
  ManagedCapabilities,
  ManagedExecutionAdapter,
  ManagedFailureCode,
} from '@acp/core';
import {
  ASSISTANT_INSTRUCTIONS,
  GIT_BROKER_INSTRUCTIONS,
  hasGitBrokerTools,
  RESEARCHER_INSTRUCTIONS,
  STANDING_LEAD_INSTRUCTIONS,
  leadChatToolsOf,
  standingLeadToolsOf,
  MAX_AGENT_BYTES,
  MAX_CONTEXT_BYTES,
  MAX_REPO_MAP_BYTES,
  SkillNameSchema,
} from '@acp/core';
import { query as sdkQuery } from '@anthropic-ai/claude-agent-sdk';
import type { Options, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { applyVm, vmOf } from './vm.js';
import type { VmSpawner } from './vm.js';
import { applyProtection, classifyStartupError, launchProtectionOf } from './full-auto.js';
import type { LaunchProtection } from './full-auto.js';
import { GIT_DENY_RULES, gitGuardHooks } from './branch-guard.js';
import {
  createLeadChatToolServer,
  createLeadToolServer,
  createStandingLeadToolServer,
} from './lead-tools.js';
import { mapSdkMessage } from './messages.js';
import type { MapperState, TurnResult } from './messages.js';
import {
  agentToolNames,
  createCanUseTool,
  FOLLOW_UP_DISALLOWED_TOOLS,
  followUpToolNames,
  isReadOnlyRole,
  LEAD_MCP_SERVER_NAME,
  managedToolNames,
  READ_ONLY_DISALLOWED_TOOLS,
  specKeepsInputOpen,
} from './permissions.js';
import { AsyncQueue } from './queue.js';

/**
 * The part of the SDK's `Query` the adapter uses. The real `query()` result satisfies it; tests
 * pass a fake. Messages are typed `unknown` because the adapter validates them itself.
 */
export interface ManagedQuery extends AsyncIterable<unknown> {
  interrupt(): Promise<unknown>;
  close?(): void;
}

export type ManagedQueryFn = (params: {
  prompt: AsyncIterable<SDKUserMessage>;
  options: Options;
}) => ManagedQuery;

export interface ManagedClaudeCodeOptions {
  /** Defaults to the Agent SDK's `query`. Tests always inject a fake (ADR-0012). */
  query?: ManagedQueryFn;
  /**
   * The complete environment for the `claude` process (the SDK `env` option, which replaces the
   * inherited environment rather than merging). The server passes `process.env` without `ACP_*`
   * and `GIT_*` variables (ADR-0012), so the hook token never reaches an agent. Omitted: the SDK
   * default (the process inherits `process.env`).
   */
  env?: Readonly<Record<string, string>>;
  /**
   * ADR-0043: starts Claude Code inside the agent's project VM (`spec.vm`). An agent with a VM
   * never starts without it: it ends with `vm-unavailable`, never on the host.
   */
  vmSpawner?: VmSpawner;
}

/**
 * P-D: the first words of a rework turn that could not continue the helper's saved session and
 * started a new one in the same worktree. App text only; the rework prompt follows it.
 */
export const REWORK_NEW_SESSION_NOTE =
  'Your earlier conversation for this task could not be continued, so this is a new session. ' +
  'Your earlier work is in this folder, saved on its branch: read the files you changed before ' +
  'you change anything.';

/** Thrown by `send` on a follow-up turn, which takes exactly one message (ADR-0020). */
export class ManagedFollowUpSendError extends Error {
  readonly code = 'managed_follow_up_one_message';
  constructor(agentRunId: string) {
    super(`Follow-up turn of ${agentRunId} takes one message`);
    this.name = 'ManagedFollowUpSendError';
  }
}

/** Thrown by `send` once the agent has finished or been aborted. */
export class ManagedAgentEndedError extends Error {
  readonly code = 'managed_agent_ended';
  constructor(agentRunId: string) {
    super(`Managed agent ${agentRunId} has ended`);
    this.name = 'ManagedAgentEndedError';
  }
}

/** A query that yields nothing: an agent refused before its CLI started (ADR-0043). */
const NO_QUERY: ManagedQuery = {
  async *[Symbol.asyncIterator]() {
    // Nothing runs.
  },
  interrupt: () => Promise.resolve(),
};

function userMessage(text: string): SDKUserMessage {
  return { type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null };
}

/**
 * `text` cut to at most `maxBytes` UTF-8 bytes, never inside a character. The server already caps
 * context (ADR-0012 amendment); this keeps the adapter's own promise if a caller does not.
 */
export function capUtf8(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= maxBytes) return text;
  let end = maxBytes;
  // Back up over continuation bytes (10xxxxxx) to the start of the character that does not fit.
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end -= 1;
  return bytes.subarray(0, end).toString('utf8');
}

/**
 * The heading before a stage agent file's instructions in the system prompt, naming the file so
 * the agent (and anyone reading the prompt) can tell the owner's file from the project context.
 */
export function agentFileHeading(name: string): string {
  const file = SkillNameSchema.safeParse(name).success ? `.claude/agents/${name}.md` : 'agent file';
  return `=== Stage agent file ${file} (the owner's instructions for this stage) ===`;
}

/**
 * The SDK system prompt for one agent: always Claude Code's own prompt (coordinator decision
 * 2026-10-13 — leaving it unset makes SDK 0.3.296 send an empty prompt, so agents would lack
 * Claude Code's tool and safety guidance), with appended, in this order:
 * - the repository map of the run's base commit (ADR-0034 §4), capped at `MAX_REPO_MAP_BYTES`:
 *   first, so every agent of a run shares the same prompt prefix (provider prompt caching);
 * - the project context when there is any (ADR-0012 amendment), capped at `MAX_CONTEXT_BYTES`;
 * - the stage agent file's instructions (ADR-0019 §6) under a heading naming the file, capped at
 *   `MAX_AGENT_BYTES`;
 * - for the project assistant (ADR-0035), its role instructions (`ASSISTANT_INSTRUCTIONS`); for a
 *   researcher (ADR-0037 §3), `RESEARCHER_INSTRUCTIONS`;
 * - for an agent with the git broker's tools (ADR-0043), `GIT_BROKER_INSTRUCTIONS`.
 * The stage brief is the first user message, so it follows both.
 */
export function systemPromptFor(spec: ManagedAgentSpec): NonNullable<Options['systemPrompt']> {
  const parts: string[] = [];
  const repoMap = spec.repoMap ?? '';
  if (repoMap.trim() !== '') parts.push(capUtf8(repoMap, MAX_REPO_MAP_BYTES));
  const context = spec.context ?? '';
  if (context.trim() !== '') parts.push(capUtf8(context, MAX_CONTEXT_BYTES));
  const profile = spec.profile;
  if (profile !== undefined && profile.instructions.trim() !== '') {
    parts.push(
      `${agentFileHeading(profile.name)}\n${capUtf8(profile.instructions, MAX_AGENT_BYTES)}`,
    );
  }
  if (spec.kind === 'assistant') parts.push(ASSISTANT_INSTRUCTIONS);
  // ADR-0037 §3: the researcher's limits and its one findings call, in the same words on Codex.
  if (spec.kind === 'researcher') parts.push(RESEARCHER_INSTRUCTIONS);
  // ADR-0043: an agent in a project's VM asks the host about git; it has no git of its own.
  // A standing lead's turn is offered only its own tools (ADR-0044 §5), so not these words.
  if (
    spec.standingLeadTools === undefined &&
    spec.leadTools !== undefined &&
    hasGitBrokerTools(spec)
  ) {
    parts.push(GIT_BROKER_INSTRUCTIONS);
  }
  // ADR-0044 §5: the envelope, the yield and the notes' limits, in the same words on Codex.
  if (spec.standingLeadTools !== undefined) parts.push(STANDING_LEAD_INSTRUCTIONS);
  if (parts.length === 0) return { type: 'preset', preset: 'claude_code' };
  return { type: 'preset', preset: 'claude_code', append: parts.join('\n\n') };
}

/**
 * SDK options for one agent (ADR-0012, ADR-0013, ADR-0019). Never `bypassPermissions` (not in a
 * project VM either, ADR-0043 §6); no settings files load; `strictMcpConfig` keeps every MCP server except ours out. Ours carries the
 * role's tools (`managedToolNames`): the lead's set, the planner's `submit_plan`, the reviewer's
 * `post_review`, a worker's and the tester's `report_work` (ADR-0026 §3), plus child management
 * for a worker with `canStartHelpers`; only when the server passes a handler (`leadTools`). The
 * built-in `tools` base set is the role's (`agentToolNames`, ADR-0019 §7).
 * Exported for tests.
 */
export function buildOptions(
  spec: ManagedAgentSpec,
  callbacks: ManagedCallbacks,
  abortController: AbortController,
  env?: Readonly<Record<string, string>>,
  protection: LaunchProtection | null = launchProtectionOf(spec),
  vmSpawner?: VmSpawner,
): Options {
  const options: Options = {
    cwd: spec.cwd,
    abortController,
    permissionMode: 'default',
    // SDK isolation mode (ADR-0012 amendment, 2026-10-11): no user/project/local settings, so a
    // repository's permission rules or hooks can neither skip the owner's approval nor run shell
    // commands (ADR-0013). The project's CLAUDE.md is therefore not loaded either.
    settingSources: [],
    canUseTool: createCanUseTool(spec, callbacks),
    strictMcpConfig: true,
    mcpServers: {},
  };
  const toolNames = managedToolNames(spec);
  if (spec.standingLeadTools !== undefined) {
    // ADR-0044 §5: a standing lead's turn has its own tools, never the lead's usual set.
    options.mcpServers = {
      [LEAD_MCP_SERVER_NAME]: createStandingLeadToolServer(
        spec.standingLeadTools,
        standingLeadToolsOf(spec),
        spec.standingLeadStartTickets,
      ),
    };
  } else if (leadChatToolsOf(spec).length > 0 && spec.leadChatTools !== undefined) {
    // ADR-0047: the project lead's chat has its own tools, in place of the assistant's.
    options.mcpServers = {
      [LEAD_MCP_SERVER_NAME]: createLeadChatToolServer(spec.leadChatTools, leadChatToolsOf(spec)),
    };
  } else if (spec.leadTools !== undefined && toolNames.length > 0) {
    options.mcpServers = {
      [LEAD_MCP_SERVER_NAME]: createLeadToolServer(spec.leadTools, toolNames),
    };
  }
  // The planner and the reviewer only read (ADR-0019): no edit or shell tools in their context.
  if (isReadOnlyRole(spec.kind)) options.disallowedTools = [...READ_ONLY_DISALLOWED_TOOLS];
  // Every role gets an explicit built-in base set (ADR-0019 §7): without one, the agent gets every
  // tool the local Claude Code offers (the R-V real run saw 28–37, `SendMessage` and `WebFetch`
  // among them). A stage agent file's `tools` only narrow it (§6). Never `allowedTools`, which
  // would auto-approve calls before the gate.
  options.tools = [...agentToolNames(spec)];
  // Project skills arrive as a run-scoped, skills-only local plugin (ADR-0019 §4, decision E);
  // filesystem settings stay off, so nothing else from the repository loads.
  const plugin = spec.skillPlugin;
  if (plugin !== undefined) {
    options.plugins = [{ type: 'local', path: plugin.path }];
    options.skills = [...plugin.skills];
  }
  if (spec.followUp !== undefined) applyFollowUp(options, spec, spec.followUp.resumeSessionId);
  // F-1: a worker or tester never manages branches, in any approval mode. The hook runs before
  // Claude Code's permission pipeline (auto mode included); the deny rules are a second layer.
  if (spec.followUp === undefined && (spec.kind === 'worker' || spec.kind === 'tester')) {
    options.hooks = gitGuardHooks();
    options.disallowedTools = [...(options.disallowedTools ?? []), ...GIT_DENY_RULES];
  }
  // A rework turn (ADR-0021 §3) resumes the helper's own session in its own worktree, never
  // forked, with the same role tools; its input closes after the turn like any helper's. Without a
  // session to resume it starts fresh, with the comments in the prompt.
  const resume = spec.followUp === undefined ? (spec.rework?.resumeSessionId ?? null) : null;
  if (resume !== null) {
    options.resume = resume;
    options.forkSession = false;
  }
  // ADR-0024 §1: the session's title, set at launch (it also skips Claude Code's automatic title
  // request). Never for a session that is resumed (a follow-up, or a rework turn resuming the
  // helper's session): it keeps its own title, and the SDK ignores the option there anyway.
  const title = spec.title?.trim() ?? '';
  if (title !== '' && options.resume === undefined) options.title = title;
  options.systemPrompt = systemPromptFor(spec);
  if (spec.model !== null) options.model = spec.model;
  // ADR-0028 §1: the SDK's `effort` option, only when the block sets one (absent: the model's
  // default; models without effort support ignore it). Follow-ups and rework turns keep it too.
  if (spec.effort !== undefined) options.effort = spec.effort;
  // A copy, so a later change to the caller's object never reaches a running agent.
  if (env !== undefined) options.env = { ...env };
  // ADR-0022, ADR-0023 §5: a helper or tester whose node runs Full auto gets auto mode inside the
  // OS sandbox; one whose Full auto node was tightened keeps the sandbox in `default`. Everyone
  // else keeps `default` and the gate above. Never for the lead, planner, reviewers or follow-ups.
  // ADR-0043: an agent in its project's VM gets the VM, not the OS sandbox, for every role. Its
  // Full auto keeps auto mode, since the host's gate and the VM boundary still apply.
  const vm = vmOf(spec);
  if (vm !== null) {
    // `startAgent` refuses a VM agent without a spawner before it gets here.
    if (vmSpawner === undefined) throw new Error('No VM spawner for a VM agent');
    applyVm(options, vm, vmSpawner, protection);
  } else if (protection !== null && (spec.kind === 'worker' || spec.kind === 'tester')) {
    if (spec.followUp === undefined) applyProtection(options, spec, protection, env);
  }
  return options;
}

/**
 * A follow-up turn of an ended lead (ADR-0020, docs/research/sdk-session-resume-2026-10-16.md):
 * - `resume` the lead's saved session, never forked (`forkSession: false`), so the session keeps
 *   its id and usage keeps flowing to the lead through its session link; `cwd` is the lead's own
 *   folder (the caller passes the project root), where the session is stored;
 * - answers only: the `tools` base set is `Read`, `Grep`, `Glob` (narrowed further by the lead
 *   stage's agent file), with the read-only `disallowedTools` plus subagents; our MCP server only
 *   with the read-only `code_map` (ADR-0034 §4, when the server passes a handler; `buildOptions`
 *   set it from `managedToolNames`); no skills plugin;
 * - the options are passed again in full, since a resumed process restores none of them.
 * `allowedTools` is never set. The input closes after the one turn (`specKeepsInputOpen`).
 */
function applyFollowUp(options: Options, spec: ManagedAgentSpec, resumeSessionId: string): void {
  options.resume = resumeSessionId;
  options.forkSession = false;
  options.tools = [...followUpToolNames(spec)];
  options.disallowedTools = [...FOLLOW_UP_DISALLOWED_TOOLS];
  delete options.plugins;
  delete options.skills;
}

/**
 * The Claude Code managed execution adapter (ADR-0012): one SDK `query()` per agent with streaming
 * input. Events are produced as soon as the agent starts, buffered until read, and end with exactly
 * one `finished` event.
 *
 * A worker's (and the tester's and reviewer's) input is closed after a turn ends with nothing
 * queued, so an agent that finished its task ends (`finished`) and `send` then throws
 * `ManagedAgentEndedError`. The lead's input stays open for the owner's chat, and the planner's for
 * the owner's plan comments, until `abort()`. A follow-up turn of an ended lead (ADR-0020) takes
 * its one message and ends after that turn.
 */
/** Claude Code honours every managed capability (ADR-0031) except `denyRead`: its reads are
 * denied by Full auto's sandbox (`fullAuto.denyRead`), not for every agent. */
export const CLAUDE_CODE_CAPABILITIES: ManagedCapabilities = Object.freeze({
  skills: true,
  profileTools: true,
  fullAuto: true,
  denyRead: false,
  leadTools: true,
  followUp: true,
  projectVm: true,
});

export function createManagedClaudeCode(
  options: ManagedClaudeCodeOptions = {},
): ManagedExecutionAdapter {
  const run: ManagedQueryFn = options.query ?? sdkQuery;
  const env = options.env;
  return {
    provider: 'claude-code',
    capabilities: CLAUDE_CODE_CAPABILITIES,
    start(spec, callbacks) {
      return startAgent(run, spec, callbacks, env, options.vmSpawner);
    },
  };
}

function startAgent(
  run: ManagedQueryFn,
  spec: ManagedAgentSpec,
  callbacks: ManagedCallbacks,
  env: Readonly<Record<string, string>> | undefined,
  vmSpawner: VmSpawner | undefined,
): ManagedAgentHandle {
  const abortController = new AbortController();
  let input = new AsyncQueue<SDKUserMessage>();
  const events = new AsyncQueue<ManagedAgentEvent>();
  const state: MapperState = { started: false };
  let lastResult: TurnResult | null = null;

  input.push(userMessage(spec.prompt));
  const protection = launchProtectionOf(spec);
  // ADR-0043: a VM agent without the server's spawner never starts, in the VM or on the host.
  const inVm = vmOf(spec) !== null;
  const noSpawner = inVm && vmSpawner === undefined;
  const options = (forSpec: ManagedAgentSpec): Options =>
    buildOptions(forSpec, callbacks, abortController, env, protection, vmSpawner);
  let q: ManagedQuery = noSpawner ? NO_QUERY : run({ prompt: input, options: options(spec) });

  // ADR-0022: a protected agent (the sandbox, with or without auto mode) never runs unprotected.
  // ADR-0043: in a VM there is no OS sandbox to be unavailable, but Full auto still has to be in
  // auto mode, or the agent ends before any tool runs.
  const sandboxed = protection !== null && !inVm;
  const fullAuto = protection?.autoMode === true;
  // Why the agent could not run protected, once known.
  let failure: ManagedFailureCode | null = noSpawner ? 'vm-unavailable' : null;
  // P-D: a rework turn that resumes the helper's saved session, until it falls back to a new one.
  let resuming = spec.followUp === undefined && (spec.rework?.resumeSessionId ?? null) !== null;
  // The session answered (a model message or a tool call): its resume worked.
  let answered = false;

  const finish = (outcome: 'success' | 'error' | 'cancelled'): void => {
    if (events.isClosed) return;
    input.close();
    const end: ManagedAgentEvent = {
      type: 'finished',
      outcome,
      reportedCostUsd: lastResult?.costUsd ?? null,
    };
    if (failure !== null && outcome === 'error') end.failure = failure;
    events.push(end);
    events.close();
  };

  /** Ends a Full auto agent that is not protected: nothing it would do runs (fail closed). */
  const failClosed = (code: ManagedFailureCode): void => {
    failure = code;
    finish('error');
    abortController.abort();
    q.close?.();
  };

  /** Reads one query to its end: `ended` (the stream ended), `threw`, or `stopped` (we ended it). */
  const drain = async (query: ManagedQuery): Promise<'ended' | 'threw' | 'stopped'> => {
    try {
      for await (const message of query) {
        if (events.isClosed) return 'stopped';
        const mapped = mapSdkMessage(message, spec, state);
        // The session must really be in auto mode; a CLI or model without it may start in
        // another mode, which Full auto never accepts (the agent ends before any tool runs).
        if (fullAuto && mapped.init !== undefined && mapped.init.permissionMode !== 'auto') {
          failClosed('auto-mode-unavailable');
          return 'stopped';
        }
        for (const event of mapped.events) {
          if (event.type === 'usage' || event.type === 'activity') answered = true;
          events.push(event);
        }
        if (mapped.result !== null) {
          lastResult = mapped.result;
          if (sandboxed && mapped.result.unavailable !== null) failure = mapped.result.unavailable;
          if (!specKeepsInputOpen(spec) && (mapped.result.queuedTurns ?? 0) === 0) input.close();
        }
      }
      return 'ended';
    } catch (error) {
      // The SDK throws AbortError after abort(); any other failure ends the agent as an error.
      // No message text is kept: it may quote model or tool output. For Full auto it is only
      // classified (the sandbox failing to start ends the process).
      if (sandboxed && failure === null && error instanceof Error) {
        failure = classifyStartupError([error.message]);
      }
      // ADR-0043: the VM's CLI could not be started or reached before the session began. Not
      // while a resume is still being tried: that failure may be a lost conversation, which falls
      // back to a new session first (and the new session's failure then counts).
      if (inVm && failure === null && !state.started && !resuming) failure = 'vm-unavailable';
      return 'threw';
    }
  };

  /**
   * P-D: the resumed session ended in an error before it answered at all, so it could not be
   * continued (Claude Code's "No conversation found with session ID": a transcript cleaned up,
   * moved or never written). Never after the session answered, never once stopped, and never
   * for a Full auto failure (the sandbox or auto mode was unavailable: a new session would fail
   * the same way).
   */
  const resumeFailed = (how: 'ended' | 'threw'): boolean =>
    resuming &&
    !answered &&
    failure === null &&
    !abortController.signal.aborted &&
    !events.isClosed &&
    (how === 'threw' || lastResult?.outcome !== 'success');

  /**
   * Starts the rework turn again in a new session, in the same worktree, with a note that the
   * earlier conversation is gone (the work itself is in the folder). The new session reports its
   * own id (`started`), which the engine keeps for the next rework. Only once per turn.
   */
  const startFresh = (): void => {
    resuming = false;
    input.close();
    q.close?.();
    input = new AsyncQueue<SDKUserMessage>();
    input.push(userMessage(`${REWORK_NEW_SESSION_NOTE}\n\n${spec.prompt}`));
    state.started = false;
    lastResult = null;
    const fresh: ManagedAgentSpec = { ...spec, rework: { resumeSessionId: null } };
    q = run({ prompt: input, options: options(fresh) });
  };

  const pump = async (): Promise<void> => {
    let how = await drain(q);
    if (how !== 'stopped' && resumeFailed(how)) {
      startFresh();
      how = await drain(q);
    }
    if (how === 'stopped') return;
    const aborted = abortController.signal.aborted;
    finish(aborted ? 'cancelled' : how === 'ended' ? (lastResult?.outcome ?? 'error') : 'error');
  };
  void pump();

  return {
    events,
    send(text) {
      if (spec.followUp !== undefined) {
        return Promise.reject(new ManagedFollowUpSendError(spec.agentRunId));
      }
      if (!input.push(userMessage(text))) {
        return Promise.reject(new ManagedAgentEndedError(spec.agentRunId));
      }
      return Promise.resolve();
    },
    async interrupt() {
      if (events.isClosed) return;
      await q.interrupt();
    },
    abort() {
      if (events.isClosed) return;
      abortController.abort();
      // The iterator ends now, not when the SDK process has wound down.
      finish('cancelled');
      q.close?.();
    },
  };
}
