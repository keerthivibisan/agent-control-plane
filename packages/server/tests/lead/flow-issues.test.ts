import { describe, expect, it } from 'vitest';
import { workflowTemplateV3 } from '@acp/core';
import { createLeadFlowIssues } from '../../src/lead/flow-issues.js';
import { agentV3 } from '../board/graph-helpers.js';
import { collectingLogger } from './engine-setup.js';

/*
 * ADR-0044 step 6: the workflow check `serves` makes without waiting. Synthetic graphs only.
 */

const setup = { allowlist: { editInOwnWorktree: true, runHarnessChecks: true } };

function readerOf(
  stored: unknown,
  setupRow: unknown = setup,
  throws = false,
  playbook?: { graph: unknown },
) {
  const log = collectingLogger();
  const materialised: string[] = [];
  const issues = createLeadFlowIssues({
    ...(playbook !== undefined && {
      playbooks: {
        materialiseStored: (projectId: string) => {
          materialised.push(projectId);
          return { made: [], failed: [] };
        },
        getDefault: () => playbook as never,
      },
    }),
    workflow: {
      stored: () => {
        if (throws) throw new Error('broken row');
        return stored as never;
      },
    },
    setup: { get: () => setupRow as never },
    logger: log.logger,
  });
  return { issues, log, materialised };
}

const v3 = (planner: boolean) => ({
  kind: 'v3' as const,
  graph: {
    projectId: 'p1',
    graph: workflowTemplateV3('todays-setup', { planner }),
    updatedAt: '2026-01-01T00:00:00Z',
  },
});

describe('the lead’s flow-issues reader', () => {
  it('is empty for a workflow the lead supports', () => {
    expect(readerOf(v3(true)).issues('p1')).toEqual([]);
  });

  it('is empty for a workflow with no planner too (the lead plans), ADR-0046 §12', () => {
    expect(readerOf(v3(false)).issues('p1')).toEqual([]);
  });

  it('names what is wrong with one it cannot serve: a block with no single role', () => {
    const stored = v3(true);
    const broken = {
      ...stored,
      graph: {
        ...stored.graph,
        graph: {
          ...stored.graph.graph,
          nodes: [
            ...stored.graph.graph.nodes,
            { type: 'agent', id: 'idle', label: 'Idle one', model: null },
          ],
        },
      },
    };
    expect(readerOf(broken).issues('p1')).toEqual([
      '"Idle one" has no single role from its arrows.',
    ]);
  });

  it('reads the default playbook when the project has one (ADR-0046 §11), after materialising', () => {
    // The stored row has an agent with no role; the playbook (the project's workflow now) is fine.
    const idle = (graph: ReturnType<typeof workflowTemplateV3>) => ({
      ...graph,
      nodes: [...graph.nodes, agentV3('idle', 'Idle one')],
    });
    const reader = readerOf(
      { ...v3(true), graph: { ...v3(true).graph, graph: idle(v3(true).graph.graph) } },
      setup,
      false,
      {
        graph: workflowTemplateV3('todays-setup', { planner: true }),
      },
    );
    expect(reader.issues('p1')).toEqual([]);
    expect(reader.materialised).toEqual(['p1']);
    // And the other way round: the playbook is what is judged, not the stored row. A workflow
    // without a planner is served since ADR-0046 §12; an agent with no role is not.
    const other = readerOf(v3(true), setup, false, {
      graph: idle(workflowTemplateV3('todays-setup', { planner: false })),
    });
    expect(other.issues('p1')).toEqual(['"Idle one" has no single role from its arrows.']);
  });

  it('falls back to the stored or computed workflow when there is no default playbook', () => {
    const none = {
      materialiseStored: () => ({ made: [], failed: [] }),
      getDefault: () => undefined,
    };
    const stored = v3(false);
    const log = collectingLogger();
    const issues = createLeadFlowIssues({
      workflow: {
        stored: () => ({
          ...stored,
          graph: {
            ...stored.graph,
            graph: {
              ...stored.graph.graph,
              nodes: [...stored.graph.graph.nodes, agentV3('idle', 'Idle one')],
            },
          },
        }),
      },
      playbooks: none,
      setup: { get: () => setup },
      logger: log.logger,
    });
    expect(issues('p1')).toEqual(['"Idle one" has no single role from its arrows.']);
  });

  it('reads a project with no setup row yet with the default mode, not as unknown', () => {
    expect(readerOf(v3(true), undefined).issues('p1')).toEqual([]);
  });

  it('is unknown (undefined) for a missing project, and on an error, which it logs by id only', () => {
    expect(readerOf(undefined).issues('p1')).toBeUndefined();
    const broken = readerOf(v3(true), setup, true);
    expect(broken.issues('p1')).toBeUndefined();
    const line = JSON.stringify(broken.log.lines);
    expect(line).toContain('lead workflow unreadable');
    expect(line).toContain('p1');
  });
});
