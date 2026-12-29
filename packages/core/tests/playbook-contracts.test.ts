// Contract tests for playbooks (ADR-0046 step C). Synthetic data only.
import { describe, expect, it } from 'vitest';
import {
  AgentNodeSchema,
  MAX_PLAYBOOK_DESCRIPTION,
  MAX_PLAYBOOK_NAME,
  PlaybookSchema,
  RunPlaybookSchema,
  WorkflowGraphV3Schema,
  playbookNameKey,
  requiredAgentIds,
  sortTicketTypes,
  validateWorkflowGraphV3,
  workflowTemplateV3,
  type WorkflowGraphV3,
} from '../src/index.js';
import {
  CreatePlaybookRequestSchema,
  PlaybookListDtoSchema,
  SetPlaybookTypesRequestSchema,
  StartTicketRequestSchema,
  UpdatePlaybookRequestSchema,
} from '../src/api/index.js';

const T = '2026-12-28T09:00:00.000Z';
const LOOP = workflowTemplateV3('reviewer-helper-loop');

function withAgent(graph: WorkflowGraphV3, id: string, patch: Record<string, unknown>) {
  return {
    ...graph,
    nodes: graph.nodes.map((n) => (n.id === id ? { ...n, ...patch } : n)),
  } as WorkflowGraphV3;
}

const playbook = {
  id: 'pb-1',
  projectId: 'p-1',
  name: 'Standard',
  description: '',
  graph: LOOP,
  ticketTypes: [],
  isDefault: true,
  selectableByLead: false,
  createdAt: T,
  updatedAt: T,
};

describe('playbook contract', () => {
  it('parses a playbook and trims its name', () => {
    expect(PlaybookSchema.parse({ ...playbook, name: '  Standard ' }).name).toBe('Standard');
  });

  it('bounds the name and the description', () => {
    for (const name of ['', '   ', 'x'.repeat(MAX_PLAYBOOK_NAME + 1)]) {
      expect(PlaybookSchema.safeParse({ ...playbook, name }).success).toBe(false);
    }
    expect(
      PlaybookSchema.safeParse({ ...playbook, name: 'x'.repeat(MAX_PLAYBOOK_NAME) }).success,
    ).toBe(true);
    expect(
      PlaybookSchema.safeParse({
        ...playbook,
        description: 'x'.repeat(MAX_PLAYBOOK_DESCRIPTION + 1),
      }).success,
    ).toBe(false);
  });

  it('takes each ticket type once, and only known ones', () => {
    expect(PlaybookSchema.safeParse({ ...playbook, ticketTypes: ['bug', 'bug'] }).success).toBe(
      false,
    );
    expect(PlaybookSchema.safeParse({ ...playbook, ticketTypes: ['epic'] }).success).toBe(false);
    expect(PlaybookSchema.safeParse({ ...playbook, ticketTypes: ['bug', 'feature'] }).success).toBe(
      true,
    );
  });

  it('compares names ignoring case and edge spaces, and orders types the schema way', () => {
    expect(playbookNameKey(' Überholt ')).toBe(playbookNameKey('überholt'));
    expect(sortTicketTypes(['harness', 'feature', 'bug'])).toEqual(['feature', 'bug', 'harness']);
  });

  it('records a run playbook with a source, id and name may be null', () => {
    expect(RunPlaybookSchema.parse({ id: null, name: null, source: 'default' })).toEqual({
      id: null,
      name: null,
      source: 'default',
    });
    expect(RunPlaybookSchema.safeParse({ id: 'a', name: 'A', source: 'whim' }).success).toBe(false);
  });
});

