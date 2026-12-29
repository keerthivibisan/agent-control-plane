# ADR-0044: The standing project lead

- **Status:** accepted (2026-12-24); steps 1 to 6 implemented (step 6 on 2026-12-27, with two
  differences from the text of §3 and §4: see "Step 6" below)
- **Amended 2026-12-28 by [ADR-0046](0046-playbooks-and-lead-autonomy.md):** the standing lead
  serves any playbook, so the list of supported graph shapes in §7 shrinks to true impossibilities
  (§12 of ADR-0046; implemented, see "Step B" below). In Guided and Open autonomy it also decides
  the playbook in a hold before the run starts (§7 of ADR-0046). The hold is not implemented yet.
- **Date:** 2026-12-24
- **Deciders:** project owner (decisions in chat, 2026-12-24, who then asked the lead to proceed); implementing agent (draft)
- **Relates to:** ADR-0043 §8 and §9 (project VMs, the standing lead), ADR-0009 (no conversation
  content stored), ADR-0013 (guardrails), ADR-0015 (the owner and lead chat), ADR-0025 (branch
  guard), ADR-0033 (lead and agent messaging), ADR-0036 (removing a project), ADR-0038 (failure
  routing)

## Context

ADR-0043 §8 says each project has one standing lead whose memory, queue and pending questions live
in host SQLite, and that a lead session starts only on an event. It does not say how. Today the
lead is a per-ticket, per-run agent: it lives as long as the run, keeps its context in one long
process, and forgets everything when the run ends. Its tools act on "the current run", and the
questions that specialists ask it are held in memory only (ADR-0033).

A standing lead needs four things the app does not have: a stored identity and memory that outlive
a run, a queue of things to tell it, a short session per wake-up instead of one long process, and
a rule for what happens when a session ends without finishing.

Codex drafted the design and the owner decided on 2026-12-24 (see Decision). This ADR records the
decisions, the one exception to ADR-0009 that they need, and the stored shapes. It is delivered in
steps (§8). The first step stores and shows state. **Steps 1 to 3 start no lead session**: the
scheduler of step 3 (§9) gates the sessions ACP already starts, and the lead's own turns come with
step 4.

## Decision

1. **A stable lead per project, fresh sessions, SQLite as the authority.**
   - A project has at most one lead record. It is made when the owner first switches the lead on
     (or edits something of it); looking at the lead never makes one.
   - Continuity is the host database: notes, open questions, the event queue and the turns. A
     session does not resume a provider conversation. Each turn starts a fresh session and is told
     what the app knows. Provider resume is never needed for correctness.
   - The run-specific lead of today stays as the lead's execution identity inside one run. An
     engine agent id is never reused across runs.

2. **A narrow exception to "no conversation content stored" (ADR-0009).**
   - The app stores three kinds of short text, all visible to the owner, who can read, edit and
     delete each one:
     - **notes**: what the lead wants to remember about the project. At most 1000 characters each,
       at most 40 notes, and at most 8 KiB (8192 UTF-8 bytes) for all of a project's notes
       together. A note records the ids of the ticket, run or comment it came from (at most five),
       never a path or a quote;
     - **questions**: a question from a specialist or the lead for the owner or the lead. At most
       1000 characters, at most 20 open at once; a 21st is refused, never silently dropped. The
       app keeps the newest 50 closed ones;
     - **answers**: at most 2000 characters, stored with the question and whether the answer
       reached the agent that asked (`pending`, `delivered`, `undeliverable`).
   - The app stores no transcript, no reasoning, no raw tool input or output, no provider text and
     no event message. An **event** stores its kind, the run and ticket ids and a stable source key
     (for example `agent-run:<id>:finished`); the lead reads the facts from the authoritative
     records when its turn starts.
   - The caps are checked in core (Zod), in the repositories and in the database (CHECK and
     triggers on insert and on update; a row cannot move to another lead; the open-question limit
     and the closed-question retention are database rules), so no write path can pass them.
     Links between rows are held too: a run belongs to its ticket and project, and the agent that
     asked a question or serves a turn belongs to that run. A note longer than the cap is two notes.
   - Control characters other than a line break and a tab are refused in all of this text.
   - Logs carry ids, counts and flags only (docs/security.md §2.5), never this text.
   - Removing a project removes all of it with the project (ADR-0036). Deleting a run or a ticket
     removes the events, questions and start requests that name it.

