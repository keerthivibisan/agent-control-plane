# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/2.0.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **The project lead's chat in the UI (0.7.0 P7, ADR-0047, proposed).** The floating chat on project
  pages and a new Chat tab on the Lead page are one conversation with the project lead (the
  assistant's panel became the lead's chat). It shows the lead's state, its slots and its queue; the
  lead's board actions as one line each with a link to the ticket; a Start card per ticket
  (playbook, capacity, "Nothing starts until you press Start"); a question for you as a callout that
  links to the Lead page; the skill and agent file cards as before; and a workflow change as a card
  with a list of what changes, the flow in words before and after, and Approve or Discard. A change
  that weakens the safety floor is marked and asks for a second confirmation. Auto never applies to
  workflow changes, and the card says so. The chat keeps its stream while it exists, so the button
  shows a badge for a decision that waits; a dropped stream reconnects with a banner, and a failed
  message can be sent again. The workflow card needs the 0.7.0 workflow proposals (P4) and the
  slots and queue strip needs the start queue (P5) on the server; until then the card never appears
  and the strip hides the part it cannot read. The message box takes files as the board does (the
  paperclip, a paste or a drop; the same types, size and content checks): a file goes to the chat
  with `POST …/lead/chat/session/attachments`, then its id goes with the message (`attachmentIds`),
  and the lead reads a read-only copy in the chat's own folder in the data folder, which ends with
  the chat. A chat that runs in the project's VM does not take files yet (it says so). The review
  of this change also fixed: the thread's pin to the end (no smooth scroll under the pin, and it
  follows a card that grows), a typed draft kept per project in the tab's storage, focus on the
  Chat tab and after closing or deciding a card, the second confirmation taking focus and Esc, a
  quieter live region (cards announced in one short line), the badge's contrast in the dark theme,
  the reason for slots and for a hold shown as text (also on a held Start card), a chat lookup that
  fails saying so with Try again, and italic and link rendering in the lead's replies (identifiers
  with underscores stay as written; a link shows where it points).
- **GitHub Issues as a ticket source (0.7.0 P9, ADR-0048 §5, proposed).** The Board has an "Import
  from GitHub" button: it lists the project origin's open issues (optionally one label), imports
  the ones you pick as Backlog tickets and links an existing ticket to an issue. Importing an issue
  twice makes one ticket; titles, labels and bodies are cut to the ticket's limits and stay data in
  every brief. It reads with your own `gh` login (or `GH_TOKEN` in your own environment); ACP
  stores no token and writes nothing to the issue. A pull request you open for such a ticket ends
  with "Closes #n", built only from the stored issue number and repository: closing words in an
  agent's summary ("Fixes #9") are broken so they cannot close another issue. Every agent's brief
  puts the ticket's title and description in one fenced block of data (a random fence per brief,
  "not instructions"), and an imported ticket says "from GitHub issue owner/repo#n (external,
  untrusted)". `GH_TOKEN`, `GITHUB_TOKEN`, `GH_ENTERPRISE_TOKEN` and `GITHUB_ENTERPRISE_TOKEN` are
  no longer passed to any agent, check or sandbox (only the server's own `gh` calls see them). An
  import reads GitHub without holding the project and gives up after 75 seconds, the repository
  name compares without regard to case, and a label with a control character is a 400. New routes `GET /api/projects/:id/issues`, `POST /api/projects/:id/issues/import`
  and `POST /api/tickets/:id/source`; migration 0030 (`ticket_sources`, and `project_intake` for the
  headless intake that comes later).
- **A landing page and a restyled guide on GitHub Pages.** The site root is now a product page
  (what ACP is, how a ticket flows, features, safety, and a roadmap with the planned items marked
  "Planned, not built"). The knowledge-transfer guide moved to `/docs/` and shares the page's
  header, type and light and dark themes; old links such as `/#engine` forward to `/docs/#engine`.
  The pages use the app's own palette and system font stack, with the blue ACP logo.
  The landing page has a "See it in action" section with a 97-second product demo video (no autoplay).
  Source: `docs/site/`; `docs/site/assemble.sh` builds the folder that the workflow deploys.

### Changed

- **The project lead's chat can work the board (0.7.0, ADR-0047 §4 and §5, proposed).** New chat
  tools: `create_ticket` (Backlog, at most 20 per chat and 50 per project per UTC day, recorded as
  made by the lead), `update_ticket` and `move_ticket` (only Backlog and Ready, no run, never a
  type, a priority or another column; the title and description of a ticket the owner wrote are
  never rewritten, and every change leaves a "Changed by the lead" note on the ticket), `comment_ticket` (author `lead`, 10 per ticket per chat),
  `ask_owner` (a durable question with no run) and `queue_ticket`, which shows a Start card and
  starts nothing. The owner's Approve of a card (`POST …/lead/chat/cards/:id/approve`, also
  `…/assistant/cards/…`) is the same as the Start click when the standing lead is off, and makes
  a start request when it is on; Discard drops it. Until the start queue of 0.7.0 lands, nothing
  admits a request the chat made.

- **The project assistant is now the project lead's chat (0.7.0, ADR-0047 §1 to §3, proposed).**
  The server module `assistant` became `lead-chat`; the chat routes are
  `/api/projects/:id/lead/chat/*` and the old `/assistant/*` paths stay as aliases. The chat is
  titled "Project lead", starts with a brief that carries the lead's stored notes, and has an
  `update_notes` tool (the same caps as `yield_lead`: 10 changes per call, 40 notes, 8 KiB; it
  answers with the notes as they are now and refuses to change a note the owner wrote). A chat
  is still not a lead turn: it makes no `project_lead_turns` row and holds a normal session slot.
  The board and workflow tools of the chat are answered by later 0.7.0 phases; until then they say
  they are not available yet.

- **The Pages workflow** is now `.github/workflows/pages.yml` ("Publish the site"). It builds the
  landing page and the guide into one artifact, runs on **Run workflow** and on a push to `main`
  that changes `docs/site/**` or `docs/knowledge-transfer/site/**`. The inactive example
  `docs/knowledge-transfer/pages-workflow.example.yml` was removed.
- `docs/roadmap.md` lists v0.4.0 to v0.6.0 and a "Next (planned, not built)" section.

## [0.6.0] - 2026-12-29

The project lead now works, any workflow it can read can use it, and each project has a library
of named workflows (playbooks) with a setting for how much the lead may decide. New projects go
through a setup wizard. A database made by 0.5.0 gets migrations 0024 to 0028, with one automatic
backup before the first. Read **Upgrading to 0.6.0** in [START.md](START.md) first. Tested with fake
agents only: the lead has had one real run in a project VM (see
[docs/research/real-lead-run-2026-12.md](docs/research/real-lead-run-2026-12.md)), and the playbook
and autonomy features have had none.

### Added

