-- 0026_project_playbooks: a project's named workflows, which ticket types they serve, and which
-- playbook a run followed (ADR-0046 step C).
--
-- Conventions (as in 0001-0025):
--   * Additive only. `project_workflow` (0004) is not touched: it stays what it was, and a project
--     whose workflow is a stored version 2 or 3 graph gets its default playbook made from it by
--     the server's lazy materialisation, not by this migration. A project with a version 1
--     workflow or none gets no row until the owner first saves a playbook.
--   * `project_playbooks.graph` holds a version 3 workflow graph as JSON (the same shape as
--     `project_workflow.workflow` -> `graph`, validated by core on every read).
--   * A name is unique in its project without regard to case (NOCASE: ASCII letters; the
--     repository also compares names with Unicode lower-casing). At most one default per project
--     (a partial unique index); that there is always one once a playbook exists is the
--     repository's rule (the first playbook becomes the default; the default cannot be removed).
--   * A ticket type maps to at most one playbook (the primary key), and only to a playbook of the
--     same project (the composite foreign key). Removing a playbook removes its mappings.
--   * `orchestration_runs.playbook_*`: what the run followed, recorded once at Start. NULL: a run
--     made before 0026, or from the workflow computed for a project with no saved playbook (its
--     source is then 'default' and id and name stay NULL). There is no foreign key on
--     `playbook_id`: removing a playbook changes nothing in a run that used it.
--   * Both tables are STRICT, as every table since 0001.
--   * No conversation content (ADR-0009): names and descriptions are the owner's own text.
--   * Never edit this file after it ships: add a new migration instead.

CREATE TABLE project_playbooks (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  name TEXT NOT NULL COLLATE NOCASE CHECK (length(name) BETWEEN 1 AND 40),
  description TEXT NOT NULL DEFAULT '' CHECK (length(description) <= 300),
  graph TEXT NOT NULL,
  selectable_by_lead INTEGER NOT NULL DEFAULT 0 CHECK (selectable_by_lead IN (0, 1)),
  is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (project_id, name),
  UNIQUE (project_id, id)
) STRICT;

CREATE UNIQUE INDEX project_playbooks_one_default
  ON project_playbooks (project_id) WHERE is_default = 1;

CREATE TABLE project_playbook_types (
  project_id TEXT NOT NULL,
  ticket_type TEXT NOT NULL CHECK (ticket_type IN ('feature', 'bug', 'chore', 'harness')),
  playbook_id TEXT NOT NULL,
  PRIMARY KEY (project_id, ticket_type),
  FOREIGN KEY (project_id, playbook_id)
    REFERENCES project_playbooks (project_id, id) ON DELETE CASCADE
) STRICT;

CREATE INDEX project_playbook_types_by_playbook ON project_playbook_types (playbook_id);

ALTER TABLE orchestration_runs ADD COLUMN playbook_id TEXT;
ALTER TABLE orchestration_runs ADD COLUMN playbook_name TEXT;
ALTER TABLE orchestration_runs ADD COLUMN playbook_source TEXT CHECK (
  playbook_source IS NULL OR playbook_source IN ('owner', 'mapping', 'default', 'lead')
);