3. **Events, turns and the lifecycle.**
   - An **event** has a kind: `run_started`, `plan_decided`, `specialist_question`,
     `specialist_finished`, `checks_failed`, `review_failed`, `owner_reply` or
     `handover_milestone`. It gets a per-lead sequence number and a unique source key; recording
     the same key twice records one event, so delivery is at least once and recording is exactly
     once. An event is `queued`, `claimed`, `handled`, `dropped` (a redundant notification the lead
     need not see) or `blocked`.
   - A **turn** is one short session serving the events of **one run**. Claiming works in one
     transaction: take a bounded batch (at most 20 events) of one run's queued events, mark them
     `claimed` (one try used) and create the turn. A partial unique index allows one active turn
     per lead, so of two racing claims one wins.
   - The turn's state is separate from the run's outcome:

     | Turn state    | Meaning                                                 |
     | ------------- | ------------------------------------------------------- |
     | `ready`       | events claimed, no session yet                          |
     | `running`     | a session works on the turn                             |
     | `yielding`    | the session called `yield_lead`; the app is applying it |
     | `yielded`     | the turn ended with an accepted yield                   |
     | `interrupted` | the turn ended without an accepted yield                |

     What the owner sees for the lead as a whole is `idle` (no turn, or the last turn yielded),
     `ready`, `running`, `yielding` or `interrupted` (the last turn was interrupted and nobody has
     continued). A yielded turn does not mean the run succeeded, asked for review or ended.

   - An exit, error, timeout or end of stream without an accepted yield is an **interrupted**
     turn. Success is never inferred from a process that ended quietly. The turn's events go back
     to the queue. An event that was claimed three times without being handled becomes `blocked`
     and shows to the owner as such; the owner's Continue puts it back with its tries reset.
     (Step 6: `POST /api/projects/:id/lead/continue` and the Continue button on the Lead page.)
   - A late call from an old turn cannot touch the next one: a turn has a generation, a state and
     its run, and every call is checked against them.

4. **One ticket at a time (v1).**
   - With the lead on, a project admits **one ticket** from its Start click until the owner
     finishes or discards it. Further Start clicks wait in a queue, oldest first, and are admitted
     one by one. A database index allows one `admitted` request per lead and one `queued` request
     per ticket.
   - Reaching REVIEW does not free the slot; the owner's finish or discard does. This is simple and
     it makes the owner's gates the pace of the project. It may be relaxed later.
   - A READY ticket never starts by itself. Only the owner's Start click creates a start request
     (ADR-0025, ADR-0030 are not widened).

5. **Tools name their run, and a turn ends with `yield_lead`.**
   - Every ticket tool of a standing lead carries an explicit `runId`, and a call without one is
     refused before it reaches a handler. The host checks the active turn, then the project, the
     run and the run's lead, then calls the existing lead tool handler, so every role, budget,
     approval, review and round-limit check of today still applies. A turn serves one run; naming
     another run does not change its authority.
   - A turn ends with `yield_lead({ runId, handledEventIds, noteUpdates })`. `handledEventIds` are
     events of this turn, at most 20 and each once. `noteUpdates` are at most 10 changes: add a
     note (with source ids), replace a note's text, or remove a note. An unknown field is refused,
     so no transcript or reasoning can ride along.
   - The app applies a yield in one transaction: the note changes, the handled events and the
     release of claimed events the lead did not name. If any part is refused (another run, an
     event of another turn, a note over a cap) nothing changes and the turn stays as it was. A note
     change that names a note the owner has already deleted is skipped and counted, not an error.
   - Yield closes the turn only.

6. **Opt-in, off by default, and bounded.**
   - The lead is on only for a project whose owner switched it on. Existing projects, existing runs
     and projects without a VM behave as before. A run never changes its mode midway.
   - It can be switched on only for a project **with a VM** (ADR-0043) and **a workflow the lead
     supports** (§7). The app refuses otherwise with a plain sentence and says why. Switching it
     off is always allowed.
   - A turn is limited to 5 minutes and a bounded output-token budget, tightened by the run's own
     limits. Budgets add up across turns: a fresh session does not reset the lead's allowance.
   - After a restart, no lead session survives, so none is relaunched. Every turn that was active
     becomes `interrupted` (its events go back to the queue), the lead's notes and queue stay, and
     the lead claims nothing until the owner clicks **Continue**.

