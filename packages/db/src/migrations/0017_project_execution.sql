-- 0017_project_execution: where a project's harness setup steps and checks run (ADR-0041, D1).
--
-- Conventions (as in 0001-0016):
--   * Additive only: one new table, one row per project at most. No row means the host backend,
--     exactly as before 0017 (core's DEFAULT_EXECUTION).
--   * A table of its own, not a field in `project_setup.setup`, so the general setup PUT (project
--     creation, the settings form) can never write it; only the owner's execution setting does.
--     It is never read from `.acp/harness.json`.
--   * `settings` is the whole of core's ExecutionSettingsSchema as JSON, checked in Zod on every
--     read and write. `backend` repeats its `backend` so SQL can filter on it; a CHECK keeps the
--     two equal. Its values (`host`, `docker`) are checked in Zod, not SQL, so a later backend
--     needs no table rebuild.
--   * Removing the project removes its row (ON DELETE CASCADE, like `project_setup`).
--   * No conversation content (ADR-0009): an image reference, limits and a network name.
--   * Never edit this file after it ships: add a new migration instead.

CREATE TABLE project_execution (
  project_id TEXT PRIMARY KEY REFERENCES projects (id) ON DELETE CASCADE,
  backend TEXT NOT NULL CHECK (length(backend) BETWEEN 1 AND 40),
  settings TEXT NOT NULL CHECK (
    json_valid(settings) AND json_type(settings) = 'object'
    AND json_extract(settings, '$.backend') = backend
  ),
  updated_at TEXT NOT NULL
) STRICT;
