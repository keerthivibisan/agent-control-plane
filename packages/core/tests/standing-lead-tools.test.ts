import { describe, expect, it } from 'vitest';
import {
  LEAD_ROLE_TOOL_NAMES,
  LEAD_TOOL_NAMES,
  PROJECT_LEAD_MAX_NOTES,
  PROJECT_LEAD_MAX_NOTE_UPDATES,
  PROJECT_LEAD_MAX_OPEN_QUESTIONS,
  PROJECT_LEAD_NOTE_MAX_CHARS,
  STANDING_LEAD_INSTRUCTIONS,
  STANDING_LEAD_TICKET_TOOL_NAMES,
  STANDING_LEAD_TOOL_NAMES,
  StandingLeadToolInputs,
  isStandingLeadTicketTool,
  isStandingLeadTool,
  isAutonomyToolName,
  LeadToolInputs,
} from '../src/index.js';
import { PostProjectLeadAnswerRequestSchema } from '../src/api/project-lead.js';

/*
 * ADR-0044 §5: the standing lead's tool contracts. Pure checks; the host and adapters have their
 * own tests.
 */

describe('the standing lead tool set', () => {
  it('is the run-scoped ticket tools plus ask_owner, yield_lead and start_ticket, all with a schema', () => {
    expect([...STANDING_LEAD_TOOL_NAMES]).toEqual([
      ...STANDING_LEAD_TICKET_TOOL_NAMES,
      'ask_owner',
      'yield_lead',
      // ADR-0048 §3: offered only when the spec asks for it (`standingLeadToolsOf`).
      'start_ticket',
    ]);
    for (const name of STANDING_LEAD_TOOL_NAMES) {
      expect(StandingLeadToolInputs[name]).toBeDefined();
    }
    expect(isStandingLeadTool('yield_lead')).toBe(true);
    // ADR-0046 step B: the run-scoped plan and fix tools are offered.
    expect(isStandingLeadTool('submit_plan')).toBe(true);
    expect(isStandingLeadTool('reroute_fix')).toBe(true);
    expect(isStandingLeadTicketTool('reroute_fix')).toBe(true);
    expect(isStandingLeadTool('report_work')).toBe(false);
    expect(isStandingLeadTicketTool('ask_owner')).toBe(false);
    expect(isStandingLeadTicketTool('merge_change')).toBe(true);
  });

  it('offers only tools the lead already has, and none of the planner’s, helpers’ or reviewers’', () => {
    for (const name of STANDING_LEAD_TICKET_TOOL_NAMES) {
      expect(LEAD_TOOL_NAMES).toContain(name);
      // ADR-0046 §6: the three autonomy tools are added by mode (`managedToolNames`), not listed.
      if (!isAutonomyToolName(name)) expect(LEAD_ROLE_TOOL_NAMES).toContain(name);
    }
    for (const name of ['report_work', 'post_review', 'submit_review', 'ask_lead']) {
      expect(isStandingLeadTool(name)).toBe(false);
    }
  });

  it('adds a required runId to each ticket tool and changes nothing else about its input', () => {
    for (const name of STANDING_LEAD_TICKET_TOOL_NAMES) {
      const own = Object.keys(LeadToolInputs[name].shape);
      const shape = Object.keys(StandingLeadToolInputs[name].shape);
      expect(shape.filter((k) => k !== 'runId')).toEqual(own);
      expect(shape).toContain('runId');
    }
    expect(StandingLeadToolInputs.list_agents.safeParse({}).success).toBe(false);
    expect(StandingLeadToolInputs.list_agents.safeParse({ runId: 'r1' }).success).toBe(true);
    expect(StandingLeadToolInputs.list_agents.safeParse({ runId: '' }).success).toBe(false);
  });

  it('ask_owner and yield_lead refuse unknown fields and over-cap input', () => {
    const ask = StandingLeadToolInputs.ask_owner;
    expect(ask.safeParse({ runId: 'r1', question: 'Why?' }).success).toBe(true);
    expect(ask.safeParse({ runId: 'r1', question: 'Why?', agentId: 'a' }).success).toBe(false);
    expect(ask.safeParse({ runId: 'r1', question: 'q'.repeat(1001) }).success).toBe(false);
    expect(ask.safeParse({ question: 'Why?' }).success).toBe(false);
    const y = StandingLeadToolInputs.yield_lead;
    expect(y.safeParse({ runId: 'r1', handledEventIds: [] }).success).toBe(true);
    expect(y.safeParse({ runId: 'r1', handledEventIds: [], transcript: 'x' }).success).toBe(false);
    expect(y.safeParse({ handledEventIds: [] }).success).toBe(false);
  });
});

describe('the instructions and the answer request', () => {
  it('state the caps from the one set of constants', () => {
    expect(STANDING_LEAD_INSTRUCTIONS).toContain(`${PROJECT_LEAD_NOTE_MAX_CHARS} characters`);
    expect(STANDING_LEAD_INSTRUCTIONS).toContain(`${PROJECT_LEAD_MAX_NOTES} notes`);
    expect(STANDING_LEAD_INSTRUCTIONS).toContain('8 KiB');
    expect(STANDING_LEAD_INSTRUCTIONS).toContain(`${PROJECT_LEAD_MAX_NOTE_UPDATES} changes`);
    expect(STANDING_LEAD_INSTRUCTIONS).toContain(`${PROJECT_LEAD_MAX_OPEN_QUESTIONS} questions`);
    expect(STANDING_LEAD_INSTRUCTIONS).toContain('exactly one yield_lead call');
    expect(STANDING_LEAD_INSTRUCTIONS).toContain('visible to the owner');
  });

  it('the owner’s answer is plain text within its cap, and nothing else', () => {
    const schema = PostProjectLeadAnswerRequestSchema;
    expect(schema.safeParse({ answer: 'Yes.' }).success).toBe(true);
    expect(schema.safeParse({ answer: '' }).success).toBe(false);
    expect(schema.safeParse({ answer: 'x'.repeat(2001) }).success).toBe(false);
    expect(schema.safeParse({ answer: 'Yes.', extra: 1 }).success).toBe(false);
    expect(schema.safeParse({ answer: 'bell\u0007' }).success).toBe(false);
  });
});
