-- 0028_ticket_type_source: who set a ticket's type, and the lead's reason (ADR-0046 step F).
--
-- Conventions (as in 0001-0027):
--   * Additive only. Nothing is rewritten: every ticket that exists keeps its type and gets the
--     source 'owner' (the DEFAULT), so the lead can never change it (§6.4).
--   * `tickets.type_source`: owner | default | lead. `default`: the owner left the type open
--     ("Let the lead decide") and the app stored `feature`; only then may the standing lead propose
--     a type, and only in the hold of a run. `lead`: the stored type is the lead's proposal, which
--     the owner keeps or changes. The owner's own edit of the type sets `owner` again.
--   * `tickets.type_reason`: the lead's short reason for the proposal (at most 300 characters),
--     text for the owner; NULL unless the source is 'lead'. No conversation content (ADR-0009).
--   * The run's floor playbook is fixed at Start (ADR-0046 §4.4) and is not stored here: this
--     column never changes a run that has started.
--   * Never edit this file after it ships: add a new migration instead.

ALTER TABLE tickets ADD COLUMN type_source TEXT NOT NULL DEFAULT 'owner'
  CHECK (type_source IN ('owner', 'default', 'lead'));

ALTER TABLE tickets ADD COLUMN type_reason TEXT
  CHECK (type_reason IS NULL OR (type_source = 'lead' AND length(type_reason) BETWEEN 1 AND 300));
