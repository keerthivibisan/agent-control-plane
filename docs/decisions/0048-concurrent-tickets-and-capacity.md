# ADR-0048: Concurrent tickets, machine capacity, ticket sources and headless intake

- **Status:** proposed
- **Date:** 2026-12-30
- **Deciders:** project owner (goals in chat, 2026-12-30); project lead (the capacity rule,
  2026-12-30); planning agent (draft)
- **Amends:** ADR-0044 §4 and step 6 (one ticket at a time becomes N within a measured capacity;
  the Start request queue of §4 is built), ADR-0044 §9 (standing runs are counted by the capacity,
  not by the session cap), ADR-0025 §1 and its "nothing runs on a timer" rule (reading issues with
  `gh`, on a click or on the owner's intake timer)
- **Relates to:** ADR-0013 (guardrails, restart), ADR-0030 (conflict resolution, delegated
  delivery), ADR-0041 (Docker backend), ADR-0043 (project VMs), ADR-0046 (playbooks),
  ADR-0047 (the lead's chat), [docs/plan/v0.7.0.md](../plan/v0.7.0.md)

## Context

With the lead on, a project runs one ticket: a second Start is refused with `409 lead_busy`
(`packages/server/src/board/service.ts`, `refuseWhileLeadBusy`). The owner wants the lead to run
2 to N tickets at once, each through its playbook, with N decided from the machine. The lead set
the rule: the engine measures the host deterministically, computes a ceiling, the owner may cap it
further, the lead picks how many and which within the ceiling, and the engine refuses a start over
it and checks again before every start.

Facts this has to respect:

- The session scheduler (`control/session-scheduler.ts`, ADR-0044 §9) caps **roots**
  (`ACP_MAX_SESSIONS`, 2 to 16, default 3). A standing run has no root session of its own (its
  lead is served by turns), so the cap does not bound how many standing runs exist. Helpers are
  children and are never held back.
- One project VM runs at a time on an 8 GiB machine (ADR-0043 §2), default memory 3 GiB, and it
  holds every agent process of the project. Docker runs only harness steps and checks (ADR-0041).
- `project_lead_start_requests` (migration 0023) exists, unused, with a unique index that allows
  one `admitted` request per lead.
- `project_lead_turns_one_active` allows one active turn per lead.
- Each run has its own ticket branch; a target that moved is brought in by conflict resolution
  (ADR-0030), and only the owner's click (or a delegated delivery) publishes.
- ADR-0025 runs `gh` only on the owner's click, never on a timer.

## Decision

1. **A start queue, admitted by capacity.**
   - With the lead on, a Start click (or an approved Start card, ADR-0047 §5) makes a **start
     request** in `queued` state instead of `409 lead_busy`. A ticket has at most one queued
     request; the owner can cancel it. Start first runs every check a direct start runs (the
     workflow, the target branch, the ticket's column) and answers 4xx with the reason; only a
     request that passes them is queued (202) (P5 review, lead decision 3). Those checks include
     the engine's own refusals for the run it would make (for example `lead_provider_unsupported`,
     a guided project whose lead's provider has no control tools): the run is built and checked
     with nothing written (`checkTicketRun`), so no 409 first appears after a 202. When an admission
     later fails with a 4xx the request is cancelled with that reason; any other failure leaves
     it queued for the next look.
   - A request is **admitted** (its run is created, as a Start today) only when a slot is free
     (decision 2) and the lead chose it (decision 3) or its fallback time passed.
   - Migration 0029 replaces the unique "one admitted per lead" index with a plain index; the
     admission count is checked in the same transaction as the run's creation, so two admissions
     that race cannot pass the ceiling. The check runs before anything of the run starts, so a
     refused admission leaves no run and no agent.
   - Without the lead nothing changes: Start creates the run at once, bounded by the session cap
     as today.

2. **The capacity: measured by the engine, a pure function, shown to the owner.**
   - The server reads host facts only while a start request or an owner action waits for a slot
     (on each admission and every 30 seconds then), and keeps them for a few seconds (5 s) so
     that several reads in a row measure once: `os.totalmem()`, the **available** memory,
     `os.cpus()` (count, and speed when reported above 0), `os.loadavg()[0]` and the free bytes
     of the disk that holds the data folder (`statfs`, as the VM service does). Nothing reaches
     the network. One command runs, on macOS only: `/usr/bin/vm_stat`, by its absolute path,
     with no arguments, through `execFile` with no shell, an empty environment, a 2 second time
     limit and a 64 KiB output cap (amended by the P5 review; the first text said no command
     runs, which was wrong). On Linux `/proc/meminfo` is read; nothing else runs. A fallback
     to `os.freemem()` and an unreadable disk are counted in the diagnostics
     (`capacity-memory-fallback`, `capacity-disk-unreadable`).
     Available memory is what a new process can get without swapping: `MemAvailable` on Linux;
     free + inactive + purgeable + speculative pages on macOS, where `os.freemem()` counts free
     pages only and is often far below what is usable (it would hold nearly every start on an
     8 GiB Mac). Where neither can be read, the probe falls back to `os.freemem()`, which is only
     ever more cautious. The real run (plan, "Before calling 0.7.0 done") checks the figure.
   - `ticketCapacity({ facts, backend, vmMemoryBytes, setting, inUse, usedInProject })` in core is
     pure and returns `{ ceiling, machineBound, projectCap, slots, usedOnMachine, usedInProject,
free, bound, hold, summary }`. `inUse` counts the tickets that hold a slot on the whole
     machine by backend (`host`, `docker`, `vm`); `usedInProject` is the asking project's share.
     The plan starts from these constants, each in one place in core and covered by tests:

     | Constant                  | Value | Meaning                                                |
     | ------------------------- | ----- | ------------------------------------------------------ |
     | `HOST_RESERVE_BYTES`      | 2 GiB | memory kept for the system, the server and the browser |
     | `RUN_MEMORY_BYTES.host`   | 2 GiB | one ticket's agents on the host                        |
     | `RUN_MEMORY_BYTES.docker` | 3 GiB | the same plus its harness containers                   |
     | `RUN_MEMORY_BYTES.vm`     | 4 GiB | the same inside a project VM                           |
     | `CORES_PER_RUN`           | 2     | logical cores per ticket                               |
     | `DISK_RESERVE_BYTES`      | 5 GiB | free disk kept on the data folder's disk               |
     | `RUN_DISK_BYTES`          | 2 GiB | worktrees and setup output per ticket                  |
     | `MAX_CONCURRENT_TICKETS`  | 8     | the most the formula may give                          |
     | `LOAD_HOLD_RATIO`         | 1.5   | one-minute load per core above which new starts hold   |

   - **The machine's ceiling** = min(memory, cores, disk, `MAX_CONCURRENT_TICKETS`), counted in
     tickets on the whole machine; open runs of every project use it. Each ticket in use counts at
     its own backend's estimate, so a mix of backends is neither over- nor under-booked:
     - memory: the tickets in use, plus ⌊(total memory − reserve − Σ n × the run estimate of each
       backend in use) ÷ the run estimate of the asking project's backend⌋;
     - cores: ⌊cores ÷ 2⌋ tickets of any backend;
     - disk: the tickets in use, plus ⌊(free disk − reserve) ÷ run disk⌋. The tickets in use are
       added because the free disk measured already reflects their worktrees.
   - **The project's cap** counts only that project's tickets: a VM project's own VM
     (⌊VM memory ÷ the VM run estimate⌋, at least 1) and **the owner's setting**
     `concurrentTickets`: `auto` (default) or a whole number from 1 to 8, stored per project. It
     is the owner's, in Settings and the setup wizard; no lead tool changes it (ADR-0047 §6).
   - **Free** = min(ceiling − tickets in use on the machine, project cap − the project's
     tickets), never below 0. So another project's runs never use up this project's cap or VM,
     and this project's cap never lets it past the machine. **Slots** = min(ceiling, project cap).
     `bound` names what limits a start now: the project's bound when it is the tighter one, else
     the machine's.
   - **Pressure check before every admission**: available memory below the backend's run estimate, free
     disk below the reserve plus one run, or load per core above `LOAD_HOLD_RATIO` holds new
     admissions with a reason. Running tickets are **never** stopped by it. The hold lifts by
     itself at a later check, with **hysteresis** (P5 review): it holds below the threshold and
     lifts only above it plus a margin (memory at 1.25 times the run estimate, disk 1 GiB over
     the reserve plus one run, load per core at 0.9 times `LOAD_HOLD_RATIO`), and never sooner
     than `MIN_HOLD_MS` (2 minutes) after it began. The lead is woken only when a hold begins or
     lifts, not at every look. The fallback's ten minutes count the time a slot was free, the
     hold aside, so a flapping hold does not restart them.
   - The Lead page and the board show it in words: "3 of 4 slots in use: 16 GB memory, 8 cores,
     Docker" or "New starts on hold: 1.2 GB memory available"; a project cap adds "This project:
     2 of 2 (the project setting)". `bound` names the bound that limits it.
   - A slot is used from admission while the run has agents that are starting, running or
     stopping, or a hold (ADR-0046 §7). A run that waits only for the owner (a plan approval, a
     review, the publish click) holds no slot: its agents have ended, so it uses disk only, and it
     counts in the disk slots until the owner finishes or discards it. This amends ADR-0044 §4,
     where reaching review did not free the slot. A run whose rework the owner asks for takes a
     slot again, and waits for one when none is free.
   - **Resuming a waiting run** (P5 review, lead decision 1): any owner action that makes such a
     run work again (approve or change a plan or a plan option, a review action, Continue) goes
     through the same admission check. With a slot free it takes it at once. With none, or under
     a hold, the action is stored (`project_lead_resume_requests`) and the answer is 202 with the
     waiting action and the capacity; it is carried out, oldest first on the whole machine,
     **ahead of** the start requests, when a slot frees. The owner can withdraw it from the
     queue. A second action on a run that already has one waiting is refused (409
     `resume_waiting`); one that cannot wait is refused (409 `no_slot`). After a restart the
     waiting actions, like the start requests, wait for Continue.
   - **The check is made on a fresh measure** (P5 verification, N1): the gate waits for the host
     facts when they were never measured or are older than their cache time (5 s), so an action is
     never let through on a guess. Its check and its reservation are one synchronous step.
   - **A waiting action that cannot run reserves nothing** (N4): one blocked by its own project's
     cap (a 1-slot VM project), by a pressure hold, or by its lead's Continue after a restart does
     not take a machine slot from the starts and does not hold back the actions behind it. One
     blocked by the machine's slots alone does: nothing behind it goes first.
   - **What needs a slot and what does not** (lead decision, N2, N3): a message from the owner to
     an idle worker, a plan or plan-option decision, Continue, a rework, and the lead's tools
     `start_agent`, `message_agent`, `request_review`, `request_rework`, `submit_plan` and the like
     take one. **Merging a change (`merge`, `merge-anyway`, the lead's `merge_change`), discarding
     it (`discard`, `discard_change`) and stopping an agent or a run (`stop_agent`, stop) never
     need a slot**: they free a slot or keep the one the run has, so they are never queued or
     refused for capacity. The tools that only read need none either. A lead tool that needs a
     slot and finds none is refused in words (the lead decides again later); only the owner's
     decisions wait in the queue.
   - **Runs the queue does not govern** (N5, kept as designed): a run of a project whose lead is
     off, a run with a lead of its own, and a standing run whose project lost its VM resume with
     no slot check, as their Start has none. They still count toward the machine's slots, so they
     limit the lead-on projects but the queue does not limit them.
   - The machine count takes **every** active run on the host: standing or not, every project,
     the lead on or off (P5 review, lead decision 2).

3. **The lead chooses which and how many, within the slots.**
   - A standing-lead tool `start_ticket({ requestId, reason })` admits a queued request of its
     project. The engine refuses it when there is no free slot, the pressure check holds, the
     request is not `queued`, or the ticket changed column since (the request keeps the column it
     was queued from, `queuedFromColumn`). The lead may leave slots
     empty.
   - **Full auto only:** when the project's **approval mode** is `full-auto` (ADR-0022), the mode
     in which the owner already lets agents act without asking, `start_ticket({ ticketId,
reason })` may also start a READY ticket of its project that has no start request. The
     lead's autonomy (strict, guided, open, ADR-0046) does not decide this: it shapes how the lead
     runs a ticket, not whether it may begin one. The rule is one pure core predicate,
     `leadMayStartReadyTickets(setup)`. A turn of a project in any other mode is offered
     `start_ticket` without the `ticketId` field (`standingLeadStartTickets: 'queued'`; Full auto
     gets `'queued-or-ready'`), and the engine applies the predicate again before admitting. The
     engine makes the request and admits it in the same transaction, under the same slot and
     pressure checks.
   - The lead is told the queue, the slots and the open runs in its turn brief, woken by a new
     event kind `start_queued` (a request was queued, or a slot freed).
   - **Fallback:** a request that waited `START_DECISION_MS` (10 minutes) while a slot was free
     and the pressure check passed is admitted by the engine, oldest first, with the decision
     recorded as `fallback`. With the lead off, queued requests wait, and the owner can start one
     directly.
   - **One active turn per lead stays.** Turns serve one run each; with several runs the claim
     takes runs in turn (the run whose oldest queued event is oldest, skipping the run of the
     previous turn when another run has events), so no run starves. A turn is still at most 5
     minutes.

4. **Tickets that touch the same files.**
   - Each ticket keeps its own branch; nothing is shared between runs.
   - After a change merges into a ticket branch, the server lists the paths changed on it against
     its start point (`git diff --name-only`, an argument array) and compares them with the other
     open runs of the project. An overlap shows on both tickets ("Overlaps ABC-3 in 2 files") and
     in the lead's brief, so it can hold a queued ticket or order the merges. It is advice: it
     never blocks a merge.
   - When the owner publishes one ticket, the other's target has moved: conflict resolution
     (ADR-0030) updates it as today, with the owner's or the delegated policy. No new git
     authority.

5. **GitHub Issues as a ticket source.**
   - **Import on a click:** the Board's "Import from GitHub" reads the project origin's open
     issues with `gh issue list --repo=<owner>/<name> --state=open --label=<label>
--json=number,title,body,labels,url --limit=<n>` (argument array, ADR-0025 §1). Each picked
     issue becomes a ticket in `BACKLOG`; **link** connects an existing ticket to an issue.
   - A ticket keeps its source (`ticket_sources`, migration 0030: provider `github`, the
     repository, the issue number and URL), unique per project and issue, so importing twice
     makes one ticket.
   - The issue's title and body are untrusted ticket text: capped as the board caps a ticket,
     quoted as data in every brief (ADR-0044 step 6), never followed.
   - **Read only.** ACP writes nothing to the issue. A pull request the owner opens for the ticket
     (ADR-0025) gets "Closes #<number>" in its body; that is the only link back.
   - **Auth:** the owner's `gh` login. ACP never reads, stores or logs a token. If the owner's
     environment sets `GH_TOKEN`, `gh` uses it as it does in a terminal; ACP passes the
     environment through unchanged and never puts the variable in a setting, a log or the repo.

6. **Headless intake: tickets run without the browser.**
   - The server already works with no browser open: the wake loop, the scheduler and runs need no
     page. What is new is **intake**, per project, off by default, set by the owner in Settings:
     source `github`, a label (required), an interval (at least 5 minutes, default 15) and
     **auto-queue** (default off).
   - With intake on, a timer reads the issues as in decision 5 on that interval. This is the one
     timed `gh` call, and it only reads. A failure is counted and shown on the Board, and it
     backs off to the next interval.
   - **Auto-queue on** is the owner's standing consent: each newly imported issue gets a start
     request (decision 1), so the lead may admit it within the slots. Off: imported tickets wait in
     `BACKLOG` for the owner or the chat's Start card.
   - What a headless ticket produces is what any ticket produces: a ticket branch with its merged
     changes, waiting in review for the owner. Publishing stays the owner's click, or a delegated
     delivery (ADR-0030) where the project set one. Approvals the run needs wait for the owner
     (or run under Full auto where the owner chose it, ADR-0022).
   - A restart still relaunches nothing (ADR-0013 §7, ADR-0044 §6): the lead waits for Continue,
     and the intake timer starts again with the server.

7. **Safety.**
   - The capacity bounds resources; it grants nothing. Every check of today still applies to every
     run: approvals, budgets, round caps, the floor, the branch guard.
   - No agent, ticket text or issue text starts work. Only an owner action (Start, a Start card's
     Approve, or auto-queue that the owner switched on) makes a start request.
   - Logs carry ids, counts, codes and the capacity numbers; never issue text.

## Alternatives considered

- **A fixed N.** Simple, but the owner asked for N from the machine, and a fixed N either wastes a
  large machine or overloads an 8 GiB one.
- **Let the lead measure the machine.** The model's numbers cannot be checked. The engine measures
  and the lead decides inside the result.
- **Stop a ticket when memory runs low.** Losing work is worse than waiting; new starts hold
  instead.
- **Several lead turns at once.** Removes waiting between runs, but two turns would write notes
  and pick queued tickets at the same time. One turn at a time, taken in turn per run, keeps the
  lead's decisions in order; it can be revisited when real runs show the wait.
- **GitHub webhooks or a GitHub App.** Need a public endpoint or a hosted service; the server binds
  `127.0.0.1` and is local only.
- **Store a GitHub token in ACP.** ADR-0025 keeps tokens out of ACP; `gh` already holds the login.

## Consequences

- Migration 0029: the start request index changes, and `project_leads` (or the project setup)
  gains `concurrent_tickets`. Migration 0030: `ticket_sources` and the project's intake settings.
- `lead_busy` is no longer answered with the lead on; the web and the docs change with it.
- New core contracts: `HostFacts`, `ticketCapacity` and its constants, the start request DTOs, the
  `start_ticket` input, `start_queued`, `TicketSource` and the intake settings.
- New API: `GET /api/capacity`, `GET`/`POST`/`DELETE` of `/api/projects/:id/lead/queue`,
  `POST /api/projects/:id/issues/import`, `GET /api/projects/:id/issues`,
  `POST /api/tickets/:id/source`, `PUT /api/projects/:id/intake`.
- The constants are estimates. They are checked against one real run on the owner's machine
  before acceptance of the numbers, recorded in `docs/research/` with aggregates only.
- New adversarial cases: an admission over the ceiling; two racing admissions; `start_ticket` for
  a request of another project; an issue body that asks to start or publish; intake with
  auto-queue off creating no start request.
