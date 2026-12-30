-- 0030_ticket_sources: where a ticket came from (a GitHub issue), and a project's intake settings
-- (ADR-0048 §5, §6; 0.7.0 P9).
--
-- Conventions (as in 0001-0029):
--   * Additive only. No table that exists is changed: a ticket without a row here has no source,
--     exactly as every ticket before this migration.
--   * `ticket_sources`: one row per ticket (a ticket has at most one source) and one per issue in a
--     project (UNIQUE project, provider, repo, number), so importing an issue twice makes one
--     ticket. Read only towards GitHub: the row records a link, ACP writes nothing to the issue.
--     `repo` is `owner/name` (as the code host status gives it), `url` the issue's own address.
--     `repo` compares without regard to case (COLLATE NOCASE, also in the UNIQUE key): GitHub
--     names are case-insensitive, so `Acme/App` and `acme/app` are one repository.
--     `via`: import (made from the issue), link (the owner linked an existing ticket), intake (the
--     timer of P10). Rows go with the ticket or the project (ON DELETE CASCADE).
--     The issue's title and body are not stored here: they became the ticket's own text on import.
--   * `project_intake`: the owner's intake settings per project (ADR-0048 §6), off by default;
--     there is no row until the owner saves one. `last_read_at`, `failures` and `last_problem` are
--     the timer's own counters for the Board (written by P10; counts and one plain sentence,
--     never issue text). No token is ever stored in either table (ADR-0025 §1).
--   * Both tables are STRICT, as every table since 0001.
--   * Never edit this file after it ships: add a new migration instead.

CREATE TABLE ticket_sources (
  ticket_id TEXT PRIMARY KEY REFERENCES tickets (id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('github')),
  repo TEXT NOT NULL COLLATE NOCASE CHECK (length(repo) BETWEEN 3 AND 200),
  number INTEGER NOT NULL CHECK (number BETWEEN 1 AND 9999999999),
  url TEXT NOT NULL CHECK (length(url) BETWEEN 1 AND 400),
  via TEXT NOT NULL CHECK (via IN ('import', 'link', 'intake')),
  created_at TEXT NOT NULL,
  UNIQUE (project_id, provider, repo, number)
) STRICT;

CREATE TABLE project_intake (
  project_id TEXT PRIMARY KEY REFERENCES projects (id) ON DELETE CASCADE,
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  source TEXT NOT NULL CHECK (source IN ('github')),
  label TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 50),
  interval_minutes INTEGER NOT NULL CHECK (interval_minutes BETWEEN 5 AND 1440),
  auto_queue INTEGER NOT NULL CHECK (auto_queue IN (0, 1)),
  updated_at TEXT NOT NULL,
  last_read_at TEXT,
  failures INTEGER NOT NULL DEFAULT 0 CHECK (failures >= 0),
  last_problem TEXT CHECK (last_problem IS NULL OR length(last_problem) BETWEEN 1 AND 300)
) STRICT;
