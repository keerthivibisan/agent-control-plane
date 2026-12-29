import { describe, expect, it } from 'vitest';
import {
  AgentRunSchema,
  ChangeDeciderSchema,
  DEFAULT_AGENT_BUDGET_TOKENS,
  LEAD_TOOL_NAMES,
  LeadToolInputs,
  MAX_CONCURRENT_CHILD_AGENTS,
  MAX_DELEGATION_DEPTH,
  MAX_RESEARCH_FINDINGS_CHARS,
  budgetTokens,
} from '../src/index.js';
import {
  ApprovalDecisionRequestSchema,
  ChatRequestSchema,
  RunDetailDtoSchema,
  StreamNoticeDtoSchema,
} from '../src/api/index.js';

const T = '2026-10-11T08:00:00.000Z';

describe('budgetTokens (ADR-0014)', () => {
  it('counts output, uncached input and cache writes, but not cache reads', () => {
    expect(budgetTokens({ input: 10, output: 200, cacheCreation: 1000, cacheRead: 999_999 })).toBe(
      1210,
    );
  });
  it('treats a missing category as not contributing, and all-missing as unavailable (null)', () => {
    expect(budgetTokens({ input: null, output: 5, cacheCreation: null, cacheRead: 7 })).toBe(5);
    expect(
      budgetTokens({ input: null, output: null, cacheCreation: null, cacheRead: 7 }),
    ).toBeNull();
  });
});

describe('policy limits (ADR-0013)', () => {
  it('match the roadmap: at most 3 children, depth 1', () => {
    expect(MAX_CONCURRENT_CHILD_AGENTS).toBe(3);
    expect(MAX_DELEGATION_DEPTH).toBe(1);
    expect(DEFAULT_AGENT_BUDGET_TOKENS).toBeGreaterThan(0);
  });
});

