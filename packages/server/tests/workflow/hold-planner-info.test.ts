// Synthetic data only (ADR-0046 §4.1, §7.3): what the lead's brief says of a playbook's blocks.
import { describe, expect, it } from 'vitest';
import { workflowTemplateV3, type Playbook } from '@acp/core';
import { infoOf } from '../../src/workflow/hold-planner.js';

const playbook = (graph = workflowTemplateV3('todays-setup')): Playbook => ({
  id: 'pb-1',
  projectId: 'p-1',
  name: 'Careful',
  description: 'Reviews every change.',
  graph,
  ticketTypes: [],
  isDefault: false,
  selectableByLead: true,
  createdAt: '2026-12-28T10:00:00.000Z',
  updatedAt: '2026-12-28T10:00:00.000Z',
});

describe('infoOf (ADR-0046 §4.1)', () => {
  it("lists the change reviewer as required by the role's default, a helper as optional", () => {
    const blocks = infoOf(playbook()).blocks;
    expect(blocks.find((b) => b.role === 'change reviewer')?.required).toBe(true);
    expect(blocks.find((b) => b.role === 'worker')?.required).toBe(false);
  });

  it("follows the owner's own flag over the default, both ways", () => {
    const g = workflowTemplateV3('todays-setup');
    const flip = (graph: typeof g, role: 'change reviewer' | 'worker', requirement: string) => ({
      ...graph,
      nodes: graph.nodes.map((n) => {
        if (n.type !== 'agent') return n;
        const info = infoOf(playbook(graph)).blocks.find((b) => b.id === n.id);
        return info?.role === role ? { ...n, requirement: requirement as 'required' } : n;
      }),
    });
    expect(
      infoOf(playbook(flip(g, 'change reviewer', 'optional'))).blocks.find(
        (b) => b.role === 'change reviewer',
      )?.required,
    ).toBe(false);
    expect(
      infoOf(playbook(flip(g, 'worker', 'required'))).blocks.find((b) => b.role === 'worker')
        ?.required,
    ).toBe(true);
  });
});
