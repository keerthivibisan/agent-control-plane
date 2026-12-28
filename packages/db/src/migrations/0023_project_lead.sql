-- 0023_project_lead: the standing project lead's stored state (ADR-0044, proposed).
--
-- Numbering: 0019 to 0022 are used on other branches (vm-policy, vm-ui); the runner allows gaps, so
-- this migration takes the next free number after them.
--
-- Conventions (as in 0001-0018):
--   * Additive only: new tables, nothing existing changes.
--   * Enum-like columns (kind, state, author, recipient, delivery) are validated with Zod in
--     TypeScript, not with CHECK, so a later release can add a value without a table rebuild.
--     Structural rules (lengths, caps, one active turn, one admitted ticket, same project) are
--     enforced here as well.
--   * Everything belongs to the lead row, and the lead row belongs to the project: removing the
--     project removes the lead's notes, questions, events, turns and start requests (ADR-0036).
--     Runs and tickets cascade into the rows that name them.
--   * Content (ADR-0009, ADR-0044 §2): this is a narrow exception. The only text stored is a note
--     (at most 1000 characters; all notes of a lead at most 8192 bytes and 40 notes), a question
--     (at most 1000) and its answer (at most 2000). The owner can read, edit and delete all of it.
--     There is no column for a transcript, a reasoning step or a tool input or output, and an
--     event stores a kind and a stable source key, never a message. Core's PROJECT_LEAD_* constants
--     carry the same numbers; a test keeps them in step.
--   * Never edit this file after it ships: add a new migration instead.

