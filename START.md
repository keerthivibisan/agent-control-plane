# Running Agent Control Plane

How to start the app, try it with sample data, and run your first ticket. To build and test from
source, see [BUILD.md](BUILD.md); you need its prerequisites (Node 22, pnpm 10.26) here too.

## Quick start

On macOS or Linux, one script does it all:

```bash
./start.sh
```

Usage: `./start.sh [--demo] [--restart] [-h|--help]`

- `--demo` starts the same app with sample data.
- `--restart` stops a copy of this app that is already running, then starts a new one. It only
  stops processes on ports 7420 and 5173 whose working folder is this repository or a folder inside
  it: it sends SIGTERM and waits up to about 10 seconds. Without it, the script stops with a message
  naming the port and the process id (PID).
- `-h` or `--help` prints the usage and exits.

The script:

1. switches to Node 22.21.1 with nvm (installing it if needed), or checks your Node is 22.12 or a
   later 22.x;
2. installs pnpm 10.26.1 for that Node if an older pnpm is found;
3. warns when the build tools for the SQLite driver or Claude Code are missing;
4. installs the locked dependencies;
5. checks ports 7420 and 5173: if one is in use, it stops with a message naming the port and PID,
   or, with `--restart`, first stops this repository's own copy of the app (anything else on those
   ports is left alone and the script still stops);
6. runs `pnpm dev`.

By hand, the same is:

```bash
pnpm install
```

```bash
pnpm dev
```

`pnpm dev` starts two processes in watch mode:

- **the server** on `127.0.0.1:7420`: the REST API, live updates, the hook receiver and the session
  reader;
- **the web UI** (Vite) on `127.0.0.1:5173`, which forwards every `/api` request to the server on
  port 7420.

Open **http://127.0.0.1:5173**. The first time, you land on **All projects**, where you add your
first project. After that, the app opens the board of the project you used last.

Both processes listen on `127.0.0.1` only, so nothing outside your computer can reach them. Stop
them with Ctrl+C.

> In development the UI always forwards to port 7420 and always uses port 5173. If you change
> `ACP_PORT`, use the built app below instead.

## Running the built app

```bash
pnpm build
```

```bash
pnpm --filter @acp/server start
```

The built server (`node dist/main.js`) serves the API and the built UI from `packages/web/dist` on
the same port, so open **http://127.0.0.1:7420** (or the port in `ACP_PORT`). There is no separate
UI process. If `packages/web/dist` is missing, the server runs the API only.

## Try it with sample data (demo mode)

```bash
ACP_MODE=demo pnpm dev
```

Demo mode shows two sample projects (`demo-api` and `demo-web`) with sample Claude Code sessions,
helper agents and token usage. A banner on every page says you are looking at sample data.

- It uses its own database file, `demo.sqlite`, rebuilt from scratch on every start. Your real
  database (`acp.sqlite`) is never opened.
- It does not read your Claude Code data, accepts no hooks, and starts no agents. Creating and
  running tickets is turned off.

To keep demo data away from your data folder entirely, point it at a temporary one:

```bash
ACP_MODE=demo ACP_DATA_DIR="$(mktemp -d)" ACP_PORT=7451 pnpm --filter @acp/server start
```

(after `pnpm build`), then open http://127.0.0.1:7451.

## Configuration

Set these as environment variables when you start the server. Invalid values stop the server at
start with a message naming the variable.

