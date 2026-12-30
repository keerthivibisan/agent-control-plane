<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/control-plane-logo-on-dark.svg">
    <img src="docs/brand/control-plane-logo.svg" alt="Agent Control Plane" width="390">
  </picture>
</p>

<p align="center">
  <strong>See what your coding agents are doing, and run them from one board.</strong><br>
  Local-first, open source, for Claude Code.
</p>

<p align="center">
  <img alt="Version 0.6.0" src="https://img.shields.io/badge/version-0.6.0-171717">
  <img alt="Status: experimental" src="https://img.shields.io/badge/status-experimental-171717">
  <img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-171717">
  <img alt="Node 22" src="https://img.shields.io/badge/node-22-171717">
</p>

# Agent Control Plane

Agent Control Plane (ACP) is an **experimental, local-first workflow orchestrator**, currently
built around the Claude Agent SDK. Configure how a team of coding agents takes a ticket through
planning, implementation, review and testing, with policy controls for permissions, approvals,
branching and delivery. It also shows Claude Code sessions, their relationships and token usage.

> **Experimental POC · v0.6.0.** The core ticket workflow works, but bugs, incomplete recovery
> paths and architectural questions remain. Use a disposable project or a backed-up repository
> when evaluating it. Workflows are configured by you; ACP does not learn from past runs or
> automatically improve them. The project lead (one lead that keeps its own notes and works across a
> VM project's tickets) is in this release. It is off until you switch it on, and it has had one
> real run; its playbook, autonomy and ticket-type features are tested with fake agents only.

ACP's server and database run on your computer. Agent execution contacts Anthropic through Claude
Code; optional GitHub delivery uses your own `git` and `gh` login. Local-first does not mean offline
agent execution. Start with the demo to explore without launching agents.

| I want to…                                             | Start here                                                      |
| ------------------------------------------------------ | --------------------------------------------------------------- |
| Explore the UI with sample data                        | [Quick start](#quick-start), then `./start.sh --demo`           |
| Run my first ticket                                    | [First-ticket guide](START.md) and a configured project harness |
| Understand the engine, permissions and token tradeoffs | [Knowledge-transfer guide](docs/knowledge-transfer/README.md)   |
| Fix a bug or contribute an idea                        | [Contributing](CONTRIBUTING.md)                                 |
| Choose a branch or prepare a release                   | [Branching and releases](BRANCHING.md)                          |

- [Feature tour](#feature-tour)
- [Quick start](#quick-start)
- [Safety and privacy](#safety-and-privacy)
- [Status](#status) and [roadmap](#roadmap)
- [How it works](#how-it-works)
- [Contributing](#contributing)

## Feature tour

**The board.** One per project, from idea to merged change.

![The board of a sample project, with tickets in Backlog, Ready, Agents working and Needs you](docs/images/board.png)

**A ticket reads like a pull request:** its branch and target, the merge box with Push & open PR,
the run options, and tabs for Comments, Agents, Files changed, Checks and Conversation.

![A ticket page ready for the final step: the description, the merge box and the sidebar](docs/images/ticket.png)

**Review the changes the way you would on GitHub:** a file tree, side-by-side diffs with syntax
colours, Viewed checkboxes, and comments on lines that go back to the agents as rework notes.

![The Files changed tab: a file tree and a side-by-side diff of the ticket branch](docs/images/files-changed.png)

| The agents of a live run                                                                                                                                                                 | What happened, as a timeline                                                                                                               |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| ![The Agents tab during a run: the agent tree, a change sent back for rework, and its findings](docs/images/ticket-run.png)                                                              | ![The Conversation tab: the run and the review agent's findings](docs/images/conversation.png)                                             |
| **Your own workflow, as a graph**                                                                                                                                                        | **Branches and GitHub in Settings**                                                                                                        |
| ![The workflow editor: a planner, the lead, a named Frontend helper, the helper pool with a change reviewer that sends changes back, a tester, and your merge](docs/images/workflow.png) | ![Project settings: the GitHub flow branching strategy with a preview, and a connected GitHub repository](docs/images/settings-github.png) |
| **Sessions and the agent tree**                                                                                                                                                          | **Tokens: new work and cache reuse**                                                                                                       |
| ![The sessions of a sample project with the helper agents one session started](docs/images/sessions.png)                                                                                 | ![Token usage over three weeks, by day](docs/images/tokens.png)                                                                            |

<details>
<summary>Dark theme</summary>

![The board in the dark theme](docs/images/board-dark.png)

![A ticket page in the dark theme](docs/images/ticket-dark.png)

![Files changed in the dark theme](docs/images/files-changed-dark.png)

![The Agents tab during a run in the dark theme](docs/images/ticket-run-dark.png)

</details>

<details>
<summary>Skills and agent files</summary>

![The Skills & Agents page with three skills](docs/images/skills.png)

</details>

_The screenshots show sample data only: the built-in demo and synthetic tickets, not real projects.
They were taken on v0.3.1._

### Observe your Claude Code sessions

- Finds the sessions of the projects you add and keeps reading them as they grow.
- Shows which session started which helper agent, and which session continued another. A link is
  drawn only where Claude Code's own records show it; an unknown parent stays unknown.
- Counts input, output and cache tokens with each reply counted once, and labels every number as
  observed, derived, estimated or unavailable. Missing usage shows as unavailable, never as 0.
- Optional Claude Code hooks for instant "Waiting for you" and ended sessions.

### Run agents on a ticket

1. A planner proposes a plan. You approve it or ask for changes. Approving creates the ticket's own
   branch, named by the project's branching strategy (for example
   `feature/WEB-12-saved-searches`).
2. A lead agent starts helper agents for the plan's steps, each in its own git worktree.
3. Each finished change is reviewed by a read-only review agent or by the lead. The lead merges it
   into the ticket branch, sends it back for rework (2 rounds by default), discards it, or asks
   you.
4. An optional code reviewer and unit-test writer run on the ticket branch.
5. You merge the ticket branch into its target once, or push it and open a pull request.
6. Each agent leaves a short note of what it did, and the lead writes a summary on the ticket. After
   a run ends you can still ask its lead questions.

**Approval modes**, per project, ticket, run or workflow block: **Manual** (everything asks),
**Auto edits** (edits in the helper's own copy and the project's exact checks run unasked; the
default), **Auto** (plus commands you list) and **Full auto** (nothing asks; helpers run in Claude
Code's auto mode inside your operating system's sandbox). Auto-approved requests show the rule that
allowed them.

### Your own workflow for each project

- Draw how a ticket flows on the Workflow page: a planner, named helpers such as "Frontend
  helper", a helper pool, change and final reviewers, a tester, Checks blocks and the Finish
  block. Start from a template or build your own.
- Every agent is one Agent block whose role comes from its arrows. Add read-only researchers that
  feed a planner or the lead, several planners whose plans you compare side by side and pick from,
  several reviewers per change (any "rework" wins), and custom arrows that hand one agent's output
  to another. Each arrow can carry a label and your reason, which agents get as quoted data.
- Decide where failures go: draw a When arrow from a tester, a Checks block, a change reviewer or
  the ticket merge to a helper, the lead or the Author block ("whoever wrote the failing code"),
  with a number of fix rounds. The lead always gets the failure's context and can move a fix.
  "Flow in words" beside the canvas reads the workflow back as sentences, the same ones the lead
  gets.
- Each agent block has its own model, effort (Low, Medium, High), skills, agent file and approval
  mode. A ticket's or run's mode can only make a block more careful, never less.
- Links that make no sense are refused, and no workflow can switch off a safety rule: only helpers
  and testers edit, and the server controls Git operations. Final delivery requires an owner
  action or explicit project delegation under the configured verification policy.
- The ticket page draws the run's workflow live, with each block's state and agents.

### A workspace per project

- **Board**, **Workflow**, **Sessions**, **Tokens** (by day, session, ticket, role and model),
  **Settings** and **Data health**.
- **Skills & Agents:** edit the project's `.claude/skills` and `.claude/agents` files and commit
  them.
- **Harness:** `.acp/harness.json` lists the project's checks (with labels such as `fast` and
  `full`) and up to 5 setup steps, such as installing dependencies. Setup runs in each agent's own
  copy, never in your project folder; a step that downloads runs only while you allow network use
  for the project. Checks blocks in the workflow decide where checks run and who hears about a
  failure.
- **GitHub, through your own `gh` login:** create or connect the repository, branching strategies
  (GitHub flow, Git flow or custom) with a preview, local branches, and Push & open PR, Merge pull
  request and Delete branch. Conflict recovery can delegate push/PR delivery under explicit project
  policy; defaults remain manual. The app never reads or stores a token.
- **Lead** (off by default; only for a project that runs in a VM): one long-lived lead that works
  the project's tickets one at a time and keeps a few short notes between them, for any workflow it
  can read. On the project's **Lead** page you switch it on, answer its questions, read, edit and
  delete its notes, and see its turns and the tokens each used. **Lead autonomy** (Settings)
  decides how much it may choose: follow the playbook (default), choose among your playbooks, skip
  optional blocks and repeat a loop, or also add blocks; it can also propose a ticket's type when
  you leave it open. Tickets already running keep their own lead. See
  [START.md](START.md#optional-a-project-lead).
- **Playbooks:** each project has a library of named workflows, mapped to ticket types, with a
  default. A run uses the playbook you pick at Start, else the one mapped to its ticket type.
- **Setup wizard:** a new project goes through eight skippable steps (folder, where it runs,
  checks, team, approvals, files, workflows, lead). Re-open it from Settings → Setup guide.
- Attachments on tickets (up to 10 MB each); agents get read-only copies, never committed.
- **Remove from ACP** (Settings, after you type the project's name): deletes the project's
  tickets, runs and the app's own copies of it. The folder, its git repository and every branch,
  and its sessions and token usage stay. Refused while a run has not ended.
- Light, Dark or System theme.

## Quick start

### Prerequisites

| Tool              | Version                                        | Needed for                                      |
| ----------------- | ---------------------------------------------- | ----------------------------------------------- |
| Node.js           | 22.x, at least 22.12 (`.nvmrc` pins 22.21.1)   | everything                                      |
| pnpm              | 10.26.x                                        | everything                                      |
| git               | any recent version                             | everything                                      |
| C/C++ build tools | Xcode Command Line Tools, or `build-essential` | only if the SQLite driver has to compile        |
| Claude Code       | installed and signed in (`claude`)             | agent runs; observing and the demo work without |
| GitHub CLI (`gh`) | installed and signed in (`gh auth login`)      | optional: pull requests and the GitHub card     |

macOS and Linux are tested. Windows is untested.

### Run it

Clone the repository and enter it first:

```bash
git clone https://github.com/keerthivibisan/agent-control-plane.git
cd agent-control-plane
```

The default branch is the reviewed release snapshot. Contributors should branch from `dev`
using [BRANCHING.md](BRANCHING.md).

One command on macOS or Linux. It checks Node and pnpm (installing them through nvm when needed),
installs the dependencies and starts the app:

```bash
./start.sh
```

Or by hand:

```bash
pnpm install
```

```bash
pnpm dev
```

Open **http://127.0.0.1:5173** and add your first project. To look around with sample data first,
start it with `./start.sh --demo` (or `ACP_MODE=demo pnpm dev`): a separate demo database, no
access to your Claude Code data, and no agents.

Agent runs use your own Claude Code login (or API key) and count toward your Claude usage. Set
`ACP_MANAGED=off` to only observe sessions.

[START.md](START.md) covers the built app, configuration, where data lives, hooks and your first
ticket. [BUILD.md](BUILD.md) covers building and testing from source.

## Safety and privacy

- **Local only.** The server listens on `127.0.0.1`. No telemetry, no update checks, no uploads.
  Agent runs start Claude Code, which talks to Anthropic as it always does. The GitHub features use
  your own `git` and `gh` against the project's `origin`, through owner actions or explicit
  conflict-delivery delegation. Project harness setup can also use the network when enabled.
- **Read-only access to Claude Code data.** Only the session files under `~/.claude/projects`, and
  only fully for the projects you add. Credentials (`~/.claude/sessions/`), settings files and
  history are never read, and Claude Code settings are never changed.
- **No conversation content stored.** Only ids, names, models, timestamps, statuses and token
  counts, plus the text you exchange in the app: your chat with a run's lead, plans, review
  findings, agent notes, the lead's summaries and the files you attach. Diffs are never stored.
- **Agents never touch your working folder.** Each helper works in its own git worktree under the
  app's data folder. No text from an agent or a file ever reaches a shell: the app runs `git`,
  `gh`, Claude Code and your harness checks as argument lists.
- **The branch guard.** Helpers and testers can never create, switch, commit to, reset or push
  branches, in any mode, including Full auto: branch-managing `git` and `gh` commands are denied
  before they run, and in Full auto the sandbox also denies writes to the repository's `.git`
  folder. Their work is committed by the app. The app itself acts only on the ticket branch it
  recorded, and refuses `main`, `master`, the ticket's target, your strategy's long-lived branches,
  `origin`'s default branch and your checked-out branch.
- **Delivery follows policy.** Manual delivery is the default. Explicit project policy can delegate
  local merge or push/PR delivery after conflict recovery; it does not automatically merge a GitHub
  PR. Budgets per agent, bounded retries, Stop and Stop all, a run timeout and safe restarts
  (interrupted work waits for you, never relaunches by itself) apply throughout.

Details: [docs/security.md](docs/security.md). Report a vulnerability privately as described in
[SECURITY.md](SECURITY.md).

## Status

**Experimental POC.** Features and data formats may still change before 1.0.0 (database migrations run
automatically on start; back up your data folder before an upgrade). What works today:

- observing Claude Code sessions, their helper agents and token usage, live;
- projects, the board, plan-first ticket runs with a lead, helpers, reviewers and a tester;
- editable workflow graphs (one Agent block with roles from its arrows, researchers, several
  planners, review fan-out), approval modes up to Full auto, effort per agent;
- structured test results and failure routing with When arrows, workflows by ticket type and a
  behaviour-driven template, and a run map on the workflow canvas;
- Codex as a second managed provider: each workflow block runs on Claude Code or Codex;
- a code map of each project's repository, for agents and for you;
- project VMs: agents of a project run in a VM, with a per-project network allowlist and read-only
  git tools (these need the `sbx` command; ADR-0043 is still proposed);
- an automatic database backup before a migration, and a dependency cache for Docker setup steps;
- the harness (setup steps and checks), Checks blocks in the workflow;
- the pull-request-like ticket page, attachments, agent notes and run summaries;
- GitHub (create or connect a repository, push, open and merge pull requests) and branching
  strategies;
- owner-triggered conflict recovery, optional automatic recovery and explicit verification/delivery policies;
- playbooks per project, lead autonomy levels, required blocks and a setup wizard (ADR-0046);
- the opt-in project lead for VM projects, serving any workflow it can read (ADR-0044; tested
  with fake agents plus one real run of the lead before playbooks);
- the demo mode.

It is tested by thousands of unit and integration tests, a browser end-to-end suite and an
[adversarial suite](docs/testing/adversarial.md) in which fake agents misbehave on purpose. Real
runs against Claude Code are written up in [docs/research/](docs/research/).

Known limits:

- **Repeated discovery.** Separate agents can read overlapping context. The code map gives each
  agent a short repository map, but there are no measured token savings yet.
- **Conflict recovery has limits.** It uses local target refs without fetching origin; a dedicated
  helper repairs content and policy determines verification. See the [current limits](docs/conflict-resolution/STATUS.md).
- **Restart rework remains planned.** Interrupted work needs owner review; resuming a finished
  change for rework after restart is not implemented (ADR-0029).
- **Claude Code and Codex only.** Codex runs only as a managed provider; ACP does not observe Codex
  sessions yet. Other agents are not supported.
- **The lead is new and thinly tested.** Playbooks, autonomy, the hold and ticket-type
  proposals have only run against fake agents. The lead works one ticket at a time, only in a
  project VM.
- **No downgrade in place.** 0.5.0 will not open a 0.6.0 database. Restore the pre-upgrade
  backup (START.md) and the work done after the upgrade is lost.
- **Project VMs are new.** They need `sbx`, and the network allowlist is enforced only with your
  global `sbx` deny-all. See [CHANGELOG.md](CHANGELOG.md).
- **Costs are estimates.** Token counts are exact where Claude Code reports them; there is no
  pricing table yet, and Claude Code's own cost figures are shown as estimated.
- **Not tested on Windows.**
- **One user, one computer.** There are no accounts and no remote access, by design.

## Roadmap

Planned, in rough order (details in [docs/roadmap.md](docs/roadmap.md)):

- **Usage reliability:** a versioned pricing table and cost estimates with provenance, optional
  OpenTelemetry as a second usage source, retention and purge.
- **Harness Lab:** compare agent setups with repeated runs, baseline vs harness-assisted.
- **Codex observation:** observe Codex sessions through the same contracts (managed Codex runs exist
  already).
- **Recommendations:** suggestions backed by evidence, applied only after your approval (research).

Ideas and help are welcome: see [Contributing](#contributing).

## How it works

One Node.js process on `127.0.0.1` serves the API, live updates and the web UI, and keeps its data
in a local SQLite database.

```mermaid
flowchart LR
  CC["Claude Code session files<br/>~/.claude/projects (read-only)"] --> S
  HK["Claude Code hooks<br/>(optional)"] --> S
  UI["Web UI<br/>React, in your browser"] <--> S
  S["Server on 127.0.0.1<br/>Node.js · Express"] <--> DB[("SQLite<br/>~/.agent-control-plane")]
  S -->|"Claude Agent SDK"| AG["Agent runs<br/>one git worktree per helper"]
  S -->|"git / gh, on your click"| GH["origin on GitHub"]
```

### Managed-run authorization

Agents propose work; the pure engine authorizes transitions; the server persists and executes the
permitted effects. Role tools, workspace setup, Git guards and evidence gates remain separate
checks after a control request is accepted.

```mermaid
flowchart TB
  Intent["Owner action or agent control request"] --> Boundary["Server: validate input"]
  Boundary --> Engine["Pure engine: current state and policy"]
  Engine --> Decision{"Caller, phase, capacity, depth, budget and attempts allowed?"}
  Decision -->|No| Refusal["Typed refusal, no launch"]
  Decision -->|Yes| Store["Commit state before effects"]
  Store --> Execute["Server: worktree, trusted setup and scoped adapter launch"]
  Execute --> Agent["Provider process with role tools and permission gates"]
  Agent --> Evidence["Lifecycle, usage and structured outcomes"]
  Evidence --> Engine
```

The [knowledge-transfer guide](docs/knowledge-transfer/README.md) includes the full architecture,
helper sequence, current development conflict-recovery behavior and limits, token-efficiency
analysis with labeled numerical examples, and the planned Codex integration. Its
[offline visual site](docs/knowledge-transfer/site/index.html) is prepared for GitHub Pages;
[publishing instructions](docs/knowledge-transfer/PUBLISHING.md) do not enable deployment.
The guide pins its development baseline and distinguishes implemented code from proposals.

The code is a TypeScript monorepo with enforced dependency directions:

| Package                    | What it does                                                       |
| -------------------------- | ------------------------------------------------------------------ |
| `@acp/core`                | shared contracts (Zod) and pure logic; no Node or browser APIs     |
| `@acp/db`                  | SQLite, migrations, repositories                                   |
| `@acp/adapter-claude-code` | reads Claude Code sessions and hooks; runs agents through the SDK  |
| `@acp/adapter-demo`        | deterministic sample data for the demo and tests                   |
| `@acp/orchestrator`        | the pure run engine: plans, agents, the review loop, workflows     |
| `@acp/server`              | the composition root: pipeline, REST, live updates, git and GitHub |
| `@acp/web`                 | the React UI                                                       |

Read [docs/architecture.md](docs/architecture.md) for the managed-run flow, workflow graphs, the
review loop, the harness, GitHub and the branch guard, and [docs/README.md](docs/README.md) for all
the specs and the [design decisions (ADRs)](docs/decisions/README.md).

## Contributing

Contributions are welcome, from bug reports to code. Start with [CONTRIBUTING.md](CONTRIBUTING.md):
setup, `pnpm check`, tests, commit style and good first areas. If you work with a coding agent,
point it at [AGENTS.md](AGENTS.md) ([CLAUDE.md](CLAUDE.md) for Claude Code): it holds the rules
every change follows.

This app was itself built mostly by coding agents, coordinated in parallel git worktrees with a
human deciding and merging. [docs/history/](docs/history/README.md) keeps the plans, for the
curious.

**Normal contributions target `dev`.** Use `feature/<area>/<description>`,
`change/<area>/<description>` or `fix/<area>/<description>`. Release branches start at a reviewed
commit from `dev` and target `main`; see [BRANCHING.md](BRANCHING.md).

Please follow the [code of conduct](CODE_OF_CONDUCT.md).

## Brand

The mark is the **Control Core**: a centre square (the control plane), four corner nodes (the
agents) and diagonal connectors. The files are in [docs/brand/](docs/brand/) (the app serves the
same files from `packages/web/public/brand/`):

| File                             | Use                                                            |
| -------------------------------- | -------------------------------------------------------------- |
| `control-plane-logo.svg`         | primary: the mark and the AGENT CONTROL PLANE wordmark, light  |
| `control-plane-logo-on-dark.svg` | the same on dark backgrounds                                   |
| `control-plane-mark.svg`         | the symbol alone (navigation, avatar), blue centre, light      |
| `control-plane-mark-on-dark.svg` | the symbol on dark backgrounds                                 |
| `control-plane-*-mono-dark.svg`  | one colour, graphite, for light backgrounds                    |
| `control-plane-*-mono-light.svg` | one colour, ivory, for dark backgrounds                        |
| `favicon.svg`                    | the browser tab: a 16-pixel grid, follows the light/dark theme |

Identity colours: graphite `#171717`, warm ivory `#F4F0E8` and the mark's blue `#1F6FEB`. The
interface accent is the same blue family (`#0969da` light, `#4493f8` dark). The app uses the
system font stack; no fonts are bundled. Keep the mark square and undistorted, and don't
recolour it beyond these variants.

## License

[MIT](LICENSE) ([ADR-0010](docs/decisions/0010-license.md)). Agent runs use Anthropic's
[Claude Agent SDK](https://www.npmjs.com/package/@anthropic-ai/claude-agent-sdk), installed from
npm as a dependency (not part of this repository) and covered by Anthropic's own terms.