-- One lead per project, created the first time the owner looks at or switches on the lead.
CREATE TABLE project_leads (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL UNIQUE REFERENCES projects (id) ON DELETE CASCADE,
  -- Off unless the owner turns it on (ADR-0044 §6).
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  -- Set when a restart interrupted a turn: the lead claims nothing until the owner clicks Continue.
  needs_continue INTEGER NOT NULL DEFAULT 0 CHECK (needs_continue IN (0, 1)),
  -- Raised by every change to the notes, so a turn can tell its notes changed under it.
  memory_version INTEGER NOT NULL DEFAULT 0 CHECK (memory_version >= 0),
  -- The last event sequence given out; the next event gets this plus one.
  last_sequence INTEGER NOT NULL DEFAULT 0 CHECK (last_sequence >= 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

-- The lead's memory: short notes the owner can read, edit and delete.
CREATE TABLE project_lead_notes (
  id TEXT PRIMARY KEY,
  lead_id TEXT NOT NULL REFERENCES project_leads (id) ON DELETE CASCADE,
  text TEXT NOT NULL CHECK (length(text) BETWEEN 1 AND 1000 AND length(trim(text)) > 0),
  -- Who wrote the current text: the lead, or the owner after an edit.
  author TEXT NOT NULL,
  -- Ids of the ticket, run or comment the note came from: at most five, 2000 characters in all.
  sources TEXT NOT NULL DEFAULT '[]' CHECK (
    json_valid(sources) AND json_type(sources) = 'array' AND json_array_length(sources) <= 5
    AND length(sources) <= 2000
  ),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE INDEX project_lead_notes_lead ON project_lead_notes (lead_id, created_at);

-- All notes of a lead together stay within 8192 UTF-8 bytes and 40 notes, whatever code writes them.
CREATE TRIGGER project_lead_notes_cap_insert BEFORE INSERT ON project_lead_notes
WHEN (SELECT COALESCE(SUM(length(CAST(text AS BLOB))), 0) FROM project_lead_notes
        WHERE lead_id = NEW.lead_id) + length(CAST(NEW.text AS BLOB)) > 8192
  OR (SELECT COUNT(*) FROM project_lead_notes WHERE lead_id = NEW.lead_id) >= 40
BEGIN
  SELECT RAISE(ABORT, 'project lead notes are over their cap');
END;

CREATE TRIGGER project_lead_notes_cap_update BEFORE UPDATE OF text ON project_lead_notes
WHEN (SELECT COALESCE(SUM(length(CAST(text AS BLOB))), 0) FROM project_lead_notes
        WHERE lead_id = NEW.lead_id AND id <> NEW.id) + length(CAST(NEW.text AS BLOB)) > 8192
BEGIN
  SELECT RAISE(ABORT, 'project lead notes are over their cap');
END;

-- A turn: one short session of the lead, working on the events of one run. Its state is the
-- turn's, never the run's: a turn that yields does not end the run (ADR-0044 §3).
CREATE TABLE project_lead_turns (
  id TEXT PRIMARY KEY,
  lead_id TEXT NOT NULL REFERENCES project_leads (id) ON DELETE CASCADE,
  -- The run the turn serves. A run that is deleted leaves the turn's record without it.
  run_id TEXT REFERENCES orchestration_runs (id) ON DELETE SET NULL,
  -- The lead agent's session for this turn, once one has started.
  agent_run_id TEXT REFERENCES agent_runs (id) ON DELETE SET NULL,
  state TEXT NOT NULL,
  -- Counts the lead's turns from 1, so a late call from an old turn can be told from the current one.
  generation INTEGER NOT NULL CHECK (generation >= 1),
  -- The app's own short reason for an interrupted turn, never a provider's text.
  interrupt_reason TEXT CHECK (interrupt_reason IS NULL OR length(interrupt_reason) <= 200),
  started_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  ended_at TEXT,
  UNIQUE (lead_id, generation)
) STRICT;

CREATE INDEX project_lead_turns_lead ON project_lead_turns (lead_id, generation);
-- One active turn per lead: two claims racing for the same lead cannot both create one.
CREATE UNIQUE INDEX project_lead_turns_one_active ON project_lead_turns (lead_id)
  WHERE state IN ('ready', 'running', 'yielding');

-- What wakes the lead: a fact the app recorded, named by a stable key so that telling the lead
-- twice records it once. Delivery is at least once: an event stays until a yield names it handled.
CREATE TABLE project_lead_events (
  id TEXT PRIMARY KEY,
  lead_id TEXT NOT NULL REFERENCES project_leads (id) ON DELETE CASCADE,
  sequence INTEGER NOT NULL CHECK (sequence >= 1),
  run_id TEXT NOT NULL REFERENCES orchestration_runs (id) ON DELETE CASCADE,
  ticket_id TEXT NOT NULL REFERENCES tickets (id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  source_key TEXT NOT NULL CHECK (length(source_key) BETWEEN 1 AND 200),
  state TEXT NOT NULL DEFAULT 'queued',
  -- Turns that claimed it; at three the event is `blocked` and waits for the owner.
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 3),
  -- The turn that claimed it last (kept after it is handled, as the record of who dealt with it).
  turn_id TEXT REFERENCES project_lead_turns (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  handled_at TEXT,
  UNIQUE (lead_id, sequence),
  UNIQUE (lead_id, source_key)
) STRICT;

CREATE INDEX project_lead_events_queue ON project_lead_events (lead_id, state, sequence);
CREATE INDEX project_lead_events_run ON project_lead_events (run_id);
CREATE INDEX project_lead_events_turn ON project_lead_events (turn_id);

-- A question for the owner or the lead, with its answer and whether the answer reached the agent.
CREATE TABLE project_lead_questions (
  id TEXT PRIMARY KEY,
  lead_id TEXT NOT NULL REFERENCES project_leads (id) ON DELETE CASCADE,
  ticket_id TEXT REFERENCES tickets (id) ON DELETE CASCADE,
  run_id TEXT REFERENCES orchestration_runs (id) ON DELETE CASCADE,
  asked_by_agent_run_id TEXT REFERENCES agent_runs (id) ON DELETE SET NULL,
  recipient TEXT NOT NULL,
  question TEXT NOT NULL CHECK (length(question) BETWEEN 1 AND 1000 AND length(trim(question)) > 0),
  state TEXT NOT NULL DEFAULT 'open',
  answer TEXT CHECK (answer IS NULL OR (length(answer) BETWEEN 1 AND 2000 AND length(trim(answer)) > 0)),
  delivery TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL,
  answered_at TEXT,
  -- An answer and its time come together, and only an answered question has them.
  CHECK ((answer IS NULL) = (answered_at IS NULL))
) STRICT;

CREATE INDEX project_lead_questions_lead ON project_lead_questions (lead_id, state, created_at);

-- A request to run a ticket. With the lead on, a project admits one ticket until the owner finishes
-- or discards it; the others wait here, oldest first (ADR-0044 §4).
CREATE TABLE project_lead_start_requests (
  id TEXT PRIMARY KEY,
  lead_id TEXT NOT NULL REFERENCES project_leads (id) ON DELETE CASCADE,
  ticket_id TEXT NOT NULL REFERENCES tickets (id) ON DELETE CASCADE,
  -- The run options the owner chose (TicketRunOptions), at most 1000 characters of JSON.
  options TEXT NOT NULL DEFAULT '{}' CHECK (
    json_valid(options) AND json_type(options) = 'object' AND length(options) <= 1000
  ),
  state TEXT NOT NULL DEFAULT 'queued',
  run_id TEXT REFERENCES orchestration_runs (id) ON DELETE SET NULL,
  reason TEXT CHECK (reason IS NULL OR length(reason) <= 300),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE INDEX project_lead_start_requests_lead ON project_lead_start_requests (lead_id, state, created_at);
-- A ticket waits once; a lead has one admitted ticket at a time.
CREATE UNIQUE INDEX project_lead_start_requests_one_queued ON project_lead_start_requests (ticket_id)
  WHERE state = 'queued';
CREATE UNIQUE INDEX project_lead_start_requests_one_admitted ON project_lead_start_requests (lead_id)
  WHERE state = 'admitted';

-- Rows that name a run or a ticket stay inside the lead's own project. The `EXISTS` form fires only
-- for a real mismatch, so a missing run or ticket still fails as a foreign key, not as a trigger.
CREATE TRIGGER project_lead_turns_same_project BEFORE INSERT ON project_lead_turns
WHEN EXISTS (
  SELECT 1 FROM orchestration_runs r JOIN project_leads l ON l.id = NEW.lead_id
  WHERE r.id = NEW.run_id AND r.project_id <> l.project_id
)
BEGIN
  SELECT RAISE(ABORT, 'a lead turn must serve a run of its own project');
END;

CREATE TRIGGER project_lead_events_same_project BEFORE INSERT ON project_lead_events
WHEN EXISTS (
  SELECT 1 FROM orchestration_runs r JOIN project_leads l ON l.id = NEW.lead_id
  WHERE r.id = NEW.run_id AND r.project_id <> l.project_id
) OR EXISTS (
  SELECT 1 FROM tickets t JOIN project_leads l ON l.id = NEW.lead_id
  WHERE t.id = NEW.ticket_id AND t.project_id <> l.project_id
)
BEGIN
  SELECT RAISE(ABORT, 'a lead event must belong to a run and a ticket of its own project');
END;

CREATE TRIGGER project_lead_questions_same_project BEFORE INSERT ON project_lead_questions
WHEN EXISTS (
  SELECT 1 FROM orchestration_runs r JOIN project_leads l ON l.id = NEW.lead_id
  WHERE r.id = NEW.run_id AND r.project_id <> l.project_id
) OR EXISTS (
  SELECT 1 FROM tickets t JOIN project_leads l ON l.id = NEW.lead_id
  WHERE t.id = NEW.ticket_id AND t.project_id <> l.project_id
)
BEGIN
  SELECT RAISE(ABORT, 'a lead question must belong to a run and a ticket of its own project');
END;

CREATE TRIGGER project_lead_start_requests_same_project BEFORE INSERT ON project_lead_start_requests
WHEN EXISTS (
  SELECT 1 FROM tickets t JOIN project_leads l ON l.id = NEW.lead_id
  WHERE t.id = NEW.ticket_id AND t.project_id <> l.project_id
)
BEGIN
  SELECT RAISE(ABORT, 'a start request must name a ticket of its own project');
END;

-- Updates are held to the same rules as inserts. A row never moves to another lead, and a changed
-- run, ticket or agent run must still belong to the lead's own project and to each other.

CREATE TRIGGER project_lead_notes_lead_fixed BEFORE UPDATE OF lead_id ON project_lead_notes
WHEN NEW.lead_id <> OLD.lead_id
BEGIN
  SELECT RAISE(ABORT, 'a project lead row cannot move to another lead');
END;

CREATE TRIGGER project_lead_events_lead_fixed BEFORE UPDATE OF lead_id ON project_lead_events
WHEN NEW.lead_id <> OLD.lead_id
BEGIN
  SELECT RAISE(ABORT, 'a project lead row cannot move to another lead');
END;

CREATE TRIGGER project_lead_turns_lead_fixed BEFORE UPDATE OF lead_id ON project_lead_turns
WHEN NEW.lead_id <> OLD.lead_id
BEGIN
  SELECT RAISE(ABORT, 'a project lead row cannot move to another lead');
END;

CREATE TRIGGER project_lead_questions_lead_fixed BEFORE UPDATE OF lead_id ON project_lead_questions
WHEN NEW.lead_id <> OLD.lead_id
BEGIN
  SELECT RAISE(ABORT, 'a project lead row cannot move to another lead');
END;

CREATE TRIGGER project_lead_start_requests_lead_fixed BEFORE UPDATE OF lead_id ON project_lead_start_requests
WHEN NEW.lead_id <> OLD.lead_id
BEGIN
  SELECT RAISE(ABORT, 'a project lead row cannot move to another lead');
END;

-- A run, a ticket and an agent run named by a row agree with each other and with the lead's project.
-- The `EXISTS` form fires only for a real mismatch; a missing row still fails as a foreign key.
CREATE TRIGGER project_lead_turns_same_project_update BEFORE UPDATE OF run_id, agent_run_id ON project_lead_turns
WHEN EXISTS (
  SELECT 1 FROM orchestration_runs r JOIN project_leads l ON l.id = NEW.lead_id
  WHERE r.id = NEW.run_id AND r.project_id <> l.project_id
)
BEGIN
  SELECT RAISE(ABORT, 'a lead turn must serve a run of its own project');
END;

CREATE TRIGGER project_lead_turns_agent_run_insert BEFORE INSERT ON project_lead_turns
WHEN NEW.agent_run_id IS NOT NULL AND EXISTS (
  SELECT 1 FROM agent_runs a WHERE a.id = NEW.agent_run_id AND a.run_id IS NOT NEW.run_id
)
BEGIN
  SELECT RAISE(ABORT, 'a lead turn must use an agent run of the run it serves');
END;

-- Removing a run sets `run_id` to NULL (ON DELETE SET NULL) and keeps the turn's agent as history.
-- That one change is allowed; any other change must still name an agent run of the turn's run.
CREATE TRIGGER project_lead_turns_agent_run_update BEFORE UPDATE OF run_id, agent_run_id ON project_lead_turns
WHEN NEW.agent_run_id IS NOT NULL
AND NOT (NEW.run_id IS NULL AND NEW.agent_run_id IS OLD.agent_run_id)
AND EXISTS (
  SELECT 1 FROM agent_runs a WHERE a.id = NEW.agent_run_id AND a.run_id IS NOT NEW.run_id
)
BEGIN
  SELECT RAISE(ABORT, 'a lead turn must use an agent run of the run it serves');
END;

CREATE TRIGGER project_lead_events_same_project_update BEFORE UPDATE OF run_id, ticket_id ON project_lead_events
WHEN EXISTS (
  SELECT 1 FROM orchestration_runs r JOIN project_leads l ON l.id = NEW.lead_id
  WHERE r.id = NEW.run_id AND r.project_id <> l.project_id
) OR EXISTS (
  SELECT 1 FROM tickets t JOIN project_leads l ON l.id = NEW.lead_id
  WHERE t.id = NEW.ticket_id AND t.project_id <> l.project_id
)
BEGIN
  SELECT RAISE(ABORT, 'a lead event must belong to a run and a ticket of its own project');
END;

CREATE TRIGGER project_lead_events_run_ticket_insert BEFORE INSERT ON project_lead_events
WHEN EXISTS (SELECT 1 FROM orchestration_runs r WHERE r.id = NEW.run_id AND r.ticket_id IS NOT NEW.ticket_id)
BEGIN
  SELECT RAISE(ABORT, 'a lead event names a run that belongs to its ticket');
END;

CREATE TRIGGER project_lead_events_run_ticket_update BEFORE UPDATE OF run_id, ticket_id ON project_lead_events
WHEN EXISTS (SELECT 1 FROM orchestration_runs r WHERE r.id = NEW.run_id AND r.ticket_id IS NOT NEW.ticket_id)
BEGIN
  SELECT RAISE(ABORT, 'a lead event names a run that belongs to its ticket');
END;

CREATE TRIGGER project_lead_questions_same_project_update BEFORE UPDATE OF run_id, ticket_id ON project_lead_questions
WHEN EXISTS (
  SELECT 1 FROM orchestration_runs r JOIN project_leads l ON l.id = NEW.lead_id
  WHERE r.id = NEW.run_id AND r.project_id <> l.project_id
) OR EXISTS (
  SELECT 1 FROM tickets t JOIN project_leads l ON l.id = NEW.lead_id
  WHERE t.id = NEW.ticket_id AND t.project_id <> l.project_id
)
BEGIN
  SELECT RAISE(ABORT, 'a lead question must belong to a run and a ticket of its own project');
END;

-- A question that names both a run and a ticket names a run of that ticket, and its asker is an
-- agent run of the project (of that run when one is named).
CREATE TRIGGER project_lead_questions_links_insert BEFORE INSERT ON project_lead_questions
WHEN EXISTS (
  SELECT 1 FROM orchestration_runs r
  WHERE r.id = NEW.run_id AND NEW.ticket_id IS NOT NULL AND r.ticket_id IS NOT NEW.ticket_id
) OR EXISTS (
  SELECT 1 FROM agent_runs a JOIN orchestration_runs r ON r.id = a.run_id
    JOIN project_leads l ON l.id = NEW.lead_id
  WHERE a.id = NEW.asked_by_agent_run_id
    AND (r.project_id <> l.project_id OR (NEW.run_id IS NOT NULL AND a.run_id <> NEW.run_id))
)
BEGIN
  SELECT RAISE(ABORT, 'a lead question must name a run of its ticket and an agent of that run');
END;

CREATE TRIGGER project_lead_questions_links_update BEFORE UPDATE OF run_id, ticket_id, asked_by_agent_run_id ON project_lead_questions
WHEN EXISTS (
  SELECT 1 FROM orchestration_runs r
  WHERE r.id = NEW.run_id AND NEW.ticket_id IS NOT NULL AND r.ticket_id IS NOT NEW.ticket_id
) OR EXISTS (
  SELECT 1 FROM agent_runs a JOIN orchestration_runs r ON r.id = a.run_id
    JOIN project_leads l ON l.id = NEW.lead_id
  WHERE a.id = NEW.asked_by_agent_run_id
    AND (r.project_id <> l.project_id OR (NEW.run_id IS NOT NULL AND a.run_id <> NEW.run_id))
)
BEGIN
  SELECT RAISE(ABORT, 'a lead question must name a run of its ticket and an agent of that run');
END;

CREATE TRIGGER project_lead_start_requests_same_project_update BEFORE UPDATE OF ticket_id, run_id ON project_lead_start_requests
WHEN EXISTS (
  SELECT 1 FROM tickets t JOIN project_leads l ON l.id = NEW.lead_id
  WHERE t.id = NEW.ticket_id AND t.project_id <> l.project_id
) OR EXISTS (
  SELECT 1 FROM orchestration_runs r JOIN project_leads l ON l.id = NEW.lead_id
  WHERE r.id = NEW.run_id AND (r.project_id <> l.project_id OR r.ticket_id IS NOT NEW.ticket_id)
)
BEGIN
  SELECT RAISE(ABORT, 'a start request must name a ticket of its own project and a run of that ticket');
END;

CREATE TRIGGER project_lead_start_requests_run_insert BEFORE INSERT ON project_lead_start_requests
WHEN NEW.run_id IS NOT NULL AND EXISTS (
  SELECT 1 FROM orchestration_runs r JOIN project_leads l ON l.id = NEW.lead_id
  WHERE r.id = NEW.run_id AND (r.project_id <> l.project_id OR r.ticket_id IS NOT NEW.ticket_id)
)
BEGIN
  SELECT RAISE(ABORT, 'a start request must name a run of its own ticket');
END;

-- Question counts. At most 20 are open at once (a new or reopened one over that is refused), and
-- only the newest 50 closed ones stay: closing a question removes the oldest closed beyond that.
CREATE TRIGGER project_lead_questions_open_cap_insert BEFORE INSERT ON project_lead_questions
WHEN NEW.state = 'open'
  AND (SELECT COUNT(*) FROM project_lead_questions WHERE lead_id = NEW.lead_id AND state = 'open') >= 20
BEGIN
  SELECT RAISE(ABORT, 'a project lead keeps at most 20 open questions');
END;

CREATE TRIGGER project_lead_questions_open_cap_update BEFORE UPDATE OF state, lead_id ON project_lead_questions
WHEN NEW.state = 'open' AND OLD.state <> 'open'
  AND (SELECT COUNT(*) FROM project_lead_questions WHERE lead_id = NEW.lead_id AND state = 'open') >= 20
BEGIN
  SELECT RAISE(ABORT, 'a project lead keeps at most 20 open questions');
END;

CREATE TRIGGER project_lead_questions_keep_closed_insert AFTER INSERT ON project_lead_questions
WHEN NEW.state <> 'open'
BEGIN
  DELETE FROM project_lead_questions
  WHERE lead_id = NEW.lead_id AND state <> 'open' AND id NOT IN (
    SELECT id FROM project_lead_questions WHERE lead_id = NEW.lead_id AND state <> 'open'
    ORDER BY created_at DESC, rowid DESC LIMIT 50
  );
END;

CREATE TRIGGER project_lead_questions_keep_closed_update AFTER UPDATE OF state ON project_lead_questions
WHEN NEW.state <> 'open'
BEGIN
  DELETE FROM project_lead_questions
  WHERE lead_id = NEW.lead_id AND state <> 'open' AND id NOT IN (
    SELECT id FROM project_lead_questions WHERE lead_id = NEW.lead_id AND state <> 'open'
    ORDER BY created_at DESC, rowid DESC LIMIT 50
  );
END;
