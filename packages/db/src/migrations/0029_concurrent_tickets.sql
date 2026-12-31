-- 0029_concurrent_tickets: the start queue admitted by capacity, and the owner's cap (ADR-0048 §1
-- to §3, proposed).
--
-- Conventions (as in 0001-0028):
--   * Additive, apart from one index: `project_lead_start_requests_one_admitted` (one admitted
--     request per lead, ADR-0044 §4) goes, because a lead now runs several tickets at once. The
--     plain index `project_lead_start_requests_lead (lead_id, state, created_at)` of 0023 already
--     serves the lookups. How many may be admitted is not a table rule: the server checks the
--     machine's capacity in the same transaction as it makes the run.
--   * `project_lead_start_requests.origin`: board | chat | intake | lead, who made the request
--     (ADR-0048 §1, §3, §6). Rows made before 0029 came from the board's Start (the DEFAULT).
--   * `project_lead_start_requests.admitted_by`: lead | fallback | owner, set when the request is
--     admitted, NULL before. Enum-like, so checked here as the newer columns are (0027, 0028).
--   * `project_lead_start_requests.queued_from_column`: the ticket's column (a stored ticket
--     status) when it was queued, so the engine can refuse an admission after the ticket moved
--     (ADR-0048 §3). Rows made before 0029 were queued from Ready (the DEFAULT).
--   * `project_setup.concurrent_tickets`: the owner's cap, `auto` (the DEFAULT, every project that
--     exists) or a whole number from 1 to 8, stored as text. Only the owner's routes write it; no
--     lead tool changes it (ADR-0047 §6).
--   * `project_lead_resume_requests`: an owner action (approve a plan, rework a change, continue)
--     on a run that waits for the owner, kept because no slot was free when the owner acted (lead
--     decision on the P5 review, finding 1). It waits ahead of every start request and the server
--     carries it out when a slot frees. `action` is the action as core validates it
--     (`ProjectLeadResumeActionSchema`): ids, a decision and the owner's own comment, which the
--     ticket keeps anyway (ADR-0016); never agent output. One queued action per run.
--   * Never edit this file after it ships: add a new migration instead.

DROP INDEX project_lead_start_requests_one_admitted;

ALTER TABLE project_lead_start_requests ADD COLUMN origin TEXT NOT NULL DEFAULT 'board'
  CHECK (origin IN ('board', 'chat', 'intake', 'lead'));

ALTER TABLE project_lead_start_requests ADD COLUMN admitted_by TEXT
  CHECK (admitted_by IS NULL OR admitted_by IN ('lead', 'fallback', 'owner'));

ALTER TABLE project_lead_start_requests ADD COLUMN queued_from_column TEXT NOT NULL DEFAULT 'READY'
  CHECK (queued_from_column IN ('BACKLOG', 'READY', 'ACTIVE', 'DONE', 'CANCELLED'));

ALTER TABLE project_setup ADD COLUMN concurrent_tickets TEXT NOT NULL DEFAULT 'auto'
  CHECK (concurrent_tickets IN ('auto', '1', '2', '3', '4', '5', '6', '7', '8'));

CREATE TABLE project_lead_resume_requests (
  id TEXT PRIMARY KEY,
  lead_id TEXT NOT NULL REFERENCES project_leads (id) ON DELETE CASCADE,
  run_id TEXT NOT NULL REFERENCES orchestration_runs (id) ON DELETE CASCADE,
  ticket_id TEXT NOT NULL REFERENCES tickets (id) ON DELETE CASCADE,
  action TEXT NOT NULL CHECK (
    json_valid(action) AND json_type(action) = 'object' AND length(action) <= 10000
  ),
  state TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'resumed', 'cancelled')),
  reason TEXT CHECK (reason IS NULL OR length(reason) <= 300),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE INDEX project_lead_resume_requests_lead ON project_lead_resume_requests (lead_id, state, created_at);
CREATE UNIQUE INDEX project_lead_resume_requests_one_queued ON project_lead_resume_requests (run_id)
  WHERE state = 'queued';

-- The run and the ticket belong to the lead's own project and to each other; a row never moves.
CREATE TRIGGER project_lead_resume_requests_same_project BEFORE INSERT ON project_lead_resume_requests
WHEN NOT EXISTS (
  SELECT 1 FROM orchestration_runs r JOIN project_leads l ON l.id = NEW.lead_id
  WHERE r.id = NEW.run_id AND r.project_id = l.project_id AND r.ticket_id = NEW.ticket_id
)
BEGIN
  SELECT RAISE(ABORT, 'a resume request must name a run of its own ticket in its own project');
END;

CREATE TRIGGER project_lead_resume_requests_fixed BEFORE UPDATE OF lead_id, run_id, ticket_id, action
  ON project_lead_resume_requests
BEGIN
  SELECT RAISE(ABORT, 'a resume request keeps its lead, run, ticket and action');
END;
