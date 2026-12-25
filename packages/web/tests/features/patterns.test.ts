import { WorkflowGraphSchema, validateWorkflowGraph } from '@acp/core';
import { describe, expect, it } from 'vitest';
import { patternGraph } from '../../src/features/workflow/patterns/patternGraph';
import {
  ORCHESTRATION_PATTERNS,
  type OrchestrationPattern,
} from '../../src/features/workflow/patterns/patterns';

const runnable = ORCHESTRATION_PATTERNS.filter(
  (p): p is OrchestrationPattern & { setup: NonNullable<OrchestrationPattern['setup']> } =>
    p.setup !== null,
);

describe('orchestration patterns (data)', () => {
  it('has the seven patterns, numbered 1 to 7, with every field filled', () => {
    expect(ORCHESTRATION_PATTERNS.map((p) => p.number)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    for (const p of ORCHESTRATION_PATTERNS) {
      for (const text of [p.name, p.idea, p.whenToUse, p.inAcp, p.caveat, p.kickoff]) {
        expect(text.trim().length).toBeGreaterThan(10);
      }
    }
  });

  it('applies a setup only to patterns the engine can run (1, 2, 5, 6, 7)', () => {
    expect(runnable.map((p) => p.number)).toEqual([1, 2, 5, 6, 7]);
    for (const p of ORCHESTRATION_PATTERNS.filter((x) => x.setup === null)) {
      expect(p.inAcp).toMatch(/^Not (available|enforced)/);
    }
  });
});

describe.each(['manual', 'auto-edits', 'auto', 'full-auto'] as const)(
  'pattern graphs in a %s project',
  (projectMode) => {
    it.each(runnable.map((p) => [p.number, p] as const))('pattern %i is a valid graph', (_n, p) => {
      const graph = patternGraph(p.setup, { projectMode });
      expect(WorkflowGraphSchema.safeParse(graph).success).toBe(true);
      expect(graph.template).toBe('custom');
      const errors = validateWorkflowGraph(graph).filter((i) => i.severity === 'error');
      expect(errors).toEqual([]);
    });
  },
);

describe('pattern graph contents', () => {
  const byNumber = (n: number) => {
    const p = runnable.find((x) => x.number === n);
    if (p === undefined) throw new Error(`no pattern ${n}`);
    return patternGraph(p.setup, { projectMode: 'auto-edits' });
  };

  it('pattern 5 puts three read-only final reviewers in one line before the owner merge', () => {
    const g = byNumber(5);
    const reviewers = g.nodes.filter((n) => n.type === 'reviewer' && n.scope === 'final');
    expect(reviewers.map((n) => (n.type === 'reviewer' ? n.agent : null))).toEqual([
      'reviewer-security',
      'reviewer-perf',
      'reviewer-tests',
    ]);
    expect(g.edges.some((e) => e.from === 'ticket-merge' && e.to === 'owner-merge')).toBe(false);
  });

  it('pattern 6 gives the lead explicit handoff instructions and no generic fallback', () => {
    const graph = WorkflowGraphSchema.parse(byNumber(6));
    expect(graph.nodes.find((n) => n.type === 'helper')?.description).toContain('word for word');
    expect(graph.nodes.filter((n) => n.type === 'helper' || n.type === 'helper-pool')).toEqual([
      expect.objectContaining({
        type: 'helper',
        label: 'Verbatim helper',
        canStartHelpers: false,
      }),
    ]);
  });

  it('pattern 7 has a planner, a change reviewer and a tester', () => {
    const types = byNumber(7).nodes.map((n) => n.type);
    expect(types).toEqual(expect.arrayContaining(['planner', 'reviewer', 'tester']));
  });
});

describe('specialist reviewer agent templates', () => {
  it('exist for every agent file pattern 5 names, and only read', async () => {
    const { AGENT_TEMPLATES } = await import('../../src/features/skills/agent-templates');
    const { SPECIALIST_REVIEWERS } = await import('../../src/features/workflow/patterns/patterns');
    for (const r of SPECIALIST_REVIEWERS) {
      const t = AGENT_TEMPLATES.find((x) => x.name === r.agent);
      expect(t?.tools).toEqual(['Read', 'Grep', 'Glob']);
      expect(t?.stages).toEqual(['code-review']);
    }
  });
});