describe('lead tools', () => {
  it('are exactly the fixed set and validate their inputs', () => {
    expect(LEAD_TOOL_NAMES.sort()).toEqual(
      [
        'agent_status',
        'list_agents',
        'message_agent',
        'post_review',
        'request_review',
        'start_agent',
        'stop_agent',
        'submit_plan',
        // ADR-0021 review loop
        'view_change',
        'merge_change',
        'request_rework',
        'discard_change',
        'ask_owner',
        'submit_review',
        // ADR-0026: the helper's and tester's note
        'report_work',
        // ADR-0033: questions to the parent, and review findings on demand
        'ask_lead',
        'get_review_findings',
        // ADR-0034: the read-only code map lookup
        'code_map',
        // ADR-0043: the git broker's read-only questions
        'git_status',
        'git_diff',
        'git_log',
        'git_show',
        // ADR-0035: the project assistant's tools
        'ticket_status',
        'project_info',
        'propose_skill',
        'propose_agent',
        // ADR-0037 §3: the researcher's findings note
        'report_findings',
        // ADR-0038 §1: the tester's structured test results
        'report_test_results',
        // ADR-0038 §4-§5: the lead's fix rerouting and workflow view
        'reroute_fix',
        'view_workflow',
        // ADR-0046 §6: lead autonomy
        'choose_playbook',
        'skip_block',
        'repeat_loop',
        'classify_ticket',
      ].sort(),
    );
    // ADR-0038 §4: reroute_fix names a fix by exactly one of fixId and changeId.
    const rr = LeadToolInputs.reroute_fix;
    expect(rr.safeParse({ fixId: 'f-1', to: 'lead' }).success).toBe(true);
    expect(rr.safeParse({ changeId: 'a-1', to: 'Frontend helper', note: 'CSS' }).success).toBe(
      true,
    );
    expect(rr.safeParse({ to: 'lead' }).success).toBe(false);
    expect(rr.safeParse({ fixId: 'f-1', changeId: 'a-1', to: 'lead' }).success).toBe(false);
    expect(rr.safeParse({ fixId: 'f-1', to: '' }).success).toBe(false);
    expect(LeadToolInputs.view_workflow.safeParse({}).success).toBe(true);
    const cm = LeadToolInputs.code_map;
    expect(cm.safeParse({ action: 'find_symbol', query: 'createApp' }).success).toBe(true);
    expect(cm.safeParse({ action: 'neighbors', path: 'src/a.ts', depth: 2 }).success).toBe(true);
    expect(cm.safeParse({ action: 'neighbors', path: 'src/a.ts', depth: 3 }).success).toBe(false);
    expect(cm.safeParse({ action: 'read_file', path: 'src/a.ts' }).success).toBe(false);
    expect(cm.safeParse({ action: 'search', query: 'x'.repeat(201) }).success).toBe(false);
    expect(cm.safeParse({ action: 'search', query: '  ' }).success).toBe(false);
    expect(LeadToolInputs.ask_lead.safeParse({ question: 'Which token?' }).success).toBe(true);
    expect(LeadToolInputs.ask_lead.safeParse({ question: ' ' }).success).toBe(false);
    // ADR-0037 §3: one findings note of 1 to 16,384 characters (after trimming).
    const rf = LeadToolInputs.report_findings;
    expect(MAX_RESEARCH_FINDINGS_CHARS).toBe(16384);
    expect(rf.safeParse({ findings: 'src/a.ts:3 parses the config.' }).success).toBe(true);
    expect(rf.safeParse({ findings: 'x'.repeat(16384) }).success).toBe(true);
    expect(rf.safeParse({ findings: 'x'.repeat(16385) }).success).toBe(false);
    expect(rf.safeParse({ findings: '' }).success).toBe(false);
    expect(rf.safeParse({ findings: '   ' }).success).toBe(false);
    expect(rf.safeParse({}).success).toBe(false);
    // ADR-0038 §1: status, failing tests (empty when passed, at least one when failed), summary.
    const tr = LeadToolInputs.report_test_results;
    const failure = { test: 'parses dates', file: 'src/date.test.ts', message: 'expected 1' };
    expect(tr.safeParse({ status: 'passed', failed: [], summary: '12 passed.' }).success).toBe(
      true,
    );
    expect(
      tr.safeParse({ status: 'failed', failed: [failure], summary: '1 failed.' }).success,
    ).toBe(true);
    expect(tr.safeParse({ status: 'failed', failed: [], summary: 'x' }).success).toBe(false);
    expect(tr.safeParse({ status: 'passed', failed: [failure], summary: 'x' }).success).toBe(false);
    expect(tr.safeParse({ status: 'flaky', failed: [], summary: 'x' }).success).toBe(false);
    expect(tr.safeParse({ status: 'passed', failed: [], summary: ' ' }).success).toBe(false);
    expect(tr.safeParse({ status: 'passed', failed: [], summary: 'x'.repeat(2001) }).success).toBe(
      false,
    );
    const many = Array.from({ length: 51 }, () => failure);
    expect(tr.safeParse({ status: 'failed', failed: many, summary: 'x' }).success).toBe(false);
    expect(
      tr.safeParse({ status: 'failed', failed: many.slice(0, 50), summary: 'x' }).success,
    ).toBe(true);
    const bad = (f: Record<string, unknown>) =>
      tr.safeParse({ status: 'failed', failed: [{ ...failure, ...f }], summary: 'x' }).success;
    expect(bad({ test: 'x'.repeat(201) })).toBe(false);
    expect(bad({ message: 'x'.repeat(501) })).toBe(false);
    expect(bad({ message: ' ' })).toBe(false);
    expect(bad({ file: '/etc/passwd' })).toBe(false);
    expect(bad({ file: '../outside.ts' })).toBe(false);
    expect(bad({ file: 'a/'.repeat(150) + 'b.ts' })).toBe(false);
    expect(bad({ file: undefined })).toBe(true);
    expect(LeadToolInputs.ask_lead.safeParse({ question: 'x'.repeat(2000) }).success).toBe(true);
    expect(LeadToolInputs.ask_lead.safeParse({ question: 'x'.repeat(2001) }).success).toBe(false);
    expect(LeadToolInputs.get_review_findings.safeParse({ agentId: 'a' }).success).toBe(true);
    expect(LeadToolInputs.get_review_findings.safeParse({ agentId: '' }).success).toBe(false);
    expect(LeadToolInputs.report_work.safeParse({ note: 'Added the switch.' }).success).toBe(true);
    expect(LeadToolInputs.report_work.safeParse({ note: '   ' }).success).toBe(false);
    expect(LeadToolInputs.report_work.safeParse({ note: 'x'.repeat(601) }).success).toBe(false);
    expect(
      LeadToolInputs.start_agent.safeParse({ role: 'API builder', task: 'Build it' }).success,
    ).toBe(true);
    expect(LeadToolInputs.start_agent.safeParse({ role: '', task: 'x' }).success).toBe(false);
    expect(
      LeadToolInputs.message_agent.safeParse({ agentId: 'a', text: 'x'.repeat(4001) }).success,
    ).toBe(false);
  });

  it('start_agent and plan steps may name a helper node (ADR-0023 §7)', () => {
    const start = LeadToolInputs.start_agent;
    expect(start.safeParse({ role: 'UI', task: 'x', helper: 'frontend' }).success).toBe(true);
    expect(start.safeParse({ role: 'UI', task: 'x', helper: 'Frontend' }).success).toBe(false);
    expect(start.safeParse({ role: 'UI', task: 'x', helper: '' }).success).toBe(false);
    const step = { title: 'Toggle', role: 'UI', detail: '' };
    const plan = LeadToolInputs.submit_plan;
    expect(plan.safeParse({ summary: 's', steps: [step] }).success).toBe(true);
    expect(plan.safeParse({ summary: 's', steps: [{ ...step, helper: 'frontend' }] }).success).toBe(
      true,
    );
    expect(plan.safeParse({ summary: 's', steps: [{ ...step, helper: '1x' }] }).success).toBe(
      false,
    );
  });

  it('a change reviewer can be the decider of a round (ADR-0023 §4, route direct)', () => {
    expect(ChangeDeciderSchema.options).toEqual(['lead', 'owner', 'reviewer']);
  });

  it('post_review takes plain text up to the ticket comment limit (decision B)', () => {
    expect(LeadToolInputs.post_review.safeParse({ text: 'Looks fine.' }).success).toBe(true);
    expect(LeadToolInputs.post_review.safeParse({ text: '   ' }).success).toBe(false);
    expect(LeadToolInputs.post_review.safeParse({ text: 'x'.repeat(8001) }).success).toBe(false);
  });
});

