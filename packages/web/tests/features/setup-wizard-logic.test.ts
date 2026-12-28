import {
  deriveRoles,
  requiredAgentIds,
  validateWorkflowGraphV3,
  workflowTemplateV3,
  type ApprovalMode,
} from '@acp/core';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TEMPLATE_BY_TYPE,
  WIZARD_TICKET_TYPES,
  defaultChoices,
  freeName,
  planPlaybooks,
  playbookGraph,
  playbookNameFor,
} from '../../src/features/project-setup/wizard/playbook-plan';
import { applyTeam, emptyTeam, isDefaultTeam } from '../../src/features/project-setup/wizard/team';

/*
 * The setup wizard's pure parts (ADR-0046 §13): the team applied to a template by role, and which
 * playbooks the wizard makes. Synthetic data only.
 */

const errors = (
  g: ReturnType<typeof workflowTemplateV3>,
  projectMode: ApprovalMode = 'auto-edits',
) =>
  validateWorkflowGraphV3(g, { projectMode, maxConcurrentHelpers: 3 }).filter(
    (i) => i.severity === 'error',
  );

describe('the team', () => {
  it('changes nothing when no role was chosen', () => {
    const graph = workflowTemplateV3('bug-fix');
    expect(isDefaultTeam(emptyTeam())).toBe(true);
    expect(applyTeam(graph, emptyTeam())).toBe(graph);
  });

  it('writes provider, model and effort into the blocks of the role, by their arrows', () => {
    const team = emptyTeam();
    team.helper = { provider: 'codex', model: ' gpt-6.1-sol ', effort: 'high' };
    team.reviewer = { provider: null, model: 'opus', effort: null };
    team.tester = { provider: null, model: '', effort: 'low' };
    const before = JSON.stringify(workflowTemplateV3('bug-fix'));
    const graph = applyTeam(workflowTemplateV3('bug-fix'), team);
    const node = (id: string) => graph.nodes.find((n) => n.id === id);
    expect(node('helpers')).toMatchObject({
      provider: 'codex',
      model: 'gpt-6.1-sol',
      effort: 'high',
    });
    expect(node('review')).toMatchObject({ model: 'opus' });
    expect(node('review')).not.toHaveProperty('provider');
    expect(node('unit-tests')).toMatchObject({ effort: 'low', model: null });
    // The planner and the lead were not chosen: as the template made them.
    expect(node('plan')).toEqual(workflowTemplateV3('bug-fix').nodes.find((n) => n.id === 'plan'));
    expect(node('orchestrate')).toEqual(
      workflowTemplateV3('bug-fix').nodes.find((n) => n.id === 'orchestrate'),
    );
    expect(JSON.stringify(workflowTemplateV3('bug-fix'))).toBe(before);
    expect(errors(graph)).toEqual([]);
  });

  it('reaches the roles of the other templates too (a researcher, a developer)', () => {
    const team = emptyTeam();
    team.researcher = { provider: 'claude-code', model: 'haiku', effort: null };
    team.helper = { provider: null, model: 'sonnet', effort: null };
    const graph = applyTeam(workflowTemplateV3('bdd'), team);
    const roles = deriveRoles(graph);
    for (const n of graph.nodes) {
      if (n.type !== 'agent') continue;
      const r = roles.get(n.id);
      if (r?.ok !== true) continue;
      if (r.role.role === 'researcher')
        expect(n).toMatchObject({ provider: 'claude-code', model: 'haiku' });
      if (r.role.role === 'worker') expect(n).toMatchObject({ model: 'sonnet' });
    }
  });
});

describe('the playbooks the wizard makes', () => {
  it('maps features to BDD, bugs to the bug flow and chores to the simple one', () => {
    expect(DEFAULT_TEMPLATE_BY_TYPE).toEqual({
      feature: 'bdd',
      bug: 'bug-fix',
      chore: 'lead-only',
    });
    const plan = planPlaybooks(defaultChoices(), new Set());
    expect(plan).toEqual([
      { type: 'feature', template: 'bdd', name: 'Feature flow' },
      { type: 'bug', template: 'bug-fix', name: 'Bug flow' },
      { type: 'chore', template: 'lead-only', name: 'Chore flow' },
    ]);
    for (const type of WIZARD_TICKET_TYPES)
      expect(playbookNameFor(type).length).toBeLessThanOrEqual(40);
  });

  it('leaves out a type kept on the default, and a type a playbook serves already', () => {
    const choices = { ...defaultChoices(), bug: 'default' as const };
    expect(planPlaybooks(choices, new Set(['chore'])).map((p) => p.type)).toEqual(['feature']);
    expect(
      planPlaybooks({ feature: 'default', bug: 'default', chore: 'default' }, new Set()),
    ).toEqual([]);
  });

  it('picks a free name when a planned one is taken, ignoring case and edge spaces', () => {
    const plan = planPlaybooks(defaultChoices(), new Set(), [' bug FLOW ', 'Bug flow 2', 'Mine']);
    expect(plan.map((p) => p.name)).toEqual(['Feature flow', 'Bug flow 3', 'Chore flow']);
    expect(freeName('Bug flow', new Set())).toBe('Bug flow');
    // Within the 40 characters a name may have.
    const long = 'x'.repeat(40);
    const free = freeName(long, new Set([long]));
    expect(free).toBe(`${'x'.repeat(38)} 2`);
    expect(free.length).toBeLessThanOrEqual(40);
  });

  it('makes valid graphs for every template, in every project mode, with the change reviewer required', () => {
    for (const template of [
      'lead-only',
      'todays-setup',
      'reviewer-helper-loop',
      'bdd',
      'bug-fix',
    ] as const) {
      for (const planner of [false, true]) {
        for (const projectMode of ['manual', 'auto-edits', 'full-auto'] as const) {
          const graph = playbookGraph(template, { planner, projectMode, team: emptyTeam() });
          expect(errors(graph, projectMode), `${template} ${planner} ${projectMode}`).toEqual([]);
          expect(graph.nodes.find((n) => n.type === 'plan-approval')).toMatchObject({
            auto: projectMode === 'full-auto',
          });
          // Every change reviewer is marked, explicitly.
          const marked = graph.nodes.filter(
            (n) => n.type === 'agent' && n.requirement === 'required',
          );
          expect(marked.map((n) => n.id).sort()).toEqual(requiredAgentIds(graph).sort());
        }
      }
    }
  });

  it('keeps the team in the graph it makes', () => {
    const team = emptyTeam();
    team.helper = { provider: 'codex', model: '', effort: null };
    const graph = playbookGraph('bug-fix', { planner: false, projectMode: 'auto-edits', team });
    expect(graph.nodes.find((n) => n.id === 'helpers')).toMatchObject({ provider: 'codex' });
    expect(graph.nodes.find((n) => n.id === 'review')).toMatchObject({ requirement: 'required' });
  });
});