7. **What version 1 supports, and what it leaves out.**
   - Version 1 supported exactly one lead, one planner, one helper block, one change
     reviewer, and at most one tester, with no research block, no final reviewer, no Author block
     and no When arrow. Today's setup with a planner is supported. (The planner, development,
     review and QA path of ADR-0043 §9; QA is optional because today's template has no tester.)
     Step B below lifts this limit.
     The check is a pure function in core (`projectLeadFlowIssues`) that lists the reasons in
     words. An unsupported graph is refused when the owner switches the lead on, never silently
     simplified.
   - A helper block's "can start helpers" flag is ignored. The standing lead never gives a
     specialist the tool that starts one (ADR-0043 §9).
   - Left out of version 1: an always-running lead, coordination across projects, automatic ticket
     prioritisation, a ticket that starts without the owner's click, more than one executing
     ticket per project, arbitrary workflow graphs, specialists that start specialists, vector or
     other fuzzy memory, periodic wake-ups, and restarting a turn after a restart without the
     owner.

8. **Delivery in steps.**
   1. This ADR and the stored shapes (core contracts, the tables, the read-only API and the
      owner's settings, note and question endpoints). **Implemented in the first pull request;
      dispatch is disabled.** Switching the lead on stores a flag; no event is recorded by any
      other part of the app and no session starts.
   2. The tables' transactions and crash recovery, with dispatch disabled. Done in the same pull
      request as step 1: the repositories claim, yield, interrupt and recover, and tests cover
      duplicate events, rollback, concurrent claims, restart and project removal.
   3. One scheduler for all managed session launches, with the cap on roots and a reserved
      slot for the lead (§9). **Implemented**; the lead still starts nothing.
   4. Engine support for a yielded lead and for waking it, behind the opt-in. **Implemented
      behind a server-internal dispatch flag that nothing an owner does can set** (see "Step 4"
      below); no owner action starts a lead turn until step 6 turns the flag on.
   5. The lead's tool bridge: the run-scoped envelope, durable questions and note updates.
      **Implemented behind the same dispatch flag** (see "Step 5" below).
   6. The board and UI opt-in: queued Start, pause and continue, the notes and questions view.
      **Implemented** (see "Step 6" below). A second Start is **refused**, not queued, and
      pausing is switching the lead off; the dispatch flag is now on for a live server, and the
      owner's per-project opt-in is what starts anything.

   Each later step is its own pull request. The owner accepted this ADR on 2026-12-24.

9. **One scheduler for every managed session (step 3).**
   - **The rule.** The cap limits how many runs, chats and lead turns run at once; a running run's
     agents are never held back. At most **three** such **roots** are starting, running or stopping
     at once on the machine (`MAX_MANAGED_SESSIONS`, one constant, ADR-0043 §1; the owner can
     change it, below). A root is a session that nothing else waits for and that starts a piece of
     work: a run's lead, the lead's follow-up turn (ADR-0020), the project assistant's chat and a
     standing lead's turn. Every other session of a run (planner, researcher, helper, tester,
     reviewer, rework turn) is a **child**: it starts at once, whatever the roots hold, and is
     counted, but not limited (the count is not shown anywhere yet). The engine's own limits still bound the children (three live
     helpers per run, the depth).
   - **Why roots only.** A hard cap over sessions that wait for each other can always deadlock: a
     lead with two parent helpers could fill three slots while the helpers' own children wait for a
     slot only those helpers can free. The first version of this step counted every session and
     tried a ceiling for the sessions that wait; a review found three ways it still stranded work
     (the reserve switched on under running leads, parent helpers, a slot given away early). Gating
     roots removes the cause: nothing a root waits for is ever behind the cap, so it cannot be
     stranded by it. The price is that a run's helpers can use more memory than three sessions
     while three runs go on; the cap bounds runs, and the helper limits bound each run.
   - **Waiting, never dropping.** A root with no slot waits in arrival order, shown to the engine
     as `starting`, and starts when a slot frees. A stop, Stop all or a closing app ends the wait
     and the launch never starts. After a restart nothing waits: every agent that was waiting is
     recovered as one that was starting (`NEEDS_REVIEW`), nothing is relaunched (ADR-0013 §7). A
     failed or refused launch frees its slot at once.
   - **A slot frees only when the session has really ended.** A root keeps its slot after it was
     asked to stop until its stream or process has ended. A session in a project VM keeps it until
     the VM runtime confirmed it gone (ADR-0043); an unconfirmed stop keeps counting, and each
     sweep asks again. This holds for the project assistant's chat too: ending a chat while its
     agent still streams does not admit another root.
   - **One launch per chat.** Two first messages of one assistant chat share one launch; the second
     is sent to the agent when it has started, or is refused if the chat ended meanwhile.
   - **The reserved slot.** `LEAD_RESERVED_SESSIONS` (one) of the roots' slots is held back for a
     standing lead's turn **while some project has its lead switched on**; then the other roots
     share the rest (two of three by default). While no project has its lead on (the default),
     nothing is held back. This was not decided by the owner; it is the smallest rule that keeps
     projects without the lead as they were. The reserved slot is used only by a standing lead's
     turn. Switching the lead on or off, or removing a project, takes effect at once for waiting
     roots. Switching it on never touches what already runs. In steps 1 to 3 no turn exists, so
     switching the lead on holds a slot back for nothing yet.
   - **`ACP_MAX_SESSIONS`.** The owner can set the cap: an integer from 2 to 16, default 3. A value
     outside that range, or not a whole number, stops the app at start-up with a message naming
     the variable. The cap must leave one slot that is not reserved, so 2 is the least.
   - **What changes for projects without the lead.** Before this step nothing limited the number
     of runs. With the cap of three, a fourth ticket running at the same time, or a fourth chat or
     follow-up turn, waits for a free slot. Nothing is dropped, and a run that has started keeps
     all its agents going; work simply starts later.
   - **Not a guarantee against a hostile guest.** The scheduler counts the sessions ACP starts; see
     Consequences.

