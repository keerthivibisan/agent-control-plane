-- 0029_concurrent_tickets: the start queue admitted by capacity, and the owner's cap (ADR-0048 §1
-- to §3, proposed).
--
-- Conventions (as in 0001-0028):
--   * Additive, apart from one index: `project_lead_start_requests_one_admitted` (one admitted
--     request per lead, ADR-0044 §4) goes, because a lead now runs several tickets at once. A plain
--     index on (lead_id, state) takes its place. How many may be admitted is not a table rule: the
--     server checks the machine's capacity in the same transaction as it makes the run.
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
--   * Never edit this file after it ships: add a new migration instead.

DROP INDEX project_lead_start_requests_one_admitted;
CREATE INDEX project_lead_start_requests_state ON project_lead_start_requests (lead_id, state);

ALTER TABLE project_lead_start_requests ADD COLUMN origin TEXT NOT NULL DEFAULT 'board'
  CHECK (origin IN ('board', 'chat', 'intake', 'lead'));

ALTER TABLE project_lead_start_requests ADD COLUMN admitted_by TEXT
  CHECK (admitted_by IS NULL OR admitted_by IN ('lead', 'fallback', 'owner'));

ALTER TABLE project_lead_start_requests ADD COLUMN queued_from_column TEXT NOT NULL DEFAULT 'READY'
  CHECK (queued_from_column IN ('BACKLOG', 'READY', 'ACTIVE', 'DONE', 'CANCELLED'));

ALTER TABLE project_setup ADD COLUMN concurrent_tickets TEXT NOT NULL DEFAULT 'auto'
  CHECK (concurrent_tickets IN ('auto', '1', '2', '3', '4', '5', '6', '7', '8'));
