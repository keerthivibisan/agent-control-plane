-- 0025_lead_turn_session: which provider session a standing lead's turn ran in (ADR-0044 §8 step 6).
--
-- The owner's view of the lead lists its turns with their token usage. Usage is stored per
-- session, and every turn of one run shares the run's lead agent, so a turn is tied to its own
-- session here.
--
-- Conventions (as in 0001-0024):
--   * Additive only: two nullable columns on `project_lead_turns`. NULL means no session started
--     for the turn (it was refused, interrupted before it started, or stored before 0025). The
--     view then shows the turn's usage as unavailable, never as 0 (ADR-0006).
--   * Ids only, no conversation content (ADR-0009): the provider's id and the session's own id.
--   * Never edit this file after it ships: add a new migration instead.

ALTER TABLE project_lead_turns ADD COLUMN provider TEXT CHECK (
  provider IS NULL OR length(provider) BETWEEN 1 AND 40
);
ALTER TABLE project_lead_turns ADD COLUMN provider_session_id TEXT CHECK (
  provider_session_id IS NULL OR length(provider_session_id) BETWEEN 1 AND 200
);