### Step 4: the engine side, behind a flag (implemented)

- **The dispatch switch.** `leadDispatch` is an option of `startServer`, off by default. It is not
  an environment variable, a setting or an API field, so no owner action can set it. Every path
  below runs only when it is on **and** the project's lead is on. Off, no lead event is recorded,
  no lead turn starts, no run changes mode, and the code paths are the ones of before (the existing
  suites pass unchanged).
- **The run's mode.** A ticket run created while the flag is on and the project's lead is on is a
  **standing** run: migration 0024 adds `orchestration_runs.lead_mode` (`run` or `standing`; NULL
  for every run before it, which is never read as standing), written once in the run's creating
  transaction, and a database trigger refuses any later change. A standing run does not start a
  lead session of its own: its lead's `start-agent` is skipped and counted
  (`lead-served-by-standing-lead`), and the lead's turns serve it. The control service reads the
  stored mode itself, with the flag on or off, so a server started with the flag off still gives a
  stored standing run no lead of its own. A run made earlier, or while the
  lead was off, keeps its own lead whatever is switched later (§6); a standing run whose lead is
  switched off waits and hears nothing new until the lead is switched on again.
- **Events, in one place.** `lead/standing-lead.ts` turns an engine transition into lead events:
  `milestonesOf(prev, next)` is pure, the control service calls it once, after a transition is
  committed, and a handler for the owner's chat message calls it for the owner's message. It
  records, with idempotent source keys: the run started (`run_started`), a helper's turn finished
  (`specialist_finished`), a review result (`review_failed` for a rework verdict, else
  `handover_milestone`), a check result (`checks_failed`, else `handover_milestone`), a question
  answered and the owner's message (`owner_reply`) and the run's end (`handover_milestone`). A
  failure to record is logged and never reaches the engine. Events hold ids, a kind and a key.
