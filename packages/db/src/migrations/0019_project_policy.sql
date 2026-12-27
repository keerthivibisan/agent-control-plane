-- 0019_project_policy: the project's versioned policy (ADR-0043 §7, proposed).
--
-- Conventions (as in 0001-0018):
--   * Additive only: one new table, one row per project at most. No row means the project still
--     uses the default policy; the default is never written here.
--   * `policy_json` is core's canonical form (`canonicalPolicyJson`: fixed key order, sorted
--     hosts) and `sha256` is its SHA-256 in lowercase hex. The repository checks both against
--     each other on every read, so a row edited by hand is reported, not trusted.
--   * The table holds what the owner saved. Nothing here says the policy is applied to a VM:
--     `sbx` 0.56 cannot enforce a per-sandbox allowlist under the owner's global policy (a
--     sandbox rule can only narrow it), so no applied state is stored. A later version that can
--     enforce it adds its own columns in its own migration.
--   * Removing the project removes its row (ON DELETE CASCADE, like `project_vm`).
--   * Never edit this file after it ships: add a new migration instead.

CREATE TABLE project_policy (
  project_id TEXT PRIMARY KEY REFERENCES projects (id) ON DELETE CASCADE,
  policy_json TEXT NOT NULL CHECK (length(policy_json) BETWEEN 2 AND 65536),
  sha256 TEXT NOT NULL CHECK (length(sha256) = 64 AND sha256 NOT GLOB '*[^0-9a-f]*'),
  updated_at TEXT NOT NULL
) STRICT;
