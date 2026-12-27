-- 0025_run_lead_mode: who leads a ticket run, its own lead or the project's standing lead
-- (ADR-0044 §6: a run never changes mode midway).
--
-- Conventions (as in 0001-0023):
--   * Additive only: one nullable column on `orchestration_runs`. NULL means the run began with its
--     own per-run lead: every run stored before 0025, and every run made while no standing lead
--     served the project. It is never read as `standing`.
--   * 'standing' is written once, when the run is created for a project whose standing lead is on
--     and dispatch is enabled; 'run' is accepted for completeness. A trigger refuses any later
--     change of a value that is set, so a run keeps its mode for good.
--   * No conversation content (ADR-0009): one word.
--   * Number 0024 is used on another branch (broker tools); the runner allows the gap.
--   * Never edit this file after it ships: add a new migration instead.

ALTER TABLE orchestration_runs ADD COLUMN lead_mode TEXT CHECK (
  lead_mode IS NULL OR lead_mode IN ('run', 'standing')
);

CREATE TRIGGER orchestration_runs_lead_mode_fixed
BEFORE UPDATE OF lead_mode ON orchestration_runs
WHEN OLD.lead_mode IS NOT NULL AND NEW.lead_mode IS NOT OLD.lead_mode
BEGIN
  SELECT RAISE(ABORT, 'a run keeps its lead mode');
END;
