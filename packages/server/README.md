# @acp/server

The composition root of Agent Control Plane. It reads Claude Code session files through the
adapters, ingests them into SQLite, and serves the REST API, the SSE stream, the hook receiver and
the built web UI on `127.0.0.1`. It also runs managed runs: it drives the pure engine in
`@acp/orchestrator`, starts agents through the Claude Code adapter, and does the git work, harness
checks, skills, attachments and the owner's GitHub actions the engine asks for or the owner clicks.

## Running

| Script (in `packages/server`) | Runs                                                          |
| ----------------------------- | ------------------------------------------------------------- |
| `dev`                         | `src/main.ts` with tsx and the `development` export condition |
| `start`                       | `dist/main.js` (after `build`)                                |
| `hooks:snippet`               | `src/hook-snippet.ts`: prints hook settings for you to paste  |

The root `pnpm dev` runs this server and the web dev server together. `src/main.ts` loads the
config, calls `startServer` (`src/bootstrap.ts`), serves `packages/web/dist` when it has been built,
and closes cleanly on SIGINT/SIGTERM. The environment is parsed by `src/config.ts` and fails fast on
bad values: `ACP_PORT` (7420), `ACP_DATA_DIR` (`~/.agent-control-plane`), `ACP_CLAUDE_DIR` (else
`CLAUDE_CONFIG_DIR`, else `~/.claude`), `ACP_MODE` (`live` or `demo`), `ACP_POLL_INTERVAL_MS`,
`ACP_ACTIVE_WINDOW_MS`, `ACP_STALE_AFTER_MS`, `ACP_MANAGED` (`on`/`off`; unset means on in live
mode, off in demo) and `ACP_RUN_TIMEOUT_MS` (2 hours). The owner-facing table is in
[START.md](../../START.md). Demo mode uses its own `demo.sqlite` and the demo adapter; the Agent SDK
never runs in demo mode.

## What it contains

- `bootstrap.ts`, `app.ts`, `config.ts`, `main.ts`: wiring. `createApp` builds the Express app
  without listening, so tests drive it with supertest.
- `pipeline/ingest.ts`, `scheduler.ts`: ingestion (validate, dedupe, persist, project, checkpoint
  in one transaction, then publish) and single-flight polling; `notifier.ts` fans notices to SSE.
- `services/`: the observation reads (projects, sessions, usage, overview, diagnostics).
- `hooks/`: `POST /api/hooks/claude-code`, authenticated by the `x-acp-hook-token` header against
  `<ACP_DATA_DIR>/hook-token`; answered 204. Hooks only add lifecycle facts and trigger a poll.
- `control/`: managed runs. `service.ts` applies engine commands, persists through `store.ts`, then
  carries out the effects; plus the CSRF token, the allowlist's path resolution, review checkouts,
  the review loop's git effects, Full auto's sandbox paths, session names and run summaries.
  `session-scheduler.ts` is the one place every managed session takes a slot (below).
- `workspace/`: git worktrees for helpers (`<ACP_DATA_DIR>/worktrees/<run>/<agent>`), diffs,
  merges and the ticket branch. The server starts only `git`, the SDK's `claude`, the harness's
  check commands and `gh`, always as argument arrays and never through a shell (ADR-0013).
- `board/`: projects, setup, tickets, comments, attachments, activity, checks on changes, ticket
  totals, and the owner's ticket-branch actions.
