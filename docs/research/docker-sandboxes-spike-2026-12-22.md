# Docker Sandboxes spike (2026-12-22)

Phase 1 of the project-VM architecture (ADR-0043, proposed). It checks whether one Docker
Sandboxes microVM per project can hold a project's agents on the owner's Mac, before any product
code is written. Throwaway scripts only; nothing in `packages/` changed.

## Setup

- MacBook, 8 GiB RAM, 8 CPUs, about 27 GB free disk, Docker Desktop.
- `sbx` v0.56.0 (`/opt/homebrew/bin/sbx`). An earlier probe on 2026-12-20 used the older
  `docker sandbox` plugin v0.10.1; its numbers are not repeated here because `sbx` replaces it.
- Sandbox `acp-spike`: `sbx create --name acp-spike --memory 3g --skills off claude <proj>`, where
  `<proj>` is a temporary folder with `worktrees/t1/math.js`. A sibling folder `outside/` holds a
  file the sandbox must not see.
- The owner's Claude subscription, signed in once through `sbx run` and `/login`. Model calls:
  three, with `--model haiku` and a one-word prompt.

## Results

| Question             | Result                                                                                                                                                                                                                                                                                         | Evidence                                                 |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| Create time          | 58.6 s on the first create, 8.0 s once the image is cached                                                                                                                                                                                                                                     | `/usr/bin/time -p sbx create …`                          |
| Stop and start       | Stop 1.6 s. The next `sbx exec` starts it again in 4.9 s; files and transcripts survive                                                                                                                                                                                                        | `sbx stop`, then `sbx exec … true`                       |
| Memory               | `--memory 3g` works (minimum 512 MiB; default 50% of host). The VM sees 3020 MiB, about 160 to 170 MiB used at idle                                                                                                                                                                            | `free -m` in the VM                                      |
| Disk                 | About 81 MB per sandbox. The 4.36 GB of images are shared by every sandbox                                                                                                                                                                                                                     | `sbx df`                                                 |
| Credential injection | Works for a Claude subscription. The sign-in is stored on the host (`sbx secret ls`: `anthropic (oauth configured)`); the VM's `.credentials.json` holds only `sk-ant-oat01-proxy-managed` and `sk-ant-ort01-proxy-managed`. A `sudo` search of the whole VM found no other `sk-ant-` value    | `sbx secret ls`; `sudo grep -r` in the VM                |
| A real request       | `claude -p` answered `OK` (2 input, 4 output tokens) through the proxy; `--resume` of the same session also answered                                                                                                                                                                           | `--output-format json`                                   |
| Account check        | The first stored sign-in belonged to an organisation seat without Claude Code (`seatTier: unassigned`): Anthropic refused with "Claude Code can't use your Claude subscription". After `sbx secret rm anthropic --force`, a fresh sandbox and `/login` with the personal plan, requests worked | the refusal text; `~/.claude.json` `oauthAccount` fields |
| Mounts               | Only the workspace is visible, at the same path. No `/Users`, no `~/.ssh`, no sibling folder. Without `--skills off`, the host skills store is also mounted read-only at `~/.claude/skills`                                                                                                    | `ls` in the VM; `sbx inspect`                            |
| Network              | Deny by default (`default-deny-all` plus the local preset's allow rules). Unlisted hosts: 403. The Mac's port 7451 through `host.docker.internal`: 403. Direct IP, a private IP and IPv6 with the proxy bypassed: no connection. `sbx policy log` lists every allowed and blocked request      | `curl` in the VM; `sbx policy log`                       |
| Transcripts          | By default they stay in the VM's `~/.claude/projects`. With `CLAUDE_CONFIG_DIR=<proj>/claude/<agent>` and the placeholder `.credentials.json` copied there (mode 0600), the transcript (34 lines) lands in the project folder on the host                                                      | `find` on the host                                       |
| Stopping an agent    | Killing the `sbx exec` client leaves the process running in the VM. Killing its process group from inside the VM (`bash -c 'kill -TERM -- -PGID'`) stops it and its children. The VM's `sh` is dash, which rejects `kill -- -PGID`                                                             | `pgrep -g` before and after                              |
| Privileges           | The agent runs as uid 1000 with passwordless `sudo` and Docker inside the VM                                                                                                                                                                                                                   | `id`; `sudo -n true`                                     |

## What this changes in the plan

1. **The token stays out of the VM.** No token file or variable is needed for agents; the owner signs
   in once with `sbx`. The fallback (token by name plus rotation) is not needed.
2. **A VM per project is cheap:** about a minute to create, about 5 s to resume, about 81 MB of its own
   disk. Stopping idle VMs and running one at a time fits this 8 GiB Mac.
3. **Usage still counts:** each agent gets its own `CLAUDE_CONFIG_DIR` in the project folder with the
   placeholder credential, so ACP's transcript observation reads it from the host.
4. **The host must stop agents itself:** each agent runs under a small wrapper that records its
   process group, and the host stops it with `bash` inside the VM. Killing the client is not enough.
5. **Create every project VM with `--skills off`**, so the owner's skills store is not shared.
6. **Agents are root inside the VM** (passwordless `sudo`). Everything enforced inside the VM is
   advice only; the enforcement points stay on the host (ADR-0043).

## Not yet checked

- `--clone` mode, as an option for native git inside the VM without authority over the real refs.
- Whether a policy rule can block UDP and every non-proxied route for sure; the probes above found
  none open, but they are not a proof.
- Three concurrent sessions in 3 GiB under a real build; the next phase measures it.
- `sbx` v0.57.0 is available; the spike used v0.56.0.
