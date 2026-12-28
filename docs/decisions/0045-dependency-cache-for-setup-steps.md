# ADR-0045: Dependency cache for setup steps

- **Status:** accepted
- **Date:** 2026-12-27
- **Deciders:** project owner (asked the lead to decide); lead (decisions 1–7); implementing agent
  (draft, and decisions 8–9 where the lead's text left a gap)
- **Relates to:** ADR-0041 (Docker execution backend; this is its follow-up D7), ADR-0027
  (setup steps), ADR-0036 (removing a project), ADR-0017 (the processes the app may start)

## Context

ADR-0041 runs each setup step and check in a fresh `docker run --rm` container. A setup step that
installs dependencies downloads them again every time, because the container's own filesystem is
thrown away. The checkout's `node_modules` is kept (it is inside the mounted checkout), but the
package managers' download caches are not, so a fresh worktree pays the full download for every
agent and every ticket.

ADR-0041 names a dependency cache as a follow-up that needs its own decision. The risk is the one
that ADR exists to remove: state that one command leaves behind and a later command reads. A cache
is exactly that, so it must be narrow, owned by the app, and never reachable by a check.

## Decision

1. **Only setup steps on the docker backend.** A setup step of a project whose execution setting is
   `docker` may get the cache. A check never gets it, in any run, so a check cannot read state a
   setup step or an earlier run left behind. A project on the `host` backend is unchanged.
2. **A named Docker volume per project and per lockfile set:** `acp-deps-<projectId>-<key>`. The key
   is the first 16 hex characters of a sha256 over the project's lockfiles: `package-lock.json`,
   `pnpm-lock.yaml`, `yarn.lock`, `bun.lockb`, `requirements*.txt`, `poetry.lock`, `uv.lock`,
   `Pipfile.lock`, `Cargo.lock`, `go.sum` and `Gemfile.lock`, at the repository root only. Each file
   contributes its name, its length and its bytes, in sorted name order, so the key changes with any
   of them and not with the order the folder lists them. A lockfile that is a symbolic link, is not
   a plain file, or is over 32 MiB makes the whole key "none". No lockfile, or none readable: no
   cache.
3. **Mount and environment.** The volume is mounted at `/acp-cache`, and the step gets
   `XDG_CACHE_HOME=/acp-cache/xdg`, `npm_config_cache=/acp-cache/npm`,
   `npm_config_store_dir=/acp-cache/pnpm-store`, `PIP_CACHE_DIR=/acp-cache/pip`,
   `CARGO_HOME=/acp-cache/cargo` and `GOMODCACHE=/acp-cache/go`. `YARN_CACHE_FOLDER` is not set
   (see Consequences). The names and values are fixed in core; a project cannot choose
   them. Each is its own `--env NAME=value` argument and the volume is one `--mount` argument, all
   before the image, from core's pure `dockerRunArgv`; no shell is involved. The builder refuses a
   volume that is not exactly `acp-deps-<this project's id>-<16 hex>`.
4. **Ownership.** A new named volume is owned by root, and the step runs as the server's own user
   (never root, ADR-0041 §4). Before a setup call that uses a volume, one short container hands the
   volume's top folder to that user: `docker run --rm` with no network, `--cap-drop ALL`
   `--cap-add CHOWN`, `no-new-privileges`, a read-only root filesystem, small limits, no checkout,
   only the volume mounted, running `chown <uid>:<gid> /acp-cache` (not recursive) in the project's
   own image. The command is set with `--entrypoint chown` before the image, then the two
   arguments, so an image that has its own ENTRYPOINT never runs it as root and does not receive
   `chown` as its arguments (without it, such an image would fail the step silently, and the cache
   would never be used). This is the only container the app starts as root, and it is what makes the cache
   writable. It runs once per setup call that uses a cache, so a volume a crash left half-made
   still works. It carries the `acp.project` label and a `acp-check-<id>` name, so a stop and the
   startup sweep treat it like any other container.
5. **Sweep.** After a setup call that used a volume, the app keeps the project's two newest
   volumes by last use and removes the rest. Last use is recorded when a volume is made ready, in a
   small file beside the database (`<data dir>/dep-cache-use.json`); a volume with no record counts
   as the oldest. A volume a container still uses is not removed (Docker refuses) and is tried
   again next time. When a project is removed (ADR-0036), all its volumes are removed. The sweep
   and the removal list volumes by label and then check the name: only a name that is exactly
   `acp-deps-<that project's id>-<16 hex>` and carries both labels is ever removed. A project whose
   id extends another's (`a` and `a-0123456789abcdef`) does not match the other's volumes.
6. **Labels.** Each volume has `acp.project=<id>` and `acp.kind=deps`. The sweep lists by both
   labels (`docker volume ls --filter`), and the name check still applies to every line it reads.
7. **Setting and text.** The execution setting gets an optional boolean `cacheDeps` ("Cache
   dependencies between setup runs"), on when absent, so a setting stored before this ADR keeps
   working and gets the cache. It is additive JSON in the existing `project_execution.settings`
   column: no migration. The owner changes it from the Harness page's setup card (docker projects
   only), through `PUT /api/projects/:id/execution/dependency-cache` with `{ "enabled": true|false }`.
   The route changes nothing else of the setting and refuses a host project (`not_docker`, 409).
   The page says that checks never use the cache.
8. **A cache that cannot be made ready does not stop the step.** If the volume cannot be created or
   handed over, the step runs without the cache, in its container, as it would with the switch off.
   It never falls back to the host. (The cache is an optimisation; the fail-closed rule of ADR-0041
   §7 is about where code runs, and that is unchanged.) The reason is logged by kind, never the
   text of Docker's answer.
9. **Removal needs Docker.** If a project is removed while Docker is not answering, its volumes are
   left, and nothing in the app removes them later, because the project no longer exists. The owner
   can list them with `docker volume ls --filter label=acp.kind=deps` and remove them with Docker.

## Security

- **A poisoned cache can affect later setup runs of the same project and the same lockfiles.** A
  setup step runs the project's own code and may write anything into `/acp-cache`; the next setup
  run with the same key reads it. A malicious package, or an agent that edits a setup step, can
  therefore plant files that a later setup run of this project, with an identical lockfile set,
  uses (for example a doctored package in the npm cache, or a poisoned `CARGO_HOME`). The owner
  can switch the cache off, or remove the volumes, at any time.
- **It cannot affect other projects.** The volume name carries the project id, the builders refuse
  any other name, the sweep and the removal check the name exactly and both labels, and the
  mount is never given to another project's step.
- **It cannot affect other lockfile versions.** The key covers the lockfile contents, so a changed
  lockfile gets a new, empty volume.
- **It cannot affect checks.** A check's `docker run` has no volume mount and none of the cache
  variables, in any run, and the runner does not pass the cache to `run`. Checks decide merges
  (ADR-0021, ADR-0027 §5), so this separation is the one that matters. A setup step's output that
  reaches a check (`node_modules`, ADR-0041 Consequences) is unchanged, as before this ADR.
- **The root container is narrow.** It has no network, no checkout, one capability and no way to
  pick its command: the argument array is fixed by core and only the user ids, the volume and the
  image vary, all validated. It runs the image's own `chown` binary, started as the container's
  entrypoint (`--entrypoint chown`), not through the image's ENTRYPOINT.
- Nothing about the cache is read from `.acp/harness.json`: the switch and the image are the
  owner's.

## Alternatives considered

- **A bind-mounted host folder per project.** Easier to inspect, but it lives in the owner's data
  folder, is owned by whoever wrote it, and can be swapped or read by anything on the host. A named
  volume is Docker's to manage, and removal is one command.
- **One cache volume for all projects.** Faster, and one poisoned project would reach every other.
  Rejected.
- **The cache for checks too.** Checks that gate merges could then read what a setup step or an
  earlier run left. Rejected; it is the reason for decision 1.
- **A key from `package.json` or a dependency list.** Not stable and not what the install reads.
  Lockfiles are.
- **Making the volume writable without a root container** (a world-writable mode, or running the
  step as root). Either weakens ADR-0041 §4 more than a single narrow `chown`.
- **A last-use timestamp from Docker.** `docker volume` has only a creation time, which is not
  use. The app records use itself.

## Consequences

- A repeated setup of the same lockfiles downloads far less. The first run with a new lockfile set
  is as slow as before.
- Docker holds up to two cache volumes per project at a time (more briefly), as large as the
  project's downloads. The owner can remove them with Docker.
- Yarn: `YARN_CACHE_FOLDER` is not set. It would override Yarn Berry's `cacheFolder` from
  `.yarnrc.yml` (the environment wins over the rc file), so a project with `enableGlobalCache:
false` and a committed `.yarn/cache` (zero-installs) would fill the volume instead of its
  checkout, and a check, which has no cache, could not resolve its packages. Yarn 1 still benefits
  from `XDG_CACHE_HOME`, which it reads for its cache; Yarn Berry keeps the cache location the
  project chose, so it gets no download cache from this ADR.
- `CARGO_HOME` and `GOMODCACHE` as set here replace the image's own locations. An image that keeps
  its Rust toolchain in `CARGO_HOME` (such as the official `rust` image, where it is
  `/usr/local/cargo`) will not find its tools in the cache folder. Such a project switches the
  cache off, or uses an image that installs cargo elsewhere. This is a known limit of fixing the
  variables; it fails the step, visibly, and does not corrupt anything.
- The app writes one small file, `dep-cache-use.json`, in its data folder. Losing it only loses the
  order, so the sweep may remove a more recently used volume than it should.
- ADR-0041 is still `proposed`. This ADR changes nothing until the docker backend is on for a
  project, and it needs ADR-0041's process rule (AGENTS.md §3 rule 8) to cover the extra
  `docker volume` commands (`create`, `ls`, `rm`) when that ADR is accepted.
- Phases: core builders and key rule, the docker client, the runner and the sweep, removal,
  and the switch on the Harness page are in one change. Real Docker is used only by the opt-in
  test (`ACP_DOCKER_TESTS=1`).
