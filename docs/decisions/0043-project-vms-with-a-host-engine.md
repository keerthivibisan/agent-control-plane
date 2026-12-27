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
- The network is deny by default.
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
3. **Agents start from the host.**
   - The host starts each agent with `sbx exec -w <cwd> -e NAME … <vm> <wrapper> claude …`. It uses
     the Agent SDK's `spawnClaudeCodeProcess`, one stdio pipe per agent.
   - Every tool permission request comes back over that pipe to the host gate (`createCanUseTool`,
     `requestPermission`). A lost pipe, a time-out or a malformed message means deny.
   - The host stops an agent by killing the agent's process group inside the VM (with `bash`).
     Killing the `sbx` client is not enough.
4. **Credentials.**
   - The owner signs in to `sbx` once with the Claude subscription. The proxy adds the credential
     to Anthropic requests.
   - The VM, and each agent's `CLAUDE_CONFIG_DIR`, holds only the placeholder.
   - ACP never reads, stores or passes a Claude token.
5. **Transcripts.** Each agent's `CLAUDE_CONFIG_DIR` is `<project folder>/claude/<agentRunId>`,
   holding a copy of the placeholder credential. Observation reads `projects/` there with the
   allowlist of provider-adapters §3 and the confined-root rule (a `projects/` that resolves outside
   its root is never followed).
6. **Enforcement stays outside the VM.**
   - The agent is root in the VM, so hooks, tool lists and the git guard there are advice only.
   - The trusted points, all outside the VM:
     - the host engine: tool gate, budgets and limits, gates;
     - the VM boundary: only the project folder;
     - the `sbx` network policy, deny by default;
     - the host git broker: refs are outside the mount, compare-and-swap, merges and pushes only on
       the owner's click;
     - checks run on the host while the VM is stopped.
   - `bypassPermissions` is not used in a shared project VM.
7. **One versioned policy per project.**
   - `policy.json` is owner-edited and checked in Zod. It lives in host SQLite, never in the
     project folder.
   - It holds the approval-mode ceiling, allowed commands, the egress allowlist, caps and the
     required checks.
   - Each run records its SHA-256, and so does every approval, check and merge. One pure function,
     `evaluatePolicy`, decides allow, deny or ask. A change during a run can only tighten.
8. **The standing project lead.**
   - One lead identity per project. Its memory, queue and pending questions live in host SQLite.
   - A lead session starts only on an event: a ticket arrives, a question comes in, something
     fails, or a summary is due. It counts toward the session cap.
   - The lead tools stay ticket-scoped (`lead-tools.ts`) and every call names its run.
9. **Version 1 is small.** The lead starts specialists; specialists start no one. There is one
   planner, and a straight development, review and QA path. Codex and Linux come later. Linux needs
   a real VM backend, never plain containers in its place.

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
- Agents have no native git with authority. A broker gives them status and diff, or a `--clone`
  scratch repository; this is still to be decided.
- ADR-0042's per-agent runtime, argv builder and image are not merged. Its adapter spawn hook and
  confined transcript roots are reused.
- To revisit:
  - concurrency after measuring 3 sessions in 3 GiB;
  - `sbx` upgrades (pin and probe the version at VM start);
  - Linux support.
