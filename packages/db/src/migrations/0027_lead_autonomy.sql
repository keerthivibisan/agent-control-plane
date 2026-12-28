-- 0027_lead_autonomy: how much a project's lead may decide, the mode a run started under, and the
-- decisions a run records (ADR-0046 step D).
--
-- Conventions (as in 0001-0026):
--   * Additive only. Nothing is rewritten: every project that exists keeps `strict` (the DEFAULT),
--     which makes a run behave exactly as it did before this migration.
--   * `project_setup.lead_autonomy`: strict | guided | open. Only the owner's routes write it.
--   * `orchestration_runs.lead_autonomy`: the mode the run started under, written once at Start.
--     NULL: a run made before 0027 (it ran as strict).
--   * `run_decisions`: one row per decision of a run (the playbook chosen, a block skipped, a loop
--     repeated, a ticket classified, a hold closed), in `seq` order, for the owner to read. The
--     reason is the lead's own short text (at most 300 characters), shown as data. Deleted with
--     the run. No conversation content (ADR-0009): the reason is a note for the owner, never a
--     transcript.
--   * The table is STRICT, as every table since 0001.
--   * Never edit this file after it ships: add a new migration instead.

ALTER TABLE project_setup ADD COLUMN lead_autonomy TEXT NOT NULL DEFAULT 'strict'
  CHECK (lead_autonomy IN ('strict', 'guided', 'open'));

ALTER TABLE orchestration_runs ADD COLUMN lead_autonomy TEXT
  CHECK (lead_autonomy IS NULL OR lead_autonomy IN ('strict', 'guided', 'open'));

CREATE TABLE run_decisions (
  run_id TEXT NOT NULL REFERENCES orchestration_runs (id) ON DELETE CASCADE,
  seq INTEGER NOT NULL CHECK (seq >= 1),
  kind TEXT NOT NULL CHECK (kind IN ('playbook', 'skip', 'repeat', 'classify', 'hold-closed')),
  decided_by TEXT NOT NULL CHECK (decided_by IN ('lead', 'owner', 'app')),
  subject_id TEXT CHECK (subject_id IS NULL OR length(subject_id) BETWEEN 1 AND 200),
  subject_label TEXT NOT NULL CHECK (length(subject_label) BETWEEN 1 AND 200),
  reason TEXT NOT NULL CHECK (length(reason) <= 300),
  created_at TEXT NOT NULL,
  PRIMARY KEY (run_id, seq)
) STRICT;
