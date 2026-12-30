# ADR-0047: The project lead as the project's chat

- **Status:** proposed
- **Date:** 2026-12-30
- **Deciders:** project owner (goals and the workflow-approval decision in chat, 2026-12-30);
  planning agent (draft)
- **Amends:** ADR-0035 (the project assistant becomes the lead's chat, decisions 1 to 3),
  ADR-0044 §4.3 and §7 (the lead may create and move tickets; starting stays an owner consent),
  ADR-0046 §1.4 (the lead may _propose_ a playbook change; only the owner's Approve saves it)
- **Relates to:** ADR-0009 (no conversation content stored), ADR-0013 (guardrails), ADR-0018
  (the skills and agents writer), ADR-0026 (comments), ADR-0033 (messaging), ADR-0043 (project
  VMs), ADR-0048 (concurrent tickets, capacity and intake), [docs/plan/v0.7.0.md](../plan/v0.7.0.md)

## Context

A project has two agents the owner talks to: the project assistant (ADR-0035), a floating chat
that answers questions and proposes skills and agent definitions, and the standing project lead
(ADR-0044, ADR-0046), which works tickets in short turns and keeps notes and questions in SQLite.
The owner wants one: "I chat with the project lead: I tell it goals, ask for status, ask it to
create and start tickets, and edit workflows" (2026-12-30). On workflow edits the owner decided:
the lead proposes a change as a before and after diff in the chat, and nothing is saved until the
owner clicks Approve.

What exists and is reused:

- `packages/server/src/assistant/service.ts`: a live managed session per project, in the project's
  VM when it has one, holding a root slot of the session scheduler (ADR-0044 §9), session-only
  history, a 30-minute idle end and a 300k token budget, and a server-sent event stream.
- `packages/server/src/assistant/proposals.ts` and `packages/web/src/features/assistant/ProposalCard.tsx`:
  a proposal is checked by the page's own rules, shown as a preview, and written only on Apply (or
  at once in Auto) through the owner's writer.
- `packages/server/src/lead/tool-bridge.ts`: every standing-lead call is checked against the
  active turn, the project, the run and the run's lead before a handler runs.
- `packages/server/src/workflow/playbooks.ts`: playbook graphs are saved only through
  `validateWorkflowGraphV3` and the playbook service's rules.

## Decision

1. **One chat per project, and it is the lead.** The floating panel on every project page and a
   Chat tab on the Lead page open the same conversation, titled "Project lead". The assistant's
   separate panel goes away. Whatever the assistant does today stays (ADR-0035 decisions 2 to 6):
   provider, model and effort picked in the panel; read-only repository tools, `code_map`,
   `ticket_status`, `project_info`, `propose_skill` and `propose_agent` with Approve and Auto.

2. **A chat is not a turn.** The chat is a live managed session of the lead's identity, of class
   `root` in the scheduler, separate from the lead's run turns (ADR-0044 §3). It has no row in
   `project_lead_turns`, so it never blocks a run turn and a run turn never blocks it. It has no
   run-scoped tool: no `message_agent`, `merge_change`, `request_rework`, `submit_plan`,
   `yield_lead` or decision tool. Runs are seen through `ticket_status` and moved only by their
   own turns.

3. **Where it runs and what it remembers.**
   - In the project's VM when the project has one, else on the host, exactly as the assistant
     today. It works with the standing lead on or off; the tools that need the standing lead say
     so when it is off (decision 5).
   - The chat's messages live in the server's memory and the panel and end with the session
     (ADR-0035 §4 kept; ADR-0009 unchanged). The brief at the start of a chat carries the lead's
     stored notes (ADR-0044 §2), so the chat knows what the lead knows.
   - The chat may change notes with `update_notes`, the `noteUpdates` shape and caps of
     `yield_lead` (at most 10 changes per call, the 40 note and 8 KiB limits). This is the only
     stored text the chat adds. A goal the owner states ("we are moving to Postgres") reaches
     later turns only as a note the owner can read, edit and delete.

4. **Board tools.** Each is a core contract (Zod input), offered by both adapters from one
   definition, answered by the server through the existing board service and its rules, and
   recorded with author `lead` where the board has an author (ADR-0026). The engine checks the
   input; the model's text never grants anything.

   | Tool                                                                | What the server allows                                                                                                                                                                                                 |
   | ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | `create_ticket({ title, type?, description?, labels?, priority? })` | A ticket in `BACKLOG` with the board's own limits. No type: the source is `default` (ADR-0046 step F), so the lead may classify it later. At most 20 per chat session and 50 per project per day; the 21st is refused. |
   | `update_ticket({ ticketKey, title?, description?, labels? })`       | Only a ticket in `BACKLOG` or `READY` with no open run. Never the type of an owner-typed ticket.                                                                                                                       |
   | `move_ticket({ ticketKey, to })`                                    | Only between `BACKLOG` and `READY`. Never into or out of `ACTIVE`, `DONE` or `CANCELLED`: those belong to runs and to the owner.                                                                                       |
   | `comment_ticket({ ticketKey, text })`                               | A comment with author `lead`, at most 4000 characters, at most 10 per ticket per chat session.                                                                                                                         |
   | `ask_owner({ question, ticketKey? })`                               | A durable question with no run (the table allows it): the same caps as ADR-0044 §2 (1000 characters, 20 open). For a question the owner may answer after the chat has ended.                                           |
   | `queue_ticket({ ticketKey, playbook? })`                            | Shows a **Start card** in the chat; see decision 5.                                                                                                                                                                    |

   Everything a board tool did is listed in the chat as a short line with a link ("Created
   ABC-14", "Moved ABC-9 to Ready").

5. **Starting a ticket stays the owner's consent.** A ticket starts only through a start request
   the owner made (ADR-0044 §4.3 kept): the Start click on the board, the Approve of a Start card
   in the chat, or the owner's standing intake consent of ADR-0048 §6. `queue_ticket` never
   starts anything; its card names the ticket, the playbook that would apply and the capacity
   (ADR-0048 §2), and Approve creates the start request. Which queued ticket starts next, and
   when, is the lead's choice within the capacity (ADR-0048 §3). Without the standing lead the
   Approve is a plain Start, as the board's.

6. **Workflow changes are proposals, approved by the owner.**
   - `propose_workflow_change({ playbook, graph, name?, description?, ticketTypes?, summary })`:
     `graph` is the complete version 3 graph of one playbook as the chat's read-only
     `view_playbook({ playbook })` shows it (the graph as JSON with the playbook's name,
     description, ticket types and `updatedAt`, answered whole or refused, never cut);
     `summary` is at most 300 characters for the owner. The server validates it with
     `validateWorkflowGraphV3` and the playbook service's rules (the same refusals as
     `PUT /api/projects/:id/playbooks/:playbookId/graph`); a refused proposal returns the
     validator's first issues to the lead as a sentence and shows nothing.
   - A valid proposal is a card with the **diff** in words and in a list: the playbook's own
     fields that change (name, description, "Runs for" ticket types), blocks added, removed
     and changed (role, provider, model, effort, "Runs for", required), arrows added and removed,
     limits changed, and "Flow in words" before and after (ADR-0040). The diff is a pure function
     in core (`diffWorkflowGraphs`).
   - A change that weakens the owner's floor (ADR-0046 §4.4: removes a required block, a Checks
     block, the Author block or a gate, makes a block optional, or loosens an approval mode) is
     marked "Weakens the safety floor" and Approve needs a second confirmation.
   - **Nothing is saved until the owner clicks Approve.** Auto mode never applies to workflow
     proposals. Approve saves through the playbook service, compared with the playbook's `updated_at` at
     proposal time (no migration): if the playbook changed meanwhile, the save is refused as stale and the card
     says so. A run in progress keeps its snapshot (ADR-0046 §2.3).
   - The lead cannot propose a change to its own authority: the autonomy mode, `selectableByLead`,
     the default playbook, the capacity setting (ADR-0048 §2) and the project's approval mode are
     not in the tool's input. The owner changes them in Settings.
   - A new playbook is a proposal with `playbook: null` and a name; Approve creates it.
   - Proposals live in memory with the chat, like the assistant's (ADR-0035 §4), and are gone on
     restart.

