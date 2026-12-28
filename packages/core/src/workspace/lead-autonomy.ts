import { z } from 'zod';

/**
 * The leaf of lead autonomy (ADR-0046): the mode and the limits, with no imports but zod, so the
 * tool schemas and the setup contract can use them without a cycle. `autonomy.ts` re-exports them.
 */

/** ADR-0046 §6: the longest `reason` a decision keeps. */
export const DECISION_REASON_MAX = 300;

const NO_CONTROL_CHARS = /^[^\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]*$/;
/** Text the lead writes for the owner: 1 to 300 characters, no control characters (§6). */
export const DecisionReasonSchema = z
  .string()
  .trim()
  .min(1)
  .max(DECISION_REASON_MAX)
  .refine((v) => NO_CONTROL_CHARS.test(v.replace(/[\n\r\t]/g, ' ')), 'no control characters');

/** `strict` follows the playbook exactly; `guided` lets the lead choose, skip and repeat; `open` also builds the team. */
export const LeadAutonomySchema = z.enum(['strict', 'guided', 'open']);
export type LeadAutonomy = z.infer<typeof LeadAutonomySchema>;
/** What every project that exists when 0.6.0 is installed has, and what a missing value means. */
export const DEFAULT_LEAD_AUTONOMY: LeadAutonomy = 'strict';

/** ADR-0046 §7.4: how long a hold waits for the lead before the run starts with its own playbook. */
export const PLAYBOOK_HOLD_MS = 10 * 60 * 1000;
/** ADR-0046 §8: the most blocks Open mode adds to a run. */
export const MAX_OPEN_ADDED_BLOCKS = 4;