- **Waking.** `lead/wake-loop.ts` has no timer of its own that decides anything. It runs when it
  is poked: after an event is recorded, when a turn ends and when the lead is switched on or off.
  For each lead that is on and has no turn it claims a batch of the oldest queued event's run with
  the repository's claim (§3), takes a slot of the `standing-lead` class (the reserved slot, §9)
  and asks the control service for a session (`startLeadTurn`). The session is fresh and
  read-only, runs in the project's VM (never on the host: a project without one is refused) in a
  read checkout, borrows the run's lead identity for its VM hold, and takes the lead node's model
  and effort. It sees a brief built from the stored notes and the claimed events' kinds and keys
  (`lead/turn-brief.ts`), never a transcript. Its events never reach the run's engine; only usage
  is recorded, and nothing it says is kept.
- **The end of a turn.** Until step 5 there is no `yield_lead`, so every end of a session is an
  **interrupt** (§3): an exit, an error, a refused launch, the 5-minute limit. The events go back
  to the queue and the third try blocks them. A quiet exit is never read as success. A call that
  names a turn with the wrong generation, or one that already ended, changes nothing. When the
  app closes, sessions are stopped and nothing is written; the next start turns each running turn
  into `interrupted` and the lead waits for Continue (§6; the owner's button is step 6, and the
  repository's `continueLead` is all there is now).
- **Gaps left to later steps.** A turn's output-token budget (§6) is not enforced yet and only
  the time limit bounds it; the board does not show the dispatch (step 6).

### Step 5: the lead's tool bridge, behind the same flag (implemented)

- **A separate tool set.** A turn's session gets `ManagedAgentSpec.standingLeadTools` and not
  `leadTools`. Both adapters offer the same set from core (`STANDING_LEAD_TOOL_NAMES`): the lead's
  ticket tools that make sense for the simple flow (`start_agent`, `list_agents`, `message_agent`,
  `stop_agent`, `agent_status`, `request_review`, `view_change`, `merge_change`, `request_rework`,
  `discard_change`, `get_review_findings`, `view_workflow`, `code_map`), each with a required
  `runId`, and `ask_owner` and `yield_lead`. Not offered: the planner's, helpers' and reviewers'
  tools (`submit_plan` and `reroute_fix` are offered since step B) and the review loop's own
  `ask_owner` about one change: in a standing turn `ask_owner` means the durable question below,
  and the lead puts the change it means in the question. The standing lead's role instructions
  (`STANDING_LEAD_INSTRUCTIONS`, in the system prompt on Claude and the developer instructions on
  Codex) explain the envelope, the yield, the notes' limits and that notes are visible to the owner.
- **The envelope.** `lead/tool-bridge.ts` checks every call, in this order, before any handler:
  the turn is the lead's active (`running` or `yielding`) one and the call is for its generation;
  the project still has this lead, switched on; the call names a run (`runId`) and it is the run
  the turn serves; the run exists in this project and has a lead. A ticket tool then goes, without
  `runId`, to today's lead tool handler (`leadTool`) for the run's lead, so every role, budget,
  approval, review and round-limit check still applies. Naming another run, or none, is refused
  with a plain sentence and changes nothing.
- **`yield_lead`.** The input is the contract of PR 1 (`YieldLeadInputSchema`: at most 20 handled
  event ids, at most 10 note changes, unknown fields refused, so no transcript can ride along).
  `turns.completeYield` applies the note changes, the handled events and the release of the claimed
  events not named in one transaction and ends the turn `yielded`; a refusal (an event this turn
  did not claim, a note change over a cap) changes nothing, and the turn stays `running` so the lead
  can correct it and call again. A change that names a note the owner deleted is skipped and counted
  (`lead-note-update-skipped`). Then the loop stops the session and its time limit and looks again.
  The interrupt of step 4 remains for every other end.
- **`ask_owner`.** Stores a question for the owner (recipient `owner`; the run, its ticket and the
  asking lead recorded): at most 1000 characters, at most 20 open, the 21st refused. The owner's
  answer is `POST /api/projects/:id/lead/questions/:questionId/answer` (CSRF, at most 2000
  characters): it stores the answer, and with the flag and the lead on records an `owner_reply`
  event (key `question:<id>:answered`) and wakes the loop. The next turn's brief shows the question
  and the answer once, and marks the answer `delivered`. With the flag off the answer is stored and
  nothing is recorded.
- **Notes.** Read only in the turn brief (with their ids); changed only through `noteUpdates`.
  There is no free note tool.
- **Logs.** Ids, tool names, refusal codes and counts. Never a question, a note, an answer or tool
  input.
- **Gaps left to step 6.** The owner's Continue and the answer button are the endpoints only (no UI
  yet); the turn's output-token budget is not enforced. _(Step 6 below adds the Continue endpoint
  and the UI; the output-token budget is still not enforced.)_

