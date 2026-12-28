# Architecture

> **Release review note:** This document includes owner-only delivery wording written before
> conflict recovery was merged in v0.4.0. ADR-0030 remains marked proposed and its relationship
> to existing safety authority needs maintainer review. For implemented behavior and known limits,
> see [conflict-recovery status](conflict-resolution/STATUS.md) and the
> [release scope](releases/0.4.0.md#previously-planned-scope-and-release-review).

> **Status:** describes the code at v0.3.x (beta). Each section says whether it is
> **[implemented]** or **[planned]**; planned items are not built, even partially. Decisions are
> recorded as ADRs in [decisions/](decisions/README.md), and an ADR wins where this overview is
> shorter. The feature list is in the [README](../README.md) and the [CHANGELOG](../CHANGELOG.md).

Agent Control Plane (ACP) does two things on one computer:

1. **Observe** Claude Code sessions: read their transcript files, link sessions to the helpers they
   started, and count tokens (sections 3–7).
2. **Orchestrate** Claude Code agents (and, on `feat/codex-integration`, Codex agents): run a ticket through a plan, a lead, helpers, reviews,
   checks and one owner merge, following a workflow graph the project draws (sections 8–13).

## 1. Shape: a modular monolith (ADR-0002) [implemented]

One Node.js process serves the REST API, the server-sent events (SSE) stream, the hook receiver and
the built web UI, and runs the ingestion pipeline and managed runs in-process. It binds
`127.0.0.1` only and keeps its data in one SQLite file (ADR-0003). The modules are pnpm workspace
packages with enforced dependency directions.

```mermaid
flowchart LR
  subgraph Claude["Claude Code (read-only)"]
    TX["~/.claude/projects/**.jsonl<br/>(allowlisted files only)"]
    HOOK["HTTP hooks (optional)"]
  end

  subgraph Server["@acp/server: one process on 127.0.0.1"]
    OBS["observation<br/>adapter → pipeline"]
    RUN["managed runs<br/>engine + effects"]
    API["REST /api/* · SSE"]
  end

  DB[("SQLite<br/>ACP_DATA_DIR/acp.sqlite")]
  WEB["@acp/web<br/>React UI"]
  SDK["Claude Agent SDK<br/>(spawns claude)"]
  GIT["git worktrees and<br/>checkouts under ACP_DATA_DIR"]
  GH["origin / GitHub<br/>(git, gh: owner's click only)"]

  TX --> OBS
  HOOK --> OBS
  OBS --> DB
  RUN <--> DB
  RUN --> SDK
  RUN --> GIT
  RUN --> GH
  API <--> DB
  WEB <-->|fetch, EventSource| API
```

## 2. Packages and dependency directions [implemented as lint rules]

| Package                    | Path                            | Responsibility                                                                                                                                                                                                    |
| -------------------------- | ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@acp/core`                | `packages/core`                 | Domain types, Zod schemas, provenance, API DTOs, and pure logic: usage selection and attribution, status, path containment, redaction, workflow graph validation and compilation, the git command guard           |
| `@acp/db`                  | `packages/db`                   | SQLite connection, numbered SQL migrations with checksums, repositories, transactions, read queries                                                                                                               |
| `@acp/adapter-claude-code` | `packages/adapters/claude-code` | Observation: safe discovery, incremental JSONL reading, subagent metadata, hooks. Managed mode (`src/managed/`): agents over the Claude Agent SDK, the permission bridge, lead tools, the branch guard, Full auto |
| `@acp/adapter-demo`        | `packages/adapters/demo`        | Deterministic fixture-driven adapter for tests and the labelled demo mode                                                                                                                                         |
| `@acp/orchestrator`        | `packages/orchestrator`         | The pure run engine: run and agent state machines, plans, policy, budgets, approvals, the review loop, the compiled workflow program, check blocks. No I/O                                                        |
| `@acp/server`              | `packages/server`               | Composition root: config, the pipeline, services, routes, SSE, hooks, managed-run effects, git workspaces, the harness runner, GitHub, static UI                                                                  |
| `@acp/web`                 | `packages/web`                  | React + Vite + Tailwind UI                                                                                                                                                                                        |

```mermaid
flowchart BT
  core["@acp/core<br/>(zod only; no Node or DOM APIs)"]
  db["@acp/db"] --> core
  orch["@acp/orchestrator"] --> core
  cc["@acp/adapter-claude-code"] --> core
  demo["@acp/adapter-demo"] --> core
  server["@acp/server"] --> db & orch & cc & demo & core
  web["@acp/web"] --> core
```

`eslint.config.js` enforces the arrows (`no-restricted-imports`): `core` imports no workspace
package; `db`, `orchestrator` and the adapters import only `core`; `web` imports only `core`;
`server` imports everything except `web`. Adapters never touch the database. Changing this needs an
ADR.

Inside `@acp/server` the layering is `routes → services → repositories (from @acp/db)`. Route
handlers validate input with Zod, call one service method and map the result to a DTO; they hold no
business logic. Every mutating route needs the CSRF header (`X-ACP-CSRF`).

## 3. Event flow (observation) [implemented]

1. **Discover.** The adapter lists allowlisted transcript files under the Claude data directory
   ([provider-adapters.md](provider-adapters.md) §3). It peeks only at the first `cwd` of each
   file to decide whether it belongs to a registered project root. Files outside registered roots
   are not ingested.
2. **Read incrementally.** For each file, the adapter reads from the persisted checkpoint up to the
   last complete newline. A trailing partial line is left for the next pass.
3. **Normalize.** Each record becomes zero or more `NormalizedEvent`s (`@acp/core`), each with a
   stable `dedupKey` and a `SourceRef` (path and byte offset).
4. **Pipeline transaction.** In one SQLite transaction the pipeline:
   - validates each event with `NormalizedEventSchema`;
   - `INSERT … ON CONFLICT(dedup_key) DO NOTHING`;
   - for newly inserted events only, updates projections: sessions, edges, usage observations and
     records, and snapshots;
   - advances the file checkpoint.
5. **Publish.** Only after commit does the pipeline publish compact change notifications to SSE
   subscribers. Each carries the event row id, which SSE uses as `id:`.
6. **Hooks.** A hook POST is validated, normalized into hook-channel events and sent through the
   same pipeline. If the payload names a `transcript_path` that passes the allowlist, the adapter
   schedules an immediate read of that file, so live updates arrive faster than the polling
   interval.

A periodic scan (default 5 s, with `fs.watch` as a hint only) is the fallback. Correctness never
depends on hooks being configured.

## 4. Two-level deduplication (ADR-0006) [implemented]

- **Record level:** `events.dedup_key` is unique. Re-reading a file, restarting or receiving a
  duplicate hook inserts nothing new.
- **Fact level:** projections have natural keys: usage by `(provider, message_id)`; sessions by
  `(provider, provider_session_id, provider_agent_id)`; edges by `(kind, child)`; tool calls by
  `tool_use_id`. Two channels reporting the same fact converge on one row.

Details: [usage-accounting.md](usage-accounting.md).

## 5. Persistence [implemented]

SQLite through `better-sqlite3` (synchronous, in-process; ADR-0003):

- WAL mode, `foreign_keys=ON`, `busy_timeout`.
- Migrations are numbered `.sql` files (`packages/db/src/migrations/`, 0001–0011) applied in order
  inside a transaction and recorded with a checksum in `schema_migrations`. An applied migration is
  never edited; a change is a new migration.
- Timestamps are UTC ISO-8601 strings.
- The default location is `~/.agent-control-plane/acp.sqlite` (`ACP_DATA_DIR`). Demo mode uses a
  separate `demo.sqlite`, rebuilt on every start (ADR-0007).
- No conversation content is stored (ADR-0009). The owner-facing texts the app itself exchanges
  (the lead chat, plans, review findings, agent notes, run summaries) are the documented exceptions
  (ADR-0015, ADR-0016, ADR-0021, ADR-0024, ADR-0026).

## 6. Live updates [implemented]

`GET /api/events/stream` is SSE. Messages are small invalidation notices
(`{ kind, sessionId?, projectId? }`), not payloads; the client refetches the affected resources
through REST, so the UI never shows data that is not persisted. `Last-Event-ID` resumes from the
event row id, and a heartbeat comment is sent every 15 s.

## 6a. Renaming and re-pointing a project (`PATCH /api/projects/:id`) [implemented]

`PATCH /api/projects/:id` takes `{ name?, rootPath? }` (at least one; `UpdateProjectInput` in
`@acp/core/api`) and returns the `ProjectDto`. It renames the project and/or re-points its root
path. Only the database changes: nothing is moved, created or deleted on disk. A new root must be
an absolute path, as on registration (a relative one such as `.` answers 400), and is then
normalized like on registration; a root already used by another project answers 409, an unknown
project 404, an invalid body 400. After a re-point, sessions that were unassigned are matched
against the new root, and a `projects-changed` notice is published.

A new root is refused with 409 `project_busy` while the project has a run that has not ended or a
check or setup step running (the same rule as removing a project, ADR-0036): worktrees, ticket
branches and checks belong to the repository at the old folder. A rename alone, or the same root
again, is never refused. Once a new root is saved, code map builds that read the old folder are
dropped and an open assistant chat for the project ends; a chat still starting then (checking the
folder or provider) is refused with 409 `project_folder_changed` and can be started again. Ended
tickets, runs and code map manifests keep their records, which name commits of the old repository:
if the new folder is a different repository, those commits cannot be read there, and the code map
shows the last map built until it is refreshed.

In project **Settings**, the Folder fact is an editor (a new absolute path and Save). When the
registered folder no longer exists on disk, the setup, harness and context views show a
missing-folder notice instead of failing, and the folder editor stays available so the path can
be fixed.

## 7. Network posture [implemented]

- The server binds `127.0.0.1` only.
- No outbound calls of its own: no telemetry, no update checks. The two exceptions are the `claude`
  process the Agent SDK starts for a managed run (ADR-0012), and, on the owner's click only, `git
push` to the project's `origin` and the GitHub CLI `gh` with the owner's own login (ADR-0025).
  Nothing runs on a timer.
- The hook receiver requires a per-install token header. Custom headers force a CORS preflight,
  which the server rejects for foreign origins, so browser pages cannot forge hook events.

See [security.md](security.md).

## 8. Managed runs [implemented]

A ticket run is driven by the pure engine in `@acp/orchestrator`. Every input (the owner's click,
an agent's tool call, an agent event) is a command `(state, input, ctx) → { state, effects }`. The
server **persists the new state first**, then carries out the effects in order: start or message an
agent through the adapter, create a git worktree, run checks, post a ticket comment. A refusal
leaves the state unchanged. The model plans and recommends; the engine enforces limits, budgets,
permissions, isolation and cancellation (ADR-0013).

```mermaid
sequenceDiagram
  autonumber
  actor Owner
  participant Web as Web UI
  participant Srv as Server (services + effects)
  participant Eng as Engine (@acp/orchestrator)
  participant Ad as Managed adapter (Agent SDK)
  participant Git as git (worktrees)

  Owner->>Web: Start ticket
  Web->>Srv: POST (CSRF)
  Srv->>Eng: createRun / start
  Eng-->>Srv: state + effects (start planner or lead)
  Srv->>Ad: start agent (read-only role)
  Ad-->>Srv: plan submitted
  Srv->>Eng: plan-submitted
  Owner->>Web: Approve plan
  Srv->>Git: create the ticket branch from its start branch
  Srv->>Eng: decidePlan
  Eng-->>Srv: start-agent effects (helpers)
  Srv->>Git: one worktree per helper
  Srv->>Ad: start helpers
  Ad->>Srv: tool permission requests
  Srv->>Eng: requestPermission (mode, allowlist, guard)
  Eng-->>Ad: allow / deny / ask the owner
  Ad-->>Srv: helper turn ended
  Srv->>Git: seal (commit) the worktree, run checks
  Srv->>Eng: review loop (section 10)
  Owner->>Web: Merge ticket branch, or Push and open PR
  Srv->>Git: merge into the target / push (section 12)
```

- **Roles.** A planner (optional) and the lead are read-only; the lead works in the project root
  and drives the run through its own tools (`start_agent`, `merge_change`, `request_rework`,
  `discard_change`, `ask_owner`, `request_review`). Helpers and the tester edit, each in its own
  worktree. Reviewers read a detached checkout. Limits: at most 6 helpers at once (the project sets
  its own limit) and an agent tree at most 2 deep (ADR-0016).
- **Launch.** The managed adapter starts each agent with the SDK's `query()` in `default`
  permission mode (never `bypassPermissions`), with a fixed tool set per role, the session name
  the app chose (ADR-0024) and the block's model and effort (ADR-0028). Tool requests come back
  through `canUseTool` to the engine's approval gate.
- **Approval modes** (ADR-0021, ADR-0022): Manual, Auto edits (edits inside the agent's own
  worktree and the project's exact checks), Auto (plus the project's command allowlist) and Full
  auto (Claude Code's auto mode inside the OS sandbox). They apply per workflow block; a ticket's or
  run's mode is a ceiling that can only tighten a block (ADR-0023). The lead never approves tool
  requests.
- **Budgets and stops.** A soft budget per agent counts output plus new input tokens (ADR-0014);
  reaching it blocks the agent until the owner raises it. Stop, Stop all and a run timeout
  (`ACP_RUN_TIMEOUT_MS`, 2 hours) cancel children first. After a restart nothing relaunches by
  itself: interrupted work becomes `NEEDS_REVIEW`.
- **The run timeout counts working time** (v0.3.1). Time a loop run spends waiting only for the
  owner (a change at `needs-owner` and no agent but the lead still working) is not counted
  (`isRunOverdue` in `@acp/orchestrator`; the waits are kept in memory only). A run whose other
  helpers keep working while one change waits keeps its clock running. When the timeout does stop a
  run, a helper whose change waits for review ends `CANCELLED`, as with Stop all, and the other live
  agents end `TIMED_OUT`.
- **Rework in a new session** (v0.3.1). A rework turn resumes the helper's saved session. If that
  resume fails before the session answered (no usage, no tool call), the adapter starts the turn
  once more in a new session, in the same worktree with the helper's earlier work, and the prompt
  says so. The engine keeps the new session id for later reworks and tells the lead, and the
  ticket gets a line for the owner.

- **Two providers** (ADR-0031, CX series) **[implemented on `feat/codex-integration`]**. Each
  agent block (lead, planner, helper, reviewer, tester) runs on Claude or on Codex: the node's
  provider, else the project's default, else Claude. The server keeps one managed adapter per
  provider and starts each agent on its own provider's adapter, never on another. An agent's
  provider is fixed when it starts, so its follow-up or rework resumes only its own provider's
  session. A provider with no adapter, or one not available, ends the agent with
  `provider-unavailable`. `@acp/adapter-codex` drives `codex app-server` over stdio with a
  per-agent permission profile ([provider-adapters §12](provider-adapters.md)). Codex usage is
  recorded through the pipeline on the `managed` channel
  ([usage-accounting §10](usage-accounting.md)). Lead/agent messaging (ADR-0033) is the same for
  both.

The run and agent state machines are in [orchestration-lifecycle.md](orchestration-lifecycle.md).

## 9. Workflow graphs (ADR-0023, ADR-0027, ADR-0028) [implemented]

Each project draws its own workflow on the Workflow page from rule-checked blocks: the ticket, a
planner, the lead, named helpers, a helper pool, change and final reviewers, a tester, Checks
blocks and the Finish block (stored as `ticket-merge`, `owner-merge` and `done`).

```mermaid
flowchart LR
  G["Project graph<br/>(project_workflow, version 3)"] --> V["validateWorkflowGraphV3<br/>(@acp/core, pure)"]
  V -->|"problems: refuse save or start"| X["422 / 409 workflow_invalid"]
  V -->|valid| C["compileWorkflow<br/>(@acp/core, pure)"]
  C --> P["Program<br/>agents, links, check blocks,<br/>modes, models, effort"]
  P -->|"snapshot in orchestration_runs.limits"| E["Engine runs the program<br/>(@acp/orchestrator)"]
  E --> L["Live run graph on the ticket page"]
```

- The same pure validator runs in the editor and on the server; a graph saves and a run starts
  only when it validates and compiles. No graph can switch off a safety rule: only helpers and the
  tester edit, only the lead merges into the ticket branch, and only the owner finishes.
- A version 1 workflow is migrated on read; a run snapshots its graph and compile context, so a
  restart compiles the same program.
- **Version 3 (ADR-0037, AR-4).** The workflow API (`GET`/`PUT /api/projects/:id/workflow-graph`,
  `POST …/validate`) and the run graph (`GET /api/runs/:id/workflow-graph`) carry version 3: one
  Agent block whose role comes from its arrows, research and custom arrows, labels and purposes,
  several planners and review fan-out. A stored version 2 graph and a version 1 workflow are served
  migrated (lossless); a `PUT` stores version 3, and still takes a version 2 graph from an older
  client, migrated first. New runs snapshot version 3; older runs keep their own snapshot.
- **Playbooks (ADR-0046 step C).** A project's workflows are named playbooks (`project_playbooks`,
  `project_playbook_types`, migration 0026): a version 3 graph, a name (1–40 characters, unique per
  project ignoring case), the ticket types it serves (a type maps to at most one playbook) and
  exactly one default. `GET`/`POST /api/projects/:id/playbooks`, `GET`/`PATCH`/`DELETE
…/playbooks/:playbookId`, `PUT …/types`, `POST …/default` and `GET`/`PUT …/graph` are owner
  actions (CSRF). A run resolves its playbook once, at Start: the owner's `playbookId`, else the
  one mapped to the ticket's type, else the default; it records the playbook id, a name snapshot
  and the source (`owner`, `mapping`, `default`) next to its own graph snapshot. Materialisation
  is lazy: only a stored version 2 or 3 `project_workflow` graph becomes the default playbook
  ("Default workflow", at start-up and on first read); a version 1 or never-saved project keeps
  computing its graph at each Start from the project's approval mode until the owner first saves a
  playbook. `project_workflow` is never written again; `GET`/`PUT …/workflow-graph` read and write
  the default playbook. The version 1 `PUT …/workflow` converts (with the project's mode now) and
  saves as the default playbook, first save or not; the version 1 `GET` answers with the version 1
  setup the default playbook was made from, and with 409 `workflow_is_graph` when it has none, as
  over a graph in 0.5.0. A first `POST …/playbooks` makes the computed default and the new
  playbook in one transaction: a refusal leaves the project with no playbook.
- **Lead autonomy, required blocks, the hold and decisions (ADR-0046 step D).** A project has a
  lead autonomy: `strict` (the default, and what every existing and every newly made project has
  until the setup wizard of step E), `guided` or `open` (`project_setup.lead_autonomy`, migration
  0027; `PUT /api/projects/:id/setup` takes `leadAutonomy`, `null` meaning `strict`). A run copies
  its project's mode at Start (`orchestration_runs.lead_autonomy`) and keeps it. A strict run is
  exactly a 0.5.0 run: no hold, none of the new tools, no decision rows. An Agent block is
  `required` or `optional` (`AgentNode.requirement`; a change reviewer is required unless the
  owner marks it optional). In a `guided` or `open` run the lead may skip an optional block that
  has not started (`skip_block`) and send a loop round once more (`repeat_loop`); the engine
  refuses a required block, a block that has started or one the plan has a step for, a skip whose
  cascade removes a required block, a Checks block or a started block, the planner, and any graph
  that does not validate and compile. A standing run of a guided or open project whose playbook the
  owner did not name at Start opens a **hold**: the run is PLANNING, no agent has started, and the
  lead's first turn sees the project's playbooks. `choose_playbook` takes only a playbook the
  owner marked `selectableByLead` whose graph passes the **floor** (the project's own flow's
  required roles, Checks blocks, Author block, gates and per-role approval modes); in `open` it
  may add up to 4 helper, tester or final-reviewer blocks from the owner's other playbooks, with the
  engine's own arrows and the stricter approval mode. The hold closes on the lead's choice, the
  owner's **Start with** (`POST /api/runs/:id/playbook`, CSRF; any playbook, no floor), the lead
  being switched off, 10 minutes (`PLAYBOOK_HOLD_MS`), or a restart. Its time is not run time
  (`runTimeoutMs`). The accepted choice or skip replaces the run's graph snapshot in the same
  transaction that records the decision (`run_decisions`: kind, who, the subject's id and name,
  the lead's reason capped at 300 characters, the time); a restart reads the stored snapshot and
  never replays decisions. `GET /api/runs/:id/decisions` and the run detail list them; the run page
  and the plan approval show the playbook, who chose it and every decision, and the lead's reason
  is data: quoted in later briefs and never logged.
- **Several planners (ADR-0037 §4).** Each planner's plan is stored as a plan option
  (`ticket_plan_options`, migration 0016) and shown side by side on the ticket page. The owner
  approves one (`POST /api/tickets/:id/plan-options/decision` with `planOptionId`), which becomes
  the run's plan in `ticket_plans` exactly like a single planner's; the others are kept as not
  chosen. Request changes goes to every planner. A run with one planner is decided as before.
- **Roles from arrows (ADR-0037 §1–3, §5).** `deriveRoles` (core, pure) gives each Agent block one
  role from its arrows; a block with none or two is a validation error. The role is the agent's
  run `kind`, so tools, worktree, approvals and read-only rules follow it as before: no arrow,
  block setting or run mode gives a planner, researcher or reviewer edit rights. Researchers run
  read-only in the project folder before the planner (or planning lead) they research for, or
  when the lead starts one wired to it; their `report_findings` note reaches the target's brief.
  A custom arrow orders two agents and hands the source's output note to the target. A change can
  go to several reviewers; any `rework` verdict means rework, and the lead hears every verdict,
  including "no verdict". Arrow labels and purposes are the owner's text but reach agents only as
  quoted data; since 2026-11-14 every arrow's reach the agent it concerns (helper, planner,
  reviewer, tester, final reviewer, the lead for findings; `WorkflowProgram.arrowNotes`). The live run graph shows each arrow's label, and its purpose on hover.
- **Failure routing (ADR-0038, FR series)** [implemented on `feature/workflow/failure-routing`;
  real run done 2026-11-14]. A tester ends with `report_test_results` (stored as a `test-results` ticket
  comment). Every failure (tests, checks, a harness that cannot run, review rework, a merge
  conflict) gets a `FailureContext` (core) with the likely authors (helpers whose changes touched
  the failing files) and the rounds, rendered as quoted data for the lead, which always gets it.
  A `when` arrow (graph version 3) from the block where the failure happens to a helper, the lead
  or the **Author** routing block sends it on: the compiler gives `program.failureRoutes`, and the
  engine's one router (`orchestrator/src/failure-router.ts`) starts a bounded fix turn and tells
  the lead, which may move it (`reroute_fix`) or stop it. Rework arrows and a Checks block's
  "back to the helper" are read as derived routes and behave as before. The lead's brief has
  "Your workflow" (`describeWorkflow`, also the `view_workflow` tool and the editor's "Flow in
  words"). The live run graph lists the Author block's fixers and the rounds each When arrow used
  (`RunWorkflowGraphDto.whenRounds`); each routed failure is a one-line app comment on the
  Conversation tab. Once a routed fix of a tester's failure is merged, `nextStage` runs that tester
  again (`EngineFix.retestNodeId`; a When arrow's `retest: false` switches it off), and the
  retest's own failures keep the fix's lineage and rounds (ADR-0038 §4, amended 2026-11-14).
- **The run map (ADR-0040, RM series)** [implemented on `feature/workflow/run-map`]. The lead's
  "Your workflow" and `view_workflow` are now its playbook (`workflowPlaybook`/`renderPlaybook`,
  core): numbered stages in run order, each failure under its stage, then the agents; the editor's
  "Lead's playbook" panel shows the same text (it replaces "Flow in words"). Tidy layout puts blocks
  in stage columns (`layout.ts` `columnOf`); `routing.ts` plans on the canvas turned on its side, so
  columns route as rows did, spreads the links meeting one side of a block into bundles and sends a
  link that skips columns round below them. Links are coloured by family (one `EDGE_LOOK` for the
  editor and the live graph) and every Agent block shows its "When to use" (`whenToUse`).
- **Blocks by ticket type (ADR-0039, TT series)** [implemented on `feature/workflow/ticket-types`].
  An Agent block may run only for some ticket types (`ticketTypes`). The ticket start runs
  `specialiseForTicket` (core, pure) on the project's graph for the ticket's type before it
  validates and compiles, and snapshots that graph, so the engine and the live graph see only the
  blocks that run (skipped chain steps are stepped over; researchers and change reviewers left
  without a role go too; without planners the plan path runs through the lead). The blocks that
  stay lose their `ticketTypes`, so the snapshot validates and recompiles on its own (at the start
  and after a restart). The validator refuses a graph a skipped-for type cannot run
  (`ticket-type-breaks-workflow`).
- Templates: "Lead only", "Today's setup", "Reviewer ↔ helper loop", "Behaviour-driven (BDD)"
  (version 3 only: analyst and scenario tests for feature tickets, tester for every type).
- **Linking in the editor** (v0.3.1). A link starts from a connector on any side of a block, snaps
  onto the nearest block that accepts it, or is made by clicking a connector and then a block, or
  with "Link to…" in the block's panel or menu. Every one of these, and moving a link's end, asks
  core's `canConnect`, so the editor adds no rule of its own; when only one kind of link fits it is
  made at once. Undo and redo (50 steps) and Tidy layout are editor state only
  (`packages/web/src/features/workflow/editor/`).

## 10. The review loop and the ticket branch (ADR-0021) [implemented]

```mermaid
flowchart TD
  H["Helper finishes a turn"] --> S["Seal: commit its worktree"]
  S --> CK{"Checks block on<br/>the change?"}
  CK -->|"fail, onFailure: helper"| RW
  CK -->|pass or none| R["Review: a read-only review agent<br/>or the lead"]
  R --> D{"The lead decides"}
  D -->|merge_change| M["Checks before the merge (if placed),<br/>then advance the ticket branch<br/>(compare-and-swap)"]
  D -->|request_rework| RW["Helper resumes in the same worktree<br/>(2 rounds by default)"]
  D -->|discard_change| X["Change dropped"]
  D -->|ask_owner| O["The owner decides"]
  RW --> H
  M --> HO["request_review: hand over"]
  HO --> F["Optional final review and tester<br/>on the ticket branch"]
  F --> FIN["Finish: the owner merges into the target<br/>or pushes and opens a pull request"]
```

- **Plan approval** creates the ticket branch from its start branch; helpers and the tester start
  from its tip.
- **The lead merges** each accepted change into the ticket branch only; a conflict is refused with
  the file names.
- **The owner merges once.** At REVIEW the combined diff and the checks on the tip are shown; the
  owner merges, merges anyway with a reason (when a Checks block gates the tip), requests changes
  (back to the lead) or discards. The lifecycle details are in
  [orchestration-lifecycle.md](orchestration-lifecycle.md) §0.1.

## 11. The harness and checks (ADR-0017, ADR-0027, ADR-0028) [implemented]

- **The manifest.** `.acp/harness.json` in the project lists checks as argument arrays with time
  limits, labels and a `required` flag, and up to 5 setup steps. It is read from the project's own
  checkout, never from an agent's worktree.
- **The runner** (`packages/server/src/harness`, `board/checks.ts`) spawns each command with no
  shell, a bare command name, its own process group, a filtered environment and a time limit, and
  keeps only the redacted last lines of output. One check runs at a time.
- **Where they run.** Setup steps run in each editing agent's new worktree before it starts and in a
  fresh checkout before checks; never in the owner's folder, never for read-only roles. A step that
  needs the network runs only while the project's "Setup may use the network" switch is on.
- **Checks blocks** are optional and placed in the graph: on a helper's change, before the lead's
  merge, or on the ticket branch. Each selects checks (`required`, ids or labels) and says who hears
  a failure (`helper`, `lead` or `owner`). Checks gate only where a block is placed; the editor
  warns when a workflow has none.
- A branch-managing git command is never pre-approved as a check and never run by the runner.

## 12. GitHub and branching (ADR-0025) [implemented]

- **Branching strategies** (GitHub flow, Git flow, custom, or none) live in the project setup: the
  base branch, the default target, where ticket branches start, and a name template such as
  `{type}/{key}-{slug}`. A ticket can set its own name, target and start branch. Without a strategy
  the branch is `acp/<KEY>`.
- **The local merge** into the target fast-forwards a clean checkout when the target is checked out
  there; otherwise it moves only the target's ref by compare-and-swap; it is refused when the target
  is checked out in another worktree. Never forced.
- **`code-host/`** wraps one provider interface (GitHub's `gh` today): `status`, `push`,
  `openPullRequest`, `view`, merge and delete. Commands run through an injected runner (`execFile`,
  argument arrays, time limits, no prompts, stderr dropped). Pushes go to `origin`'s configured
  address, never a planted push URL, and are never forced.
- **Only on the owner's click** (CSRF): Push & open PR, Push new commits, Merge pull request and
  Delete branch. A pull request state is read when the owner opens the ticket or clicks Refresh.
  The app never reads or stores a token.
- **[planned]** other code hosts (for example GitLab's `glab`) behind the same interface.

## 13. The branch guard (F-1, F-2; ADR-0013, ADR-0025) [implemented]

Two independent layers keep agents and the app off branches they must not move.

```mermaid
flowchart LR
  subgraph Agents["Agent layer: helpers and testers, every mode"]
    A1["PreToolUse hook denies<br/>branch-managing git / gh"]
    A2["Approval gate denies the same<br/>without asking"]
    A3["disallowedTools deny rules"]
    A4["Full auto: OS sandbox denies<br/>writes to the repository's .git"]
  end
  subgraph App["App layer: the workspace manager"]
    B1["Acts only on the ticket branch<br/>recorded for the run"]
    B2["Refuses the target, main, master,<br/>strategy branches, origin's default,<br/>the checked-out branch"]
  end
  Agents --> W["Worktree changes are committed<br/>by the app (seal), never by the agent"]
  W --> App
```

- **Agent layer.** The command reader in `@acp/core` (`workspace/git-guard.ts`) splits a command
  the way a shell would (quotes, `;`, `&&`, pipes, subshells, `sh -c`, `eval`, wrappers such as
  `env` and `xargs`) and allows only reading git commands and changes to the agent's own files and
  index. `checkout`, `switch`, `commit`, `reset`, `merge`, `rebase`, `push`, `fetch`, ref and
  worktree writes, aliases and `-c` are denied, as are `gh pr checkout|merge`, `gh repo sync` and
  `gh api`. Research: [f-1-branch-guard-2026-10-24.md](research/f-1-branch-guard-2026-10-24.md).
- **App layer.** Every ticket-branch operation (create, advance, update from the target, merge,
  discard, push) checks the name with `GitBranchNameSchema` and the refusals above. Git runs with
  argument arrays only, serialized per worktree and per repository.
- The [adversarial suite](testing/adversarial.md) makes fake agents attack both layers.

## 14. Planned modules [planned]

None of these exist yet; do not build them outside their phase ([roadmap.md](roadmap.md)):

- **Usage reliability (Phase 2):** a versioned pricing table and cost estimation with provenance,
  optional OpenTelemetry ingestion as a second usage source, retention and purge.
- **Harness Lab (Phase 5):** repeated baseline vs harness-assisted runs and comparisons.
- **Codex observation (Phase 6):** reading Codex's own session files with an `ObservationAdapter`
  in `packages/adapters/codex`. The managed Codex adapter is built (section 8); observation stays
  deferred by owner decision (ADR-0031). The `Session` and `AgentRun` split
  ([domain-model.md](domain-model.md)) keeps that open.
- **Recommendations (Phase 7):** research.

## Where to read next

- [domain-model.md](domain-model.md): sessions, agent runs, edges, usage and provenance.
- [usage-accounting.md](usage-accounting.md): deduplication and token accounting.
- [provider-adapters.md](provider-adapters.md): the Claude Code adapter and its file allowlist.
- [orchestration-lifecycle.md](orchestration-lifecycle.md): run and agent states.
- [security.md](security.md): the threat model and rules.
- [decisions/](decisions/README.md): ADR-0001 to ADR-0028 (accepted) and ADR-0029 (proposed).
