# ADR-0041: A Docker execution backend for harness setup steps and checks

- **Status:** proposed
- **Date:** 2026-12-19
- **Deciders:** project owner (decisions); coding agent (draft)
- **Amends:** ADR-0017 §3 (the processes the app may start), ADR-0027 §1–2 (where setup steps
  run, and the network)
- **Plan:** phases D0–D7 of the Docker sandbox plan; this ADR covers D0–D3 (checks and setup).
  Agents in containers (D4) and an egress proxy (D5) need ADRs of their own. The dependency cache
  (D7) is [ADR-0045](0045-dependency-cache-for-setup-steps.md).

## Context

Setup steps and checks run the project's own code on the owner's machine, with the owner's user
rights and network (`packages/server/src/harness/runner.ts`). The runner's policy (ADR-0017 §3):
an argument list with a bare command name, no shell, its own process group, a filtered
environment, a time limit and a redacted 16 KiB output tail. It does not bound what the
command can read, write or reach. ADR-0027 records network isolation as a follow-up because "the
app does not have [a process sandbox] outside the SDK's own sandbox".

The checks decide merges: the required checks gate the lead's merge of each change and the
owner's merge of the ticket branch (ADR-0021 §3–4, ADR-0027 §5). An editing agent controls the
code the checks run, and on the host it can also leave state behind (a cache, a file outside
the worktree, a process) that changes a later check's result.

Docker gives each command a fresh filesystem, no network, dropped capabilities and resource
limits, and the app can start it with an argument array like any other command.

## Decision

1. **A backend per project.** The setting is either `host` (the default: today's behaviour,
   unchanged) or `docker`. It belongs to the owner and is stored by the app (core's
   `ExecutionSettingsSchema`, table `project_execution`, migration 0017). It is never read from
   `.acp/harness.json` or anything else in the repository, because agents can edit the
   repository. The image name is part of this setting for the same reason.

2. **One fresh container per command.** In `docker` mode, every setup step and every check is
   one `docker run --rm`. A container is never reused for a second command, a second check run
   or another agent. So nothing an agent or an earlier step leaves outside the checkout can
   reach a check that decides a merge.

3. **The command line.** The app starts `docker` (a bare command name resolved through `PATH`)
   with an argument array from core's pure `dockerRunArgv()`. The step's or check's own argv
   follows the image element for element. Its first word keeps ADR-0017's bare-name rule, and
   nothing is ever joined into shell text. `dockerRunArgv()` validates everything again (image,
   name, labels, paths, user, limits, argv) and throws a typed `DockerArgvError` instead of
   building a doubtful command line. Every docker option comes before the image, so nothing in
   the project's argv can be read as a docker option.

4. **The container:**
   - `--pull never`: the image must already be present. Pulling or building happens only on the
     owner's click (a later phase), never as a side effect of a check.
   - `--network none`, with one exception: `bridge` for a setup step that declares
     `network: true`, while "Setup may use the network" (ADR-0027 §2) is on **and** the execution
     setting's `network` is `bridge`. With `network: none` such a step runs offline. Checks always
     get `none`.
   - `--user <uid>:<gid>` of the server process. uid 0 is refused, so the server never starts a
     root container.
   - `--cap-drop ALL` and `--security-opt no-new-privileges`.
   - `--pids-limit`, `--memory` (with `--memory-swap` set to the same value, so there is no swap)
     and `--cpus`, from the setting's limits.
   - `--mount type=bind,source=<root>,target=<root>`: only the checkout (the agent's worktree
     or the temporary check checkout, as today) is mounted, at the same absolute path. Paths in
     output and in the manifest therefore mean the same inside and outside. A path that would
     need quoting in `--mount` (a comma, a double quote, a newline) is refused, not quoted.
   - `-w <the step's or check's folder>`, which must be the root or inside it.
   - `--name acp-check-<id>` and the labels `acp.run=<runId, or main>` and
     `acp.project=<projectId>`.
   - No host environment variable is passed in. The container has the image's environment plus
     `HOME=/tmp`. In host mode the filtered environment is still the server's, which can hold
     tokens; a container does not need it.