- `code-host/`: `origin` and GitHub through the owner's `gh` login (ADR-0025). Only on the owner's
  click, never on a timer or for an agent; no token is read or stored. Also reads the origin's open
  issues for the Board's "Import from GitHub" (`issues.ts`, ADR-0048 §5): list, import as Backlog
  tickets and link, all read only (a ticket's source is kept in `ticket_sources`); the only thing
  that goes back is "Closes #n" in the body of a pull request the owner opens (built from the
  stored link; `closing-keywords.ts` breaks any other "closes #n" in the body). An import reads
  with no lock held and within one deadline (75 s), then takes the project's lock only to write.
- `harness/`: `.acp/harness.json`, the check runner, main-branch checks and check blocks, and
  the `docker` client (ADR-0041, proposed): whether Docker and a project's image are there, stopping
  and removing check containers, and the startup sweep of leftovers, which runs only when a project
  uses the docker backend.
  A project whose owner-only execution setting is `docker` runs each setup step and check as its
  own `docker run --rm` (no network unless an allowed setup step, no capabilities, limits, the
  checkout at the same path); if Docker or the image is missing nothing runs, and the harness
  status says why. The setting is stored in `project_execution`; the only route and control for it is
  the dependency cache switch below.
  Setup steps of a docker project keep a dependency cache (ADR-0045): `harness/dep-cache.ts` makes
  the key (a sha256 over the root lockfiles, as `depCacheKey`) and records when each volume was last
  used (`dep-cache-use.json` in the data folder); the runner makes the named volume
  `acp-deps-<project>-<key>` ready through the docker client (`prepareDepVolume`, which creates it
  with the labels `acp.project` and `acp.kind=deps` and hands it to the step's user), mounts it at
  `/acp-cache` with fixed cache variables (core's `dockerRunArgv`), and afterwards keeps the
  project's two newest volumes (`sweepDepVolumes`). A check never gets the cache. Removing a
  project removes its volumes (`projects/removal.ts`). The owner's switch is
  `PUT /api/projects/:id/execution/dependency-cache` (`board.setDependencyCache`); it needs the
  docker backend.
- `workflow/`, `skills/`, `tokens/`, `attachments/`: project workflows and graphs, the run's skills
  plugin, project skills and agent files (ADR-0018), the Tokens page, and attachment storage.
- `http/`: `localOnlyGuard`, request ids and the error handler.

## HTTP API

Every route is under `/api`. `localOnlyGuard` answers 403 to a non-loopback `Host`, a foreign
`Origin` and CORS preflights. Every mutation of the control panel, board, workflow, skills and
agents routes, and `POST /api/projects`, needs the `X-ACP-CSRF` header with the token from
`GET /api/control/token` (new on each start). Errors have one shape,
`{ error: { code, message, requestId } }`, made only in `http/middleware.ts`; engine refusals keep
their code in snake_case. Responses are parsed by their `@acp/core/api` DTO before they are sent.

- `routes/api.ts`: health, overview, capabilities, discovery, ingestion diagnostics, events,
  projects, sessions and usage.
- `routes/stream.ts`: `GET /api/events/stream`, SSE invalidation notices (`events-ingested`,
  `projects-changed`, `runs-changed`, `approval-requested`, `chat-message`, `tickets-changed`).
- `routes/control.ts`: runs, chat, stop, agents, review, ticket branch, workflow state, approvals.
  With managed runs off these answer `404 managed_disabled`.
- `routes/board.ts`: projects (new, delete, setup), harness, code host, branches, board, tickets,
  comments, attachments, activity, pull requests, plan decisions, checks.
- `routes/project-vm.ts`: `GET /api/projects/:id/vm` and `POST` (create, 201), `POST .../start`,
  `POST .../stop` and `DELETE` of the project's VM; all answer a `ProjectVmDto` (ADR-0043,
  proposed; see "Project VMs" below).
- `routes/project-lead.ts`: `GET /api/projects/:id/lead` (read-only), `PUT .../lead/settings`
  (on or off), `PUT` and `DELETE .../lead/notes/:noteId` and `DELETE .../lead/questions/:questionId`, `POST .../lead/questions/:questionId/answer` and
  `POST .../lead/continue` (the owner's Continue, step 6);
  all answer a `ProjectLeadDto` (ADR-0044; see "The standing project lead" below).
- `routes/project-policy.ts`: `GET` and `PUT /api/projects/:id/policy`, the project's saved
  policy (`ProjectPolicyDto`; ADR-0043 §7, proposed). `PUT` needs the CSRF token. Present in demo
  mode too (it only stores).
- `routes/workflow.ts`, `routes/skills.ts`, `routes/agents.ts`, `routes/tokens.ts`: project
  workflows and graphs, skills, agent files, and token usage.

Route handlers only parse input and call a service: `routes → services → repositories`. Business
logic lives in the services (`board/`, `control/`, `workflow/`, ...), never in a route.

## Project VMs (ADR-0043, proposed)

`vm/` holds one Docker Sandboxes VM per project. `vm/sbx-client.ts` runs `sbx` (argument arrays,
`shell: false`, own process group, filtered environment, time limit) and `vm/project-vm-service.ts`
decides when. Mounted with the control panel. `vm/agent-runtime.ts` is what agents use: it makes
sure the VM runs, hands out a per-agent VM spec and stops an agent's process.

- Create, start, stop and remove are the owner's actions. One action per project at a time
  (`409 vm_busy`); `GET` is never blocked and shows `busy`. A create or start also refuses while
  another project's create or start runs, and stops every other running project VM first: at most
  one runs at a time.
- Create needs `sbx` (`503 sbx_unavailable`), 10 GiB free in the data folder (`409 vm_disk_low`)
  and a real `<data dir>/projects/<project id>` folder, made 0700 (`409 vm_folder_unsafe` for a
  symlink). A failed create leaves **no record**: the half-made VM is removed on a best effort and
  the answer is `502 vm_create_failed` with a fixed sentence. A failed start, stop or remove is a
  `502` and sets the record's `lastError` to the app's own sentence.
- Removing a project removes its VM and its `projects/<id>` folder (never the repository), and the
  reconcile after start removes `acp-p-*` VMs of this data folder that have no record. Not in demo
  mode.
- `sbx` output is never logged or stored: logs carry project ids, failure kinds and counts.
- A create or start is refused with `409 vm_in_use` while another project's running VM has agents
  (`inUse`, wired in `bootstrap.ts` to the control service and the assistant); nothing is stopped.

`AgentRunDto.runsIn` says where an agent started: `control/service.ts` writes `agent_runs.runs_in`
(`vm` when the launch carried a VM spec, `host` when not) when the managed `started` event arrives
(a handle whose stream fails first stays unrecorded), and `control/mappers.ts` reads it back; it is left out for an agent that never started and
for rows before migration 0020. A failed write is counted (`runs-in-unrecorded`), not fatal.

### The project policy (ADR-0043 §7, proposed)

`vm/project-policy-service.ts` stores and reports the project's policy (version 1: the egress
allowlist; the default is package registries and GitHub, never written until the owner saves).
`vm/policy-enforcer.ts` applies it to the project's VM, and only when the machine's **global** `sbx`
network policy is deny-all, which the owner sets (`sbx policy reset`, `sbx policy init deny-all`);
ACP never changes the global policy. Measured on `sbx` 0.56.0: a sandbox deny beats every allow, so
only a global deny-all lets a sandbox be held to an allowlist.

- **Mode** is read on every apply from `sbx policy ls <vm> --json`, global-scope rules only
  (`sbxGlobalMode` in core: `deny-all`, `other` or `unknown`). Only `other` (a global network
  allow is positively there): state `unenforced`, nothing is added or removed, agents still start.
  `unknown` (no recognisable global rule) is a failed apply and refuses. The detector follows the
  documented shape; the opt-in `tests/vm/policy-apply.real.test.ts` checks it on a switched
  machine.
- **Apply** adds one `--protocol tcp` allow rule per host, removes stale ones by id, and tracks the
  ids it added (`project_policy_rule`); the Claude kit rule, global rules and rules the owner added
  by hand are never touched (a hand-added allow still applies). It runs under the VM lifecycle lock
  after create, after start, before every agent start (`prepare`) and on `PUT`. `GET` reads the
  mode without the lock.
- **Fail closed.** Every outcome except `applied` and the positive `unenforced` refuses the agent
  start (`vm-unavailable`, "The project's network policy could not be applied: …"): an `sbx` error
  or timeout, an unreadable or unknown rule list, an unresolved journal row, an exception. A
  failure after create, start or `PUT` does not fail that action.
- **Journal.** `project_policy_pending` holds a host from before `sbx policy allow` is called until
  its answer is known, with the ids of the VM's rules for the host from before the call. The next
  apply adopts an untracked sandbox rule only when it matches a row and its id is not in that list,
  and only when exactly one is new; with none or several it adopts and removes nothing, fails
  (`POLICY_AMBIGUOUS`) and refuses agents until the owner saves the policy again
  (`enforced_since` on `project_policy_apply` keeps that the project was enforced).
- **Launch binding.** `prepare` returns a `PolicyBinding` (`applied` or `unenforced`, both with the
  saved policy's hash); the exec gateway calls `policyHolds` (the enforcer's `verify`) under its
  launch lock right before the spawn. It compares the hash and reads the global policy and the VM's
  rules again; a change refuses (`policy`), a rule list that cannot be read or recognised refuses
  with `policy-unverified` (retryable). The saved hash is compared again after the `sbx` read, a policy `PUT` writes under the same
  machine-wide lock (`underLock`), and the stop signal is checked again after that wait. A host
  `sbx` answers "covered" for is never adopted or removed.
- **Runs** record `policy_sha256` from their first VM agent, only when the state was `applied`.
- A `PUT` carries `expectedSha256` (the hash it started from, the default's while none was saved).
  A stale one is `409 policy_changed` with the stored policy in the body (`current`); the check
  and the write are one transaction (`putIfCurrent`).
- A `PUT` that adds a host while an agent of the project runs or starts (`controlService.vmInUse`
  or the assistant's) is refused with `409 policy_widening_during_run`.

Evidence and the caveats of `sbx policy`: docs/security.md, "VM network". Opt-in tests
(`ACP_SANDBOX_TESTS=1`, one throwaway `acp-p-*` VM each, only sandbox-scoped rules):
`policy.real.test.ts` pins the precedence that decided the design, `policy-apply.real.test.ts`
covers apply, with its deny-all part skipped (with a message) when the global policy is not
deny-all.

### Agents in the VM

For a project with a VM record (`vmRuntime.usesVm`), `control/service.ts` starts every agent in
the VM (lead, planner, researcher, helpers, tester, reviewers, follow-up and rework turns) and
`assistant/service.ts` does the same for the chat. One helper, `vmFor`, does it for all roles:

- a provider without `capabilities.projectVm` is refused before anything is prepared;
- `vmRuntime.prepare` makes the VM ready and returns the `AgentVmSpec` for `spec.vm`; a failure
  refuses the start (`vm-unavailable`, a diagnostic, the lead told, an app comment on the ticket)
  and the agent never runs on the host;
- every turn has its own identity in the VM (`<agent run id>-<16 hex>`, made by `prepare`); the
  next turn of the same agent (rework, follow-up) starts only after the previous turn's release
  has ended (`releases` in `control/service.ts`), and `prepare` hands back a lease on the VM that
  `vmFor` ends once the agent is registered as holding it;
- just before the adapter starts (control service and assistant), `vmPlacementChanged` reads `vmRuntime.usesVm` again: a VM that
  appeared or went meanwhile refuses the start (`vm-unavailable`), never a launch on the host;
- the VM is stopped (`vmRuntime.stop`) exactly once when the agent's turn ends: on a refusal, a
  stop while starting, an adapter that throws, a finished turn, a forced cancellation and at
  shutdown. `stop` answers `{ stopped }` after TERM to the agent's process group and cgroup, a grace
  period and KILL (also after a clean exit of the client: the stop script says when nothing is
  alive, and then no grace is waited; a turn that never ran gets no command), true only when the
  client has exited or the VM is stopped (a client that outlives TERM and KILL gets the whole VM
  stopped). The agent has `sudo` in its VM, so this is advisory. An agent not confirmed stopped
  (`stopped: false`) keeps its hold and its checkout, no agent of the project is prepared
  (`vm-unavailable`), and each sweep asks again; the assistant does the same for a chat. The
  sweep's forced cancellation waits for it, so a run whose agent is not confirmed stopped keeps
  cancelling.
  Read checkouts (`workspace/manager.ts`: `readCheckout`, `assistantCheckout`) and run
  folders (`vmRunFolder`) are removed with it, and the start-up cleanup removes leftovers;
- helpers, testers and reviewers use the VM-folder layout from `workspace/vm-layout.ts`; the lead,
  planner, researcher, follow-up turns and the assistant read their own checkout under
  `<vm folder>/read/`; attachment copies and the skills plugin are under
  `<vm folder>/runs/<run id>/`, in a new folder per agent start;
- nothing in the VM folder is trusted, and while its VM may run the host follows no path into it
  (ADR-0043 §6): every `sbx exec` goes through one gateway (`createVmGateway` in `vm/vm-exec.ts`:
  the lock of VM switching, the VM running and its generation checked under it); writes and
  removals run inside the VM over `sbx exec` (`vm/vm-exec.ts`, argv from
  core's `sbxVm…Argv`; `VmLayout.place`, `remove` and `overwrite` in `workspace/vm-layout.ts`, a
  tar packed by `workspace/vm-tar.ts`); host git on a VM tree works on a host-only snapshot the
  VM streams out (`withTree` in `workspace/manager.ts`, `VmLayout.snapshot`, the strict
  `extractTar`), with the trusted `--git-dir` from the owner's repository (the git runner's
  `confinedRoots` refuses any path in the VM folder); with the VM held stopped (`useVm` in
  `vm/project-vm-service.ts`) the host may act itself. Setup and checks run in host-only
  checkouts (`board/checks.ts`), start-up cleanup stops each VM first (`vmSweep` in
  `bootstrap.ts`), and a VM agent's usage is recorded from the managed stream
  (`control/managed-usage.ts`), never from its transcripts;
- the git broker (ADR-0043): `workspace/git-broker.ts` answers `git_status`, `git_diff`, `git_log`
  and `git_show` for a caller context the host derives (project, run, calling agent, view; the
  contracts are in `@acp/core`, `workspace/git-broker.ts`). It is read-only. `control/git-tools.ts`
  exposes the four tools to the agents of a VM project through the control-tool channel (`leadTool`
  in `control/service.ts`): the lead, a helper, the tester and a change reviewer, each with its own view (the tester's is its
  own workspace, like a helper's), built
  from the calling agent's identity (no tool input names a view) and refused for an agent that
  holds no VM; a tree is read in the generation the agent was prepared in
  (`VmAgentRuntime.generationOf`, required); an unknown generation is refused as
  `generation_unknown`. The git calls that build a view (tips and base commits) all go through
  `createViewLookups`, with the read-only environment and config. Views come from a `GitViewSource` the host
  implements from its records; commit ids are accepted only when they are a recorded anchor or
  reachable from one. A workspace read goes through `WorkspaceManager.inspect` (the seal's host-only
  copy, never starting a VM, refusing a stopped VM, a changed generation or a tree marked behind)
  and a temporary index with its own object folder, so the repository is not changed; log, show and
  the commit comparisons use the repository's objects only. Every call, and the manager calls `inspect`
  makes, runs with signature checks, lazy fetches, transports and system config off (an
  unreadable harness file is `unavailable`); a tree whose attributes name any filter is refused; a tracked
  file under a folder the copy leaves out stays as it is at head. `git-broker-parse.ts` parses
  git's `-z` output;
- the adapter side (`applyVm`, the spawner) is in `@acp/adapter-claude-code`; this package only
  supplies the runtime (`bootstrap.ts`).

A project without a VM is untouched: no `prepare`, no `spec.vm`, the same folders as before.

## The standing project lead (ADR-0044)

`lead/project-lead-store.ts` is the owner's view of a project's standing lead: its on or off
switch, its notes, its open questions and a summary of its queue. It reads and writes rows through
`@acp/db`'s `createProjectLeadRepositories` and does nothing else. Mounted with the control panel
and only when the project VM service exists, so never in demo mode.

- **The owner's opt-in (step 6).** Switching the lead on is what starts anything: with
  `leadDispatch` on (the default for a live server, below) a ticket run made while the project's
  lead is on follows it, and the lead holds one session slot back (see "The session scheduler"
  below). Where dispatch is off (demo mode, or a server composed with it off) the switch stores a
  flag and changes no run. Every answer says which: `dispatch: "enabled"` or `"disabled"`. The view
  also has `needsContinue`, the newest 20 `turns` (state, generation, the app's interrupt reason and
  each turn's usage from its own provider session, `null` when unknown, never 0; `turn-usage.ts`
  reads it through the session the turn noted when it started, migration 0025) and, as
  `queue.admittedTicketId`, the ticket the lead works.
- **Continue.** `POST .../lead/continue` (CSRF) clears the wait after a restart and requeues the
  lead's blocked events; `409 lead_off` while the lead is off.
- **One ticket at a time.** With the lead on (and serving), `BoardService.startTicket` refuses a
  second Start with `409 lead_busy` while an open run of the project is a standing run (read from
  the runs table, whatever its ticket's column; `standingTicketOf`); it is not queued. The check is
  made early and again in the same synchronous step as `createTicketRun`.
- **Enabling is refused** with a `409` and a plain sentence when the project has no VM
  (`lead_needs_vm`) or its workflow is one the lead cannot serve (`lead_workflow_unsupported`, from core's
  `projectLeadFlowIssues`: no lead block, a block with no single role). Turning it off always works.
  `POST /api/projects/:id/lead/template` (CSRF) replaces the workflow with a supported template:
  `409 project_busy` while a run is open, `409 lead_workflow_supported` when nothing needs fixing. `GET` makes no row.
- **Notes and questions** are the owner's to edit and delete (CSRF token). A note edit over the
  8 KiB limit is `409 lead_notes_full`; bad text is a `400`. The log carries ids and flags only,
  never this text.

### The engine side, behind `leadDispatch` (ADR-0044 §8 step 4)

`leadDispatch` is an option of `startServer` (default: on for a live server, off in demo mode;
tests pass it explicitly; not an environment variable or a setting). It starts nothing for a
project whose owner has not switched the lead on. Off, none of the three modules below is even made, and a run starts as before.

- `lead/flow-issues.ts`: reads, without waiting, why the project's workflow is not one the lead
  supports (`projectLeadFlowIssues` of the stored graph); `undefined` when it cannot be read.
- `lead/standing-lead.ts`: decides at run creation whether the standing lead serves a run (the
  project's lead is on, the project has its VM row and its workflow has no issues; recorded once
  in `orchestration_runs.lead_mode`) and turns engine
  transitions into lead events (`milestonesOf`, pure). The control service calls it after each
  committed transition and for the owner's chat message; a failure is logged, never thrown. A
  standing run's own lead session is skipped (`startAgent`).
- `lead/wake-loop.ts`: claims a batch of one run's events, takes a `standing-lead` slot, starts the
  turn through `ControlService.startLeadTurn`, and ends it as an interrupt unless the bridge
  accepted a `yield_lead` (`yielded()` then stops the session). Poked by recorded events, ended
  turns and the lead's switch; `recover()` runs at start-up; `interruptProject` (the owner
  switching the lead off) ends the project's turns at once as `lead-off`; `forgetProject` and
  `close` stop sessions without writing. `turn-brief.ts` names the run's ticket in the brief
  (quoted owner text, description cut to 2,000 characters).
- `lead/tool-bridge.ts` (step 5): the host side of a turn's tools. Checks the turn and its
  generation, the project, the named run and the run's lead before any handler; a ticket tool goes
  to the existing lead handler without `runId`; `ask_owner` stores a durable question;
  `yield_lead` applies in one transaction (`turns.completeYield`) and ends the turn `yielded`.
- `lead/turn-brief.ts`: the turn's brief from the notes (with ids), the claimed events (with ids,
  kinds and keys) and the owner's answers this batch carries.
- `startLeadTurn` (`control/service.ts`): a fresh read-only lead session in the project's VM, in a
  read checkout, with the run's lead identity for its VM hold and the lead node's model and
  effort. Its events do not reach the engine; usage is recorded; its tools are the standing lead's
  (`spec.standingLeadTools`), answered by the bridge.
- `POST /api/projects/:id/lead/questions/:questionId/answer` (CSRF): the owner answers an open
  question; with the flag on it records an `owner_reply` event and wakes the lead.

## The session scheduler (ADR-0044 §9)

`control/session-scheduler.ts` counts and orders the managed sessions ACP starts. `bootstrap.ts`
makes one and passes it to the control service and the assistant.

- **The cap gates roots only.** A root is a run's lead, a follow-up turn (`control/service.ts`), a
  project assistant chat (`assistant/service.ts`) or a standing lead's turn (behind `leadDispatch`). A child (a
  planner, researcher, helper, tester or reviewer) is admitted at once and counted but not limited (the count is not shown anywhere yet), so
  a tree of agents that wait for each other is never stranded by the cap.
- **The cap is `MAX_MANAGED_SESSIONS` (3), or `ACP_MAX_SESSIONS`** (2 to 16; a bad value stops
  start-up). One slot (`LEAD_RESERVED_SESSIONS`) is held back for a standing lead's turn only while
  some project has its lead on (`leads.anyEnabled()`); otherwise the whole cap is free. A lead
  turn uses it only behind `leadDispatch`, which is on for a live server, so with a lead on it is
  used by its turns.
- **A root with no free slot waits** in arrival order, `starting` to the engine, and starts when a
  slot frees. A stop, Stop all or `close` ends the wait. A restart recovers it like a start that
  never finished (`NEEDS_REVIEW`).
- **A slot frees when the session has really ended**: its stream is over and, in a VM, its stop is
  confirmed (`releaseAndConfirm`, the assistant's `endSlot` and `stopHold`).
- **A chat has one launch.** Two first messages share it (`launching` in `assistant/service.ts`).

## Managed runs in short

The engine decides and the server acts: persist the new state in one transaction, publish a
notice, then perform the effects in order. Restarts relaunch nothing (`recoverAfterRestart`), and
leftover worktrees and checkouts are cleaned up on start. A sweep in `control/service.ts` expires
approvals and applies the run timeout with `isRunOverdue`, so the time a loop run waits only for the
owner does not count (v0.3.1). When the engine reports the `rework-session-replaced` diagnostic,
the server counts it and posts an app line on the ticket saying the helper reworks in a new session.

## Testing

```bash
pnpm --filter @acp/server test
pnpm --filter @acp/server typecheck
pnpm --filter @acp/server build
```

Vitest collects `tests/**/*.test.ts`. Tests use temp-file databases and temp data folders, throwaway
`git init` repositories, injected clocks, a fake `gh` (`tests/code-host/fake-gh.ts`) and no real
agent: a scripted fake managed adapter (`tests/control/fake-adapter.ts`), or the real Claude Code
adapter over a scripted SDK `query` function. They never read the real `~/.claude`. Folders follow
`src/` (`board/`, `control/`, `workspace/`, ...), plus `adversarial/` and `verification/`
(end-to-end flows over the same fakes).

The real-run drivers, `tests/verification/**/real-run/drive.ts`, start real `claude` processes and
spend tokens. They are not `*.test.ts`, so `pnpm test` never collects them; they refuse to run
without `ACP_REAL_RUN=1` or in CI, and need the owner's consent. `drive.test.ts` only checks the
driver's `--dry-run` with the fake adapter.

## Dependencies

All workspace packages except `@acp/web` (`@acp/core`, `@acp/db`, `@acp/orchestrator`, both
adapters), plus `express` and `zod`. `eslint.config.js` forbids `@acp/web` and the demo adapter's
fixtures here. Adapters never touch the database; the pipeline and services do.

## Specs and decisions

- [architecture](../../docs/architecture.md), [security](../../docs/security.md),
  [orchestration lifecycle](../../docs/orchestration-lifecycle.md),
  [usage accounting](../../docs/usage-accounting.md), [adapters](../../docs/provider-adapters.md)
- [docs/decisions/](../../docs/decisions/README.md), especially
  [0005](../../docs/decisions/0005-transcript-and-hook-ingestion.md) (ingestion),
  [0009](../../docs/decisions/0009-content-minimization.md) (no conversation content),
  [0013](../../docs/decisions/0013-managed-execution-guardrails.md) (guardrails),
  [0021](../../docs/decisions/0021-approval-modes-review-loop-ticket-branch.md) (review loop),
  [0025](../../docs/decisions/0025-code-hosting-and-branching.md) (GitHub and branching) and
  [0027](../../docs/decisions/0027-harness-setup-and-check-blocks.md) (harness)
