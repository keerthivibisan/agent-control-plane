import { z } from 'zod';

/**
 * The leaf of lead autonomy (ADR-0046): the mode and the limits, with no imports but zod, so the
 * tool schemas and the setup contract can use them without a cycle. `autonomy.ts` re-exports them.
 */

/** ADR-0046 §6: the longest `reason` a decision keeps. */
export const DECISION_REASON_MAX = 300;

/** True when `text` holds a control character other than a line break or a tab. */
function hasControlChars(text: string): boolean {
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code === 9 || code === 10 || code === 13) continue;
    if (code < 32 || code === 127) return true;
  }
  return false;
}
/** Text the lead writes for the owner: 1 to 300 characters, no control characters (§6). */
export const DecisionReasonSchema = z
  .string()
  .trim()
  .min(1)
  .max(DECISION_REASON_MAX)
  .refine((v) => !hasControlChars(v), 'no control characters');

/** `strict` follows the playbook exactly; `guided` lets the lead choose, skip and repeat; `open` also builds the team. */
export const LeadAutonomySchema = z.enum(['strict', 'guided', 'open']);
export type LeadAutonomy = z.infer<typeof LeadAutonomySchema>;
/** What every project that exists when 0.6.0 is installed has, and what a missing value means. */
export const DEFAULT_LEAD_AUTONOMY: LeadAutonomy = 'strict';

/** ADR-0046 §7.4: how long a hold waits for the lead before the run starts with its own playbook. */
export const PLAYBOOK_HOLD_MS = 10 * 60 * 1000;
/** The reason the app records for each block Open mode added (the lead's own is on the playbook decision). */
export const ADDED_BLOCK_REASON = 'Added block.';
/** ADR-0046 §8: the most blocks Open mode adds to a run. */
export const MAX_OPEN_ADDED_BLOCKS = 4;