5. **Stopping.** On a timeout or a stop, the app runs `docker kill <name>`. Killing the `docker`
   client's process group does not stop the container. The client then exits, and the runner's
   SIGTERM/SIGKILL path still applies to the client. After a command the app stopped, it also
   runs `docker rm -f <name>` (`--rm` covers a command that exited). The other `docker` commands
   the app runs are `docker version` and `docker image inspect` (decision 7) and the sweep
   (decision 6), all as argument arrays. It only ever stops or removes containers named
   `acp-check-<id>` or found by the sweep.

6. **Startup sweep.** At startup the server removes containers labelled `acp.project` (left by a
   crash), like the `sandbox-tmp` sweep (ADR-0022 §3). It removes only containers whose
   `acp.project` is one of this server's projects, so another ACP data folder's containers are
   left alone. It runs only when some project uses the docker backend, so a server whose
   projects all run on the host never starts `docker`. It is queued with the checks, so it
   finishes before the first check starts.

7. **Fail closed.** Before the first command of a call, the app checks `docker version` and
   `docker image inspect` (never a pull). If Docker is missing, the daemon is not running, or the
   image is not present, the step or check does not run. A check is recorded `error` and a setup
   step `refused`, each with a plain reason. It never falls back to `host`. The same holds when
   the setting cannot be read, when the server has no user id to run the container as, or when
   the checkout's path cannot be mounted. Exit code 125 from `docker run` (Docker's own failure)
   is recorded `error`, never `failed`. The harness status shows the backend and, for docker,
   whether the checks can run now and why not.

8. **Unchanged:** the 16 KiB redacted output tail, per-command time limits, one command at a
   time, F-2 (branch-managing git is never started), the merge rules and "Merge anyway", setup
   outputs never staged (ADR-0027 §3), and Full auto's agent sandbox (ADR-0022). Agents still
   run on the host.

## Alternatives considered

- **One container per run or per agent, reused for each check.** Faster, but state from one
  command reaches the next, which is what this ADR removes for checks. It returns as a separate
  decision for agents (D4).
- **`-v <path>:<path>` mounts.** A colon in the path changes their meaning. `--mount` with
  refused special characters has one reading.
- **The image in `.acp/harness.json`.** Agents can edit the manifest, so an agent could pick the
  image its own checks run in. Rejected.
- **The OS sandbox for check commands (as ADR-0022 uses for agents).** It is per command and only
  for the SDK's Bash tool. The app's runner has no such sandbox, and it would not give a fresh
  filesystem.
- **Podman or rootless Docker.** They may work through the same argv, but are untested. Later.

## Consequences

- Checks need an image with the project's toolchain. The owner builds or chooses it (the plan
  ships `docker/sandbox/Dockerfile` in a later phase).
- Docker Desktop on macOS makes bind mounts slower, and each command pays a container start.
  Setup still runs once per checkout, as before.
- A setup step that installs dependencies writes them into the mounted checkout (as on the host),
  so the checks that follow in other containers see them. Anything written elsewhere is lost with
  the container.
- Docker becomes a fourth process kind (amendment to ADR-0017). When this ADR is accepted, the
  process list in AGENTS.md §3 rule 8 and `docs/security.md` need the same addition.
- Follow-ups: a read-only root filesystem, the egress proxy (D5) and the dependency cache (D7,
  decided in [ADR-0045](0045-dependency-cache-for-setup-steps.md)).
- Phases: D1 adds the setting, the storage and `dockerRunArgv()` (no Docker is started); D2 adds
  the server's docker module (detection, kill, sweep); D3 wires it into the runner. Each waits for
  this ADR to be accepted before it merges.
