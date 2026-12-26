-- 0018_project_vm: the Docker Sandboxes VM of a project (ADR-0043, phase 2a).
--
-- Conventions (as in 0001-0017):
--   * Additive only: one new table, one row per project at most. No row means the project has no
--     VM; the app never infers one from `sbx ls`, which can list sandboxes it did not create.
--   * The row records what the owner asked for (name, memory size, folder), not what `sbx`
--     reports: whether the VM runs is read live from `sbx ls`, never stored here.
--   * `name` is `acp-p-<project id>` (core's PROJECT_VM_NAME, checked again in Zod), so the app
--     never touches any other sandbox. A CHECK keeps the prefix and a length bound; the full
--     character rule lives in core, so a later naming change needs no table rebuild.
--   * `memory_mib` is core's 512..32768 range. `workspace` is the project's own folder under the
--     app's data directory; it is checked as an absolute path in Zod, not in SQL.
--   * `last_error` is the app's own sentence about the last failed action (at most 500
--     characters), never `sbx` output (ADR-0009).
--   * Removing the project removes its row (ON DELETE CASCADE, like `project_execution`); the VM
--     itself is removed by the server, and a startup reconcile removes leftovers.
--   * Never edit this file after it ships: add a new migration instead.

CREATE TABLE project_vm (
  project_id TEXT PRIMARY KEY REFERENCES projects (id) ON DELETE CASCADE,
  name TEXT NOT NULL UNIQUE CHECK (substr(name, 1, 6) = 'acp-p-' AND length(name) BETWEEN 7 AND 63),
  memory_mib INTEGER NOT NULL CHECK (memory_mib BETWEEN 512 AND 32768),
  workspace TEXT NOT NULL CHECK (length(workspace) BETWEEN 1 AND 4096),
  created_at TEXT NOT NULL,
  last_error TEXT CHECK (last_error IS NULL OR length(last_error) <= 500),
  updated_at TEXT NOT NULL
) STRICT;