### Step 6: the owner's page and the opt-in (implemented)

- **The dispatch default.** `leadDispatch` stays an option of `startServer`, but its default is now
  **on for a live server and off in demo mode** (`options.leadDispatch ?? config.mode !== 'demo'`);
  tests pass it explicitly. This is the only place the flag turns on, and nothing is started by it
  alone: every path still needs the project's lead to be switched on, which the app allows only
  for a project with a VM and a supported workflow (§6). A host project, a project without a VM
  and a project whose owner has not switched the lead on behave exactly as before.
- **The opt-in.** The Lead page (`#/p/<project>/lead`) has the switch. The page does not offer it
  where the server would refuse (no VM, a workflow the lead does not support) and says why in
  plain words; the server still refuses with `409 lead_needs_vm` or `lead_workflow_unsupported`.
  Switching it off is always possible. The server's answer carries `dispatch`: `"enabled"` on a
  server that starts leads, `"disabled"` where it does not (then the page says that switching on
  only stores the setting).
- **One ticket at a time: refused, not queued.** §4 describes a queue of Start requests. This step
  does the simpler, safer thing: while the project's lead is on and **another ticket's open run is
  a standing run**, `POST /api/tickets/:id/start` is refused with `409 lead_busy` and the sentence
  "The project lead is working on <key>. Start this ticket when that run is over." Nothing is made
  for the refused ticket. The rule is stateless: it reads the project's open runs (not terminal) and
  their stored mode, whatever column their ticket is in, so a cancelled ticket's run still counts
  until its stop is confirmed; it survives a restart and needs no new table. The rule is checked
  twice in `startTicket`: early, for a fast refusal, and again in the same synchronous step as
  `createTicketRun`, so two Starts that overlap cannot both make a standing run. Runs that began
  with their own lead never count, and switching the lead off lifts the limit.
  The `project_lead_start_requests` table and its repository (step 1) stay unused; the view's
  `queue.queuedTickets` is always 0 and `queue.admittedTicketId` is the ticket the lead works.
  A queue can be added later without a change of shape. The owner's pause is switching the lead
  off: its events stay queued and nothing new is recorded.
- **Continue.** `POST /api/projects/:id/lead/continue` (CSRF, no body) clears the wait after a
  restart and puts the lead's blocked events back with their tries reset, then wakes the loop. It
  is refused with `409 lead_off` while the lead is off and with `404` for a project that has no lead
  record. The view has `needsContinue`, and the page shows the button after a restart and for
  blocked events.
- **The owner's view.** `GET /api/projects/:id/lead` now also carries the newest 20 turns
  (`turns`, newest first; `latestTurn` is the first), each with its generation, state, run,
  times, the app's own interrupt reason and its **usage**. The page shows the open questions with
  an answer box (the route is step 5's), the notes (edit and delete; who wrote each; the bytes
  used of the 8 KiB), the turns and the status. While the lead is on, the page reads it again every
  five seconds.
- **Usage per turn.** Migration 0025 adds two nullable columns to `project_lead_turns`: the
  provider and the provider session id of the turn's own session, written once when the session
  reports it started. The view asks the usage pipeline's records for that session
  (`directUsageBySession`): the tokens are `derived`, a category nobody reported is `null`, and a
  turn with no known session, an unknown session or no records has `usage: null`. The page says
  "Not available" and never shows zero. Nothing about the conversation is stored: two ids.
- **Logs and storage.** Unchanged: ids, counts and codes only. The new session note is not logged
  with its id.
- **Gaps.** The turn's output-token budget (§6) is still not enforced. A queue of Start requests
  (§4) is not built. The Lead page is in the sidebar of every project, also in demo mode, where it
  says there is no lead.

### Step B (ADR-0046): the lead serves any workflow it can read (implemented)

