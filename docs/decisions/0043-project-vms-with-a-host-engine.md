# ADR-0043: Project VMs with a host engine

- **Status:** proposed
- **Date:** 2026-12-22
- **Deciders:** project owner (decisions in chat, 2026-12-21); implementing agent (draft)
- **Supersedes (when accepted):** ADR-0042 (editing agents in per-agent containers, proposed and
  never merged)
- **Relates to:** ADR-0013 (guardrails), ADR-0022 (Full auto), ADR-0025 (branch guard), ADR-0036
  (removing a project), ADR-0041 (checks in Docker)

## Context

ADR-0042 ran each helper and the tester in its own Docker container. The owner rejected that
(2026-12-21): it starts a container per agent turn, and it isolates agents one by one instead of a
project as a whole. The owner wants a software factory like the Agent Zero reference: each project
has its own isolated environment, kept until the project is removed and controlled from the UI,
with a standing project lead that takes the tickets and hands work to subagents.

Codex drafted the architecture and Antigravity reviewed it (both on 2026-12-21). The owner then
decided:

1. The ACP server and the engine (`@acp/orchestrator`) stay on the host.
2. One Docker Sandboxes microVM per project holds only agent processes and the project folder.
3. One standing lead per project, in short sessions started by events.
4. One project VM runs at a time on the owner's 8 GiB Mac, with at most 3 Claude sessions.

The spike ([docker-sandboxes-spike-2026-12-22.md](../research/docker-sandboxes-spike-2026-12-22.md))
measured `sbx` v0.56.0. It found the following:

- Creating a VM takes 58.6 s, or 8 s once the image is cached.
- A stopped VM resumes in about 5 s.
- Each VM uses about 81 MB of its own disk.
- The VM's memory can be set (`--memory 3g`).
- The owner's Claude sign-in stays on the host: the proxy adds it to requests, and the VM holds
  only placeholders.
- Only the workspace is mounted.
- The network is deny by default (the owner's global `sbx` policy, deny-all). A project's allowlist
  opens hosts one by one for its VM only; decisions 6 and 7 say when that holds.
- Agents inside the VM are root.

## Decision

1. **Where things run.**
   - **On the host:** the server, the engine, SQLite, the policy, the git broker, and the checks
     (ADR-0041, fresh offline containers).
   - **In the project's VM** (`sbx`, named after the project, created with `--skills off` and an
     owner-set `--memory`, default 3 GiB): the Claude Code CLI processes of every role, and the
     project folder `<ACP_DATA_DIR>/projects/<projectId>/`.
   - The VM holds no state the factory depends on.
