import {
  ASSISTANT_TOOL_NAMES,
  LEAD_CHAT_OWN_TOOL_DESCRIPTIONS,
  LEAD_CHAT_TOOL_NAMES,
  LeadChatToolInputs,
  StandingLeadToolInputs,
  isLeadChatOwnTool,
  standingLeadToolsFor,
} from '@acp/core';
import type { ManagedAgentSpec, ManagedCallbacks } from '@acp/core';
import type * as Sdk from '@anthropic-ai/claude-agent-sdk';
import { describe, expect, it, vi } from 'vitest';
import { createManagedClaudeCode } from '../../src/index.js';
import {
  leadChatToolDefinitions,
  standingLeadToolDefinitions,
} from '../../src/managed/lead-tools.js';
import { fakeQuery, idle } from './fake-query.js';

/**
 * ADR-0047 (the project lead's chat) and ADR-0048 §3 (`start_ticket`): the tools this adapter
 * offers come from the core definitions, and only when the spec asks for them. Synthetic; the
 * real Agent SDK never runs.
 */

const realQuery = vi.hoisted(() => ({
  fn: (): never => {
    throw new Error('the real Agent SDK query() was called');
  },
}));
const servers = vi.hoisted(() => ({ toolNames: [] as string[][] }));
vi.mock('@anthropic-ai/claude-agent-sdk', async (importOriginal) => {
  const original = await importOriginal<typeof Sdk>();
  return {
    ...original,
    query: realQuery.fn,
    createSdkMcpServer: (options: Parameters<typeof Sdk.createSdkMcpServer>[0]) => {
      servers.toolNames.push((options.tools ?? []).map((t) => t.name));
      return original.createSdkMcpServer(options);
    },
  };
});

const callbacks = (): ManagedCallbacks => ({
  requestPermission: () => Promise.resolve({ allow: false, message: 'read only' }),
});

const assistant = (extra: Partial<ManagedAgentSpec> = {}): ManagedAgentSpec => ({
  agentRunId: 'assistant-1',
  kind: 'assistant',
  cwd: '/work/acp/read/assistant-1',
  prompt: 'Hello',
  model: null,
  ...extra,
});

function optionsFor(s: ManagedAgentSpec): Sdk.Options {
  servers.toolNames.length = 0;
  const { query, calls } = fakeQuery(async function* (ctx) {
    await idle(ctx);
    yield* [];
  });
  createManagedClaudeCode({ query }).start(s, callbacks()).abort();
  const options = calls[0]?.options;
  if (options === undefined) throw new Error('query was not called');
  return options;
}

const from = {
  signal: new AbortController().signal,
  toolUseID: 'toolu_1',
  requestId: 'req_1',
  mcpServer: { name: 'acp', source: 'sdk' },
} as never;

describe('the project lead’s chat tools (ADR-0047)', () => {
  it('offers the core set in core order, each with its core schema and description', () => {
    const tools = leadChatToolDefinitions(() => Promise.resolve(''));
    expect(tools.map((t) => t.name)).toEqual([...LEAD_CHAT_TOOL_NAMES]);
    for (const tool of tools) {
      const name = tool.name as (typeof LEAD_CHAT_TOOL_NAMES)[number];
      expect(Object.keys(tool.inputSchema as object), name).toEqual(
        Object.keys(LeadChatToolInputs[name].shape),
      );
      if (isLeadChatOwnTool(name)) {
        expect(tool.description).toBe(LEAD_CHAT_OWN_TOOL_DESCRIPTIONS[name]);
      }
    }
    // The chat's question is its own: no agentId (the review loop's) and no runId (a turn's).
    const ask = tools.find((t) => t.name === 'ask_owner');
    expect(Object.keys(ask?.inputSchema as object)).toEqual(['question', 'ticketKey']);
  });

  it('puts the chat set in the server and the gate only for an assistant with leadChatTools', async () => {
    const options = optionsFor(assistant({ leadChatTools: () => Promise.resolve('ok') }));
    expect(servers.toolNames[0]).toEqual([...LEAD_CHAT_TOOL_NAMES]);
    const gate = options.canUseTool;
    if (gate === undefined) throw new Error('no gate');
    expect(await gate('mcp__acp__create_ticket', { title: 'x' }, from)).toMatchObject({
      behavior: 'allow',
    });
    // A run's tools are never the chat's.
    for (const tool of ['merge_change', 'message_agent', 'yield_lead', 'start_ticket']) {
      expect(await gate(`mcp__acp__${tool}`, {}, from), tool).toMatchObject({ behavior: 'deny' });
    }
  });

  it('keeps an assistant without leadChatTools exactly as ADR-0035 has it', async () => {
    const options = optionsFor(assistant({ leadTools: () => Promise.resolve('ok') }));
    expect([...(servers.toolNames[0] ?? [])].sort()).toEqual([...ASSISTANT_TOOL_NAMES].sort());
    const gate = options.canUseTool;
    if (gate === undefined) throw new Error('no gate');
    expect(await gate('mcp__acp__create_ticket', { title: 'x' }, from)).toMatchObject({
      behavior: 'deny',
    });
  });
});

describe('start_ticket for a standing turn (ADR-0048 §3)', () => {
  const standing = (extra: Partial<ManagedAgentSpec> = {}): ManagedAgentSpec => ({
    agentRunId: 'lead-1',
    kind: 'lead',
    cwd: '/work/acp/read/lead-1',
    prompt: 'Look at the run',
    model: null,
    standingLeadTools: () => Promise.resolve('ok'),
    ...extra,
  });

  it('is not offered without standingLeadStartTickets, in any mode', async () => {
    for (const mode of [undefined, 'strict', 'guided', 'open'] as const) {
      const options = optionsFor(standing(mode === undefined ? {} : { leadAutonomy: mode }));
      expect(servers.toolNames[0]).toEqual([...standingLeadToolsFor(mode)]);
      expect(servers.toolNames[0]).not.toContain('start_ticket');
      const gate = options.canUseTool;
      if (gate === undefined) throw new Error('no gate');
      expect(await gate('mcp__acp__start_ticket', {}, from)).toMatchObject({ behavior: 'deny' });
    }
  });

  it('is offered with the flag, without runId, with the core schema', async () => {
    const options = optionsFor(standing({ standingLeadStartTickets: true }));
    expect(servers.toolNames[0]).toEqual([...standingLeadToolsFor(undefined), 'start_ticket']);
    const gate = options.canUseTool;
    if (gate === undefined) throw new Error('no gate');
    expect(await gate('mcp__acp__start_ticket', { requestId: 'r' }, from)).toMatchObject({
      behavior: 'allow',
    });
    const tools = standingLeadToolDefinitions(() => Promise.resolve(''), ['start_ticket']);
    expect(Object.keys(tools[0]?.inputSchema as object)).toEqual(
      Object.keys(StandingLeadToolInputs.start_ticket.shape),
    );
    expect(Object.keys(tools[0]?.inputSchema as object)).not.toContain('runId');
    expect(tools[0]?.description).toContain('Full auto');
  });
});