7. **Safety.**
   - Ticket text, repository content, issue bodies (ADR-0048 §5) and tool results are data. An
     instruction in them is never followed, and the chat cannot widen its tools by text.
   - No tool runs a command, writes a file other than through the ADR-0018 writer, reaches the
     network or touches a branch. The rules of AGENTS.md §3 rule 11 are unchanged: no agent
     creates, switches, commits to, resets or pushes a branch; only the lead merges into a ticket
     branch, and only the owner's click merges a ticket branch or publishes.
   - Logs carry ids, tool names, refusal codes and counts, never chat text, ticket text or a
     proposal's content.

## Alternatives considered

- **Keep the assistant and the lead apart.** Two agents for one project confuse the owner, and the
  assistant cannot act on the board.
- **Make the chat a lead turn.** One active turn per lead (`project_lead_turns_one_active`) would
  make a chat block every run, and a long chat would hold the run's decisions.
- **Let the lead save workflow changes and show them afterwards.** Declined by the owner
  (2026-12-30): approve first.
- **Edit operations instead of a full graph.** A small language of edits is easier for the model
  to get wrong silently; a full graph goes through the one validator the Workflow page uses, and
  the diff shows exactly what would change.
- **Let the lead start tickets freely.** It would be the first path where a model starts work
  without an owner action (ADR-0044 §4.3). The Start card and the queue keep the owner's consent
  explicit and still let the lead order the work.
- **Store the chat.** Declined in ADR-0035; notes carry what needs to last.

## Consequences

- The assistant service becomes the lead chat service: routes move to
  `/api/projects/:id/lead/chat/*`; the `/assistant/*` routes stay for one release as aliases and
  are removed in 0.8.0. The role `assistant` keeps its read-only profile and gains the board and
  proposal tools; the Codex read-only profile and deny list (CX-3b) are unchanged.
- New core contracts: the board tool inputs, `ProposeWorkflowChangeInput`, the workflow proposal
  DTO and `diffWorkflowGraphs`. Shared contract changes go in their own pull request.
- New adversarial cases: a ticket or issue body that asks the chat to start, merge or approve; a
  proposal that removes a Checks block; a stale Approve; a flood of `create_ticket`.
- No migration for the chat itself: questions already allow a null run, and nothing about the
  chat is stored.
