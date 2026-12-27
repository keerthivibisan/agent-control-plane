-- 0021_project_policy_apply: holding a project's VM to its saved policy (ADR-0043 §6 and §7,
-- proposed). 0020 belongs to the VM UI branch (agent_runs.runs_in); this file leaves it free.
--
-- Conventions (as in 0001-0019):
--   * Additive only: two new tables and one new nullable column. Nothing existing is rebuilt.
--   * `project_policy_apply` is what the last apply of a project's policy to its VM left: the
--     SHA-256 of the policy the VM's `sbx` rules were made to match (`applied_sha256`, NULL when
--     nothing was applied or an attempt failed half way) and the app's own sentence about a failed
--     attempt (`last_error`, at most 500 characters, never `sbx` output). It is its own table, not
--     two columns of `project_policy`, because a project that never saved a policy still has the
--     default applied, and the default is never written to `project_policy`.
--   * `project_policy_rule` is the `sbx` rules the app added to a project's VM: the rule id `sbx`
--     printed and the allowlist host it stands for. Only these ids are ever removed: a rule the
--     app did not add (the Claude kit's, the owner's own) is never touched.
--   * Both go with the project (ON DELETE CASCADE); the VM's rules go with `sbx rm`, and the
--     server clears these rows when it removes the VM.
--   * `orchestration_runs.policy_sha256` is the policy hash the run's first agent started under in
--     its VM, written once and only when that policy was applied (the VM's rules matched it);
--     NULL for a run on the host, for a policy that was not enforced, and for older runs.
--   * Never edit this file after it ships: add a new migration instead.

CREATE TABLE project_policy_apply (
  project_id TEXT PRIMARY KEY REFERENCES projects (id) ON DELETE CASCADE,
  applied_sha256 TEXT CHECK (
    applied_sha256 IS NULL OR (length(applied_sha256) = 64 AND applied_sha256 NOT GLOB '*[^0-9a-f]*')
  ),
  last_error TEXT CHECK (last_error IS NULL OR length(last_error) BETWEEN 1 AND 500),
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE project_policy_rule (
  project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  rule_id TEXT NOT NULL CHECK (length(rule_id) BETWEEN 1 AND 100),
  resource TEXT NOT NULL CHECK (length(resource) BETWEEN 1 AND 260),
  PRIMARY KEY (project_id, rule_id)
) STRICT;

ALTER TABLE orchestration_runs ADD COLUMN policy_sha256 TEXT CHECK (
  policy_sha256 IS NULL OR (length(policy_sha256) = 64 AND policy_sha256 NOT GLOB '*[^0-9a-f]*')
);