2. **One VM per project, kept until the project is removed.** It is created on the owner's click,
   and stopped (not removed) when idle or when another project needs to run. It is removed with
   the project (amends ADR-0036). At most one project VM runs at a time on a machine with 8 GiB or
   less.
   - Switching is serialised. One machine-wide lock covers stopping the other VMs, starting one,
     and an agent's check that its VM runs. An agent start holds a lease on its VM from that check
     until it is registered as running; a VM with a lease, a live agent or an open assistant chat
     is never stopped (`409 vm_in_use`). A VM is neither created nor removed while its project has
     agents running or starting (`409 project_busy`; a run waiting for the owner's review keeps its lead open, so the owner stops the run first, and the message says so), and its agents are refused, not run on the
     host, while it is being created. The control service reads the placement again right before
     it launches an agent and refuses the start if the VM appeared or went meanwhile.
3. **Agents start from the host.**
   - The host starts each agent with `sbx exec -w <cwd> -e NAME … <vm> <wrapper> claude …`. It uses
     the Agent SDK's `spawnClaudeCodeProcess`, one stdio pipe per agent.
   - Every tool permission request comes back over that pipe to the host gate (`createCanUseTool`,
     `requestPermission`). A lost pipe, a time-out or a malformed message means deny.
   - The host stops an agent by killing the agent's process group inside the VM (with `bash`).
     Killing the `sbx` client is not enough. This happens on every release, also after a clean
     exit of the client: TERM to the group, KILL after the grace period only if something is left
     (the stop script checks with `kill -0 -- -PGID` and says when nothing is, so no grace is
     waited). Where the VM has cgroup v2 and `sudo`, the start script puts the agent into
     `/sys/fs/cgroup/acp/<id>` and the release writes 1 to its `cgroup.kill`; otherwise only the
     group is used. The agent has `sudo` in its VM, so this containment is advisory; the host's
     guarantees (the snapshot seal, host-only checks) do not depend on it.
   - Nothing in the VM proves that an agent stopped: the agent is root and can delete or forge
     its group file. The trusted sign is the host's own `sbx exec` client, which lives as long as
     the agent's session. After TERM, a grace period and KILL, an agent whose client is still
     alive after a further grace period is stopped by stopping the whole VM (`sbx stop`). An agent
     counts as stopped only when its client has exited or the VM is stopped. An agent that is not
     confirmed stopped keeps its hold on the VM and its checkout, no new agent of the project is
     prepared ("An earlier agent of this project did not stop; ACP is stopping the VM."), and the
     sweep asks again until it is confirmed.
   - Every turn of an agent has its own identity in the VM (`<agent run id>-<16 hex>`, which names
     its group file); the config folder stays the agent's own. A turn starts only after the
     previous turn of the same agent was stopped and cleaned up.
4. **Credentials.**
   - The owner signs in to `sbx` once with the Claude subscription. The proxy adds the credential
     to Anthropic requests.
   - The VM, and each agent's `CLAUDE_CONFIG_DIR`, holds only the placeholder.
   - ACP never reads, stores or passes a Claude token.
5. **Transcripts.** Each agent's `CLAUDE_CONFIG_DIR` is `<project folder>/claude/<agentRunId>`,
   holding a copy of the placeholder credential. The host reads no file there (§6): observation
   never lists or opens the VM agents' transcripts. A VM agent's usage and activity come from the
   managed stream over the `sbx exec` client's stdio, recorded like Codex usage (one event per
   observation, deduped by message id, the largest output kept). Resume runs inside the VM, from the
   agent's own folder. The prepare script refuses a planted link at `claude/` or the agent's folder,
   but that check is in the VM and only advisory: an agent can put its own config anywhere in its
   own VM, which reaches nothing on the host.