- **The project lead** (ADR-0044). One long-lived lead per project works the project's tickets and
  keeps a few short notes between them. It is off until the owner switches it on, and only a project
  with a VM can have one.
  - **Lead page.** Every project has a **Lead** page. Switch the lead on (the page says why when it
    cannot be switched on), answer its questions, read, edit and delete its notes, see its turns
    with their state and the tokens each turn's own session used ("Not available" is never shown
    as 0), and **Continue** it after a restart (`POST /api/projects/:id/lead/continue`). The lead's
    view gains `needsContinue`, `turns` and a `dispatch` that can be `enabled`.
  - **One ticket at a time.** With the lead on, a second ticket cannot start while another ticket's
    run follows the lead: **Start is refused** with the working ticket's key (not queued).
    Switching the lead off lifts the limit. A cancelled ticket's run still counts as the lead's
    open run until its stop is confirmed, and two Starts that overlap cannot both take the lead.
  - **Engine.** A run made for a project whose lead is on follows the standing lead (it has no lead
    session of its own). Its milestones become lead events (ids and keys, never text). A wake loop
    starts a fresh, read-only lead session in the project's VM through the reserved slot. A restart
    interrupts running turns, and the lead waits for Continue. A turn that is interrupted three
    times blocks its events until Continue.
  - **Tools.** A lead turn gets the lead's ticket tools with a required `runId` (a call without it,
    naming another run, or from an old turn is refused before any handler; the usual role, budget,
    approval and review checks still apply), `ask_owner` (a durable question for the owner, at most
    20 open) and `yield_lead` (one transaction: note changes, handled events, release of the rest;
    the turn ends `yielded`). The owner's answer is
    `POST /api/projects/:id/lead/questions/:questionId/answer`, which records an `owner_reply`
    event and wakes the lead.
  - **Serving rule.** The lead serves a run only while the project still has its VM and a workflow
    the lead supports. If the VM is removed or the workflow is edited after the switch, the page
    says "on, but not working" with the reason, and tickets started then get a lead of their own.
  - Adds database migrations 0024 (`orchestration_runs.lead_mode`) and 0025 (a turn's provider
    session id). **Migration 0025 switches every project lead off, once:** a lead switched on
    earlier through the API does not go live on upgrade, and the owner switches it on again on the
    Lead page. Its notes, questions, events and turns are kept.
- **The project lead serves any workflow it can read** (ADR-0046 step B). The lead no longer needs
  the simple flow: researchers before the plan, a separate planner, several helper blocks, an
  Author block, testers, final reviewers and When arrows all work with a lead turn. It is refused
  only for a workflow with no lead block (or two), or an Agent block with no single role. A lead
  turn also gets `submit_plan` (when the run has no separate planner) and `reroute_fix`, on Claude
  and on Codex. The engine's messages to a run's lead (start brief, research findings, plan
  decisions, failures sent to the lead, fixes, a helper's question, the owner's chat text) reach
  the next lead turn in its brief. They are kept in memory only and lost on a restart. The brief
  also shows the run's workflow. A decided plan and a helper's question now wake the lead. New on
  the Lead page: **Use a lead-ready template**, which asks first and replaces the whole workflow
  (`POST /api/projects/:id/lead/template`; refused while a run is open).
- **Playbooks: a library of named workflows per project** (ADR-0046 step C). The Workflow page lists
  the project's playbooks. Create one from a template, rename it, map ticket types to it, make it
  the default, edit it in today's editor, or remove it. A run uses the playbook the owner picks at
  Start, else the one mapped to its ticket type, else the default, and keeps its graph and the
  playbook's name. A project that has never saved a workflow behaves as in 0.5.0 until its first
  save. The Workflow page's two older routes now read and write the default playbook, and
  `project_workflow` is no longer written. Adds database migration 0026 (additive).
- **Lead autonomy, required blocks and the playbook hold** (ADR-0046 step D). A new per-project
  setting, **Lead autonomy** (in Settings, shown on the Lead page), has three levels: _Follow the
  playbook_ (strict, the level of every existing project), _Choose, skip and repeat_ (guided) and
  _Also build the team_ (open). A block can be marked **required** or **optional** in the block
  panel; a change reviewer is required unless you switch it off.
  - In a guided or open project the lead may choose among the playbooks you marked as allowed (only
    one that keeps your required blocks, Checks, Author block, gates and approval modes), skip an
    optional block that has not started, and send a loop round once more. In open it may also add up
    to four helper, tester or final-review blocks from your other playbooks.
  - A standing run waits up to 10 minutes for the lead's choice. The run page offers **Start with**
    to end the wait. During the wait no plan is made or approved and no skip is taken. If the app
    restarts during the wait, the run keeps waiting, and **Continue** starts it with its own
    playbook. The floor also keeps a plan gate that asks you, and where a failed check goes.
  - The run page and the plan approval show the playbook, who chose it, and every decision and
    skipped block. New tools: `choose_playbook`, `skip_block` and `repeat_loop`, on Claude and on
    Codex.
  - Adds database migration 0027 (additive: `project_setup.lead_autonomy`,
    `orchestration_runs.lead_autonomy` and `run_decisions`).
- **Let the lead decide a ticket's type** (ADR-0046 step F). In a guided or open project whose lead is
  on, New ticket offers **Let the lead decide**. The ticket is stored as a Feature. While the run
  waits for the lead's choice, the lead may propose its type with `classify_ticket` (before it
  chooses the playbook, once, and only for a type you left open). The ticket page shows **Type
  proposed by the lead** with its reason and **Keep** or **Change**. A type you left open shows
  **Type left open**; **Change** sets it as yours, also to the same type. A type you set yourself is
  never changed by the lead. The run's own playbook does not change, because it was fixed at Start;
  your later change applies to the next run. A ticket whose type is not yours yet (left open, or
  only proposed) starts with the default playbook and every block until you keep or change the
  type. Claude and Codex. Adds database migration 0028 (additive: `tickets.type_source`,
  `tickets.type_reason`; every ticket that exists stays yours).
