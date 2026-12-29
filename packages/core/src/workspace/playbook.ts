import { z } from 'zod';
import { IsoTimestampSchema } from '../domain/time.js';
import { deriveRoles } from './graph/v3/roles.js';
import { WorkflowGraphV3Schema, type WorkflowGraphV3 } from './workflow-graph.js';
import { TicketTypeSchema, type TicketType } from './workspace.js';

/**
 * Playbooks (ADR-0046): a project keeps several named workflows. A playbook is a version 3 graph
 * with a name, the ticket types it serves and a default flag. Exactly one playbook per project is
 * the default; a ticket type maps to at most one playbook; a type with no mapping uses the
 * default. A run follows one playbook, picked at Start, and keeps its own snapshot of the graph
 * and the playbook's name, so a later rename, edit or removal changes nothing in it.
 */

/** At most this many playbooks per project (ADR-0046 §2). */
export const MAX_PLAYBOOKS = 12;
export const MAX_PLAYBOOK_NAME = 40;
export const MAX_PLAYBOOK_DESCRIPTION = 300;
/** The name the first playbook gets when it is made from a project's own stored workflow. */
export const DEFAULT_PLAYBOOK_NAME = 'Default workflow';

export const PlaybookIdSchema = z.string().min(1).max(64);

/** A playbook's name: trimmed, 1 to 40 characters, unique in its project ignoring case. */
export const PlaybookNameSchema = z.string().trim().min(1).max(MAX_PLAYBOOK_NAME);
export const PlaybookDescriptionSchema = z.string().trim().max(MAX_PLAYBOOK_DESCRIPTION);

/** The key two playbook names are compared by: names that differ only in case are the same. */
export function playbookNameKey(name: string): string {
  return name.trim().toLowerCase();
}

/**
 * Why a run follows its playbook (ADR-0046 §4): `owner` picked it at Start, `mapping` is the one
 * its ticket's type maps to, `default` is the project's default. `lead` (the standing lead picked
 * it) is written from step D on; step C only reads it.
 */
export const PlaybookSourceSchema = z.enum(['owner', 'mapping', 'default', 'lead']);
export type PlaybookSource = z.infer<typeof PlaybookSourceSchema>;

/** The ticket types of a list, in the schema's order and each once. */
export const PlaybookTicketTypesSchema = z
  .array(TicketTypeSchema)
  .max(TicketTypeSchema.options.length)
  .refine((types) => new Set(types).size === types.length, 'each ticket type once');

export const PlaybookSchema = z.object({
  id: PlaybookIdSchema,
  projectId: z.string().min(1),
  name: PlaybookNameSchema,
  description: PlaybookDescriptionSchema,
  graph: WorkflowGraphV3Schema,
  /** The ticket types that map to this playbook; empty: none does (it serves the default or the owner's pick). */
  ticketTypes: PlaybookTicketTypesSchema,
  isDefault: z.boolean(),
  /** Whether the standing lead may pick this playbook for a run (step D); off unless the owner turns it on. */
  selectableByLead: z.boolean(),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
});
export type Playbook = z.infer<typeof PlaybookSchema>;

/**
 * What a run records of its playbook (ADR-0046 §4). `id` and `name` are null for a run that used
 * the workflow computed for a project with no saved playbook, and for runs before playbooks; the
 * `source` of the first is `default`.
 */
export const RunPlaybookSchema = z.object({
  id: PlaybookIdSchema.nullable(),
  name: PlaybookNameSchema.nullable(),
  source: PlaybookSourceSchema,
});
export type RunPlaybook = z.infer<typeof RunPlaybookSchema>;

/** Order the ticket types the schema's way, for a stable list in a response. */
export function sortTicketTypes(types: readonly TicketType[]): TicketType[] {
  return TicketTypeSchema.options.filter((t) => types.includes(t));
}

/**
 * The ids of the blocks a graph marks required (ADR-0046 §3): an agent with `requirement:
 * 'required'`, or with none and a role that is required by default (a change reviewer). Pure; the
 * Workflow page counts them and step D makes the engine enforce them.
 */
export function requiredAgentIds(graph: Pick<WorkflowGraphV3, 'nodes' | 'edges'>): string[] {
  const roles = deriveRoles(graph);
  const out: string[] = [];
  for (const node of graph.nodes) {
    if (node.type !== 'agent') continue;
    if (node.requirement !== undefined) {
      if (node.requirement === 'required') out.push(node.id);
      continue;
    }
    const r = roles.get(node.id);
    if (r?.ok === true && r.role.role === 'reviewer' && r.role.scope === 'change') {
      out.push(node.id);
    }
  }
  return out;
}

/**
 * The graph with every change reviewer marked `required` explicitly (ADR-0046 §13: a playbook the
 * setup wizard makes keeps its change reviewer required whatever the default later becomes).
 * A block the owner already set either way is left as it is. Pure; the input is not changed.
 */
export function markChangeReviewersRequired(graph: WorkflowGraphV3): WorkflowGraphV3 {
  const roles = deriveRoles(graph);
  return {
    ...graph,
    nodes: graph.nodes.map((node) => {
      if (node.type !== 'agent' || node.requirement !== undefined) return node;
      const r = roles.get(node.id);
      return r?.ok === true && r.role.role === 'reviewer' && r.role.scope === 'change'
        ? { ...node, requirement: 'required' as const }
        : node;
    }),
  };
}
