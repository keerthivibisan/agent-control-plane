# ADR-0046: Playbooks and lead autonomy

- **Status:** accepted (project owner, in chat, 2026-12-28)
- **Amended 2026-12-28 after review:** the floor (§4.4), the owner's own choice (§2.1, §7.1), the
  graph snapshot and restart (§2.3, §7.5), the rollback (§11), the standing lead's tools (§12) and
  the tool refusals (§6). No code exists yet, so nothing implemented changed.
- **Date:** 2026-12-28
- **Deciders:** project owner (approved the programme in chat, 2026-12-28: "go ahead and make all
  these changes and prepare release with all these changes"); implementing agent (draft)
- **Amends:** ADR-0037 §6 (a run keeps its graph snapshot: a decision can now shrink it, and a
  hold can replace it, see §2 and §7), ADR-0039 ("Runs for" stays, but playbooks per ticket type
  replace most of its uses, see §14), ADR-0044 §7 (the workflow the standing lead supports, see
  §12)
- **Relates to:** ADR-0009 (no conversation content stored), ADR-0013 (guardrails), ADR-0021
  (review loop, ticket branch), ADR-0022 (Full auto), ADR-0023 (editable workflow graphs),
  ADR-0025 (branch guard, publishing), ADR-0027 and ADR-0028 (Checks blocks), ADR-0031 (Codex),
  ADR-0033 (lead messaging), ADR-0038 (failure routing), ADR-0040 (the lead's playbook text),
  ADR-0043 (project VMs), ADR-0044 (the standing lead)

## Context

Today a project has **one** workflow graph (`project_workflow`, version 3, ADR-0037). Every ticket
runs it. ADR-0039 lets an Agent block carry "Runs for" ticket types, so one graph can hold the
blocks of several flows. The lead (one per ticket run, or the standing lead of ADR-0044) follows
the graph: it cannot choose another flow, leave out a block for one ticket, or run a loop again
because the work is not yet right. The standing lead (ADR-0044 §7) supports only one narrow graph
shape: one planner, one helper block, one change reviewer, at most one tester, no research block, no
final reviewer, no Author block and no When arrow. A project is set up on several pages after it is
created: Settings, Harness, Workflow and Lead.

The owner's words (2026-12-28): one lead per project decides where each ticket goes and how it is
processed; each ticket type has a default workflow (a feature goes through behaviour-driven
development, a bug through its own flow); the lead can repeat the workflow to get things right and
decide per ticket whether a tester or a reviewer is used; and all of it is configured when the
project is created, not after.

What must not change: the engine, not the model, enforces limits (ADR-0013). Checks, the host's
sealing and merging, token budgets, round caps, read-only roles and the owner's publishing click
stay rules of the engine whatever the lead decides.

## Decision

### 1. Playbooks

1. A **playbook** is a named workflow: one version 3 graph (ADR-0037) with a name (1 to 40
   characters, unique in the project without regard to case), a description (at most 300
   characters, owner text), the **ticket types** it serves, and a flag `selectableByLead`
   (**default false**: the lead may choose only playbooks the owner marked). A project has at most
   12 playbooks.
2. A project has **exactly one default playbook**. A ticket type maps to **at most one** playbook;
   a type with no mapping uses the default. A playbook may map to no type: then only the owner
   (at Start) or the lead (§6) can pick it.
3. Every playbook passes the same validation as a workflow today (`validateWorkflowGraphV3`,
   including `ticket-type-breaks-workflow` for its own "Runs for" filters). Saving one that does not
   pass is refused as `422 workflow_invalid`, as for the workflow now. A playbook is never silently
   simplified.
4. Playbooks are the owner's. Only the owner's actions (the Workflow page, the setup wizard, the
   API with the CSRF token) create, edit, delete, map or default them. **No lead tool edits a
   playbook, a mapping or a requirement.**
5. Removing a playbook is refused for the default one. Removing a mapped one removes its mappings
   (those types use the default). A run that used it keeps its graph snapshot and the playbook's
   name (§2).

### 2. A run uses one playbook, recorded on the run

1. At Start the server picks the playbook: the owner's choice if the Start request names one
   (`playbookId`; the run's `playbook_source` is then `owner`, and **no hold opens and the lead
   cannot replace it**, §7.1), else the one mapped to the ticket's type, else the default. It applies
   `specialiseForTicket` (ADR-0039) to that graph, validates and compiles it, and snapshots it on
   the run, exactly as today.
2. The run stores `playbook_id`, a snapshot of `playbook_name`, the autonomy mode it started under
   (§3) and who picked the playbook (`owner`, `mapping`, `default` or `lead`). Renaming or deleting
   the playbook later changes nothing in the run's record.
3. A run's graph can change after the snapshot in **two ways only**, both recorded as decisions
   (§9): the lead's choice during the hold (§7), and **shrinking** by `skip_block` (§6). A
   decision never adds a block after the hold, never edits an arrow, and never raises a limit.
   Each change **replaces the run's stored graph snapshot** (the same snapshot a run keeps today)
   in the same transaction as its decision row. `run_decisions` is the record for the owner; it is
   **never replayed**, so a playbook the owner edits later cannot change a run.
4. A restart does not change a run's playbook or graph: the run is recovered as today
   (ADR-0013 §7) from its stored snapshot.

### 3. Lead autonomy, per project

1. The project setting `leadAutonomy` has three values:
   - **`strict`**: the lead follows the run's playbook exactly. The four new tools (§6) are not
     offered. No hold. This is today's behaviour (§10).
   - **`guided`**: the lead may choose the playbook for a ticket (§6, standing lead only), skip
     optional blocks that have not started, and repeat a loop within its cap.
   - **`open`**: Guided, and the lead may also add blocks from the project's other playbooks to the
     run's team during the hold (§8).
2. **Defaults.** A project created by 0.6.0 or later has `guided`. A project that exists when
   0.6.0 is installed keeps `strict` until the owner changes it. This includes a project whose
   setup row does not exist yet and is made later by `ensureSetup`: that path writes `strict`. Only
   the project-creation path of 0.6.0 writes `guided`.
3. The mode is the owner's. It is a field of the project setup (`PUT /api/projects/:id/setup`,
   CSRF) and of the setup wizard (§13). No lead tool and no text in a ticket changes it. A run
   keeps the mode it started under: changing the mode affects the next run, never a run in progress.
4. Autonomy applies to a per-ticket lead and to the standing lead alike, with the differences in
   §6 and §7.

### 4. Required and optional blocks

1. Every **Agent block** has a requirement: `required` or `optional` (`AgentNode.requirement`,
   absent means the role's default). **Defaults: a change reviewer is `required`; every other
   Agent block is `optional`.** The owner may set any Agent block to either value in the playbook
   editor and the wizard.
2. Only an **Agent block** can be skipped. The lead block, gates (Ticket, Plan approval, ticket
   merge, owner merge, Done), **Checks blocks** and the Author block are never skippable: they
   are not agents the lead can leave out, and they carry the owner's checks and routing.
3. A **required** block is never skipped, whatever the autonomy mode, the lead or the ticket
   text say. A skip that would remove a required block as a side effect (§6.2) is refused.
4. **The floor.** A lead's choice of another playbook for a ticket (§6.1) is allowed only if (a) the
   owner marked the chosen playbook `selectableByLead` (default false), and (b) it is **no weaker
   than the floor playbook**. The floor playbook is the playbook mapped to the ticket's type **at
   Start** (the default playbook for an untyped ticket). It is fixed for the run: `classify_ticket`
   (§6.4) never changes it. The chosen playbook is no weaker when it keeps:
   - every **required role** of the floor playbook, as a required block (derived roles, not ids);
   - every **Checks block** of the floor playbook: the same command set at the same placement
     level (change, final) **and the same failure route** (a failure sent to the lead where the
     floor sends it to the owner takes the owner's decision away);
   - the **Author block**, if the floor playbook has one;
   - every **gate** (Plan approval, ticket merge, owner merge, Done) the floor playbook has, and a
     Plan approval that asks the owner stays one that asks (the chosen one is not automatic where
     the floor's is not);
   - **approval modes no looser**, compared role by role (ADR-0021, ADR-0022 order: ask-first
     stricter than approve-edits stricter than Full auto). A role can have several blocks
     (§12.1), so the rule is: **every** block of the chosen playbook is as strict as, or stricter
     than, the **strictest** floor block of its role. A block whose role the floor does not have
     must be as strict as the strictest editing block (helper, tester, Author) of the floor. One
     looser block refuses the choice; it is never enough that some block of the role is strict.

   A lead can therefore pick a bigger or equal flow, never a weaker one (§15.1). The owner's own
   choice at Start is not bound by the floor and opens no hold (§2.1).

### 5. Invariants the lead can never change

These are enforced by the engine, the server and the database. No tool, mode, playbook choice or
ticket text can switch them off. The list is a test target (§Steps, D):

1. **Checks.** Every Checks block of the run's graph runs where the graph puts it; a failing
   required check is a failure the engine routes (ADR-0027, ADR-0038). The lead cannot skip a
   Checks block or mark a check as passed.
2. **Sealing and merging.** Only the host seals a change. Only the lead merges a change into the
   ticket branch, through the engine's merge path. Only the owner's click merges a ticket branch or
   publishes to a remote (ADR-0013, ADR-0021, ADR-0025, ADR-0030). No agent creates, switches,
   commits to, resets or pushes a branch.
3. **Budgets.** Each agent's token budget and the run's soft cost limit (ADR-0013, ADR-0014). A
   decision never raises them, and a repeated loop spends them.
4. **The round cap.** The cap of a rework or When arrow and the run's `maxReworkRounds`. Only the
   owner raises a cap (as today, ADR-0021). The lead can use rounds up to the cap, never above it.
5. **Required blocks** (§4).
6. **Read-only roles.** A role comes from the block's arrows (ADR-0037 §1). The planner,
   researcher, reviewers and the lead stay read-only whatever the lead adds or skips; an added
   block (§8) gets its role from the arrows the engine draws for it, never from the lead.
7. **Approval mode, command allowlist and the branch guard** (ADR-0021, ADR-0022, ADR-0025), and
   **Plan approval**: the plan gate is a gate, not a block, and stays as the playbook has it
   (including Full auto's automatic approval).
8. **Limits of the run**: helper count, depth, the session cap (ADR-0044 §9), and the VM rules
   (ADR-0043): an agent of a VM project runs in the VM only.
9. **Playbooks, mappings, requirements and the autonomy mode** are the owner's (§1.4, §3.3, §4.1).

### 6. New lead tools

The four tools are core contracts (`LeadToolInputs`), offered to the lead (per-ticket or standing)
only in `guided` and `open`. A standing lead's calls carry `runId` as every ticket tool does
(ADR-0044 §5). Every call is checked by the engine against the run's stored state, so a late or
forged call fails. Each accepted call records a decision (§9). `reason` is required, 1 to 300
characters, text for the owner.

1. **`choose_playbook({ playbook, reason })`** (Open also takes `addBlocks`, §8). Only during the
   hold (§7), so only for a **standing lead**. `playbook` is the name or id of one of the project's
   playbooks with `selectableByLead`. Refused if it is unknown, not selectable, fails any part of
   the floor (§4.4: a required role, a Checks block, the Author block, a gate, a looser approval
   mode), no longer fits the run (the hold is closed, or the run's `playbook_source` is `owner`),
   or its graph does not compile for the ticket's type. Choosing the playbook that is already mapped confirms it and closes the hold. A
   per-ticket lead does not exist when this choice is made (its run starts the planner first), so
   it is not offered the tool; its playbook is the mapped one.
2. **`skip_block({ block, reason })`.** `block` is a node id from `view_workflow`. Refused when:
   the block is required, is not an Agent block, has started or finished, is unknown, or its
   **cascade** is not clean. `skipBlocks` (the generalised `specialiseForTicket`) removes what
   depends on the block: arrows, blocks left with no role or input, an orphaned change-level
   Checks block, and a redrawn plan path when the planner goes. The skip is refused if the cascade
   removes a required block or **any Checks block**, changes **a gate's arrows**, or leaves a graph
   that does not validate and compile. **In a standing run `skip_block` also refuses the planner**:
   the plan comes from it or from the lead's own `submit_plan` (§12.1), and a skip must not leave
   the run with no plan path. The run's graph snapshot becomes the shrunk graph (§2.3); the skipped
   blocks stay in the run's record, shown as skipped.
3. **`repeat_loop({ loop, reason })`.** `loop` is the id of a `rework` arrow or a `when` arrow of
   the run's graph (as `view_workflow` lists them). It asks for one more round of that loop, with
   the lead's `reason` quoted as data in the agent's brief:
   - on a **`when` arrow** (ADR-0038) only **after a recorded failure on that route**: the fix turn
     of its target starts with **the last failure context** of that route. With no recorded failure
     the call is refused;
   - on a **`rework` arrow** it is the same round as `request_rework` and **shares its round
     count**: one more rework round of the change, never a second counter.

   Refused when the rounds used are already `min(the arrow's maxRounds, the run's
maxReworkRounds)`, when the loop's source has not run, or when the run is not active. The cap is
   the owner's: this tool never raises it.

4. **`classify_ticket({ ticket, type, reason })`** (step F, built). Only for a ticket whose
   type the owner left to the lead, only during the hold, only a standing lead, and only before
   `choose_playbook` (choosing ends the hold). The owner confirms or changes it (§Steps, F). It
   never changes the run's floor playbook (§4.4).

The tools are defined once, in `@acp/core`, with their Zod input shapes. The Claude Code adapter
(MCP lead tools) and the Codex adapter (`codex app-server` dynamic tools) expose the same
names and schemas from that definition, so a Codex lead has them exactly as a Claude lead has.

### 7. The hold: the lead's decision before anything starts

1. When autonomy is `guided` or `open`, the run is for the standing lead, the standing lead
   serves it, and the owner did not name a playbook at Start (`playbook_source` is not `owner`),
   the run is created with an open **hold**. A hold is a flag on the run state, not a
   new run status: the status stays as today.
2. While the hold is open the engine starts **no agent of the run**. The run page says "Waiting for
   the project lead to choose how to process this ticket", with the playbook that applies if the
   lead does not choose.
3. The standing lead's first turn (woken by `run_started`, ADR-0044 §3) reads the ticket, the
   playbooks (with their descriptions and required blocks) and the run, and calls
   `choose_playbook`. **While the hold is open the engine accepts no other tool of the run than
   `choose_playbook` and `view_workflow`** (no `submit_plan`, no `skip_block`, no agent tool), and
   the owner cannot decide a plan: a plan or a skip made now would refer to a graph the choice
   replaces. `skip_block` works once the hold has closed ("choose the playbook first; skip blocks
   after").
4. The hold closes, and the agents start, on the first of: the lead's `choose_playbook`; the
   owner's "Start with <playbook>" button (`POST /api/runs/:id/playbook`, CSRF, may name another
   playbook); the lead being switched off or no longer serving; or the **hold limit**
   (`PLAYBOOK_HOLD_MS`, 10 minutes). On the last three the run proceeds with the playbook it was
   created with, and the decision records who or what closed the hold (`owner`, `lead-off`,
   `timeout`).
5. A turn that is interrupted leaves the hold open; its events return to the queue as in
   ADR-0044 §3, and the hold limit bounds the wait. **A choice the lead already made is in the
   run's snapshot (§2.3) and stands after a restart.** After a restart no hold is open: a held
   run keeps its hold, marked **recovered**, and waits for the owner's Continue
   (`POST /api/runs/:id/continue`), which starts the playbook in the snapshot (the lead's choice if
   it was accepted, else the one the run was created with). The hold's briefs are stored with the
   snapshot (made from the ticket's own text, which the app already stores) so Continue can start
   the run. A recovered hold takes no choice from the lead, no limit runs, and nothing starts by
   itself; a `hold-closed` decision with the label `restart` is recorded once. A hold stored
   without its briefs (a run kept by an older version) cannot be continued: a restart drops it like
   any interrupted run, and Continue refuses an empty lead brief. **Stop all clears an open or
   recovered hold** and records a `hold-closed` decision with the label `stopped`; a choice, a
   close and Continue are refused on a stopping or ended run.
6. **The hold's time does not count toward `runTimeoutMs`**: the run's clock starts when the hold
   closes.
7. A project in `strict`, a per-ticket lead, a project whose lead is off, and a run whose
   playbook the owner named at Start have **no hold**: the run starts at once, as today.

### 8. Open mode

In `open`, `choose_playbook` also takes `addBlocks`: up to 4 ids of Agent blocks from the project's
**other** playbooks. The engine builds the team and nothing else:

1. Only blocks whose derived role is a helper (`worker`), a tester or a final reviewer can be
   added. A researcher, a planner and a change reviewer come with the chosen playbook only.
2. The engine attaches an added block with arrows it draws itself, never from the lead's text: a
   helper by an `implement` arrow from the lead and a `review` arrow to the chosen playbook's
   change reviewer; a tester by a `test` arrow from the ticket merge; a final reviewer by a
   `flow` arrow in the final chain. An added block keeps its own provider, model, effort,
   description and requirement from the playbook it came from. Its **approval mode is the
   stricter of its own and the strictest mode the base playbook has for its role** (§5.7); for a
   role the base playbook does not have, the strictest mode of the base playbook's editing blocks
   (helper, tester, Author). So an added block never makes the run looser.
3. The result is validated and compiled like any graph. A result that does not pass is refused
   with the validator's issues, and the lead may try again within the hold.
4. Every required block of the base playbook stays. The helper count, depth and budgets of §5
   apply to the added blocks. Added blocks are recorded as decisions.

### 9. Recording the playbook and every decision

1. **`run_decisions`** (a table, one row per decision): run id, a per-run sequence number, kind
   (`playbook`, `skip`, `repeat`, `classify`, `hold-closed`), who decided (`lead`, `owner`,
   `app`), the subject (a playbook id and name, a block id and label, a loop id), the lead's
   `reason` (at most 300 characters, control characters refused), and the time. It is deleted with
   its run.
2. **The run page** shows the playbook (name, who picked it) and the list of decisions in order.
   The live graph greys a skipped block and says why. The decisions notify the page through the
   existing `runs-changed` notice.
3. **Plan approval** shows the playbook, who chose it and why, the skipped blocks with their
   reasons, and the autonomy mode the run started under, next to the plan. The owner approves the
   plan and the way it will run in one decision. In Full auto the plan approves itself as today;
   the decisions are still recorded and shown after. This covers what the standing lead decided in
   the hold. **A per-ticket lead starts after plan approval, so its skips come later: they are shown
   on the run page and in the ticket's Conversation after the approval, not in the approval view.**
4. **The ticket's Conversation** gets one `system` comment line per decision (kind `system`
   exists), such as "The lead chose the Bug fix playbook." The reason stays on the run page and in
   the plan approval view.
5. The standing lead's brief says which playbook and decisions a run has (the lead's playbook text
   of ADR-0040 for the run's graph, plus the list of decisions).
6. **ADR-0009.** The `reason` is short text the lead writes for the owner, like an agent's note
   (ADR-0026 §3). It is not a transcript, not reasoning and not tool input. It is capped, visible,
   and removed with the run. Logs carry decision kinds, ids and counts only, never a reason.

### 10. Strict reproduces today exactly

In `strict` a run is the run of 0.5.0:

1. No hold, none of the four tools is offered (`managedToolNames` and the tool bridge omit them),
   no `required` rule is read, no `skipBlocks`.
2. The run's graph is the graph the project had. For an existing project that is its one workflow
   as the default playbook (§11), with no mappings, so every ticket type resolves to it. A project
   whose stored graph is version 1, or that has none, has no materialised playbook yet and keeps
   computing its graph at each Start from the project's current approval mode, as 0.5.0 does (§11.2).
   The snapshot is value-equal to the one the 0.5.0 code builds.
3. Differences are additive records only: `playbook_id`, `playbook_name`, `lead_autonomy`, and a
   `playbook` decision row on the run page. Nothing changes the engine's moves.
4. Tests (step D) run every golden trace and graph-correctness test of 0.5.0 through the
   playbook path and expect the same traces, plus a differential test that builds each template's
   run through the old and the new path and compares the snapshots with deep equality.

### 11. Migration of an existing project

1. A new migration creates the playbook tables. It does not touch `project_workflow`.
2. **Materialisation** applies only to a project with a **stored version 2 or version 3** graph:
   after migrations at start-up and again on a project's first read, in one transaction and
   idempotently, it creates the playbook "Default workflow" from that graph (version 2 migrated to
   version 3 in code, ADR-0037 §6). Lossless, with no mapping and no requirement set. A project
   with a **stored version 1 graph, or no stored graph**, is **not** materialised: its node approval
   modes depend on the project's approval mode, which the owner can change in Setup, and 0.5.0 builds
   its graph again at each Start with the current mode. It keeps doing so (Strict stays exact,
   §10) until the **owner first saves a playbook** (on the Workflow page, in the wizard, or by
   `PUT` on a workflow route). That first save writes the default playbook from the graph computed
   at that moment, with the project's mode at that moment, and from then on the playbook is the
   graph.

   **Before materialisation** (a version 1 project, or one with no stored graph), the project
   has one **computed** default playbook: the graph built per Start as in 0.5.0. It counts as the
   project's default for §1.2, for the floor (§4.4) and for `choose_playbook` (§6.1). Any playbook
   write (create, update, ticket-type mapping, default change) first materialises the computed
   default, with the project's current approval mode, in the same transaction, so a project never
   has zero or two defaults.

3. **Routes.** The three workflow routes keep working for one release and never write
   `project_workflow` again:
   - `GET` and `PUT /api/projects/:id/workflow-graph` read and write the default playbook (before
     the first playbook exists, `GET` returns the computed graph as today, and `PUT` is the first
     save of item 2);
   - `GET` and `PUT /api/projects/:id/workflow` (the version 1 shape, `routes/workflow.ts`) convert
     as today (`migrateWorkflowV1ToV3` with the project's mode) and `PUT` saves the converted graph
     as the default playbook, as the first save of item 2;
     once any playbook exists, both answer 409 `workflow_is_graph`, as over a graph in 0.5.0
     (ADR-0023 §9 holds: an older page never reads a stale setup or overwrites a graph);
   - `POST /api/projects/:id/workflow-graph/validate` writes nothing and is unchanged.

   The `project_workflow` rows are **left untouched** in 0.6.0 (not written, not deleted) and
   **dropped by a later ADR**, after the proxy routes go.

4. **Rollback.** There is no downgrade in place: the migration runner refuses a database with an
   applied migration it does not know (`migration_unknown_applied`), so 0.5.0 does not open a
   0.6.0 database. To go back, restore the pre-upgrade backup (START.md). **Work done after the
   upgrade is lost**: playbooks, mappings, runs, decisions, tickets and comments.
5. `leadAutonomy` is `strict` for every project row that exists at the migration (the column
   default), as §3.2 says. "Runs for" filters inside the graph are carried over unchanged.

### 12. The standing lead supports any playbook (ADR-0044 §7 amended)

1. `projectLeadFlowIssues` shrinks to what cannot work: no lead block, an Agent block without one
   role (`agent-without-role`, `agent-mixed-roles`), and a graph the validator refuses. Research
   blocks, several helper blocks, final reviewers, testers, the Author block, When arrows and
   several planners are supported. To make that true the standing lead's tool set gains two
   **run-scoped** tools in step B, each taking `runId` like the other ticket tools: **`submit_plan`**
   (a graph with no planner, or with its planner left out, has the lead write the plan) and
   **`reroute_fix`** (a When arrow whose target is the lead, "Lead decides", and a fix the lead
   moves). Both go to the engine's existing handlers, which check the role and the run state as for
   a per-ticket lead. The review loop's `ask_owner` stays out: in a standing turn `ask_owner` is the
   durable question of ADR-0044 §5.
2. Each fact these blocks add reaches the lead as an existing event kind with its own source key,
   so no new event kind and no migration is needed (`kind` is validated in Zod, not by a database
   check): research finished and fix finished as `specialist_finished`, a failed test run as
   `checks_failed`, a routed fix and a posted final review as `handover_milestone`.
3. Two limits of ADR-0044 stay: the standing lead never gives a specialist the tool that starts
   one, and one ticket runs per project at a time.
4. The Lead page's "not supported" list shows only the true impossibilities. A one-click "Use a
   lead-ready template" on the Lead page (step B) replaces a graph that the lead cannot serve.

### 13. The setup wizard

At project creation the app opens a wizard, and Settings can reopen it. Steps: folder; where it
runs (host, or VM with memory and the network allowlist); checks (the harness); team (a provider,
model and effort for each role: researcher, planner, helper, reviewer, tester); playbooks per
ticket type (from templates built with the team's choices); the lead (on or off, autonomy, which
blocks are required). **Every step can be skipped, and a skipped step keeps today's defaults.** The
wizard adds **no authority and no new setting of its own**: each step calls the routes that exist
for that setting, with the same checks and the same CSRF token. The Lead step cannot switch the
lead on for a project without a VM, as now. The wizard stores which steps are done so a reopened
wizard resumes there.

### 14. What happens to ADR-0039 "Runs for"

"Runs for" stays in the contract and keeps working **inside a playbook**: the graph of a
playbook is specialised for the ticket's type before the lead decides anything, so a block
excluded for a type is gone before any skip. It is no longer the way to give a bug its own flow:
mapping the type to its own playbook is. The BDD template is offered as a playbook for features
(the wizard maps `feature` to it), and the bug flow as its own playbook. A migrated project keeps
its filters. No filter is removed or rewritten in 0.6.0. A later ADR may deprecate "Runs for" once
the owner has moved flows to playbooks.

### 15. Security

1. **A lead choosing a weaker playbook.** Only among the owner's playbooks marked
   `selectableByLead` (default false), and only when the floor (§4.4) holds in full: it cannot
   drop a required role (in particular the change reviewer), a Checks block, the Author block or a
   gate, and it cannot loosen an approval mode. Required blocks are never skipped. Checks blocks
   are never skipped, and a skip whose cascade would remove one is refused. The merge and publish
   rules (§5.2) do not depend on the playbook. Every choice is a recorded decision the owner sees.
   The standing lead's choice of playbook (made in the hold) and the skips it makes once the hold
   has closed, while the run still plans, are shown in the plan approval before the plan is
   approved (in Full auto, after); a skip made later, and a per-ticket lead's skips, are shown on
   the run page after the approval (§9.3). The owner's own choice at Start is never overridden (§2.1). An owner who wants
   no choice sets `strict`, or leaves `selectableByLead` off.
2. **Prompt injection in a ticket.** A ticket's title and description reach the lead quoted as
   data (ADR-0044 step 6). Whatever they say, the lead can only call the tools of ADR-0044 §5 and
   of this ADR (the run-scoped ticket tools, `submit_plan` and `reroute_fix` from step B, and the
   four tools of §6), and the engine judges each call by the rules above, not by the text that prompted it: unknown or unselectable
   playbooks, the floor, required blocks and caps all refuse. The ticket cannot change the
   autonomy mode, a playbook or a requirement (§1.4, §3.3); the lead has no tool for them. In `open`
   the worst a hostile ticket can do is attach up to 4 helper, tester or final-reviewer blocks the
   owner already defined, with the engine's own arrows and limits. `classify_ticket` (step F) is
   confirmed or changed by the owner, and an owner-set type is never changed by the lead. Free text
   of the lead (`reason`) reaches other agents only quoted as data.
3. **The owner's required blocks.** Setting a block `required` is the owner's way to say "never
   without this". It holds in every autonomy mode, for a per-ticket lead and the standing lead,
   for a Claude lead and a Codex lead, and in Open's composition.
4. **No new execution surface.** Playbooks are graphs, not code. No tool runs a command, writes a
   file, edits a graph or reaches a network. The decision tools change the run's graph only
   through the pure `skipBlocks` and the validator.
5. **Stored text** is capped, visible to the owner and removed with the run (§9.6). Nothing in
   this ADR adds a runtime network call.

### 16. Codex parity

1. The tool definitions come from one place (§6), so the names, input schemas and refusals
   match for both providers. A test compares the tool set the Claude Code adapter and the Codex
   adapter offer a lead in each mode.
2. A Codex lead (a per-ticket lead on Codex, or a standing lead whose provider is Codex) gets the
   same tools in the same modes, and the engine's checks do not depend on the provider.
3. A provider whose adapter has no lead tools (`capabilities.leadTools` false) cannot be a lead in
   `guided` or `open`: the run refuses at Start with a plain sentence, as it does for a lead
   without tools today. In `strict` nothing changes.
4. Added blocks (§8) keep their own provider, so an Open run can mix Claude and Codex agents like
   any run (ADR-0031).

## Implementation steps

Each step is its own branch from `origin/dev` and its own pull request, with the project's gate.
C, D, E and F depend on each other and are stacked (the programme's rule: a dependent step starts
from the previous step's branch and is merged in order). Migration numbers are the next free ones
when a step lands (dev ends at 0025 today); the numbers below are the plan.

### A. This ADR (docs only)

Amendment notes on ADR-0037, ADR-0039 and ADR-0044, and the index.

### B. The standing lead supports any playbook (§12)

- **Contracts.** `projectLeadFlowIssues` returns only the true impossibilities. The lead's event
  mapping (`milestonesOf`) covers research, fix and final-review facts (§12.2). The turn brief
  lists the workflow with the ADR-0040 playbook text. `STANDING_LEAD_TICKET_TOOL_NAMES` and
  `StandingLeadToolInputs` gain run-scoped `submit_plan` and `reroute_fix` (§12.1), offered by the
  Claude Code and the Codex adapter from the same core definition.
- **Migration.** None.
- **API.** `ProjectLeadDto.flowIssues` shrinks. A new `POST /api/projects/:id/lead/template`
  (CSRF) applies a lead-ready template to the project's workflow, after the page's confirmation,
  refused while a run is open (`409 project_busy`).
- **UI.** The Lead page lists only real issues and has "Use a lead-ready template".
- **Tests.** One test per newly supported shape (researcher, several helper blocks, final
  reviewer, Author with a When arrow, two testers) through the wake loop with fake agents; a plan
  from the standing lead's `submit_plan` in a graph with no planner; a `reroute_fix` of a fix
  along a When arrow; adapter contract tests that both providers offer the same standing tool
  names and schemas; the flow-issues unit tests; the page tests; events keep their source keys.
- **Risks.** Longer runs strain the 5-minute turn limit and the one-ticket rule; a fact mapped to
  an old event kind may read oddly (the brief names the key). The template button replaces a
  workflow: it asks first and is refused while a run is open.

### C. The playbooks library (§1, §2, §11)

- **Contracts.** `@acp/core`: `PlaybookSchema`, the mapping, `AgentNode.requirement` (read and
  written here, enforced in D), `skipBlocks` (the generalised `specialiseForTicket`, pure),
  `StartTicketRequest.playbookId`, `RunDto.playbook`.
- **Migration.** 0026: `project_playbooks` (id, project id with cascade, name, description,
  graph JSON, `selectable_by_lead`, `is_default`, timestamps; unique name per project; one default
  per project by a partial unique index; `selectable_by_lead` defaults to 0) and `project_playbook_types` (project id, ticket type,
  playbook id; **primary key (project id, ticket type)**, so a type has one playbook), plus
  `orchestration_runs.playbook_id`, `playbook_name` and `playbook_source`. No change to
  `project_workflow`.
- **API.** `GET` and `POST /api/projects/:id/playbooks`, `GET`, `PATCH` and `DELETE
/api/projects/:id/playbooks/:playbookId`, `PUT /api/projects/:id/playbooks/:playbookId/types`,
  `POST /api/projects/:id/playbooks/:playbookId/default`; `POST /api/tickets/:id/start` takes
  `playbookId`; the three workflow routes proxy the default playbook as §11.3 says.
- **UI.** The Workflow page becomes a list of playbooks (name, ticket types, default, required
  count) with the canvas for the selected one; Start offers a playbook choice when the project has
  more than one.
- **Tests.** Repository tests (mapping uniqueness at the database, one default, cascade, name
  rules); materialisation of stored v2 and v3 graphs (lossless, idempotent, concurrent), and **no**
  materialisation of v1 and missing rows (a changed project approval mode still changes the next
  run's graph until the first save); the three routes' proxy behaviour; the differential test of
  §10.4; route tests with CSRF; page tests.
- **Risks.** Two sources of truth for a while (`project_workflow` and the default playbook): the
  proxy and "never written again" keep one. The old rows stay until a later ADR drops them. A mapped type with a playbook the type cannot run is
  caught by the validator on save.

### D. Required and optional blocks and the autonomy modes (§3 to §10)

- **Contracts.** `LeadAutonomySchema`, `ProjectAgentSetup.leadAutonomy`, the requirement rules
  (`requirementOf`, `requiredRoles`, the floor), the four tool schemas (`classify_ticket` is
  declared in F), `RunDecisionDto`, the run-state hold.
- **Migration.** 0027: `project_setup.lead_autonomy` (default `strict`), `orchestration_runs.lead_autonomy`,
  and `run_decisions`.
- **API.** `PUT /api/projects/:id/setup` takes `leadAutonomy`; `GET /api/runs/:id/decisions`;
  `POST /api/runs/:id/playbook` (the owner closes the hold); the plan approval DTO carries the
  playbook, the decisions and the skipped blocks.
- **Engine.** Hold and its limit (no hold when `playbook_source` is `owner`; the hold's time does
  not count toward `runTimeoutMs`); `choose_playbook`, `skip_block`, `repeat_loop` as engine
  commands with the refusals of §6, writing the run's snapshot and the decision in one transaction;
  `skipBlocks` on the snapshot (refusing a cascade that removes a Checks block or changes a gate's
  arrows, and refusing the planner in a standing run); Open's composition (§8, stricter approval
  mode). Lead tools on both adapters.
- **UI.** The lead autonomy control (Settings and the Lead page), the requirement switch on a
  block, the run page's decisions and skipped blocks, the plan approval view, the owner's "Start
  with" button.
- **Tests.** Strict: all 0.5.0 golden traces and the differential test. Guided and Open: each
  tool's accepts and every refusal (required, started, unknown, cap, hold closed, strict, owner's
  Start choice, `repeat_loop` on a `when` arrow with no recorded failure, `repeat_loop` on a
  `rework` arrow sharing `request_rework`'s count), **one refusal test for each part of the
  floor** (§4.4: a missing required role; a missing Checks block; a Checks block with another
  command set or placement level; a missing Author block; a missing gate; a looser approval mode
  on one role; a playbook not marked `selectableByLead`), the floor staying fixed when
  `classify_ticket` changes the type, skips whose cascade removes a Checks block or changes a gate,
  the planner skip refused in a standing run, an Open-mode block taking the stricter approval mode;
  the invariants of §5 one by one (a forged call cannot skip a Checks block, raise a cap, add a
  non-helper role, or merge); the hold's four ways to close, a restart after an accepted choice
  (the snapshot stands) and a restart during the hold; Claude and Codex tool
  parity; decisions recorded once and deleted with the run; adversarial cases (ticket text asking
  to skip the reviewer or to switch the mode) added to `docs/testing/adversarial.md`.
- **Risks.** The engine's graph is no longer fixed after the snapshot: the shrunk or chosen graph
  is stored as the run's snapshot, so a restart reads it back and never replays decisions (tested).
  The hold delays a standing-lead run by
  one turn (bounded by 10 minutes). Open raises the surface: it is off unless the owner picks it,
  and bounded by §8.

**Implementation note (step D, built on `feature/factory/lead-autonomy`).** Built as written, with
these points the text above leaves open or where the build differs:

- **Three tools, not four.** `classify_ticket` stays for step F, as the contracts line says.
- **Where the rules live.** The floor (`floorIssues`), `skipBlocks`, `composeOpenTeam`, the tool
  sets by mode (`standingLeadToolsFor`, `managedToolNames`) are pure functions in `@acp/core`; the
  hold, `choose_playbook`, `skip_block` and `repeat_loop` are engine commands in
  `@acp/orchestrator`; both adapters take their tool lists from core, so Claude and Codex cannot
  disagree. The server builds the playbook choice (`createHoldPlanner`) and persists the snapshot,
  hold and decisions in the same transaction as the command (`orchestration_runs.limits` JSON and
  `run_decisions`; migration 0027).
- **Restart during the hold.** The run keeps its hold, marked recovered, with its briefs stored in
  the snapshot; the run page shows "Continue", which starts the playbook in the snapshot (tested).
  A `hold-closed` decision with the label `restart` is recorded once. A restart after an accepted
  choice reads the stored snapshot (tested).
- **`repeat_loop`.** On a rework arrow it shares `request_rework`'s round count and cap; on a When
  arrow it needs a failure recorded for that arrow in this process (in memory, lost on a restart).
- **Skipped blocks on the run page** are listed in the decisions panel as struck-through names, not
  greyed nodes on the canvas: the run's graph is the shrunk graph, so the skipped block is no
  longer a node of it.
- **Detecting a lead that no longer serves the run** (switched off, or a provider without lead
  tools) happens in the sweep, so the hold may outlast the switch by one sweep.
- **New projects stay `strict`** (every creation path writes it) until step E's wizard.
- **Mutation check.** The floor (each part), the skip rules and the hold's guards were each
  mutated and killed by a test; three survivors found a missing test each and were closed.

### E. The setup wizard (§13)

- **Contracts.** `ProjectAgentSetup.setupProgress` (the steps done); no other contract. Template
  to playbook helpers (BDD for features, a bug flow, a standard flow).
- **Migration.** 0028: `project_setup.setup_progress`.
- **API.** No new authority: the wizard calls the existing routes. `PUT /api/projects/:id/setup`
  takes `setupProgress`.
- **UI.** The wizard at creation and in Settings; each step skippable; the Lead step shows why the
  lead cannot be switched on.
- **Tests.** Skipping every step gives today's defaults exactly (a created project equals a
  project made by 0.5.0 plus `guided`); each step calls its route and shows its refusals; resume
  works; page tests.
- **Risks.** A half-finished wizard leaves a project partly set up: every step is saved on its own,
  and the progress says what is left.

### F. Ticket classification (§6.4)

- **Contracts.** `Ticket.typeSource` (`owner`, `default`, `lead`), `classify_ticket`,
  `CreateTicketRequest.type` becomes optional without a default value in the schema (the server
  still stores `feature` and marks the source `default`).
- **Migration.** 0028 (the number of the next free migration when step F was built; step E's
  `setup_progress` migration was not built before it, so the number moved from 0029 to 0028):
  `tickets.type_source` (existing rows `owner`) and `tickets.type_reason` (the lead's reason,
  `NULL` unless the source is `lead`; 1 to 300 characters; the ADR first listed only the source).
- **API.** `POST /api/tickets/:id/type/confirm`; the ticket's type edit sets the source to
  `owner`.
- **Rules.** The tool works only for a ticket whose source is `default`, only in the hold, and
  only for a standing lead; it sets the type and the source `lead` and records a decision. **The
  run's floor playbook is fixed at Start** (the playbook mapped to the ticket's type at Start, or
  the default playbook for an untyped ticket, §4.4), so the proposed type never lowers the floor;
  it only informs the lead's `choose_playbook`. **At Start, a ticket whose `type_source` is not
  `owner` (`default`, or `lead` until the owner keeps or changes it) resolves its floor and its
  "Runs for" specialisation as an untyped ticket does: the default playbook, with every block
  running; once Keep or Change makes the type the owner's, it counts from the next Start.** The
  owner's later change of the type applies to the next run, and the page says so.
- **UI.** The New ticket dialog offers "Let the lead decide" when autonomy is not `strict` and the
  lead is on; the ticket page shows "Type proposed by the lead", its reason, Keep and Change.
- **Tests.** Refusal for an owner-set type, outside the hold, for a per-ticket lead and in `strict`;
  an owner change after the hold leaves the run's playbook alone; adversarial ticket text.
- **Risks.** A wrong classification cannot weaken the run: the floor (§4.4) stays the playbook
  mapped at Start, so a feature the lead calls a `chore` still has the feature flow's required roles,
  Checks blocks, gates and approval modes at least, and the owner sees the choice at plan approval.

**Implementation note (step F, built on `feature/factory/classify-ticket`).** Built as written, with
these points the text above leaves open or where the build differs:

- **Order inside the hold.** The lead must call `classify_ticket` before `choose_playbook`:
  choosing closes the hold, and the tool is refused after it (and in a strict project, and for a
  run's own lead, which has no hold). The hold brief tells the lead so, and tells it not to call
  the tool when the owner set the type (the stored source decides, never the ticket's text).
- **The reason is stored with the ticket.** `tickets.type_reason` holds it so the ticket page can
  show it; the decision row keeps it too. Both are text for the owner, never logged.
- **One proposal per ticket.** A second call is refused while the source is `lead`: the owner
  keeps or changes the first. The write is one conditional update (source must still be
  `default`), so a type the owner sets in the same moment wins.
- **Edits.** The owner's `PATCH` of the type sets the source to `owner` only when the type differs
  from the stored one, so saving a form that did not touch the type does not take the choice away
  from the lead. **Keep** (`POST /api/tickets/:id/type/confirm`) is refused with 409
  `no_type_proposal` unless the source is `lead`.
- **The floor never moves.** The run's graph is prepared at Start from the type the ticket had
  then; a classification in the hold, or an owner change later, is stored on the ticket and applies
  to the next run. A test checks that the run's playbook, graph snapshot and decisions are the same
  before and after an owner change.

### G. Release 0.6.0

After the owner merges A to F and the standing-lead fixes: CHANGELOG, README status, START.md
upgrade notes, release record. Not part of this ADR's decisions.

## Alternatives considered

- **Keep one graph with "Runs for" only (ADR-0039).** No new storage, but one graph cannot hold two
  different flows cleanly (a bug flow and a feature flow share a canvas), and the lead has nothing
  to choose from. The owner asked for a default flow per type. Kept as a feature inside a playbook.
- **The lead builds any graph itself.** The most flexible, and the least safe: the engine could not
  say in advance what a run does, and a hostile ticket could shape the team. Open mode keeps
  the flexibility the owner asked for ("build the team") inside blocks the owner defined and arrows
  the engine draws.
- **Autonomy per ticket or per playbook.** More control, more to configure at creation. The owner
  asked for one setting per project; a playbook is choosable by the lead only when the owner marks
  it `selectableByLead`, and a block can be `required`.
- **A queue of decisions after the plan.** Choosing the playbook after the plan is approved is
  too late: researchers and planners have run by then. The hold decides before anything starts.
- **A per-ticket lead choosing a playbook.** That lead does not exist when the choice matters. It
  gets `skip_block` and `repeat_loop`, and the mapped playbook.
- **Store playbooks in `project_workflow` as a JSON array.** No new tables, but no database
  rule that a type maps to one playbook or that a project has one default. Separate tables hold both.
- **Migrate in SQL.** Version 1 and 2 workflows need code to become version 3 (ADR-0037 §6), so
  materialisation is in code.
- **Required means "do not skip" only for the change reviewer.** Simpler, but the owner asked to
  configure required blocks at creation: any Agent block can be required.

## Consequences

- A project has a library of workflows and a default per ticket type, and the lead can use them
  without any new right over checks, merges, budgets or caps.
- The run's graph is no longer fixed for its whole life: it can be replaced during the hold and
  shrunk after. Every change is a recorded decision and is stored as the run's new snapshot, so
  recovery after a restart reads the snapshot and does not replay decisions.
- Existing projects behave as before until the owner changes the mode. `strict` is the safe mode
  and the migration default.
- The standing lead can serve any playbook, so its supported list is gone. Longer runs and one
  more turn at run start use more of the session budget.
- The Workflow page, Settings, the Lead page, the run page, the plan approval and the ticket page
  change; the engine gains a hold, three commands and `skipBlocks`; the lead tool set grows, in
  both adapters, by the standing lead's run-scoped `submit_plan` and `reroute_fix` (step B), by
  `choose_playbook`, `skip_block` and `repeat_loop` (step D) and by `classify_ticket` (step F).
- Four migrations (0026 to 0029 as planned; as built so far 0026, 0027 and 0028), each additive. There is no downgrade in place: going back to
  0.5.0 means restoring the pre-upgrade backup and losing the work done after the upgrade (§11.4).
- To revisit: whether "Runs for" can be deprecated (§14); whether the per-ticket lead needs a way
  to choose a playbook; whether the hold limit should be a setting; whether `required` should
  extend to Checks blocks the owner wants the lead to be able to skip (today never skippable).
