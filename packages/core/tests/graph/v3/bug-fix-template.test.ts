// The bug-fix template (ADR-0046 §13) and the wizard's required change reviewer. Synthetic data only.
import { describe, expect, it } from 'vitest';
import {
  WORKFLOW_TEMPLATES,
  WORKFLOW_TEMPLATE_IDS,
  WorkflowGraphV3Schema,
  compileWorkflowV3,
  deriveRoles,
  downgradeWorkflowV3,
  markChangeReviewersRequired,
  requiredAgentIds,
  validateWorkflowGraphV3,
  workflowTemplateV3,
} from '../../../src/index.js';
import { CTX } from './helpers.js';

describe('the bug-fix template', () => {
  const graph = workflowTemplateV3('bug-fix');

  it('is a template with a plain name and description', () => {
    expect(WORKFLOW_TEMPLATE_IDS).toContain('bug-fix');
    const info = WORKFLOW_TEMPLATES.find((t) => t.id === 'bug-fix');
    expect(info?.name).toBe('Bug fix');
    expect(info?.description.length).toBeGreaterThan(20);
  });

  it('parses and validates with no issue in a project that is not Full auto', () => {
    expect(WorkflowGraphV3Schema.parse(graph)).toEqual(graph);
    expect(graph.template).toBe('bug-fix');
    for (const projectMode of ['manual', 'auto-edits'] as const) {
      expect(
        validateWorkflowGraphV3(graph, { projectMode, maxConcurrentHelpers: 3 }),
        projectMode,
      ).toEqual([]);
    }
  });

  it('is planner, helpers, change reviewer, tester, with the tests failing back to the helpers', () => {
    const roles = [...deriveRoles(graph).entries()].map(([id, r]) => [
      id,
      r.ok ? r.role.role : r.code,
    ]);
    expect(roles).toEqual([
      ['plan', 'planner'],
      ['orchestrate', 'lead'],
      ['helpers', 'worker'],
      ['review', 'reviewer'],
      ['unit-tests', 'tester'],
    ]);
    const when = graph.edges.filter((e) => e.type === 'when');
    expect(when).toHaveLength(1);
    expect(when[0]).toMatchObject({
      from: 'unit-tests',
      to: 'helpers',
      on: ['tests-failed'],
      maxRounds: 2,
    });
    // The planner is part of the template, whatever the option says.
    expect(workflowTemplateV3('bug-fix', { planner: false })).toEqual(
      workflowTemplateV3('bug-fix', { planner: true }),
    );
  });

  it('compiles, and has no version 2 form', () => {
    expect(() => compileWorkflowV3(graph, CTX)).not.toThrow();
    const down = downgradeWorkflowV3(graph);
    if (down.ok) expect(down.graph.template).toBe('custom');
  });
});

describe('markChangeReviewersRequired', () => {
  it('marks the change reviewer, leaves the others and an explicit choice, and does not mutate', () => {
    const graph = workflowTemplateV3('bug-fix');
    const before = JSON.stringify(graph);
    const marked = markChangeReviewersRequired(graph);
    expect(JSON.stringify(graph)).toBe(before);
    const by = (id: string) => {
      const n = marked.nodes.find((x) => x.id === id);
      return n?.type === 'agent' ? n.requirement : 'not an agent';
    };
    expect(by('review')).toBe('required');
    expect(by('helpers')).toBeUndefined();
    expect(by('unit-tests')).toBeUndefined();
    expect(requiredAgentIds(marked)).toEqual(requiredAgentIds(graph));
    // The owner's explicit "optional" stands.
    const optional = {
      ...graph,
      nodes: graph.nodes.map((n) =>
        n.id === 'review' && n.type === 'agent' ? { ...n, requirement: 'optional' as const } : n,
      ),
    };
    expect(markChangeReviewersRequired(optional)).toEqual(optional);
    expect(WorkflowGraphV3Schema.parse(marked)).toEqual(marked);
  });

  it('does nothing to a graph with no change reviewer', () => {
    const lead = workflowTemplateV3('lead-only');
    expect(markChangeReviewersRequired(lead)).toEqual(lead);
  });
});