- **The project setup wizard** (ADR-0046 step E). New projects go through eight steps: Folder, Where
  it runs, Checks, Team, Approvals, Files, Workflows and Lead. Every step after the folder can be
  skipped, and a skipped step changes nothing. Team sets the default provider and a provider, model
  and effort per role. Workflows makes a workflow per ticket type: Features follow the
  behaviour-driven flow, Bugs use a new **Bug fix** template (planner, helper, change reviewer,
  tester, and a When arrow from a test failure back to the helper) and Chores use the lead alone.
  The change reviewer is marked required in the workflows it makes. Lead switches the lead on or off
  under the existing rules. The workflows follow only what was saved with Next, never a skipped choice, and a
  planned name that is taken gets a free one ("Bug flow 2"). Re-open the wizard any time from
  **Settings → Setup guide**. The wizard adds no routes or migrations, and its progress is not
  stored. Its Lead step is not wired to the autonomy setting yet (it says "Coming with the lead
  modes"), so a project the wizard makes stays on _Follow the playbook_ until you set **Lead
  autonomy** in Settings.

### Changed

- **The lead is live for a server that runs for real.** The internal dispatch flag is now on. It
  does nothing for a project until its owner switches the lead on, so host projects and projects
  that have not opted in behave as in 0.5.0.
- **The Workflow page edits playbooks.** The older workflow routes (`/workflow` and
  `/workflow-graph`) now read and write the project's default playbook. A project that has never
  saved a workflow still gets the workflow computed from its approval mode, as in 0.5.0.
- **A run on a lead of its own is unchanged** when the project's autonomy is _Follow the playbook_
  (the default for every project that exists).

### Fixed

- **Standing lead, found in the first real run** (ADR-0044). Switching the lead off now stops every
  turn that is running for the project at once (reason `lead-off`), so its session ends and the
  project's VM is free. Before, the turn ran to its five-minute limit and removing the VM was
  refused meanwhile. `yield_lead` stays refused once the lead is off. A turn's brief now names the
  run's ticket (key, title and description, quoted as owner text and cut to 2,000 characters), so
  the lead no longer asks the owner what the ticket is. The run page no longer shows the run's lead
  as starting forever: it says the lead is served by the project lead. A run that the owner stopped
  records its end for the lead, but does not wake a turn by itself.

### Known limitations

- **The lead and the playbook features have been tested with fake agents.** The lead had one real
  run (a project VM, 2026-12), before playbooks, lead autonomy, ticket-type proposals and the
  wizard existed. None of those has had a real run with a real lead.
- **The dependency cache for setup steps has still not been run against a real Docker daemon.**
  Its tests use a fake `docker`. The opt-in real-Docker test (`ACP_DOCKER_TESTS=1`) could not run
  because Docker Desktop did not start on the release machine.
- **The ticket page's "Type proposed by the lead" box has no browser end-to-end test.** It is
  tested as a component only, and no test starts a second run of a ticket after its type changed.
- **The setup wizard's Lead step does not set lead autonomy.** It says "Coming with the lead
  modes" and sends nothing, so a project made with the wizard stays strict until you set **Lead
  autonomy** in Settings. The wizard's progress is not stored: closing it before the end loses the
  steps not yet saved with Next.
- **A lead needs a VM.** A project that runs on this computer cannot have one.
- **The lead works one ticket at a time.** A second Start is refused while the first run follows
  the lead.
- **Messages from the engine to the lead are kept in memory** and are lost when the app restarts.
- **Codex gaps from 0.5.0 remain:** no project skills on Codex, agent-file tool limits are refused,
  and reads outside the project are not prompted.
- **Network enforcement for project VMs still needs your global `sbx` deny-all.** Project VMs and
  their network allowlist (ADR-0043) are still marked proposed.
- **No downgrade in place.** 0.5.0 does not open a 0.6.0 database. See START.md.

### Database

- Migrations 0024 to 0028: the run's lead mode, a turn's provider session id (which also switches
  every project lead off once), project playbooks with the playbook each run followed, lead
  autonomy with run decisions, and who set a ticket's type. All are additive. The app writes one
  backup before the first pending migration; see START.md to go back.

## [0.5.0] - 2026-12-28

Project VMs with a network allowlist, git tools for agents in a VM, flexible workflows and failure
routing, Codex as a second provider, a code map, and a dependency cache for setup steps. A database
that was made by 0.4.0 gets migrations 0013 to 0023, with one automatic backup before the first.
Read **Upgrading to 0.5.0** in [START.md](START.md) first. The standing project lead ships as
stored state and a scheduler only: it starts no session in this release.

### Added

- **Project VMs** (ADR-0043, status proposed). The project's Settings page has a card, "Where this
  project runs". It says whether agents run on this computer or in the project's VM. You can
  Create VM (memory 512 to 32,768 MiB, default 3,072), Start, Stop and Remove. Remove asks first
  and says that the project and its repository stay. A refused action says why in plain words:
  another project's agents use the running VM, this project has agents running, or another VM
  action is running. The card follows a create while it runs.
  - In a run, an agent that runs in the VM has a small "VM" badge. Each agent records where it
    started (`runsIn`: `host` or `vm`), when its `started` event arrives. It is left out when the
    agent never started. Migration 0020 adds the column.
  - The Status card on the Harness page says where checks and setup steps run (Host, or Docker with
    its image and why it is not ready) and where the project's agents run (Host, or Project VM).
    Checks never run in the project VM. If the VM cannot be read, the card says nothing about
    agents instead of guessing.
- **A network allowlist per project VM** (ADR-0043 §7, status proposed). The same card edits the
  VM's allowlist: add and remove hosts, each checked before it is added, with the apply state and
  the short SHA. The editor is hidden when the server has no policy routes. A save sends the
  revision it started from, and a change made elsewhere never replaces a draft with unsaved edits.
  - API: `GET` and `PUT /api/projects/:id/policy` store the list with its SHA-256 (migrations
    0019, 0021 and 0022). `PUT` needs `expectedSha256`; a stale one is `409 policy_changed` with the
    stored policy. While an agent of the project runs, a change can only tighten the list.
  - **Enforcement needs a step only you can take.** Run `sbx policy reset`, then
    `sbx policy init deny-all`. ACP never changes the global `sbx` policy. When it is deny-all,
    ACP adds one per-sandbox TCP allow rule per host to the project's VM (after create, after
    start, before every agent starts and on every `PUT`) and removes the stale rules it added. If a
    rule cannot be applied, or the result is uncertain for any reason, the agent does not start,
    and the message starts with "The project's network policy could not be applied:".
  - When the global policy positively allows all (the "balanced" preset, for example), nothing is
    applied. The state is `unenforced`, the page says what to run, and agents still start. The
    page says the VM can reach only the listed hosts only while the list is applied.
  - A run records `policy_sha256` when its policy was applied. How rules are tracked and how a
    launch is checked again, and the limits of `sbx policy` (it does not check the HTTP Host in
    connections it does not decrypt), are in [docs/security.md](docs/security.md), "VM network".
- **Git tools for agents in a project VM** (ADR-0043, status proposed). The lead, a helper, the
  tester and a change reviewer of a VM project get `git_status`, `git_diff`, `git_log` and
  `git_show`. The host answers from its own records: a read-only service with bounded output
  (32 KiB, 50 log entries and 200 files), no change to the repository, and no program that a tree
  or the repository's configuration names. A tree that names any filter is refused, and no
  signature verifier or lazy fetch runs. The contracts are in `@acp/core`.
  - Each agent sees only its own view, chosen by the host from who asks: a helper or the tester its
    own workspace, a change reviewer the change under review, the lead its ticket branch and
    helpers. One tree read per workspace runs at a time. A read whose VM generation is not known is
    refused (`generation_unknown`).
  - The agents are told to use these tools instead of shell git, and that the host commits their
    work. They cannot commit, fetch or push. Agents on the host and every other role are unchanged.
- **Flexible workflows: one Agent block, roles from typed arrows** (ADR-0037). Every agent except
  the lead is an Agent block. Its role comes from its arrows, with presets for researcher, planner,
  helper, reviewer and tester. New arrows:
  - `research`: read-only researchers, on Claude Code or Codex, run before the planner or lead they
    feed, and their findings go into its brief;
  - `custom`: order and hand-off;
  - labels and reasons on any arrow, given to agents as quoted data.

  Two or more planners each write a plan, shown side by side on the ticket page. You approve one,
  never automatically. A change can go to several reviewers, and any rework verdict wins.
  Workflows are stored as version 3; saved graphs migrate on read (migration 0016).