describe('requirement on an agent block (ADR-0046 §3)', () => {
  const helper = LOOP.nodes.find((n) => n.type === 'agent');

  it('accepts required or optional, or nothing, and nothing else', () => {
    if (helper === undefined) throw new Error('template has no agent');
    for (const requirement of ['required', 'optional', undefined]) {
      expect(AgentNodeSchema.safeParse({ ...helper, requirement }).success).toBe(true);
    }
    expect(AgentNodeSchema.safeParse({ ...helper, requirement: 'maybe' }).success).toBe(false);
  });

  it('keeps the mark through the graph schema, and the graph stays valid', () => {
    const agents = LOOP.nodes.filter((n) => n.type === 'agent');
    const first = agents[0];
    if (first === undefined) throw new Error('template has no agent');
    const marked = withAgent(LOOP, first.id, { requirement: 'required' });
    const parsed = WorkflowGraphV3Schema.parse(marked);
    expect(parsed.nodes.find((n) => n.id === first.id)).toMatchObject({ requirement: 'required' });
    const issues = validateWorkflowGraphV3(marked, { skills: [], agents: [] }).filter(
      (i) => i.severity === 'error',
    );
    expect(issues).toEqual(
      validateWorkflowGraphV3(LOOP, { skills: [], agents: [] }).filter(
        (i) => i.severity === 'error',
      ),
    );
  });

  it('counts a change reviewer as required unless the mark says optional, and any marked block', () => {
    const agents = LOOP.nodes.filter((n) => n.type === 'agent');
    const base = requiredAgentIds(LOOP);
    expect(base.length).toBeGreaterThan(0);
    const reviewerId = base[0];
    if (reviewerId === undefined) throw new Error('no required block');
    expect(
      requiredAgentIds(withAgent(LOOP, reviewerId, { requirement: 'optional' })),
    ).not.toContain(reviewerId);
    const other = agents.find((n) => !base.includes(n.id));
    if (other === undefined) throw new Error('no other block');
    expect(requiredAgentIds(withAgent(LOOP, other.id, { requirement: 'required' }))).toContain(
      other.id,
    );
    // A lead-only workflow has no agent to require.
    expect(requiredAgentIds(workflowTemplateV3('lead-only'))).toEqual([]);
  });
});

describe('playbook request bodies', () => {
  it('create: a name and a graph; strict; names bounded; version 2 graphs accepted', () => {
    expect(CreatePlaybookRequestSchema.safeParse({ name: 'A', graph: LOOP }).success).toBe(true);
    expect(CreatePlaybookRequestSchema.safeParse({ graph: LOOP }).success).toBe(false);
    expect(
      CreatePlaybookRequestSchema.safeParse({ name: 'A', graph: LOOP, extra: 1 }).success,
    ).toBe(false);
    expect(
      CreatePlaybookRequestSchema.safeParse({ name: 'x'.repeat(41), graph: LOOP }).success,
    ).toBe(false);
    expect(
      CreatePlaybookRequestSchema.safeParse({ name: 'A', graph: { ...LOOP, version: 9 } }).success,
    ).toBe(false);
  });

  it('update: at least one field, and strict', () => {
    expect(UpdatePlaybookRequestSchema.safeParse({}).success).toBe(false);
    expect(UpdatePlaybookRequestSchema.safeParse({ name: 'B' }).success).toBe(true);
    expect(UpdatePlaybookRequestSchema.safeParse({ selectableByLead: true }).success).toBe(true);
    expect(UpdatePlaybookRequestSchema.safeParse({ name: 'B', isDefault: true }).success).toBe(
      false,
    );
  });

  it('types: a list of known types, each once, and strict', () => {
    expect(SetPlaybookTypesRequestSchema.safeParse({ ticketTypes: [] }).success).toBe(true);
    expect(SetPlaybookTypesRequestSchema.safeParse({ ticketTypes: ['bug', 'chore'] }).success).toBe(
      true,
    );
    expect(SetPlaybookTypesRequestSchema.safeParse({ ticketTypes: ['bug', 'bug'] }).success).toBe(
      false,
    );
    expect(SetPlaybookTypesRequestSchema.safeParse({ ticketTypes: [], x: 1 }).success).toBe(false);
  });

  it('start: playbookId is optional and bounded', () => {
    expect(StartTicketRequestSchema.safeParse({}).success).toBe(true);
    expect(StartTicketRequestSchema.parse({ playbookId: 'pb-1' }).playbookId).toBe('pb-1');
    expect(StartTicketRequestSchema.safeParse({ playbookId: '' }).success).toBe(false);
  });

  it('list: an empty list carries what the unsaved workflow is', () => {
    expect(
      PlaybookListDtoSchema.parse({ playbooks: [], max: 12, unsaved: { stored: 'v1' } }).unsaved,
    ).toEqual({ stored: 'v1' });
    expect(
      PlaybookListDtoSchema.safeParse({ playbooks: [], max: 12, unsaved: { stored: 'v3' } })
        .success,
    ).toBe(false);
  });
});
