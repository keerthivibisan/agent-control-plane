import { z } from 'zod';
import { IsoTimestampSchema } from '../domain/time.js';
import {
  PlaybookDescriptionSchema,
  PlaybookIdSchema,
  PlaybookNameSchema,
  PlaybookTicketTypesSchema,
} from '../workspace/playbook.js';
import { RunDecisionSchema } from '../workspace/autonomy.js';
import { WorkflowGraphSchema, WorkflowGraphV3Schema } from '../workspace/workflow-graph.js';

/**
 * HTTP contracts for playbooks (ADR-0046 step C). Mutations need the `X-ACP-CSRF` header
 * (ADR-0013); request bodies are strict, so a misspelt field is a 400 and not a silent no-op.
 */

const count = z.number().int().nonnegative();

/** One playbook in the Workflow page's list. */
export const PlaybookSummaryDtoSchema = z.object({
  id: PlaybookIdSchema,
  name: PlaybookNameSchema,
  description: PlaybookDescriptionSchema,
  /** The ticket types that map to it, in the schema's order. */
  ticketTypes: PlaybookTicketTypesSchema,
  isDefault: z.boolean(),
  selectableByLead: z.boolean(),
  /** Agent blocks in its graph. */
  blockCount: count,
  /** Blocks it marks required (`requiredAgentIds`: an explicit mark, else a change reviewer). */
  requiredCount: count,
  updatedAt: IsoTimestampSchema,
});
export type PlaybookSummaryDto = z.infer<typeof PlaybookSummaryDtoSchema>;

/**
 * GET `/api/projects/:id/playbooks`. A project with no saved playbook has an empty list and
 * `unsaved`: what its workflow is until the owner first saves one (`v1`: a workflow saved before
 * graphs, `default`: none saved; either is computed again at every Start from the project's
 * approval mode, ADR-0046 §11).
 */
export const PlaybookListDtoSchema = z.object({
  playbooks: z.array(PlaybookSummaryDtoSchema),
  /** The most playbooks a project may have. */
  max: count,
  unsaved: z.object({ stored: z.enum(['v1', 'default']) }).nullable(),
});
export type PlaybookListDto = z.infer<typeof PlaybookListDtoSchema>;

/** One playbook with its graph (a version 3 graph, as the workflow routes return). */
export const PlaybookDtoSchema = PlaybookSummaryDtoSchema.extend({ graph: WorkflowGraphV3Schema });
export type PlaybookDto = z.infer<typeof PlaybookDtoSchema>;

/** A graph a client may send: version 3, or version 2 from an older client (migrated, lossless). */
const GraphInputSchema = z.discriminatedUnion('version', [
  WorkflowGraphV3Schema,
  WorkflowGraphSchema,
]);

/** POST `/api/projects/:id/playbooks`. A name taken, or a limit reached, is a 409. */
export const CreatePlaybookRequestSchema = z
  .object({
    name: PlaybookNameSchema,
    description: PlaybookDescriptionSchema.optional(),
    graph: GraphInputSchema,
    selectableByLead: z.boolean().optional(),
    ticketTypes: PlaybookTicketTypesSchema.optional(),
  })
  .strict();
export type CreatePlaybookRequest = z.infer<typeof CreatePlaybookRequestSchema>;

/** PATCH `/api/projects/:id/playbooks/:playbookId`: at least one field. */
export const UpdatePlaybookRequestSchema = z
  .object({
    name: PlaybookNameSchema.optional(),
    description: PlaybookDescriptionSchema.optional(),
    selectableByLead: z.boolean().optional(),
  })
  .strict()
  .refine(
    (b) => b.name !== undefined || b.description !== undefined || b.selectableByLead !== undefined,
    'send at least one field to change',
  );
export type UpdatePlaybookRequest = z.infer<typeof UpdatePlaybookRequestSchema>;

/** PUT `/api/projects/:id/playbooks/:playbookId/types`: the types that map to the playbook. */
export const SetPlaybookTypesRequestSchema = z
  .object({ ticketTypes: PlaybookTicketTypesSchema })
  .strict();
export type SetPlaybookTypesRequest = z.infer<typeof SetPlaybookTypesRequestSchema>;

/**
 * POST `/api/runs/:id/playbook` (ADR-0046 §7.4): the owner closes a run's open hold and starts it
 * with this playbook (the one the run has, or another). Only while the hold is open.
 */
export const StartWithPlaybookRequestSchema = z.object({ playbookId: PlaybookIdSchema }).strict();
export type StartWithPlaybookRequest = z.infer<typeof StartWithPlaybookRequestSchema>;

/** GET `/api/runs/:id/decisions` (ADR-0046 §9): the run's decisions, in order. */
export const RunDecisionsResponseSchema = z.object({ decisions: z.array(RunDecisionSchema) });
export type RunDecisionsResponse = z.infer<typeof RunDecisionsResponseSchema>;