- **Workflows by ticket type and a BDD template** (ADR-0039). An Agent block can run only for some
  ticket types ("Runs for" in its settings, shown as a chip such as "Feature only"). A ticket's run
  uses only the blocks its type runs, and the editor refuses a workflow that a ticket type could
  not run. The new template "Behaviour-driven (BDD)" works like this for a feature ticket: a
  behaviour analyst writes the scenarios first, then the scenario tests and the code are written
  at the same time, and a tester runs everything together. Bug and other tickets skip the analysis
  and the scenario tests.
- **Failure routing with When arrows** (ADR-0038). A tester reports structured test results
  (`report_test_results`, shown as a "Test results" box). Every failure comes with a failure
  context that names the likely authors, and the lead always gets it. A failure can be a test, a
  check, a harness that cannot run, review rework or a merge conflict. A new When arrow sends a
  failure to a helper, the lead or the new Author block, for a set number of fix rounds. The lead
  is told about every fix and can move it (`reroute_fix`). After a routed fix of a tester's
  failure is merged, the tester runs again ("Test again after the fix", on by default for each
  When arrow). The live graph shows the rounds each When arrow used. The lead's brief describes
  the whole workflow in words, and the editor shows the same "Flow in words". Existing rework
  arrows and Checks settings work as before.