describe('orchestration DTOs', () => {
  it('parse a run with a lead and a worker, approvals and chat', () => {
    const agent = (id: string, kind: 'lead' | 'worker') => ({
      id,
      runId: 'r1',
      parentAgentRunId: kind === 'lead' ? null : 'a-lead',
      kind,
      role: kind === 'lead' ? 'Lead' : 'Tester',
      task: kind === 'lead' ? null : 'Write tests',
      status: 'RUNNING',
      sessionId: null,
      budget: { used: 0, limit: DEFAULT_AGENT_BUDGET_TOKENS },
      latestActivity: null,
      review: null,
      branch: kind === 'lead' ? null : 'acp/r1/a-1',
      createdAt: T,
      endedAt: null,
    });
    const run = RunDetailDtoSchema.parse({
      id: 'r1',
      projectId: 'p1',
      ticketId: null,
      title: 'Add rate limiting',
      status: 'RUNNING',
      agentCount: 2,
      pendingApprovals: 1,
      createdAt: T,
      updatedAt: T,
      endedAt: null,
      budget: { maxTokensPerAgent: DEFAULT_AGENT_BUDGET_TOKENS, softCostUsdPerRun: null },
      agents: [agent('a-lead', 'lead'), agent('a-1', 'worker')],
      approvals: [
        {
          id: 'ap1',
          runId: 'r1',
          agentRunId: 'a-1',
          kind: 'tool-use',
          toolName: 'Edit',
          summary: 'Edit src/app.ts',
          status: 'pending',
          requestedAt: T,
          decidedAt: null,
        },
      ],
      messages: [
        { id: 'm1', runId: 'r1', role: 'owner', text: 'Spin up two agents', createdAt: T },
      ],
    });
    expect(run.agents).toHaveLength(2);
    expect(AgentRunSchema.safeParse({ ...run.agents[0], budgetTokensUsed: 0 }).success).toBe(true);
  });

  it('reject empty chat, unknown decisions, and accept the new stream notice kinds', () => {
    expect(ChatRequestSchema.safeParse({ text: '   ' }).success).toBe(false);
    expect(ApprovalDecisionRequestSchema.safeParse({ decision: 'maybe' }).success).toBe(false);
    expect(
      StreamNoticeDtoSchema.parse({
        kind: 'approval-requested',
        lastEventId: 0,
        sessionIds: [],
        projectIds: [],
        runIds: ['r1'],
      }).runIds,
    ).toEqual(['r1']);
  });
});
