import {
  STANDING_LEAD_INSTRUCTIONS,
  STANDING_LEAD_TICKET_TOOL_NAMES,
  STANDING_LEAD_TOOL_NAMES,
  standingLeadToolsFor,
} from '@acp/core';
import type { ManagedAgentSpec, ManagedCallbacks, StandingLeadToolName } from '@acp/core';
import type * as Sdk from '@anthropic-ai/claude-agent-sdk';
import { describe, expect, it, vi } from 'vitest';
import { createManagedClaudeCode } from '../../src/index.js';
import { standingLeadToolDefinitions } from '../../src/managed/lead-tools.js';
import { systemPromptFor } from '../../src/managed/adapter.js';
import { fakeQuery, idle } from './fake-query.js';

/**
 * ADR-0044 §5: a standing lead's turn has its own tools (the run-scoped ticket tools, `ask_owner`
 * and `yield_lead`) through the same in-process server, and never the lead's usual set. Synthetic;
 * the real Agent SDK never runs.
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

const spec = (extra: Partial<ManagedAgentSpec> = {}): ManagedAgentSpec => ({
  agentRunId: 'lead-1',
  kind: 'lead',
  cwd: '/work/acp/read/lead-1',
  prompt: 'Look at the run',
  model: null,
  standingLeadTools: () => Promise.resolve('ok'),
  ...extra,
});

const withoutStandingTools = (): ManagedAgentSpec => {
  const { standingLeadTools: _dropped, ...rest } = spec();
  return rest;
};

const callbacks = (): ManagedCallbacks => ({
  requestPermission: () => Promise.resolve({ allow: false, message: 'read only' }),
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

const toolOpts = (): Parameters<Sdk.CanUseTool>[2] => ({
  signal: new AbortController().signal,
  toolUseID: 'toolu_1',
  requestId: 'req_1',
});

describe('the standing lead’s tool definitions', () => {
  it('offers the run-scoped ticket tools, ask_owner and yield_lead, and each ticket tool takes runId', () => {
    const tools = standingLeadToolDefinitions(() => Promise.resolve(''));
    // A strict project's lead gets no autonomy tool (ADR-0046 §6).
    expect(tools.map((t) => t.name)).toEqual([...standingLeadToolsFor(undefined)]);
    for (const name of standingLeadToolsFor(undefined).filter((n) =>
      (STANDING_LEAD_TICKET_TOOL_NAMES as readonly string[]).includes(n),
    )) {
      const keys = Object.keys((tools.find((t) => t.name === name)?.inputSchema ?? {}) as object);
      expect(keys).toContain('runId');
    }
    const keysOf = (name: string) =>
      Object.keys((tools.find((t) => t.name === name)?.inputSchema ?? {}) as object);
    expect(keysOf('yield_lead')).toEqual(['runId', 'handledEventIds', 'noteUpdates']);
    expect(keysOf('ask_owner')).toEqual(['runId', 'question']);
    // ADR-0046 §12: the plan (when no planner is separate) and the fix re-route are offered, each
    // run-scoped; the review loop's own ask_owner of the change kind is not (ask_owner is the
    // durable question). The planner's, helpers' and reviewers' tools are not the lead's.
    expect(keysOf('submit_plan')).toContain('runId');
    expect(keysOf('reroute_fix')).toEqual(['fixId', 'changeId', 'to', 'note', 'runId']);
    for (const name of ['post_review', 'submit_review', 'report_work', 'ask_lead']) {
      expect(tools.map((t) => t.name)).not.toContain(name);
    }
  });

  it('says how the standing use of submit_plan and reroute_fix differs from the lead’s own', () => {
    const tools = standingLeadToolDefinitions(() => Promise.resolve(''));
    const text = (name: string) => tools.find((t) => t.name === name)?.description ?? '';
    expect(text('submit_plan')).toContain('no separate planner');
    expect(text('submit_plan')).toContain('Pass runId');
    expect(text('reroute_fix')).toContain('changeId');
    expect(text('reroute_fix')).toContain('Pass runId');
  });

  it('tells the model about runId and the yield', () => {
    const tools = standingLeadToolDefinitions(() => Promise.resolve(''));
    const text = (name: string) => tools.find((t) => t.name === name)?.description ?? '';
    expect(text('list_agents')).toContain('Pass runId');
    expect(text('yield_lead')).toContain('End this turn');
    expect(text('yield_lead')).toContain('No other field is accepted');
    expect(text('ask_owner')).toContain('At most 20');
  });

  it('calls the host handler with the standing tool name and the whole input', async () => {
    const calls: [StandingLeadToolName, unknown][] = [];
    const tools = standingLeadToolDefinitions((name, input) => {
      calls.push([name, input]);
      return Promise.resolve(`done: ${name}`);
    });
    for (const t of tools) {
      const res = await t.handler({ runId: 'run-1' }, {});
      expect(res).toEqual({ content: [{ type: 'text', text: `done: ${t.name}` }] });
    }
    expect(calls.map(([n]) => n)).toEqual([...standingLeadToolsFor(undefined)]);
    expect(calls[0]?.[1]).toEqual({ runId: 'run-1' });
  });

  it('turns a host refusal into a redacted MCP error result', async () => {
    const [first] = standingLeadToolDefinitions(() =>
      Promise.reject(new Error('This turn serves another run; key sk-ant-abcdefghijkl0123')),
    );
    const res = await first?.handler({ runId: 'x' }, {});
    expect(res?.isError).toBe(true);
    const text = (res?.content[0] as { text: string }).text;
    expect(text).toContain('another run');
    expect(text).not.toContain('sk-ant-abcdefghijkl0123');
  });
});

describe('a standing lead’s session', () => {
  it('gets the standing server only, and the lead’s usual tools are not offered', () => {
    const options = optionsFor(spec());
    expect(servers.toolNames).toEqual([[...standingLeadToolsFor(undefined)]]);
    expect(Object.keys(options.mcpServers ?? {})).toEqual(['acp']);
  });

  it('allows its own tools from our server, denies the lead’s other tools, and asks nothing', async () => {
    const options = optionsFor(spec());
    const gate = options.canUseTool;
    if (gate === undefined) throw new Error('no gate');
    const from = { ...toolOpts(), mcpServer: { name: 'acp', source: 'sdk' } } as never;
    for (const name of [
      'yield_lead',
      'ask_owner',
      'list_agents',
      'merge_change',
      'submit_plan',
      'reroute_fix',
    ]) {
      await expect(gate(`mcp__acp__${name}`, {}, from)).resolves.toMatchObject({
        behavior: 'allow',
      });
    }
    for (const name of ['report_work', 'post_review', 'submit_review']) {
      await expect(gate(`mcp__acp__${name}`, {}, from)).resolves.toMatchObject({
        behavior: 'deny',
      });
    }
    // A built-in tool that is not read-only is denied, never asked.
    await expect(gate('Bash', { command: 'ls' }, toolOpts())).resolves.toMatchObject({
      behavior: 'deny',
    });
  });

  it('puts the standing lead’s instructions in the system prompt, and only for it', () => {
    const appended = (s: ManagedAgentSpec) => {
      const prompt = systemPromptFor(s);
      return typeof prompt === 'object' && 'append' in prompt ? (prompt.append ?? '') : '';
    };
    expect(appended(spec())).toContain(STANDING_LEAD_INSTRUCTIONS);
    expect(STANDING_LEAD_INSTRUCTIONS).toContain('yield_lead');
    expect(STANDING_LEAD_INSTRUCTIONS).toContain('visible to the owner');
    expect(appended(withoutStandingTools())).not.toContain(STANDING_LEAD_INSTRUCTIONS);
  });
});

describe('lead autonomy tools (ADR-0046 §6, §16)', () => {
  const AUTONOMY = ['choose_playbook', 'skip_block', 'repeat_loop', 'classify_ticket'];

  it('offers none of the four to a strict project and all four in a guided or open one', () => {
    const handler = () => Promise.resolve('');
    const strict = standingLeadToolDefinitions(handler, standingLeadToolsFor(undefined));
    for (const tool of AUTONOMY) expect(strict.map((t) => t.name)).not.toContain(tool);
    for (const mode of ['guided', 'open'] as const) {
      const tools = standingLeadToolDefinitions(handler, standingLeadToolsFor(mode));
      // ADR-0048 §3: `start_ticket` is offered only with `standingLeadStartTickets`.
      expect(tools.map((t) => t.name)).toEqual(
        STANDING_LEAD_TOOL_NAMES.filter((name) => name !== 'start_ticket'),
      );
      for (const name of AUTONOMY) {
        const keys = Object.keys((tools.find((t) => t.name === name)?.inputSchema ?? {}) as object);
        expect(keys).toContain('runId');
        expect(keys).toContain('reason');
      }
      const classify = Object.keys(
        (tools.find((t) => t.name === 'classify_ticket')?.inputSchema ?? {}) as object,
      );
      expect(classify).toEqual(expect.arrayContaining(['ticket', 'type', 'reason', 'runId']));
    }
  });

  it('puts the mode of the spec into the standing server, and the gate follows it', async () => {
    for (const [mode, offered] of [
      [undefined, false],
      ['strict', false],
      ['guided', true],
      ['open', true],
    ] as const) {
      servers.toolNames.length = 0;
      const options = optionsFor(spec(mode === undefined ? {} : { leadAutonomy: mode }));
      const names = servers.toolNames[0] ?? [];
      for (const tool of AUTONOMY) expect(names.includes(tool as never)).toBe(offered);
      const gate = options.canUseTool;
      if (gate === undefined) throw new Error('no gate');
      const from = { ...toolOpts(), mcpServer: { name: 'acp', source: 'sdk' } } as never;
      const verdict = await gate('mcp__acp__skip_block', { runId: 'r' }, from);
      expect(verdict).toMatchObject({ behavior: offered ? 'allow' : 'deny' });
    }
  });
});