This step replaces the "simple flow" limit of §7 and of step 5. It changes the engine side, the
tool set, the turn brief and the Lead page. It adds no migration and no event kind.

- **What is supported.** `projectLeadFlowIssues` now names only true impossibilities: a workflow
  with no lead block (or more than one), and an Agent block whose arrows give it no single role.
  Researchers before the plan, a separate planner, several helper blocks, an Author block,
  testers, final reviewers and When arrows are all served. Enabling the lead and starting a run
  use the same check.
- **Two more ticket tools.** A standing turn also gets `submit_plan` (only for a run with no
  separate planner; the lead writes the plan) and `reroute_fix` (moves a fix a When arrow sent to
  "Lead decides"), each with the same required `runId`. They go to the engine's existing handlers,
  which check the role and the run state as for a per-ticket lead. `report_work`, `post_review`
  and `submit_review` stay out. `reroute_fix` has no `fixId` of the engine's own: the lead finds the
  change with `list_agents` or `agent_status` and passes its agent id as `changeId`. Both adapters
  derive the tools from core, so Claude and Codex offer the same set.
- **What the lead is told.** A run's own lead gets the engine's messages in its session (the start
  brief with research findings and the approved plan, a plan decision, a failure that waits for the
  lead, a fix that started, the owner's chat text, a helper's question). The standing lead has no
  session of its own for the run, so the control service keeps those texts in memory for the run
  (at most 30, each cut at 6,000 characters) and the next turn's brief carries them. Each has a
  number that is not reused in the run, and an accepted `yield_lead` removes only the notices
  that turn's brief carried (by number, not by count), so one that arrived during the turn, or
  that the cap would otherwise shift, is not lost. Every line of a notice is quoted with `>` (the
  same rule as the ticket's text), so nothing in it can pass for a line of the brief. A notice
  "from the engine" (the start brief, a plan decision, a failure for the lead, a fix, the owner's
  chat text) holds directions the lead acts on; a notice from a helper (its question or report)
  is named by role and agent id and is data. Such a message is also in the run's message record
  as delivered, as it is for a lead that runs. Notices are lost on a restart, after which the
  lead waits for Continue as before. They are never stored or logged (ADR-0009). The brief also
  shows the run's workflow in run order, as a per-ticket lead's brief does.
- **Events.** Existing kinds, new source keys: a plan decision is `plan_decided` (key
  `plan:<planId>:decided:<status>`, which nothing produced before); a helper's question is
  `specialist_question` (`question:<agentId>:asked:<count>:<time>`); a failure the workflow sends
  to the lead is `checks_failed`, or `review_failed` for a review that asks for rework (key
  `failure:<runId>:to-lead:…`); a fix that started or was moved is `handover_milestone` (key
  `fix:<fixId>:<kind>:<fixer>`). A researcher, tester, helper or reviewer that ends its turn is
  `specialist_finished` with the agent's own `agent-run:` key, which is also how a final review
  shows (the review text itself comes as a notice). This differs a little from the mapping
  sketched in ADR-0046 §12.2 (it listed a final review as `handover_milestone`).
- **The Lead page.** "Use a lead-ready template" appears when the workflow has an impossibility. It
  asks first, says it replaces the whole workflow (Today's setup with a separate planner), and sends
  `POST /api/projects/:id/lead/template` (CSRF token). The server refuses with `409 project_busy`
  while a run of the project has not ended, and with `409 lead_workflow_supported` when the
  workflow has no issue.
- **Unchanged.** The standing lead never gives a specialist the tool that starts one, and one
  ticket runs per project at a time. The safety rules of AGENTS.md §3 rule 11 are as before.
- **Gaps.** The relayed texts are lost on a restart. The real `claude` and `codex` were not run
  with this: tests use fake agents.

## Alternatives considered

- **One long-lived lead process per project.** Rejected: it holds a session slot and a VM for idle
  time on an 8 GiB machine, a restart loses its context, and its provider conversation becomes the
  hidden source of truth.
- **Resume the provider session each turn.** Rejected for correctness: resume is a provider
  feature that can fail or change, and it makes the stored conversation the memory. A fresh
  session told the facts from SQLite is simpler to test and to show to the owner.
- **Store the lead's transcript and summarise it.** Rejected: it breaks ADR-0009 far more widely
  than a few short notes the owner can edit, and the summaries would be unreviewed content.
- **No stored questions, as today.** Rejected for a standing lead: a question that waits days for
  the owner cannot live in a process that has ended. The narrow, capped, owner-visible exception
  is the smallest thing that works.
- **Several tickets at once per project.** Deferred: one at a time removes a class of races between
  turns and between branches, and the owner's gates already pace the work.
- **A timer that wakes the lead for summaries.** Deferred: events only, no periodic wake-up in
  version 1.

## Consequences

- ADR-0009's list of what is never stored gains one exception, §2, for the notes, questions and
  answers above. docs/security.md and docs/domain-model.md say so, with the caps. Nothing else
  about conversation content changes: the owner and lead chat (ADR-0015), plans and comments keep
  their own rules.
- Migration 0024 adds `orchestration_runs.lead_mode` (step 4). Migration 0025 adds the turn's
  provider and provider session id (step 6).
- Migration 0023 adds six tables. Migrations 0019 to 0022 are used on other branches (vm-policy
  and vm-ui); the runner allows the gap. Core gains contracts in `workspace/project-lead.ts` and `api/project-lead.ts`;
  both are shared contracts and change only in their own pull request.
- The API gains `GET /api/projects/:id/lead`, `PUT .../lead/settings`, `PUT` and `DELETE
.../lead/notes/:noteId` and `DELETE .../lead/questions/:questionId`; step 5 adds `POST .../lead/questions/:questionId/answer`.
  Step 6 adds `POST .../lead/continue`. The `dispatch` field of every answer is `"enabled"` on a
  live server and `"disabled"` where no lead session can start (demo mode).
- With step 6, switching the lead on makes new ticket runs of that project follow it, on a server
  that dispatches (a live one); where dispatch is off the switch has no effect on a run, except
  that it holds one session slot back (§9), and the answer says so. A project's VM can be removed,
  or its workflow edited, after the lead was switched on; the switch stays on and the answer shows
  `hasVm: false` or `flowIssues`. From step 6 the lead then serves nothing: `serves(projectId)`
  needs a VM row and a workflow with no issues at the moment a run is made, so a Start gets a lead
  of its own (the safe side), and the page says the lead is on but not working, with the reason.
- **Consent after upgrade.** Migration 0025 sets every lead's `enabled` to 0 once. Before step 6 a
  lead could be switched on only through the API; none goes live on upgrade without the owner
  turning it on in the page that shows what it does. Notes, questions, events and turns are kept.
- **Fixes from the first real run.** (1) Switching the lead off interrupts every turn of the
  project that is starting or running, by the interrupt path, with reason `lead-off`: the session
  stops, its slot and VM hold free once the VM's stop is confirmed, and the project is no longer in
  use. `yield_lead` stays refused after the switch (the lead is off, and the turn is over). The
  events of that turn go back to the queue and stay there while the lead is off. (2) A turn's brief
  names the run's ticket: key, title and description, each line quoted as the owner's text, never
  as instructions, the description cut to 2,000 characters (the bound of a helper's task in the
  review briefs). (3) The run's own lead row is the standing lead's identity for the run
  (§1). It is not left `STARTING`: it moves to `RUNNING` with the activity "Served by the project
  lead", and no session is recorded for it. (4) A run that ended by the owner's Stop (status
  `CANCELLING` or `CANCELLED`) records its events as before but does not wake a turn by itself; the
  lead reads them on its next wake. A turn that is already running still picks up events queued
  meanwhile when it ends.
- Events are never pruned in this step. They hold ids and keys only and are removed with their run,
  ticket or project, but a very long-lived project grows. A later step may prune handled events of
  finished runs.
- The cap covers the roots that ACP manages, and it does not bound a run's own agents beyond the
  engine's helper limits. With sudo in the VM and shared provider access, the host cannot prove
  that a hostile guest started no other session (ADR-0043).
- Accepting this ADR needs the maintainer to reconcile it with ADR-0043 §8 (amended to point here)
  and with the safety rules of AGENTS.md §3 (the lead still never creates, switches, commits to,
  resets or pushes a branch, and never merges to a remote; only the owner's click does).
