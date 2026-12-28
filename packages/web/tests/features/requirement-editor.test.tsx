import {
  WorkflowGraphV3Schema,
  isRequiredBlock,
  validateWorkflowGraphV3,
  workflowTemplateV3,
  type WorkflowNodeV3,
} from '@acp/core';
import { WorkflowGraphDtoSchema, type WorkflowGraphDto } from '@acp/core/api';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { beforeAll, describe, expect, it } from 'vitest';
import { WF_CSRF, WF_PROJECT_ID, agentFilesFixture, graphDto } from '../../e2e/workflow-fixtures';
import { patchNode } from '../../src/features/workflow/editor/state';
import { WorkflowPage } from '../../src/features/workflow/WorkflowPage';
import { fakeServer, jsonResponse, renderWithApi } from '../helpers';

/*
 * ADR-0046 §4.1, the web side: the block panel's "may not leave this block out" switch. The
 * change reviewer is required by default; every other block is optional; the field is stored only
 * when it differs from the role's default. Core is never mocked.
 */

beforeAll(() => {
  if (typeof globalThis.DOMMatrixReadOnly === 'undefined') {
    class Matrix {
      m22: number;
      constructor(transform?: string) {
        const scale = /scale\(([\d.]+)\)/.exec(transform ?? '')?.[1];
        this.m22 = scale === undefined ? 1 : Number(scale);
      }
    }
    Object.assign(globalThis, { DOMMatrixReadOnly: Matrix });
  }
  for (const prop of ['offsetWidth', 'offsetHeight'] as const) {
    Object.defineProperty(HTMLElement.prototype, prop, { configurable: true, get: () => 800 });
  }
  Object.assign(SVGElement.prototype, {
    getBBox: () => ({ x: 0, y: 0, width: 0, height: 0 }),
  });
});

const BASE = `/api/projects/${WF_PROJECT_ID}`;
const GRAPH = `${BASE}/workflow-graph`;
const REVIEWER = 'review';

function render() {
  const loop = workflowTemplateV3('reviewer-helper-loop');
  let current: WorkflowGraphDto = WorkflowGraphDtoSchema.parse(
    graphDto({ graph: loop, stored: 'v3', issues: validateWorkflowGraphV3(loop) }),
  );
  const s = fakeServer({
    '/api/control/token': { token: WF_CSRF },
    [`${BASE}/agents`]: agentFilesFixture(),
    [GRAPH]: () => jsonResponse(200, current),
    [`PUT ${GRAPH}`]: (body: unknown) => {
      const graph = WorkflowGraphV3Schema.parse((body as { graph: unknown }).graph);
      current = { ...current, graph, stored: 'v3', issues: validateWorkflowGraphV3(graph) };
      return jsonResponse(200, current);
    },
  });
  return { server: s, ...renderWithApi(<WorkflowPage projectId={WF_PROJECT_ID} />, s) };
}

const panel = () => screen.getByRole('complementary', { name: 'Block settings' });
const toggle = () => within(panel()).getByTestId<HTMLInputElement>('requirement-toggle');

async function select(id: string) {
  fireEvent.click(await screen.findByTestId(`block-${id}`));
  await waitFor(() => expect(panel().querySelector(`[data-node="${id}"]`)).not.toBeNull());
}

const savedGraph = (s: ReturnType<typeof render>['server']) => {
  const put = s.calls.filter((c) => c.method === 'PUT' && c.path === GRAPH);
  return WorkflowGraphV3Schema.parse((put.at(-1)?.body as { graph: unknown }).graph);
};

describe('the requirement field of an agent block', () => {
  it('stores "required" or "optional" only when it differs from the role’s default', () => {
    const reviewer = workflowTemplateV3('reviewer-helper-loop').nodes.find(
      (n) => n.id === REVIEWER,
    ) as WorkflowNodeV3;
    const optional = patchNode(reviewer, { requirement: 'optional' });
    expect(optional).toMatchObject({ requirement: 'optional' });
    expect('requirement' in patchNode(optional, { requirement: null })).toBe(false);
    // A patch without the field changes nothing about it.
    expect(patchNode(optional, { label: 'Renamed' })).toMatchObject({ requirement: 'optional' });
    // Only an agent block has one.
    const lead = workflowTemplateV3('reviewer-helper-loop').nodes.find((n) => n.type === 'lead');
    expect('requirement' in patchNode(lead as WorkflowNodeV3, { requirement: 'required' })).toBe(
      false,
    );
  });

  it('shows the change reviewer as required by default, and saves a switch-off', async () => {
    const { server: s } = render();
    await select(REVIEWER);
    expect(toggle().checked).toBe(true);
    fireEvent.click(toggle());
    expect(toggle().checked).toBe(false);
    fireEvent.click(screen.getByTestId('save-workflow'));
    await screen.findByTestId('saved');
    const graph = savedGraph(s);
    expect(graph.nodes.find((n) => n.id === REVIEWER)).toMatchObject({ requirement: 'optional' });
    expect(isRequiredBlock(graph, REVIEWER)).toBe(false);
  });

  it('shows a helper as optional by default, saves a switch-on, and drops the field when it matches the default again', async () => {
    const { server: s } = render();
    await select('helpers');
    expect(toggle().checked).toBe(false);
    fireEvent.click(toggle());
    fireEvent.click(screen.getByTestId('save-workflow'));
    await screen.findByTestId('saved');
    expect(savedGraph(s).nodes.find((n) => n.id === 'helpers')).toMatchObject({
      requirement: 'required',
    });
    fireEvent.click(toggle());
    fireEvent.click(screen.getByTestId('save-workflow'));
    await waitFor(() =>
      expect('requirement' in (savedGraph(s).nodes.find((n) => n.id === 'helpers') ?? {})).toBe(
        false,
      ),
    );
  });
});
