-- 0025_lead_turn_session: which provider session a standing lead's turn ran in (ADR-0044 §8 step 6).
--
-- The owner's view of the lead lists its turns with their token usage. Usage is stored per
-- session, and every turn of one run shares the run's lead agent, so a turn is tied to its own
-- session here.
--
-- It also switches every project lead off, once. Before the Lead page (step 6) the only way to
-- switch a lead on was the API, and a lead switched on then would go live on upgrade without the
-- owner having seen the page that shows what it does and lets them stop it. The owner turns each
-- lead on again on the Lead page. A lead's notes, questions, events and turns are kept.
--
-- Conventions (as in 0001-0024):
--   * Additive schema: two nullable columns on `project_lead_turns`. NULL means no session started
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

-- Consent after upgrade: no lead goes live because of a switch made before the Lead page existed.
-- Runs only here, when the migration is applied; a lead the owner turns on later stays on.
UPDATE project_leads SET enabled = 0 WHERE enabled <> 0;