6. **Enforcement stays outside the VM.**
   - The agent is root in the VM, so hooks, tool lists and the git guard there are advice only.
   - The trusted points, all outside the VM:
     - the host engine: tool gate, budgets and limits, gates;
     - the VM boundary: only the project folder;
     - the machine's global `sbx` network policy, which the **owner** sets to deny-all
       (`sbx policy reset`, `sbx policy init deny-all`). ACP never changes it. A project's
       allowlist is added to its VM as per-sandbox allow rules, which widen exactly where nothing
       denies; measured on `sbx` 0.56.0, a sandbox deny beats every allow and a sandbox rule can
       only narrow a global allow, so under any other global policy (the "balanced" preset) the
       allowlist cannot be enforced, and ACP says so (`unenforced`) instead of pretending
       (docs/security.md, "VM network"). The caveats of `sbx policy --help` apply: connections the
       proxy does not decrypt are not checked for the HTTP Host inside them, cleartext HTTP is
       checked on the first request of a connection only, and a connection that names no host is
       allowed when any host resolved to its address is allowed;
     - the host git broker: refs are outside the mount, compare-and-swap, merges and pushes only on
       the owner's click;
     - setup steps and checks run on the host, never in the project folder: in a host-only
       checkout of the commit, made from the owner's repository. (Phase 2b: they do not wait for
       the VM to stop; a setup's declared outputs are moved into the agent's worktree afterwards.)
   - `bypassPermissions` is not used in a shared project VM.
   - Nothing in the project folder is trusted (phase 2b). Path checks on the host cannot win a
     race against a root agent (it swaps a level for a link, the host acts, it swaps back before
     any post-check; Node has no `openat`). So the rule is: **while a project's VM may run, the
     host never follows a path into that project's folder** for a write, rename, removal, git work
     tree or file read. It uses one of:
     - (a) an operation inside the VM over `sbx exec` (only the workspace is mounted there, so a
       link cannot reach a host path): new folders are filled from a tar the host streams in and
       the VM's `tar` extracts into a folder its `mkdir` makes (refusing a taken path); removals
       are `rm -rf` in the VM; a merge's result is written back into a tree the same way. The paths
       are checked on the host as text only (absolute, normalized, strictly inside the workspace);
     - (b) a host-only snapshot the VM streams out (`tar -c` on its stdout), read by a strict
       extractor into `<dataDir>/vm-snapshots/<uuid>` (folders, files and links only, links never
       followed, no absolute path, `..` or hard link, a cap on size and entries). Host git works
       only on such a copy, with the git folder the owner's repository registered (`--git-dir`,
       `--work-tree=<copy>`; never the tree's `.git`): seal, status, changes, integrate. A merge
       made in the copy is written back with (a);
     - (c) the VM confirmed stopped by `sbx ls` and held stopped (the machine-wide lock of VM
       switching is held, so no start runs) while the host acts: start-up sweeps after the VMs
       were stopped, removals and snapshots of a stopped VM's folder, project removal after the
       sandbox is gone (the folder is kept when its removal failed).

     Every `sbx exec` (which starts a stopped VM) goes through one gateway: it holds the machine-
     wide lock of VM switching, starts nothing unless `sbx ls` says the VM runs under that lock,
     and holds the lock until a short command ends or a launched agent says it runs in the VM.
     Host operations of (c) hold the same lock throughout, and so does every start, stop, create
     and removal (a forced stop included); code already inside the lock passes its token
     explicitly. Each VM has a generation (bumped by every start, stop, create and removal); an
     agent prepared in an earlier generation is not launched. A stop of an agent turn cancels its
     launches still queued in the gateway before it answers. A merge into a tree's branch first
     marks the tree on the host (before HEAD moves); the mark is cleared once the VM has the
     files, and a marked tree is refused until they are written again from a fresh checkout of
     the branch, never from the agent's tree. The host reads or moves a named path in a copy
     (the files written back, a setup output) only when no level above it is a link or a file
     (`lstat` from the copy's root), and deletes nothing in a copy but the whole copy. Stops not
     confirmed are kept in one registry per project, shared by runs and the assistant, which
     blocks new agents of the project until the runtime's retry confirms them.

     A write (placing a folder) starts a stopped VM, as an agent launch would. The `lstat` and
     `dev:ino` checks of the earlier design are kept only as defence in depth where they are
     cheap (with the VM held stopped); nothing relies on them. On start each project VM is stopped
     before its folder is cleaned; a folder with no VM record is cleaned only when `sbx ls` shows no
     sandbox for it.
7. **One versioned policy per project.**
   - `policy.json` is owner-edited and checked in Zod. It lives in host SQLite, never in the
     project folder.
   - It holds the approval-mode ceiling, allowed commands, the egress allowlist, caps and the
     required checks.
   - Each run records its SHA-256, and so does every approval, check and merge. One pure function,
     `evaluatePolicy`, decides allow, deny or ask. A change during a run can only tighten.
   - **Implemented so far (proposed ADR, experimental):** the version 1 policy holds only the
     egress allowlist. It is stored per project (`project_policy`, migration 0019) with its
     SHA-256 and served by `GET` and `PUT /api/projects/:id/policy`. A `PUT` carries `expectedSha256`
     (the hash the editor started from; a stale one is `409 policy_changed` with the stored
     policy, compared and written in one transaction), and one that widens the policy while an
     agent runs is refused (`409 policy_widening_during_run`).
   - **Enforced only under the owner's global deny-all:** applied to the project's VM as
     per-sandbox `sbx` allow rules, one per host, under the machine-wide lock, after a VM is
     created or started, before every agent starts, and on every `PUT`. The rules ACP added are
     tracked (`project_policy_rule`, migration 0021) and only those are removed; the kit's rule
     (the model and sign-in hosts), global rules and the owner's own rules are never touched. A
     failed apply refuses the agent (`vm-unavailable`, "The project's network policy could not be
     applied: <reason>."). **Every uncertain case refuses** (fail closed): an error or a timeout
     from `sbx`, a rule list that cannot be read, a global policy whose rules say neither deny-all
     nor allow (shape unknown), an unexpected exception. An agent starts unenforced **only** when
     the rules positively show a global network allow (a policy that is not deny-all): the state
     is then `unenforced` with the sentence naming the two commands, and nothing is added. A run
     records `policy_sha256` (migration 0021) from its first VM agent only when the policy was
     applied.
   - **Rule journal.** Before `sbx policy allow` is called, the host is written to
     `project_policy_pending` (migration 0022). An answer that never came (a timeout, a server
     that stopped) therefore cannot leave a rule ACP does not know it owns: the next apply lists
     the VM's rules and adopts an untracked sandbox rule only when it matches exactly one pending
     host and was not on the VM before the call (the row stores the ids that were; a rule the owner
     added by hand is never adopted). With no new rule, or several, nothing is adopted or removed,
     the apply fails and agents are refused until the owner saves the policy again. A host that
     `sbx` answers is "already covered" is recorded as covered, not owned: ACP never adopts a rule
     from that answer and never removes the rule. The rules are read again only to catch a rule
     for the host that appeared meanwhile; one that did makes ownership unprovable (nothing is
     adopted or removed, the apply fails until the owner saves again). A row left unresolved keeps the state off `applied` and refuses the agent.
     A removal removes every tracked or adopted rule that is not in the policy.
   - **Enforcement history.** `project_policy_apply.enforced_since` (migration 0022) is set when the
     global policy is first seen deny-all and is never cleared by a failure, only by a positive
     "not deny-all", a VM that is gone or a removed project.
   - **A launch is bound to the policy it was prepared under.** `prepare` returns the applied hash
     (or the positive `unenforced`); the gateway asks again under its launch lock, right before it
     spawns, whether the saved policy still has that hash (both modes are bound to it), the global
     policy and the VM's rules read again still match (`applied`: deny-all, the record names the
     hash with no failure, an empty journal, every tracked rule still on the VM; `unenforced`: the
     global policy is still not deny-all) and, after that wait, that no stop came. A `PUT`, a failed
     apply or a switched global policy invalidates a prepared launch (`vm-unavailable`; the agent
     is prepared again on its next turn); an unreadable or unrecognised rule list refuses with a
     separate retryable reason. The hash is checked again after the `sbx` read, and a policy save
     runs under the same machine-wide lock that launch authorization holds from its check to the
     spawn, so a save waits for an authorization in flight (or refuses it) and a stale launch is
     never admitted.
   - **Not implemented:** the SHA-256 on approvals, checks and merges, `evaluatePolicy`, and the
     other policy fields. Whether `sbx policy init deny-all` leaves exactly the rules the
     detector expects (a global network deny of `**`, no global network allow) was written
     against the documented shape and the "balanced" listing (until it is confirmed, a global
     policy with neither shape refuses agents rather than starting them); the opt-in test
     `tests/vm/policy-apply.real.test.ts` checks it on a machine that has been switched, and
     `tests/vm/policy.real.test.ts` fails when `sbx` changes the precedence the design rests on.
8. **The standing project lead.**
   - One lead identity per project. Its memory, queue and pending questions live in host SQLite.
   - A lead session starts only on an event: a ticket arrives, a question comes in, something
     fails, or a summary is due. It counts toward the session cap.
   - The lead tools stay ticket-scoped (`lead-tools.ts`) and every call names its run.
   - [ADR-0044](0044-standing-project-lead.md) (accepted 2026-12-24) decides how: stored notes and
     questions (a narrow exception to ADR-0009, capped and owner-editable), turns that end with
     `yield_lead`, one admitted ticket per project, and opt-in for VM projects with the simple
     workflow. It stores and shows state, and one scheduler holds the three-session cap with a
     slot reserved for the lead (its §9); nothing starts a lead session yet.
9. **Version 1 is small.** The lead starts specialists; specialists start no one. There is one
   planner, and a straight development, review and QA path. Codex and Linux come later. Linux needs
   a real VM backend, never plain containers in its place.

10. **The owner's page.**
    - Settings has a "Where this project runs" card: the VM's status, memory and age, and Create,
      Start, Stop and Remove, each one blocking request that needs the CSRF token. Remove asks
      first and says it deletes the VM only, not the project or its repository.
    - The card shows a refusal in plain words: `vm_in_use` (another project's agents use the VM
      that runs), `project_busy` (this project has agents), `vm_busy` (a VM action is running).
    - The same card edits the egress allowlist of §7 (`GET` and `PUT /api/projects/:id/policy`);
      while a run is active a widening save is refused (`policy_widening_during_run`). The page
      hides the editor when the server answers 404 to the policy read. It claims that the VM can
      reach only the listed hosts only while the state is `applied`; in the other states it says
      the list is saved and not enforced, and why (for `unenforced`, the server's sentence and
      the two commands). A save sends the hash the draft is based on (`expectedSha256`); a change
      from elsewhere never overwrites a draft with unsaved edits.
    - Each agent run records where it started (`agent_runs.runs_in`, migration 0020: `host` or
      `vm`, written on the managed `started` event, left out when it never started); the run page shows a "VM" badge for `vm`. It is a
      label for the owner, not a guard.

## Alternatives considered

- **A container per agent (ADR-0042).** Rejected by the owner: one container lifecycle per agent
  turn, and no project-wide environment.
- **The engine inside each VM.** It needs a journal replicated to the host and leases on restart,
  and gives two sources of truth. Rejected in favour of one brain on the host.
- **The owner's token passed by name into the VM.** Not needed: `sbx` injects the sign-in, so the
  token never enters the VM.

## Consequences

- No ACP code handles a Claude token. Agents in a VM cannot read the owner's credentials, files or
  other projects.
- Inside one project, a root shell can read and change every ticket's files. Tickets of one
  project are not isolated from each other.
- Agents have no native git with authority. **Decided (owner, 2026-12-24): broker tools only, no
  scratch clone, and agents cannot commit.**
  - The host answers four read-only questions: `git_status`, `git_diff`, `git_log` and `git_show`.
    There is no commit, branch, staging, fetch, push or free-form git tool.
  - A scratch clone is not built. An agent is root in its VM and can commit in and rewrite a clone
    at will, so nothing in it could be trusted, and its commits are never imported as delivery
    objects.
  - The host keeps sealing finished work into app-attributed commits as before, lead-requested
    helper-to-ticket integration keeps its gates and compare-and-swap, and the final merge of the
    ticket into its target stays the owner's click.
  - What the broker may show comes from the host's own records: a view (the agent's workspace, or
    the commits of a ticket) and the commits recorded for it (the run's start, the workspace head,
    the ticket tip, the target). A commit id from an agent is accepted only if it is one of those
    or is reachable from one. A well-formed hash alone grants nothing.
  - Tree reads (status, and a diff of the files in the tree) use the host-only snapshot of section
    6, never start a VM, refuse when the VM is stopped, is no longer the generation the caller
    started in, or when the tree is marked behind its branch, and never change the repository: git
    works through a temporary index made from the pinned head and an object folder of its own in
    front of the repository's. No hook, fsmonitor, external diff, textconv or filter runs. History
    and commit diffs read the repository's objects and need no VM.
  - Output is bounded (32 KiB per patch or file, 50 log entries, 200 files per page) and says when
    it was cut. Nothing read is stored or logged.
  - **[implemented]** PR 1: the contracts (`@acp/core`), the read-only service and the manager's
    `inspect` (`@acp/server`).
  - **[implemented]** PR 2, the agent tools. The four tools go to the agents of a VM project over
    the existing control-tool channel (`spec.leadTools`), never to an agent on the host:
    - the lead, a helper, the tester and a change reviewer have them (`managedToolNames` adds them
      when the agent has a VM); the planner, the researcher, the final reviewer, the assistant and
      a follow-up turn do not;
    - the host picks the view from the calling agent's identity, never from an argument. The
      agent-facing inputs have no view id (`GitStatusToolInputSchema` and the others) and are
      closed. A helper sees its own workspace and the run's anchors (the commit it started from,
      the ticket tip, the target); the tester has its own workspace view, the same as a helper's. A change reviewer sees the sealed commits of the change it
      reviews against the ticket, and never a tree (`commitsOnly`). The lead sees the ticket
      branch and the tips of its helpers' branches (for `git_show`), and no tree;
    - the tools refuse an agent that holds no VM, and a tree read is made only in the VM
      generation the agent was prepared in (`VmAgentRuntime.generationOf`, required on the VM
      runtime). If that generation is not known, the tree read is refused with `generation_unknown`
      and nothing is read; log, show and commit comparisons need no tree and are not affected;
    - every git call made to build a view (the ticket tip, the target tip, the helpers' tips and the
      base commits) runs through one lookup helper with the read-only environment and config; a
      missing object is `unavailable`, never a fallback to a plain git call;
    - the prompts of both adapters tell a VM agent to use the tools instead of a shell git, and
      that the host commits its work;
    - the adversarial tests (`tests/adversarial/git-broker-tools.test.ts`) cover another agent's
      view, a hash no anchor reaches, flags and pathspec magic in refs, paths and cursors, path
      traversal and links, content in the logs, and a push, fetch or commit that is refused.
- ADR-0042's per-agent runtime, argv builder and image are not merged. Its adapter spawn hook and
  confined transcript roots are not used: a VM agent's transcripts are never read on the host.
- To revisit:
  - concurrency after measuring 3 sessions in 3 GiB;
  - `sbx` upgrades (pin and probe the version at VM start);
  - Linux support.