- **The run map** (ADR-0040). The Workflow canvas reads left to right in run order. Tidy layout
  puts each block in its numbered stage column. Links are coloured by family (work, review, rework,
  When, research and tests) and have larger arrowheads. Pointing at a block or link lights its
  links with their direction. Link labels never cover each other, and a link that leaves a block
  never runs over one that arrives at the same spot. Every block shows when it is used ("When to
  use", or what starts it). The "Lead's playbook" below the canvas replaces Flow in words. It shows
  the workflow step by step, exactly as the lead reads it in its brief.
- **Codex as a second managed provider** (ADR-0031). Each workflow block, the lead included, can
  run on Claude Code or Codex, and one ticket can mix both. Codex runs through `codex app-server`
  with your own Codex (ChatGPT) login. It has the same approval modes, lead tools, follow-ups and
  rework, and per-agent permission profiles that keep `.git` read-only and block private files.
  There is a provider picker per block and a project default, provider labels, Codex availability
  on Data health, and Codex usage on the Tokens page, by provider and with no combined dollar
  total (ADR-0032). Migration 0013 adds the provider to each agent run. The known gaps are in
  Known limitations.
- **Code map** (ADR-0034). ACP indexes each project's repository locally: paths, symbols, imports
  and tests, with no source text and no AI model. It indexes at a ticket's base commit and re-reads
  only changed files. Every agent gets a short repository map and a read-only `code_map` tool, and
  plan steps can name files and notes that helpers start from. A new **Code map** page per project
  shows the files as a folder-grouped graph with import links, search and file details.
  `ACP_CODE_MAP=off` turns it off. Migrations 0014 and 0015.
- **Lead and agent messaging** (ADR-0033). Delivery states for `message_agent` are honest, a blocked
  lead holds its messages, and helpers, reviewers and testers can use `ask_lead`. There are finish
  notices, `get_review_findings` and a bounded merge wait. The ticket shows a message list with
  metadata only.
- **Project assistant** (ADR-0035). A floating chat on every project page answers questions about
  your tickets and project, and writes skills and agent definitions from your description. It runs
  as a read-only agent, on Claude or Codex, and every permission request it makes is denied. In
  Approve mode you apply each proposed file yourself; in Auto mode the app writes it at once. It
  writes only `.claude/skills/<slug>/SKILL.md` and `.claude/agents/<slug>.md` (ADR-0018), and never
  commits. The chat is kept in memory for the session only.
- **One scheduler for every managed session** (ADR-0044 §9). A run's lead, a follow-up turn and the
  project assistant's chat each take a slot from one scheduler. At most three of them run at once on
  the machine. A running run's own agents (planner, helpers, tester, reviewers) are never held back.
  A root with no free slot waits as `starting` and starts when a slot frees. Stop, Stop all and
  closing the app end the wait, and a restart recovers it like any other unfinished start. A slot
  frees only when the session has really ended: a chat that was ended while its agent still
  streams, or a VM agent whose stop is not confirmed, keeps its slot. While some project has its
  lead switched on, one of the three slots is held back for lead turns. This release starts no
  lead turn.
- **`ACP_MAX_SESSIONS`** sets how many runs, chats and lead turns run at once: a whole number from
  2 to 16, default 3. Any other value stops the app at start-up with a message that names the
  variable.
- **Dependency cache for setup steps** (ADR-0045). In a project that runs setup steps in Docker,
  each setup step keeps its downloaded packages in a Docker volume named for the project and its
  lockfiles (`acp-deps-<project>-<key>`). The next setup run does not download them again. Only
  setup steps get the cache: checks never use it, and a project on the host is unchanged. The
  project's two newest volumes are kept, and removing a project removes its volumes. The switch
  "Cache dependencies between setup runs" on the Harness page (on by default) turns it off. A
  poisoned cache can affect later setup runs of the same project and the same lockfiles. It cannot
  affect other projects, other lockfile versions or checks. One short container runs as root to
  give a new volume to your user; it has no network and no files of the project
  ([docs/security.md](docs/security.md)). No database migration.
- **Automatic database backup before a migration.** When the app starts with an existing database
  that needs a newer schema, it first writes a consistent copy to
  `<ACP_DATA_DIR>/backups/acp-before-<NNNN>-<YYYYMMDD-HHMMSS>.sqlite` (folder 0700, file 0600). It
  keeps the newest 5 and leaves other files in that folder alone. A new database, demo mode and an
  ordinary start make no backup. If the backup cannot be made (low disk space, folder not
  writable), the app does not migrate and does not start. It says which folder and how much space it
  needs. [START.md](START.md) says how to restore.
- **Standing project lead, stored state only** (ADR-0044, accepted 2026-12-24). A project can have
  a lead record: short notes the lead keeps, open questions and their answers, a queue of events
  and turns, and queued ticket starts. All of it is stored in host SQLite and removed with the
  project. This is a narrow, capped exception to "no conversation content stored": at most 8 KiB of
  notes, 1000 characters a question and 2000 an answer, never a transcript, and you can read, edit
  and delete it. New API: `GET /api/projects/:id/lead`, `PUT .../lead/settings` (needs a project VM
  and the simple planner, helper, review workflow), note edit and delete, and question delete.
  **No lead session starts in this release.** Switching the lead on only stores the setting, and
  every answer says that dispatch is disabled. Migration 0023.
- **Rename a project or change its folder** in project Settings (`PATCH /api/projects/:id`). Only
  the database changes; nothing moves on disk. A folder that no longer exists shows a notice, and
  the folder stays editable. A new folder waits while the project has runs that have not ended or
  checks running (409 `project_busy`, as for removing a project).
- **Attach files in the New ticket dialog**, with a browse and drag-and-drop control. The files are
  uploaded to the ticket after it is created. The allowed types and limits are unchanged
  (ADR-0026).

### Changed

- **At most three runs, chats and lead turns run at once** (ADR-0044 §9), with or without the lead.
  Before, nothing limited it. A fourth ticket that runs at the same time, or a fourth chat or
  follow-up turn, waits for a free slot and shows as starting. A run that has started keeps all its
  agents going. Nothing is dropped, and the engine's own limits are unchanged.

### Fixed

- **A flaky test of the VM agent scripts** (`TERM stops the group…`) that failed about 17 times in
  20 under CPU load. The test's shell exited by itself when its only child died before its own
  KILL arrived. The test shell now keeps starting children. Test only: the stop script was correct.
- **The "Save folder" button in project Settings** now lines up with the folder input box, also
  when a hint or an error shows below it.
- **Removing a project's VM under an open run** now says what to do. The 409 `project_busy` text
  (API and VM card) names a run that is still open for your review and tells you to stop the run
  first. The refusal itself is unchanged (ADR-0043).

### Known limitations

- **The standing project lead does not run.** Its notes, questions and settings are stored
  (migration 0023) and one scheduler limits running sessions, but no lead session starts. The lead
  itself comes in 0.6.0.
- **Codex gaps:** no project skills on Codex, agent-file tool limits are refused, and reads outside
  the project are not prompted.
- **The dependency cache for setup steps has not been run against a real Docker daemon.** Its tests
  use a fake `docker`. The opt-in real-Docker test (`ACP_DOCKER_TESTS=1`) was not run for this
  release, because Docker Desktop did not start on the release machine.
- **Network enforcement for project VMs needs your global `sbx` deny-all.** Without it the page
  says the allowlist is not enforced (state `unenforced`), and agents still start.
- Project VMs, their network allowlist and the git tools (ADR-0043) are still marked proposed.

### Database

- Migrations 0013 to 0023: agent provider, code map, tool counts, plan options, project execution,
  project VM, project policy with its apply and enforcement journals, `runs_in`, and the standing
  lead. The app writes one backup before the first pending migration; see START.md to go back.

### Documentation

- Clarify experimental POC status, current provider and known limits; add contributor entry
  points and a dev-first branching/release guide, including synchronization after a release.

## [0.4.0] - 2026-10-28

Conflict recovery for parallel tickets, explicit verification and delivery policies, and a
shareable architecture and knowledge-transfer guide. Existing projects keep manual resolution
and delivery. This release includes a database migration; back up before upgrading.

### Added

- **Update from target / Resolve conflicts** on a ticket branch whose target moved, also while a
  pull request is open. The app merges in its own copy; a resolver helper repairs conflicts; the
  result is checked and applied only if nothing moved meanwhile (ADR-0030, proposed).
- **Conflicts, verification and delivery policy** in project Settings: automatic resolution,
  adaptive verification with approved documentation scopes, explicit unverified delivery, and
  delegated push/PR or merge to allowed targets. Everything stays manual until you change it.
- The ticket shows resolution, verification, review and delivery separately, with the reason for
  any skipped, unavailable, failed or stale verification.
- Helpers report an outcome (completed, no change, blocked) that reaches the lead; repeated
  no-change attempts are bounded.
- **`./start.sh --restart`** stops a copy of this app already running on ports 7420 and 5173
  (SIGTERM, waits up to about 10 seconds; only processes that belong to this repository) before
  starting. Without it, the script stops with a message naming the port and PID. `-h` and `--help`
  print the usage.

### Fixed

- A ticket whose helpers changed nothing no longer offers **Merge** or **Push & open PR**, which
  failed because the branch has no commits ahead of its target. The final step says "The ticket has
  no changes" and explains why; **Request changes** and **Discard** stay available.

### Documentation

- A standalone [knowledge-transfer guide](docs/knowledge-transfer/README.md) and responsive static
  site covering the engine, authorization, workflow configuration, conflict recovery, token
  accounting and optimization examples, code findings, and future Codex integration. Implemented
  behavior, proposed improvements and illustrative token numbers are labelled separately.
- Architecture and helper-authorization diagrams, official ACP branding, and GitHub Pages
  publication instructions. The manual **Publish ACP knowledge transfer** workflow uploads only
  `docs/knowledge-transfer/site/`; merging this release does not deploy the site automatically.

### Development

- CI now runs on pull requests into and code pushes to `dev`, alongside `main`, `dev/*` and
  `release/*`. Package tests continue after another package fails so all failures are visible.
- Linux browser-test repositories have a git identity even when the test server omits the runner's
  home environment.

### Known limitations

- Target updates use local refs; the app does not fetch `origin` before resolving conflicts.
- Automatic recovery starts on supported ticket reads or local ticket merges, without a background
  timer. Delegated GitHub delivery opens or updates a pull request; it does not merge that PR.
- Adaptive verification is project policy, not conditional workflow nodes. There is no separate
  assessor agent or missing-check test-preparation route; missing checks route to escalation or a
  draft PR according to policy.
- Rework after a server restart (ADR-0029), previously planned for 0.3.2, is **not included**. The
  existing [Q-series plan](docs/v0.3.2/README.md) remains future work; see the
  [release scope](docs/releases/0.4.0.md).
- ADR-0030 and its CR status records still carry proposed/review labels from before the feature PR
  was merged. Release review must reconcile these records with the owner-only safety wording in
  AGENTS.md; this release preparation does not change architectural authority.

### Database

- Migration 0012 adds `conflict_resolutions`. Back up the database before upgrading.

## [0.3.1] - 2026-10-26

A patch release for the Workflow page and long runs. Each agent block can set its effort, every
Checks block is optional, the end of the flow is one Finish block, and linking blocks is much
easier. A run no longer ends when you take your time to decide on a change. There is no database
change: 0.3.1 opens the 0.3.0 database as it is.

### Added

- **Effort per agent block:** Default, Low, Medium or High, set in the block's panel and shown as
  a chip on the block and on the live run graph. More effort means the agent thinks longer before
  acting: slower, and more tokens. Default leaves it to the model.
- **Easier linking on the Workflow page**
  - Start a link from any side of a block; connectors appear on hover and keyboard focus.
  - Drop anywhere on a block, or near one: the link snaps to the nearest block that accepts it.
    While you drag, blocks that accept the link glow and the others fade.
  - When only one kind of link fits, it is made at once; the chooser appears only when several do.
  - Link without dragging: click a connector, then a block (Escape cancels), or use **Link to…** in
    the block's panel or its menu (right-click or Shift+F10), which lists only the blocks the link
    may end on.
  - Drag either end of a link to another block. A move that isn't allowed is refused and the link
    stays where it was.
  - **Undo** and **Redo** (⌘Z and ⇧⌘Z, or Ctrl on Windows and Linux), up to 50 steps.
  - **Tidy layout** puts every block back in the automatic layout, with a short animation (none
    when your system reduces motion).

### Changed

- **Checks blocks are optional, all of them,** including the one before the lead's merge. Each
  says in plain words what it does and what happens without it. Without a Checks block before the
  merge, a helper's change merges after review only, and the editor says so.
- **What gates your final merge:** a workflow without a Checks block before the merge needs only
  the checks of its Checks block on the ticket branch, if it has one. Workflows that keep the block
  before the merge (every workflow from 0.3.0) work exactly as before.
- **One Finish block** ends the flow: "Merge into `<target>` or open a pull request", with the
  ticket's target. It replaces the separate final-merge and Done blocks in the editor and on the
  live run graph.

### Fixed

- A run could end while it waited for you. The 2-hour run limit counted the time a change waited
  for your decision, so after a long run your Rework or Merge cancelled the run within seconds and
  the ticket had to be run again. Time spent waiting only for you no longer counts, and a run that
  does reach the limit now ends cleanly.
- A helper sent back for rework could fail when its earlier session could not be continued. It
  now starts a new session in the same folder, with its earlier work, and the ticket says so.
- Agents no longer inherit `CLAUDE_CODE_EXIT_AFTER_STOP_DELAY` from your shell, which could end
  them while they waited for you.

### Known issues

- After the server stops while agents are working (a restart, or quitting the app), their run
  waits for you as "Needs review". You can merge or discard a finished change, but not send it
  back for rework; start the ticket again instead. Still planned, not included in 0.4.0
  ([ADR-0029](docs/decisions/0029-owner-rework-after-restart.md)).

### Development

- Ready to open source: a new README, architecture and contributor docs, AGENTS.md and CLAUDE.md
  for contributors' coding agents, and issue and pull request templates. The internal coordination
  logs were removed (still readable at tag `v0.3.0`); the plans of finished series are in
  `docs/history/`.
- CI runs for `main`, `dev/*` and `release/*`: on pull requests into them (forks included) and on
  pushes to them. Pull requests into `main` and pushes to `main` also run the browser tests.

### Upgrading from 0.3.0

Stop the app, update (`git pull`), and start it with `./start.sh` or `pnpm install && pnpm dev`.
There is no database change. To go back to 0.3.0: a workflow you saved in 0.3.1 without a Checks
block before the merge is refused by 0.3.0 until you add that block again; effort settings are
ignored.

## [0.3.0] - 2026-10-25

GitHub and a ticket page that reads like a pull request. Connect a project to GitHub from
Settings, choose how ticket branches are named and where they start, then push the finished
ticket branch, open a pull request and merge it, all from the ticket. The ticket page now has
Comments, Agents, Files changed, Checks and Conversation tabs, with a review view like GitHub's.
Your harness can prepare each helper's copy of the project and run checks at the points you
choose in the workflow. Helpers and testers can no longer manage branches in any mode: the app
owns branches and commits. The app has a new GitHub-like look with Light, Dark and System themes.
The database is upgraded when the app first starts; back it up first (see Upgrading), because
0.2.0 cannot open it afterwards.

### Added

- GitHub, through your own `gh` login
  - Settings has a GitHub card. It shows whether the GitHub CLI (`gh`) is installed and signed
    in, and tells you what to run in your terminal if not. The app never reads or stores a token.
  - From the same card, create a new repository on GitHub or connect an existing one as the
    project's `origin`, and optionally push the current branch. A remote you already have is never
    changed.
  - On a finished ticket, **Push & open PR** pushes the ticket branch and opens a pull request
    against its target. The ticket shows the pull request, its state and a link. **Push new
    commits** appears when the branch has commits the pull request does not have yet.
  - **Merge pull request** merges it from the ticket, as a merge, a squash or a rebase, with
    **Delete branch** ticked by default. When GitHub reports the pull request merged, the ticket
    moves to Done.
  - **Delete branch** removes a merged or discarded ticket branch, on GitHub first and then the
    local copy. It never deletes the target or a branch that is checked out.
  - Nothing is pushed or opened without your click, and nothing is sent on a timer: an open pull
    request is read when you open the ticket or click Refresh.
- Branching strategies
  - Choose GitHub flow, Git flow or Custom in Settings → Branches: the base branch, the default
    target, and a name template such as `{type}/{key}-{slug}`, with a live preview.
    Projects without a strategy keep `acp/<KEY>`.
  - Each ticket can set its own branch name, target and "Start from" branch in New ticket or on
    the ticket page. "Start ticket branches from" sets the project's default.
  - Settings lists the project's local branches and can create a new one from any branch, without
    switching your checkout, and optionally push it. A ticket whose target or start branch is
    missing offers to create it in one click.
  - At the end of a ticket, choose to merge into its target locally or to push and open a pull
    request.
- The ticket page, like a pull request
  - A header with the title, state and branch → target, the merge box at the top of Comments,
    and a sidebar with the branch, pull request, run options and labels.
  - **Comments**, the first tab: the description, your comments and the lead's summary of the
    whole ticket, which later runs update. Comments show paragraphs, lists, code and links; HTML is
    shown as text.
  - **Agents:** the run's live workflow and every agent of the run.
  - **Files changed:** a review view like GitHub's, with a file tree, unified or side-by-side
    diffs with syntax colours, "Viewed" checkboxes and comments on lines. **Review changes** sends
    your line comments back as rework notes. "Changes from" shows all changes or one helper's.
    After a merge it stays readable, from the recorded commits.
  - **Checks:** setup runs and check results, grouped by where they ran.
  - **Conversation:** a timeline of what happened, filterable by who: runs and plans, each
    helper's and tester's note, reviews and decisions, the run's facts, merges and pull requests.
    Your reviews from Files changed appear here as "You reviewed".
  - A badge at the right of the header shows how long the ticket took and how many tokens it used,
    for example "Took 1h 12m · 1.2M tokens", or "Running 14m" while it runs.
- Attachments
  - Attach files to a ticket or a comment: images, text, Markdown, CSV, JSON, PDF, zip and gzip,
    up to 10 MB each and 50 per ticket. Images are previewed.
  - Agents get read-only copies and their brief lists them by name. The copies are never
    committed.
- Notes from every agent
  - Each helper and tester writes a short note of what it did and how it checked it. The lead
    writes a summary of the whole ticket in Comments, in plain past tense, like a teammate.
- The harness in your workflow
  - Setup steps in `.acp/harness.json` (at most 5), such as installing dependencies. They run in
    each helper's and tester's own copy before it starts, and in a fresh copy before checks; never
    in your project folder, and not for agents that only read.
  - A step that downloads things says so, and runs only while "Setup may use the network" is on
    for the project (off by default).
  - Folders a step creates, such as `node_modules`, are never added to a change or a commit.
  - Labels on checks (for example `fast` and `full`) let a Checks block pick a group.
  - Checks blocks in the workflow: on each helper's change before its review, before the lead's
    merge (always there, as before), and on the ticket branch. Each chooses which checks run and
    what happens on failure: back to the helper (up to 5 rounds), the lead decides, or ask you.
  - The Harness page shows the setup steps, the labels, where each check runs, and **Run setup and
    checks now** on the main branch.
- Session names
  - Sessions the app starts are named when they start, for example "WEB-12 · Frontend helper", and
    Claude Code records the same name.
  - Sessions without a title show the helper's type and task, or their branch and start time,
    never "Untitled". The Tokens page uses the same names.
- A run summary on the ticket after each run: the lead's note, with the run's facts under Details,
  and a line when you merge.
- Themes: Light, Dark or System, in the top bar and in Settings → Appearance.

### Changed

- A GitHub-like look: a blue accent, green primary buttons, a dark top bar, and GitHub's diff
  colours. The logo keeps its own colours.
- The app uses your system's fonts. Inter and JetBrains Mono are no longer bundled.
- A roomier shell: larger text, a 56-pixel top bar with the logo and "ACP" on the left and the
  search in the centre, and a wider sidebar with its own open and close button (⌘B still works).
- The Workflow editor is easier to read: clearer routing, highlighted valid targets when you link
  blocks, a link chooser, a legend and a grouped problems list.
- The workflow's Checks block is now configurable, and can also sit on each change and on the ticket
  branch. Existing workflows keep exactly one block before the lead's merge with all required
  checks, as before.
- Ticket branches are named by the project's strategy and start from the ticket's "Start from"
  branch, else the project's, else the target.
- Links to the old separate review pages now open the ticket's Files changed tab.

### Fixed

- When a ticket branch was changed outside the app, the lead could keep trying to merge into it.
  Such a change now goes to you at once, and the ticket offers **Reset to the last reviewed
  commit**.
- The Tokens page listed untitled sessions as "Session 1a2b3c4d". It now uses the same names as
  the Sessions page.

### Security

- Helpers and testers can no longer create, switch, commit to, reset, merge, rebase, stash, fetch
  or push branches, in any approval mode, including Full auto. The app owns branches and commits.
- In Full auto, the operating-system sandbox no longer lets a helper write to the repository's
  git folders.
- A plan with steps that run branch or commit commands is refused before anyone approves it, and
  the app's harness runner never runs a check or setup step that manages branches.
- Your pushes go only to `origin`'s own address. A planted push address in the repository's
  settings is ignored or refused, and the repository's own push hooks never run from the app.
- Retries are bounded. A plan step, and a run, may lose only a few helper attempts before the lead
  must hand over, so a run cannot restart helpers without end.
- A ticket branch moved outside the app can't be merged or pushed until you reset it to the last
  reviewed commit, so nothing unreviewed ships.
- Attachments are served only by the local server, as downloads with strict content types. HTML
  and SVG are refused.

### Upgrading

- Back up your database before the first start: stop the app, then copy
  `~/.agent-control-plane/acp.sqlite` (or the one in your `ACP_DATA_DIR`), with its `-wal` and
  `-shm` files if they exist, somewhere safe.
- On first start, 0.3.0 upgrades the database in four additive steps (migrations 0008 to 0011):
  ticket branch settings and pull requests; comment kinds, agent notes and attachments; setup runs
  and where checks ran; and the ticket's start branch. Your projects, tickets and runs keep
  working.
- After that, 0.2.0 cannot open the database. To go back, restore the backup.
- The GitHub features need the GitHub CLI, `gh`, installed and signed in (`gh auth login`).
  Everything else works without it.
- Run `pnpm install` after updating: the bundled fonts were removed.

## [0.2.0] - 2026-10-21

Your own workflow for each project. Draw which agents work on a ticket and how they review each
other's changes, give each helper its own approval mode, and follow the run on a live graph. Your
current workflow is converted for you when the app starts, and nothing in your data changes
shape. Until you save a workflow, start a ticket or stop the app while checks run on 0.2.0, you can
still go back to 0.1.0; after that, going back is not supported, because 0.1.0 cannot read what
0.2.0 saved.

### Added

- Workflow editor
  - Draw how a ticket flows on the Workflow page: add blocks from a palette (a planner, named
    helpers, a helper pool, change and final reviewers, a tester) and link them.
  - Links that make no sense are refused with the reason. A problems list explains what to fix in
    plain words, and Save stays off until the workflow can run.
  - Three ways to review a change:
    - the lead reviews and merges;
    - a review agent checks it and the lead decides;
    - the review agent sends it back to the helper until it is right, then the lead merges.
  - Start from a template ("Lead only", "Today's setup", "Reviewer ↔ helper loop") or build your
    own. "Restore my earlier setup" brings back the workflow you had before.
  - New projects pick a template when you create them.
- Named helpers
  - Give a helper a name and a purpose, for example "Frontend helper". Each has its own model,
    skills, agent file and approval mode, and a limit on how many may work at once.
  - Plan steps go to the helper they name. A step that no helper can take is refused, and the
    refusal lists the helpers you have.
- An approval mode for each helper
  - Each block that edits files has its own approval mode, or follows the project's.
  - The plan approval block has its own switch for approving plans automatically.
- A live workflow on the ticket page
  - The ticket page draws the run's own workflow. Each block shows its state, its agents, the mode
    it runs with in this run and, when it applies, that its commands are sandboxed.
  - Rework links show how often a change went back, including when the review agent sent it back
    itself.
- Starting the app
  - `./start.sh` checks Node and pnpm, installs what is missing, and starts the app.
    `./start.sh --demo` starts it with sample data.
  - `BUILD.md` and `START.md` explain how to build, check and run the app.

### Changed

- A ticket's or a run's approval mode is now a limit ("at most …")
  - It can make a helper more careful, never less. The new "No limit" choice keeps each helper's
    own mode.
  - Before, a ticket could choose a looser mode than the project's, for example Full auto in an
    Auto edits project. Now set the loosest mode you want on the helper's block in the workflow.
  - A note says when a limit changes nothing.
- "Lead reviews" on a ticket or run sends every change to the lead, whatever the workflow's links
  say. Rework rounds on a ticket or run replace the workflow's limits for that run.
- "Used by" on the Skills & Agents page names the workflow blocks that use a skill or agent file.
- The README is now a proper front page, with screenshots of sample data.

### Fixed

- Stopping the app while checks ran, for example to upgrade, left the merge refused as "checks
  failed". Those checks now show as Stopped and run again when you merge, including checks that
  0.1.0 stopped this way.
- A tall dialog, such as "Start with options…" in a shorter window, could open scrolled down to
  its Start button, hiding its title and first choices. It now opens at the top.

### Security

- A helper set to Full auto keeps the operating-system sandbox when a ticket or run makes it
  stricter; its requests then ask as the stricter mode says.
- No workflow can switch off a safety rule. Only helpers and testers edit, each in their own copy
  of the project; only the lead merges into the ticket branch, after the required checks; and only
  you merge into main.

## [0.1.0] - 2026-10-17

A new look and a review loop. The app has a new identity and works on small screens. Ticket runs now
review each helper's change before it is merged into a ticket branch that you merge into main once,
and a new Full auto mode lets a run go from plan to that final merge without asking you anything.
Approval settings can be set per project, per ticket or for a single run. Before 1.0.0, features
and data formats may still change between releases.

### Added

- New logo
  - The Control Core: a central square linked to four agent squares. It is in the top bar, the
    browser tab and the README.
- Collapsible sidebar
  - Switch between the full list and a slim row of icons with the button at the bottom of the
    sidebar, or with ⌘B (Ctrl+B on Windows and Linux).
  - The app remembers your choice in this browser. Until you choose, narrow windows show the icons.
  - In the slim view, each icon shows its name when you point at it.
- Approval modes
  - Choose how much helpers may do without asking you: Manual (everything asks), Auto edits,
    Auto or Full auto (below). Set it for the project on the Workflow page and in the new-project setup, and change it
    for one run when you start a ticket ("Start with options…").
  - Auto edits lets a helper edit files in its own copy of the project and run the project's
    exact harness checks. It is the default for new projects; existing projects keep how they
    worked.
  - Auto also runs the commands you list, matched word for word or with any arguments. Commands
    that could chain, redirect or leave the project are refused when you add them.
  - Requests approved this way show which rule allowed them.
- Full auto
  - A fourth approval mode for when you only want to see the final merge. The plan is approved
    automatically, and nothing asks you while the ticket runs.
  - Helpers work in Claude Code's own auto mode, where a second model reviews risky actions, and
    their commands run in your operating system's sandbox: they can write only in their own copy
    of the project and a temporary folder, and cannot read your SSH, cloud or GitHub credentials,
    the app's data or Claude Code's settings.
  - If auto mode or the sandbox is not available, the helper stops and says why; it never runs
    unprotected. Anything that would still need a decision is refused instead of waiting for you.
  - It can still make mistakes: you review everything once, when you merge the ticket branch.
- Run options for each ticket
  - Give one ticket its own approval mode, reviewer and rework rounds, for example Manual for a
    risky ticket in a Full auto project. Choose them in the New ticket dialog or later on the
    ticket page; each starts at "Project default".
  - An option left on "Project default" follows the project, also when you change the project
    later. A choice in "Start with options…" still applies to that one run only.
  - The board card shows a small badge when a ticket's options differ from the project's.
- Review before merge, with rework
  - Each helper's finished change is reviewed before it goes anywhere: by a read-only review
    agent (the default) or by the lead.
  - The lead then merges it, sends it back to the helper with what to change, discards it, or
    asks you. A change can go back twice by default; you can choose up to five rounds, and allow
    more yourself.
  - Each change has a card on the ticket page with its state, its checks, the reviewer's findings
    and every decision. When the lead asks you, the card offers your choices.
- One final merge of a ticket branch
  - Approving a plan creates a branch for the ticket. Every change the lead merges lands there,
    never on main, and only after its required checks pass.
  - At the end you see the combined change and its checks, and merge it into main once. You can
    also merge anyway with a reason, request changes from the lead, or discard the branch.

### Changed

- A new look
  - Warm ivory light theme, graphite dark theme and one lime accent.
  - Inter for text and JetBrains Mono for ids and numbers, bundled with the app, so nothing is
    loaded from the internet.
  - Clearer icons, thinner borders, and loading placeholders shaped like the page.
  - Short, subtle animations. They are turned off when your system asks for reduced motion.
- A slimmer top bar
  - It shows where you are: the project (with the project switcher), then the page.
  - Search (⌘K) and the theme switch stay on the right.
- Agent views
  - Agents are drawn as squares, the way the logo draws them, in the ticket page, the Workflow
    page and the session trees. The lead agent has a darker frame.
  - Lime marks only an agent that is working or selected. Warning and error colours appear only
    when something needs you or went wrong.
  - Passed checks show a green dot.
- Works on small screens
  - Every page fits a phone-sized window: page titles keep their width, and buttons move under
    the title instead of squeezing it.
  - Wide content, such as the board's columns and the agent tree, scrolls inside its own area.
- Keyboard use
  - Menus, tabs and dialogs work with the keyboard, and the item in focus always shows a clear
    outline in both themes.
  - Showing or hiding a board column keeps the keyboard focus on that column's button.
- Ticket runs
  - Helpers' changes go to the ticket's branch instead of being merged into main one by one, and
    you no longer review each change yourself unless the lead asks you (see Added).
  - Every step of a plan goes to a helper. The lead only reads and coordinates, so a plan step
    for the lead is refused, and the planner gives it to a helper instead.
  - An agent's "Latest" line says what it did in plain words, such as "Checked a helper's status",
    instead of internal tool names.

### Fixed

- The ticket page could miss a helper's changes when several updates arrived at once, so the
  Merge button did not appear until you reloaded the page.

## [0.0.1] - 2026-10-17

The first preview of Agent Control Plane. It is a local app that lets you see your Claude Code
sessions and run Claude agents on your project's tickets, with you approving each step. This is
an early version: features and data formats may change in any release before 1.0.0.

### Added

- Session monitoring for Claude Code
  - Sessions appear automatically, read-only from `~/.claude/projects`, and update live while you
    work.
  - Each session shows its subagents as a tree. Parent and child links come only from what Claude
    Code records.
  - Each session shows its status: active, idle, ended or stale.
  - Token usage counts each message once. Missing data shows as unavailable, never as zero.
  - Optional Claude Code hooks give faster live updates.
- Projects and a ticket board
  - Register a project folder and track work as tickets on a board.
  - Each ticket run starts with a plan. You approve it or ask for changes before any work begins.
  - A lead agent hands parts of the plan to up to 3 helper agents. Each helper works in its own
    copy of the project (a git worktree), so no agent ever edits your working folder.
  - You approve each edit and command an agent wants to make.
  - You review each helper's changes and merge or discard them. Nothing merges on its own.
  - Required checks, such as your tests or lint, must pass before a change can be merged.
  - Each agent has a token budget. Stop and Stop all are always available.
  - After the app restarts, interrupted work waits for you. It is never relaunched on its own.
- Workflow page
  - A graph shows how a ticket moves from plan to merge.
  - Optional stages:
    - a planner agent separate from the lead;
    - a read-only final code review after the merge, posted as ticket comments;
    - a unit-test writer.
  - Each stage can have its own model, project skill and agent file.
  - The ticket page shows a live view of where each run is in the workflow.
  - After a run has finished, you can ask its lead agent questions. It reads the project and
    answers, but cannot change anything.
- Skills and agent files
  - Create, edit and delete project skills (`.claude/skills/<name>/SKILL.md`) and agent files
    (`.claude/agents/<name>.md`) in the app, then commit them with one click.
  - A stage's agent file adds its instructions to that stage's agent. Its tool list can only narrow
    what the agent may use, never widen it.
  - A skill or agent file that a stage uses cannot be deleted until it is removed from that stage.
- Harness checks
  - Define the checks your project runs.
  - Run them on the main branch on demand, and see the history of past check runs.
- Token reports
  - Token usage per project, split into new work and cache reuse.
  - Breakdowns per day, session, ticket, agent role and model.
- Demo mode
  - `ACP_MODE=demo` runs the app on sample data in its own database, apart from your real data.

### Security

- Everything runs on your machine
  - The server listens on `127.0.0.1` only.
  - Requests that change data need a per-page token.
  - There is no telemetry.
- Managed agents run with strict limits
  - They ignore the repository's and your own Claude Code settings, so a repository cannot grant
    itself permissions or run hooks.
  - Each agent role gets only the tools it needs. The planner, lead and reviewer cannot edit files
    or run commands.
  - No role gets web access, messaging, scheduling or subagents.
- Your data stays private
  - Prompts, replies and tool output are not stored. The only exception is your chat with the
    lead agent.
  - Logs are redacted.
  - The app never reads Claude Code's session credential files, settings files or prompt history.

[Unreleased]: https://github.com/keerthivibisan/agent-control-plane/compare/v0.6.0...HEAD
[0.6.0]: https://github.com/keerthivibisan/agent-control-plane/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/keerthivibisan/agent-control-plane/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/keerthivibisan/agent-control-plane/compare/v0.3.1...v0.4.0
[0.3.1]: https://github.com/keerthivibisan/agent-control-plane/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/keerthivibisan/agent-control-plane/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/keerthivibisan/agent-control-plane/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/keerthivibisan/agent-control-plane/compare/v0.0.1...v0.1.0
[0.0.1]: https://github.com/keerthivibisan/agent-control-plane/releases/tag/v0.0.1
