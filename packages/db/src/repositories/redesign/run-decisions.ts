import { RunDecisionSchema, type RunDecision } from '@acp/core';
import type { RepositoryContext } from '../../internal/context.js';
import { parseInput, parseStored } from '../../internal/validate.js';
import { lazy } from '../../internal/lazy.js';
import { guardWrite } from '../orchestration/shared.js';

/**
 * The decisions of a run (ADR-0046 §9, migration 0027): the playbook chosen, blocks skipped, loops
 * repeated, what closed a hold. One row per decision, in the run's own order (`seq`). A decision
 * is recorded once and never replayed; the rows go with the run. The reason is short text for the
 * owner (at most 300 characters), never a transcript (ADR-0009).
 */
export interface RunDecisionRepository {
  /** The run's decisions in order. Empty for a run with none, and for an unknown run. */
  list(runId: string): RunDecision[];
  /**
   * Records one decision under the number the engine gave it. `conflict` when that number is
   * taken (a decision is never rewritten); `not_found` for an unknown run.
   */
  append(runId: string, decision: RunDecision): void;
  /** The highest number recorded for the run, 0 when none. */
  lastSeq(runId: string): number;
}

interface DecisionRow {
  seq: number;
  kind: string;
  decided_by: string;
  subject_id: string | null;
  subject_label: string;
  reason: string;
  created_at: string;
}

const T = 'run_decisions';

export function createRunDecisionRepository(ctx: RepositoryContext): RunDecisionRepository {
  const c = ctx.connection;
  // Prepared on first use: the table is migration 0027's, and a repository built over an older
  // database (a test of an earlier migration) must not fail to construct.
  const list = lazy(() =>
    c.prepare(
      `SELECT seq, kind, decided_by, subject_id, subject_label, reason, created_at
         FROM ${T} WHERE run_id = ? ORDER BY seq`,
    ),
  );
  const insert = lazy(() =>
    c.prepare(
      `INSERT INTO ${T}
         (run_id, seq, kind, decided_by, subject_id, subject_label, reason, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ),
  );
  const last = lazy(() =>
    c.prepare(`SELECT COALESCE(MAX(seq), 0) FROM ${T} WHERE run_id = ?`).pluck(),
  );
  return {
    list(runId) {
      return (list().all(runId) as DecisionRow[]).map((row) =>
        parseStored(
          RunDecisionSchema,
          {
            seq: row.seq,
            kind: row.kind,
            by: row.decided_by,
            subject: { id: row.subject_id, label: row.subject_label },
            reason: row.reason,
            at: row.created_at,
          },
          T,
          '*',
        ),
      );
    },
    append(runId, decision) {
      const d = parseInput(RunDecisionSchema, decision, 'run decision');
      guardWrite('run decision', () =>
        insert().run(runId, d.seq, d.kind, d.by, d.subject.id, d.subject.label, d.reason, d.at),
      );
    },
    lastSeq(runId) {
      return last().get(runId) as number;
    },
  };
}
