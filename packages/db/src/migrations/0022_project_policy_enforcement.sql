-- 0022_project_policy_enforcement: fail-closed bookkeeping for holding a project's VM to its saved
-- policy (ADR-0043 §7, proposed). 0020 belongs to the VM UI branch (agent_runs.runs_in); 0021 is
-- the apply state this builds on.
--
-- Conventions (as in 0001-0021):
--   * Additive only: one nullable column and one new table. Nothing existing is rebuilt.
--   * `project_policy_apply.enforced_since` is when the app first saw the machine's global `sbx`
--     network policy be deny-all while it applied this project's policy (UTC ISO-8601). A failed
--     attempt never clears it (`applied_sha256` is cleared by a failure; this is not), so the
--     history survives a failure. Only a positive finding that the global policy is not deny-all
--     (the row is deleted), the VM's removal, or the project's removal ends it.
--   * `project_policy_pending` is the journal of rule additions: the app writes a row before it
--     asks `sbx` to add a rule for `resource`, and deletes it once the outcome is known (the rule
--     id is tracked in `project_policy_rule`, or no rule stands for it). A row that is left means
--     the outcome is not known (the answer timed out, or the server stopped): the next apply
--     reconciles it against the VM's own rule list, and until it is resolved the policy is not
--     applied. A rule that exists but is not tracked is adopted only when it matches a row here
--     and its id is not in `existing_rule_ids`: the ids of the VM's rules for that host that were
--     there before the app asked, which are the owner's and are never adopted. `ambiguous_at` is
--     when recovery could not tell which rule (none, or several, are new): nothing is adopted or
--     removed, and the policy stays failed until the owner saves it again (after that time).
--   * Rows go with the project (ON DELETE CASCADE) and with the VM (the server clears them).
--   * Never edit this file after it ships: add a new migration instead.

ALTER TABLE project_policy_apply ADD COLUMN enforced_since TEXT CHECK (
  enforced_since IS NULL OR length(enforced_since) BETWEEN 20 AND 40
);

CREATE TABLE project_policy_pending (
  project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  resource TEXT NOT NULL CHECK (length(resource) BETWEEN 1 AND 260),
  created_at TEXT NOT NULL,
  existing_rule_ids TEXT NOT NULL DEFAULT '[]' CHECK (
    json_valid(existing_rule_ids) AND json_type(existing_rule_ids) = 'array'
    AND length(existing_rule_ids) <= 20000
  ),
  ambiguous_at TEXT CHECK (ambiguous_at IS NULL OR length(ambiguous_at) BETWEEN 20 AND 40),
  PRIMARY KEY (project_id, resource)
) STRICT;
