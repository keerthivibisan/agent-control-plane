// Synthetic data only (ADR-0047, ADR-0048 §3): the project lead's chat tools and `start_ticket` as
// Codex dynamic tools, from the core definitions. The real codex never runs.
import {
  ASSISTANT_TOOL_NAMES,
  LEAD_CHAT_OWN_TOOL_DESCRIPTIONS,
  LEAD_CHAT_TOOL_NAMES,
  LeadChatToolInputs,
  START_TICKET_READY_DESCRIPTION,
  STANDING_LEAD_OWN_TOOL_DESCRIPTIONS,
  isLeadChatOwnTool,
  standingLeadToolsFor,
} from '@acp/core';
import { describe, expect, it, vi } from 'vitest';
import { callLeadTool, dynamicToolsFor, NOT_OFFERED } from '../src/lead-tools.js';
import { makeSpec } from './helpers/fake-app-server.js';

const properties = (schema: Record<string, unknown>) => Object.keys(schema['properties'] ?? {});

describe('the project lead’s chat tools (ADR-0047)', () => {
  const chat = (handler = vi.fn(() => Promise.resolve('ok'))) =>
    makeSpec({ kind: 'assistant', leadChatTools: handler });

  it('offers the core set in core order, each with its core fields and description', () => {
    const tools = dynamicToolsFor(chat());
    expect(tools.map((t) => t.name)).toEqual([...LEAD_CHAT_TOOL_NAMES]);
    for (const tool of tools) {
      const name = tool.name as (typeof LEAD_CHAT_TOOL_NAMES)[number];
      expect(properties(tool.inputSchema), name).toEqual(
        Object.keys(LeadChatToolInputs[name].shape),
      );
      expect(tool.inputSchema['additionalProperties']).toBe(false);
      if (isLeadChatOwnTool(name)) {
        expect(tool.description).toBe(LEAD_CHAT_OWN_TOOL_DESCRIPTIONS[name]);
      }
    }
    // The chat's question is its own: not the review loop's (agentId) and not a turn's (runId).
    const ask = tools.find((t) => t.name === 'ask_owner');
    expect(properties(ask?.inputSchema ?? {})).toEqual(['question', 'ticketKey']);
  });

  it('routes a chat tool to the chat handler and refuses a run’s tool', async () => {
    const handler = vi.fn(() => Promise.resolve('Created ABC-1'));
    const spec = chat(handler);
    const ok = await callLeadTool(spec, {
      tool: 'create_ticket',
      namespace: null,
      arguments: { title: 'Add a login page' },
    });
    expect(ok).toEqual({
      contentItems: [{ type: 'inputText', text: 'Created ABC-1' }],
      success: true,
    });
    expect(handler).toHaveBeenCalledWith('create_ticket', { title: 'Add a login page' });
    for (const tool of ['merge_change', 'message_agent', 'yield_lead', 'start_ticket']) {
      const refused = await callLeadTool(spec, { tool, namespace: null, arguments: {} });
      expect(refused.success, tool).toBe(false);
      expect(refused.contentItems[0]?.text).toBe(NOT_OFFERED);
    }
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('keeps an assistant without leadChatTools exactly as ADR-0035 has it', () => {
    const tools = dynamicToolsFor(
      makeSpec({ kind: 'assistant', leadTools: () => Promise.resolve('') }),
    );
    expect(tools.map((t) => t.name)).toEqual([...ASSISTANT_TOOL_NAMES]);
  });

  it('offers nothing to a lead that carries a chat handler by mistake', () => {
    expect(
      dynamicToolsFor(makeSpec({ kind: 'lead', leadChatTools: () => Promise.resolve('') })),
    ).toEqual([]);
  });
});

describe('start_ticket for a standing turn (ADR-0048 §3)', () => {
  const standing = (extra = {}) =>
    makeSpec({ kind: 'lead', standingLeadTools: vi.fn(() => Promise.resolve('ok')), ...extra });

  it('is not offered without standingLeadStartTickets, in any mode', async () => {
    for (const mode of [undefined, 'strict', 'guided', 'open'] as const) {
      const spec = standing(mode === undefined ? {} : { leadAutonomy: mode });
      expect(dynamicToolsFor(spec).map((t) => t.name)).toEqual([...standingLeadToolsFor(mode)]);
      const refused = await callLeadTool(spec, {
        tool: 'start_ticket',
        namespace: null,
        arguments: { requestId: 'r', reason: 'next' },
      });
      expect(refused.contentItems[0]?.text).toBe(NOT_OFFERED);
    }
  });

  it('is offered with a mode, without runId; the queued form has no ticketId', () => {
    const tools = dynamicToolsFor(standing({ standingLeadStartTickets: 'queued' }));
    expect(tools.map((t) => t.name)).toEqual([...standingLeadToolsFor(undefined), 'start_ticket']);
    const start = tools.find((t) => t.name === 'start_ticket');
    expect(properties(start?.inputSchema ?? {})).toEqual(['requestId', 'reason']);
    expect(start?.description).toBe(STANDING_LEAD_OWN_TOOL_DESCRIPTIONS.start_ticket);
  });

  it('offers ticketId only in the Full auto form', () => {
    const tools = dynamicToolsFor(standing({ standingLeadStartTickets: 'queued-or-ready' }));
    const start = tools.find((t) => t.name === 'start_ticket');
    expect(properties(start?.inputSchema ?? {})).toEqual(['requestId', 'ticketId', 'reason']);
    expect(properties(start?.inputSchema ?? {})).not.toContain('runId');
    expect(start?.description).toBe(START_TICKET_READY_DESCRIPTION);
  });

  it('passes the input to the handler unchecked: refinements are the handler’s to apply', async () => {
    // Review of P1, finding 12: JSON Schema loses "exactly one id", so the server parses again.
    const handler = vi.fn(() => Promise.resolve('ok'));
    const spec = makeSpec({
      kind: 'lead',
      standingLeadTools: handler,
      standingLeadStartTickets: 'queued-or-ready',
    });
    const both = { requestId: 'r', ticketId: 't', reason: 'x' };
    const reply = await callLeadTool(spec, {
      tool: 'start_ticket',
      namespace: null,
      arguments: both,
    });
    expect(reply.success).toBe(true);
    expect(handler).toHaveBeenCalledWith('start_ticket', both);
  });
});
