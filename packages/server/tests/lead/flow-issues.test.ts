import { describe, expect, it } from 'vitest';
import { workflowTemplateV3 } from '@acp/core';
import { createLeadFlowIssues } from '../../src/lead/flow-issues.js';
import { collectingLogger } from './engine-setup.js';

/*
 * ADR-0044 step 6: the workflow check `serves` makes without waiting. Synthetic graphs only.
 */

const setup = { allowlist: { editInOwnWorktree: true, runHarnessChecks: true } };

function readerOf(stored: unknown, setupRow: unknown = setup, throws = false) {
  const log = collectingLogger();
  const issues = createLeadFlowIssues({
    workflow: {
      stored: () => {
        if (throws) throw new Error('broken row');
        return stored as never;
      },
    },
    setup: { get: () => setupRow as never },
    logger: log.logger,
  });
  return { issues, log };
}

const v3 = (planner: boolean) => ({
  kind: 'v3',
  graph: {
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
