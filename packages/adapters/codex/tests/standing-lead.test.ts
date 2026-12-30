// Synthetic data only (ADR-0044 §5): the standing lead's dynamic tools and instructions. The real
// codex never runs.
import {
  STANDING_LEAD_INSTRUCTIONS,
  STANDING_LEAD_TICKET_TOOL_NAMES,
  STANDING_LEAD_TOOL_NAMES,
  standingLeadToolsFor,
} from '@acp/core';
import type { ManagedAgentSpec, StandingLeadToolHandler } from '@acp/core';
import { describe, expect, it, vi } from 'vitest';
import { developerInstructionsFor } from '../src/instructions.js';
import { callLeadTool, dynamicToolsFor, NOT_OFFERED } from '../src/lead-tools.js';
import { makeSpec } from './helpers/fake-app-server.js';

const standing = (handler: StandingLeadToolHandler = vi.fn(() => Promise.resolve('ok'))) =>
  makeSpec({ kind: 'lead', standingLeadTools: handler });

describe('the standing lead’s dynamic tools', () => {
  it('offers its own set, with runId on each ticket tool, and not the lead’s usual one', () => {
    const tools = dynamicToolsFor(standing());
    expect(tools.map((t) => t.name)).toEqual([...standingLeadToolsFor(undefined)]);
    const props = (name: string) =>
      Object.keys(tools.find((t) => t.name === name)?.inputSchema['properties'] ?? {});
    for (const name of standingLeadToolsFor(undefined)) {
      if ((STANDING_LEAD_TICKET_TOOL_NAMES as readonly string[]).includes(name)) {
        expect(props(name)).toContain('runId');
      }
    }
    expect(props('yield_lead')).toEqual(['runId', 'handledEventIds', 'noteUpdates']);
    expect(props('ask_owner')).toEqual(['runId', 'question']);
    for (const tool of tools) expect(tool.inputSchema['additionalProperties']).toBe(false);
    // ADR-0046 §12: the same standing set as Claude's, with the plan and the re-route run-scoped.
    expect(props('submit_plan')).toContain('runId');
    expect(props('reroute_fix')).toEqual(['fixId', 'changeId', 'to', 'note', 'runId']);
    for (const name of ['post_review', 'submit_review', 'report_work', 'ask_lead']) {
      expect(tools.map((t) => t.name)).not.toContain(name);
    }
    expect(tools.find((t) => t.name === 'submit_plan')?.description).toContain(
      'no separate planner',
    );
    expect(tools.find((t) => t.name === 'reroute_fix')?.description).toContain('changeId');
    expect(tools.find((t) => t.name === 'yield_lead')?.description).toContain('End this turn');
    expect(tools.find((t) => t.name === 'list_agents')?.description).toContain('Pass runId');
  });

  it('is offered nothing without a handler, and the lead’s usual tools stay as they were', () => {
    expect(dynamicToolsFor(makeSpec({ kind: 'lead' }))).toEqual([]);
    const names = dynamicToolsFor(
      makeSpec({ kind: 'lead', leadTools: () => Promise.resolve('') }),
    ).map((t) => t.name);
    expect(names).toContain('submit_plan');
    expect(names).not.toContain('yield_lead');
  });

  it('gives the lead’s own tools of the same names no runId', () => {
    const own = dynamicToolsFor(makeSpec({ kind: 'lead', leadTools: () => Promise.resolve('') }));
    for (const name of STANDING_LEAD_TICKET_TOOL_NAMES) {
      const properties = own.find((t) => t.name === name)?.inputSchema['properties'];
      expect(Object.keys(properties ?? {}), name).not.toContain('runId');
    }
  });

  it('routes a call to the standing handler, and refuses a tool outside the set', async () => {
    const handler = vi.fn(() => Promise.resolve('done'));
    const spec = standing(handler);
    const ok = await callLeadTool(spec, {
      tool: 'yield_lead',
      namespace: null,
      arguments: { runId: 'run-1', handledEventIds: [], noteUpdates: [] },
    });
    expect(ok).toEqual({ contentItems: [{ type: 'inputText', text: 'done' }], success: true });
    expect(handler).toHaveBeenCalledWith('yield_lead', {
      runId: 'run-1',
      handledEventIds: [],
      noteUpdates: [],
    });
    for (const tool of ['report_work', 'post_review', 'submit_review']) {
      const refused = await callLeadTool(spec, { tool, namespace: null, arguments: {} });
      expect(refused.success).toBe(false);
      expect(refused.contentItems[0]?.text).toBe(NOT_OFFERED);
    }
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('returns a host refusal to the model as a redacted failure, never a crash', async () => {
    const spec = standing(() => Promise.reject(new Error('Name the run; sk-ant-abcdefghijkl0123')));
    const res = await callLeadTool(spec, { tool: 'list_agents', namespace: null, arguments: {} });
    expect(res.success).toBe(false);
    expect(res.contentItems[0]?.text).toContain('Name the run');
    expect(res.contentItems[0]?.text).not.toContain('sk-ant-abcdefghijkl0123');
  });
});

describe('the standing lead’s instructions', () => {
  const text = (s: ManagedAgentSpec) => developerInstructionsFor(s);
  it('are in the developer instructions of a standing turn only', () => {
    expect(text(standing())).toContain(STANDING_LEAD_INSTRUCTIONS);
    expect(text(makeSpec({ kind: 'lead', leadTools: () => Promise.resolve('') }))).not.toContain(
      STANDING_LEAD_INSTRUCTIONS,
    );
    expect(STANDING_LEAD_INSTRUCTIONS).toContain('yield_lead');
    expect(STANDING_LEAD_INSTRUCTIONS).toContain('runId');
    expect(STANDING_LEAD_INSTRUCTIONS).toContain('visible to the owner');
  });
});

describe('lead autonomy tools (ADR-0046 §6, §16)', () => {
  const AUTONOMY = ['choose_playbook', 'skip_block', 'repeat_loop', 'classify_ticket'];
  const names = (autonomy?: 'strict' | 'guided' | 'open') =>
    dynamicToolsFor(
      makeSpec({
        kind: 'lead',
        standingLeadTools: vi.fn(() => Promise.resolve('ok')),
        ...(autonomy !== undefined && { leadAutonomy: autonomy }),
      }),
    ).map((t) => t.name);

  it('offers none of the four tools to a strict project, or when the mode is unset', () => {
    for (const mode of [undefined, 'strict'] as const) {
      for (const tool of AUTONOMY) expect(names(mode)).not.toContain(tool);
    }
  });

  it('offers all four, with runId, in a guided or open project, and nothing else changes', () => {
    for (const mode of ['guided', 'open'] as const) {
      // ADR-0048 §3: `start_ticket` is offered only with `standingLeadStartTickets`.
      expect(names(mode)).toEqual(STANDING_LEAD_TOOL_NAMES.filter((n) => n !== 'start_ticket'));
    }
    const tools = dynamicToolsFor(
      makeSpec({
        kind: 'lead',
        leadAutonomy: 'guided',
        standingLeadTools: vi.fn(() => Promise.resolve('ok')),
      }),
    );
    const props = (name: string) =>
      Object.keys(tools.find((t) => t.name === name)?.inputSchema['properties'] ?? {});
    expect(props('choose_playbook')).toEqual(
      expect.arrayContaining(['playbook', 'reason', 'addBlocks', 'runId']),
    );
    expect(props('skip_block')).toEqual(expect.arrayContaining(['block', 'reason', 'runId']));
    expect(props('repeat_loop')).toEqual(expect.arrayContaining(['loop', 'reason', 'runId']));
    expect(props('classify_ticket')).toEqual(
      expect.arrayContaining(['ticket', 'type', 'reason', 'runId']),
    );
  });

  it('does not run a tool that the mode did not offer', async () => {
    const handler = vi.fn(() => Promise.resolve('ok'));
    const strict = makeSpec({ kind: 'lead', standingLeadTools: handler });
    const res = await callLeadTool(strict, {
      tool: 'skip_block',
      namespace: null,
      arguments: { runId: 'r', block: 'b', reason: 'x' },
    });
    expect(res.success).toBe(false);
    expect(handler).not.toHaveBeenCalled();
  });

  it('gives the run lead skip_block and repeat_loop in a guided project, and not choose_playbook', () => {
    const leadTools = () => Promise.resolve('ok');
    const lead = (autonomy?: 'strict' | 'guided') =>
      dynamicToolsFor(
        makeSpec({
          kind: 'lead',
          leadTools,
          ...(autonomy !== undefined && { leadAutonomy: autonomy }),
        }),
      ).map((t) => t.name);
    expect(lead('guided')).toEqual(expect.arrayContaining(['skip_block', 'repeat_loop']));
    expect(lead('guided')).not.toContain('choose_playbook');
    // The run's own lead never classifies a ticket: the standing lead does, in the hold (§6.4).
    expect(lead('guided')).not.toContain('classify_ticket');
    expect(lead('strict')).not.toContain('skip_block');
    expect(lead()).not.toContain('repeat_loop');
  });
});
