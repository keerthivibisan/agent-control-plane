import {
  markChangeReviewersRequired,
  type ApprovalMode,
  type TicketType,
  type WorkflowGraphV3,
  type WorkflowTemplateId,
} from '@acp/core';
import { templateGraph } from '../../workflow/editor/templates';
import { applyTeam, type Team } from './team';

/**
 * Which playbook the wizard makes for each ticket type (ADR-0046 §13): features follow the
 * behaviour-driven template, bugs the bug flow, chores the simplest one. The owner changes any of
 * them, or keeps the project's one workflow for a type.
 */

/** The ticket types the wizard offers a playbook for; `harness` tickets keep the default. */
export const WIZARD_TICKET_TYPES = [
  'feature',
  'bug',
  'chore',
] as const satisfies readonly TicketType[];
export type WizardTicketType = (typeof WIZARD_TICKET_TYPES)[number];

/** A template, or `default`: no playbook for this type, the project's default workflow runs. */
export type TemplateChoice = WorkflowTemplateId | 'default';

export const DEFAULT_TEMPLATE_BY_TYPE: Readonly<Record<WizardTicketType, WorkflowTemplateId>> =
  Object.freeze({ feature: 'bdd', bug: 'bug-fix', chore: 'lead-only' });

export type PlaybookChoices = Record<WizardTicketType, TemplateChoice>;

export function defaultChoices(): PlaybookChoices {
  return { ...DEFAULT_TEMPLATE_BY_TYPE };
}

/** The playbook's name for a type: unique per type, within the 40 characters a name may have. */
export function playbookNameFor(type: WizardTicketType): string {
  return { feature: 'Feature flow', bug: 'Bug flow', chore: 'Chore flow' }[type];
}

export interface PlaybookPlanItem {
  type: WizardTicketType;
  template: WorkflowTemplateId;
  name: string;
}

/** The names a playbook may not take: the server compares them without case or edge spaces. */
function nameKey(name: string): string {
  return name.trim().toLowerCase();
}

/**
 * `base`, or the first of "base 2", "base 3", … that is free. A name a person already gave one of
 * their own playbooks must not make the step fail on every press (the server answers 409
 * `playbook_name_taken`). Kept within the 40 characters a name may have.
 */
export function freeName(base: string, taken: ReadonlySet<string>): string {
  let name = base;
  for (let n = 2; taken.has(nameKey(name)); n++) {
    const suffix = ` ${n}`;
    name = `${base.slice(0, 40 - suffix.length)}${suffix}`;
  }
  return name;
}

/**
 * What the wizard will make: one item per type that has a template and is not served by a playbook
 * already (a reopened wizard never replaces what the project has). `takenNames` are the project's
 * playbook names; a planned name that is taken gets a free one beside it.
 */
export function planPlaybooks(
  choices: PlaybookChoices,
  alreadyMapped: ReadonlySet<TicketType>,
  takenNames: Iterable<string> = [],
): PlaybookPlanItem[] {
  const taken = new Set([...takenNames].map(nameKey));
  const items: PlaybookPlanItem[] = [];
  for (const type of WIZARD_TICKET_TYPES) {
    const template = choices[type];
    if (template === 'default' || alreadyMapped.has(type)) continue;
    const name = freeName(playbookNameFor(type), taken);
    taken.add(nameKey(name));
    items.push({ type, template, name });
  }
  return items;
}

/**
 * The graph for one playbook: the template with the plan gate following the project's mode, the
 * team's providers, models and efforts, and the change reviewer marked required (ADR-0046 §13).
 */
export function playbookGraph(
  template: WorkflowTemplateId,
  opts: { planner: boolean; projectMode: ApprovalMode; team: Team },
): WorkflowGraphV3 {
  const graph = templateGraph(template, { planner: opts.planner, projectMode: opts.projectMode });
  return markChangeReviewersRequired(applyTeam(graph, opts.team));
}