| Variable               | Default                                | Meaning                                                                                                                                                                           |
| ---------------------- | -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ACP_PORT`             | `7420`                                 | the server's port; it always binds `127.0.0.1`                                                                                                                                    |
| `ACP_DATA_DIR`         | `~/.agent-control-plane`               | where the app keeps its database, hook token and agent workspaces                                                                                                                 |
| `ACP_CLAUDE_DIR`       | `$CLAUDE_CONFIG_DIR`, else `~/.claude` | the Claude Code data folder to read (read-only)                                                                                                                                   |
| `ACP_MODE`             | `live`                                 | `live`, or `demo` for sample data                                                                                                                                                 |
| `ACP_MANAGED`          | on in live mode, off in demo mode      | `off` turns managed agent runs off; the app then only observes sessions                                                                                                           |
| `ACP_CODEX_BIN`        | `codex`                                | the program that runs a Codex agent block: a name on your `PATH` or a path to it; only needed when a workflow uses Codex                                                          |
| `ACP_CODE_MAP`         | `on`                                   | `off` gives ticket runs no code map (for measured comparisons); the Code map page still works                                                                                     |
| `ACP_MAX_SESSIONS`     | `3`                                    | the most runs, assistant chats and lead turns that run at once, from 2 to 16; a run's own helpers and reviewers are not counted against it; a bad value stops the app at start-up |
| `ACP_POLL_INTERVAL_MS` | `5000`                                 | how often session files are checked for new records                                                                                                                               |
| `ACP_ACTIVE_WINDOW_MS` | `120000` (2 minutes)                   | a session with activity this recent counts as running                                                                                                                             |
| `ACP_STALE_AFTER_MS`   | `1800000` (30 minutes)                 | a session idle this long counts as inactive; must be at least `ACP_ACTIVE_WINDOW_MS`                                                                                              |
| `ACP_RUN_TIMEOUT_MS`   | `7200000` (2 hours)                    | a managed run still working after this long is stopped; time spent waiting only for your decision on a change is not counted                                                      |

## Where your data lives

Everything the app stores is in `ACP_DATA_DIR` (default `~/.agent-control-plane`, created with
access for your user only):

| Path                                                                      | What                                                                     |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `acp.sqlite` (with `-wal` and `-shm`)                                     | the database: projects, sessions, token usage, tickets, runs             |
| `demo.sqlite`                                                             | demo mode's database, rebuilt on every demo start                        |
| `backups/`                                                                | copies of the database made before a migration (see below)               |
| `hook-token`                                                              | the secret that Claude Code hooks must send (readable by your user only) |
| `worktrees/`, `ticket-checkouts/`, `review-checkouts/`, `harness-checks/` | temporary git checkouts for agents and checks                            |

**Automatic backup before an upgrade.** When the app starts with a database that was made by an
older version and needs a newer schema (a migration), it first writes a consistent copy to
`backups/acp-before-<NNNN>-<YYYYMMDD-HHMMSS>.sqlite` in `ACP_DATA_DIR`, where `NNNN` is the first
migration it is about to apply and the time is UTC. The folder is readable by your user only
(mode 0700, files 0600). It is made with SQLite's own online backup, so it is complete even while
the database has unwritten changes in its `-wal` file.

- No backup is made for a new database, for demo mode, or when nothing needs migrating (every
  ordinary start).
- The app keeps the newest 5 automatic backups and removes older ones. It never touches other
  files in `backups/`, so copy anything you want to keep somewhere else.
- If the backup cannot be made (the disk is too full, or the folder is not writable), the app does
  not migrate and does not start. The message names the `backups` folder and the free space it
  needs (the database size plus a margin); free some space and start again. Your database is
  unchanged.
- The log line `database backed up before migration` gives the file's path and size.

**To go back** (for example to an older version of the app): stop the app, move `acp.sqlite`,
`acp.sqlite-wal` and `acp.sqlite-shm` out of `ACP_DATA_DIR`, copy the backup you want to
`ACP_DATA_DIR/acp.sqlite`, and start the **previous** version of the app, the one you ran before
the upgrade. The backup's name says which migration came next (`acp-before-0019-…` holds the
schema up to 0018), so do not start the new version on it: it would apply the same migrations
again. Work done after the
backup is not in it. These are the only automatic backups: the app makes no other copy of your
data, so back up the data folder yourself if you want more.

**What it stores.** Ids, names, models, timestamps, statuses and token counts. It does not store
your conversations with Claude Code. The exceptions are text you write in the app or that agents
write for you there: your chat with a run's lead agent, and plans, review findings and lead notes
kept as ticket comments. Diffs and tool output are never stored.

**What it reads.** Claude Code's session files under `~/.claude/projects` (or `ACP_CLAUDE_DIR`),
read-only. It reads the first 64 KB of each session file to find the folder the session ran in,
and reads the rest only for folders you added as projects. It never reads Claude Code's credentials
(`~/.claude/sessions/`), settings files or history, and never changes them. See
[docs/security.md](docs/security.md) and
[docs/provider-adapters.md §3](docs/provider-adapters.md#3-file-access-allowlist-security-critical).

**What it writes in your projects.** Only on your actions: a new repository when you create one,
skill and agent files under `.claude/skills/` and `.claude/agents/` from the Skills & Agents page,
the ticket branch (named by the project's branching strategy, `acp/<KEY>` without one) when you
approve a plan, and the final merge into the ticket's target branch when you merge a ticket (or a
push to `origin` when you open a pull request). Agents never write in your own working folder; each helper works in its own git
worktree under `ACP_DATA_DIR`.

The app makes no network calls of its own: no telemetry and no update checks. Managed runs start
Claude Code, which talks to Anthropic as it always does.

## Optional: live updates through Claude Code hooks

Everything works without hooks. With them, "Waiting for you" and ended sessions show up at once
instead of after the next check. The app never edits your Claude Code settings; you add the hooks
yourself:

1. Print the hook settings (with the same `ACP_PORT` and `ACP_DATA_DIR` as the server):

   ```bash
   pnpm --filter @acp/server hooks:snippet
   ```

2. Paste the printed `hooks` block into your own Claude Code settings file.
3. Set the `ACP_HOOK_TOKEN` environment variable, where Claude Code runs, to the contents of
   `hook-token` in the app's data folder. The command above prints that file's path.
4. Start a new Claude Code session. The app shows "Connected" under **Data health → Connection**
   after the first hook arrives.

The same steps, with copy buttons, are on the **Data health → Connection** page.

## First steps

1. **Add a project.** On **All projects**, choose **New project**. Add a git repository that is
   already on your computer, or let the app create a new, empty one. The setup then asks how agents
   work (ticket prefix, helpers at once, budget per agent, model), which actions are pre-approved,
   which context files agents read, and the harness checks.
2. **Set the workflow.** On **Workflow**, start from a template or draw your own graph: a planner,
   the lead, helpers, reviewers, a tester and Checks blocks. Each agent block has its own model,
   effort, skills, agent file and approval mode (Manual, Auto edits, Auto or Full auto).
3. **Create a ticket.** On **Board**, choose **New ticket** and describe the work.
4. **Start a run.** Use the card's **Move** menu (**Start**), or **Start** on the ticket page.
   **Start with options…** changes the approval mode, reviewer or rework rounds for this run only.
5. **Approve the plan.** The lead agent (or a separate planner, if your workflow has one) proposes a
   plan on the ticket page. Approve it, or ask for changes. Approving creates the ticket's branch,
   and the lead starts helper agents. In Full auto, the plan is approved for you.
6. **Follow the run.** The ticket page shows every agent, each change and its review, and anything
   that needs your decision.
7. **Merge once.** When the run is done, review the combined change on **Files changed** and its
   checks, then merge the ticket branch into its target, or push it and open a pull request.

**GitHub is optional.** Pull requests need the GitHub CLI, `gh`, installed and signed in on this
computer (`gh auth login`). The app uses that login and never reads or stores a token. Connect or
create the project's repository in its **Settings** (the GitHub card), and choose a branching
strategy under **Branches**. Everything else works without `gh`.

**Managed runs need Claude Code's sign-in.** The app starts Claude Code through the Claude Agent
SDK, which uses your own Claude Code login (or API key) on this computer. Runs use your account and
count toward your Claude usage or Anthropic API billing. Sign in to Claude Code before your first
run. To use the app for observing sessions only, set `ACP_MANAGED=off`.

## Optional: a project lead

A project that runs in a VM can have **one lead for all its tickets**, instead of a new lead for
each run. It is off by default, and nothing changes for a project until you switch it on.

1. Give the project a VM in its **Settings** (the "Where this project runs" card).
2. Open the project's **Lead** page and choose **Switch on**. The page does not offer the switch
   without a VM, or when the project's workflow is one the lead cannot serve (no lead block, two
   lead blocks, or an Agent block with no single role), and says why. **Use a lead-ready template**
   replaces the whole workflow after asking.
3. Start tickets as usual. A ticket you start now follows the lead; tickets that were already
   running keep their own lead. The lead works **one ticket at a time**: starting another ticket
   is refused, with the ticket's key, until the first run is over. Switching the lead off lifts
   the limit.
4. The **Lead** page shows what the lead needs and has done:
   - **Questions for you.** Type an answer and choose **Send answer**; the lead wakes at once.
   - **What the lead remembers.** At most 8 KiB of short notes. You can edit or delete any note.
     The lead's notes are the one place the app keeps text the lead wrote; they are never a
     transcript.
   - **Turns.** Each time the lead wakes it works one short turn. The list shows its state, why it
     stopped and the tokens its session used. **Not available** means none were recorded; it never
     means zero.
5. **Lead autonomy** (Settings, shown on the Lead page) sets how much the lead may decide: _Follow
   the playbook_ (default), _Choose, skip and repeat_, or _Also build the team_. Above the first
   level, a standing run waits up to 10 minutes for the lead's choice; **Start with** on the run
   page ends the wait.
6. **After a restart** no lead session survives. The lead waits until you choose **Continue** on
   the Lead page. The same button puts back updates that failed three times.

The lead works inside the VM, in a read-only checkout; it never creates or switches branches,
commits, pushes or publishes. Only you merge or publish (see [docs/security.md](docs/security.md)).
The lead itself had one real run (see
[docs/research/real-lead-run-2026-12.md](docs/research/real-lead-run-2026-12.md)); autonomy,
playbooks, ticket-type proposals and the setup wizard are tested with fake agents only.

## Stopping and upgrading

- **Stop:** Ctrl+C in the terminal running `pnpm dev` or the server. Running agents are stopped with
  the server. After the next start, nothing relaunches by itself: an interrupted run waits for you
  on its ticket page.
- **Upgrade:**
  1. Stop the app.
  2. Back up the database yourself: copy `acp.sqlite` and, if present, `acp.sqlite-wal` and
     `acp.sqlite-shm` from `ACP_DATA_DIR` to a safe place. The app also writes its own backup
     before a migration (see "Automatic backup before an upgrade" above), but it keeps only the
     newest 5.
  3. Update the code (`git pull`), then run `pnpm install` and, for the built app, `pnpm build`.
  4. Start the app. Database migrations run automatically on start.

### Upgrading to 0.5.0 from 0.4.0

- **Migrations.** A database made by 0.4.0 gets migrations 0013 to 0023 on the first start (agent
  provider, code map, tool counts, plan options, project execution, project VM, project policy
  with its apply and enforcement journals, `runs_in`, standing lead). The app makes one backup,
  before the first of them, as `backups/acp-before-0013-<YYYYMMDD-HHMMSS>.sqlite`. If it cannot make
  the backup (disk too full or the folder is not writable), the app does not migrate and does not
  start. Your database is unchanged. A database that already had some of these migrations gets a
  backup named for its first pending one (for example `acp-before-0017-…`).
- **Going back to 0.4.0.**
  1. Stop the app.
  2. Move `acp.sqlite`, `acp.sqlite-wal` and `acp.sqlite-shm` out of `ACP_DATA_DIR`, and copy the
     backup to `ACP_DATA_DIR/acp.sqlite`.
  3. Check out 0.4.0 with `git switch --detach 18bde42`. This is the last 0.4.0 commit on `main`;
     there is no `v0.4.0` tag.
  4. Run `pnpm install` and `pnpm build`, and start the app.

  Do not start 0.5.0 on the restored file: it would run the migrations again. Everything done
  after the backup (tickets, runs, settings) is not in it. Project VMs and their allow rules live
  in `sbx`, not in the database. Remove a VM you no longer want with `sbx rm acp-p-<project id>`,
  and only those.

- **Network allowlist for project VMs needs your global `sbx` deny-all.** It is only for project
  VMs (Settings → Where this project runs); a project that runs on this computer is not affected.
  ACP never changes your global `sbx` policy. To make the allowlist enforced, run this yourself:
  `sbx policy reset`, then `sbx policy init deny-all`. This affects **every** sandbox on this
  machine, not only ACP's, and `reset` clears your other global `sbx` policy rules first. To roll
  it back: `sbx policy reset`, then `sbx policy init balanced` (or `allow-all`), and re-add any
  global rule you had. Without deny-all the page shows that the allowlist is not enforced, and
  agents still start. See [docs/security.md](docs/security.md), "VM network".
- **Docker backend: dependency cache for setup steps.** When a project runs its setup steps in
  Docker, each step now keeps downloaded packages in a Docker volume named
  `acp-deps-<project id>-<key>`; the next setup run with the same lockfiles reuses it. Checks never
  use it, and the app keeps the project's two newest volumes. To turn it off, clear "Cache
  dependencies between setup runs" on the Harness page. To remove the volumes by hand:
  `docker volume ls --filter label=acp.kind=deps`, then `docker volume rm <name>` for the
  `acp-deps-*` ones. Projects on the host are unchanged.
- **New setting.** `ACP_MAX_SESSIONS` (default 3, 2 to 16) limits how many runs, chats and lead
  turns run at once. Before 0.5.0 nothing limited it, so a fourth ticket started at the same time
  now waits for a free slot.
- **Not in 0.5.0.** The standing project lead is stored state and a scheduler only. It starts no
  session. The lead itself comes in 0.6.0.

### Upgrading to 0.6.0 from 0.5.0

- **Migrations.** A database made by 0.5.0 gets migrations 0024 to 0028 on the first start:
  - 0024: the run's lead mode (the project lead);
  - 0025: a lead turn's provider session id, and **every project lead is switched off once**;
  - 0026: playbooks (named workflows per project, ticket-type mappings, the playbook a run used);
  - 0027: lead autonomy (a per-project setting and the decisions a run records);
  - 0028: who set a ticket's type (you, the app's default, or the lead) and the lead's reason.

  All five only add tables and columns. The app makes **one backup**, before the first of them, as
  `backups/acp-before-0024-<YYYYMMDD-HHMMSS>.sqlite`. If it cannot make the backup (the disk is too
  full or the folder is not writable), the app does not migrate and does not start, and your
  database is unchanged. A database that already had some of these migrations gets a backup named
  for its first pending one (for example `acp-before-0026-…`). The app keeps the newest 5 backups,
  so copy this one somewhere safe if you want to keep it.

- **Going back to 0.5.0.** There is no downgrade in place: 0.5.0 refuses a database that has
  migrations it does not know, so it will not open a 0.6.0 database.
  1. Stop the app.
  2. Move `acp.sqlite`, `acp.sqlite-wal` and `acp.sqlite-shm` out of `ACP_DATA_DIR`, and copy the
     backup to `ACP_DATA_DIR/acp.sqlite`.
  3. Check out 0.5.0 with `git switch --detach v0.5.0`, run `pnpm install` and `pnpm build`, and
     start the app.

  Do not start 0.6.0 on the restored file: it would run the migrations again. **Everything done
  after the backup is lost:** playbooks and their mappings, runs and their decisions, tickets,
  comments and settings.

- **Existing projects stay strict.** Every project that exists keeps the autonomy level _Follow the
  playbook_, so its runs behave as in 0.5.0: no hold, no new lead tools, no decision rows. Only you
  can change it, in the project's Settings. A project made with the setup wizard is strict too,
  until you set **Lead autonomy** there. Every ticket that exists keeps the type you gave it, and
  the lead can never change it.
- **Playbooks come from your existing workflow.** A project that has never saved a workflow runs as
  before, with a workflow computed from its approval mode, until its first save on the Workflow
  page. A workflow the project already stored (a version 2 or 3 graph) becomes its default
  playbook the first time it is read. The old `project_workflow` row is left as it is and is not
  written again. The first playbook you create becomes the project's default.
- **The version 1 workflow routes.** `GET` and `PUT /api/projects/:id/workflow-graph` now read and
  write the default playbook. Before any playbook exists, a `PUT` on `/workflow-graph` or on the
  version 1 route `/api/projects/:id/workflow` is the first save. **Once a playbook exists, `GET`
  and `PUT /api/projects/:id/workflow` answer 409 `workflow_is_graph`.** Use `/workflow-graph`, or
  the Workflow page.
- **The project lead is off after the upgrade.** Migration 0025 switches every lead off. To use one,
  open the project's **Lead** page and choose **Switch on** again. Its notes, questions, events and
  turns are kept. The lead needs a project VM (Settings → Where this project runs).
- **No new settings or environment variables.**

Before 1.0.0, features and data formats may still change between releases; see
[CHANGELOG.md](CHANGELOG.md).
