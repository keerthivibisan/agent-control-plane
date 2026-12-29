import { z } from 'zod';

/**
 * The leaf of a ticket's type (ADR-0046 §6.4): the type, who set it and the reason's limit, with
 * no imports but zod, so the lead's tool schemas can use them without a cycle with `workspace.ts`
 * (which re-exports them).
 */

export const TicketTypeSchema = z.enum(['feature', 'bug', 'chore', 'harness']);
export type TicketType = z.infer<typeof TicketTypeSchema>;

/**
 * ADR-0046 §6.4, step F: who set a ticket's type. `owner`: the owner chose or changed it (every
 * ticket that existed before 0.6.0). `default`: the owner left it open ("Let the lead decide"),
 * so the app stored `feature` and the project's lead may propose another type in its hold.
 * `lead`: the standing lead proposed the stored type; the owner keeps or changes it.
 */
export const TicketTypeSourceSchema = z.enum(['owner', 'default', 'lead']);
export type TicketTypeSource = z.infer<typeof TicketTypeSourceSchema>;
/** The longest reason the lead gives for a type (the same limit as every decision's). */
export const TICKET_TYPE_REASON_MAX = 300;
