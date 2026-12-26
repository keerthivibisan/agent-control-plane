-- 0020_agent_runs_in: where each agent run started, on the host or in its project's VM (ADR-0043).
--
-- Conventions (as in 0001-0019):
--   * Additive only: one nullable column on `agent_runs`. NULL means the agent never started (a
--     start the app refused, a run that ended first) and every agent stored before 0020; it is
--     never read as `host`, because the app cannot know where an older agent ran.
--   * 'vm' is stored when the agent's launch carried a VM spec, 'host' when it started without
--     one. It records the launch, so it does not change when the project's VM is removed later.
--   * No conversation content (ADR-0009): one word about where the process ran.
--   * Never edit this file after it ships: add a new migration instead.

ALTER TABLE agent_runs ADD COLUMN runs_in TEXT CHECK (runs_in IS NULL OR runs_in IN ('host', 'vm'));
