# A real ticket run in a project VM (2026-12-27)

The owner approved one real run in chat (2026-12-27). It ran on `origin/dev` at `e7dfcb7` (ADR-0043
project VMs, ADR-0041 execution backend). This note holds aggregates only: states, timings, token
counts and pass/fail. It holds no prompts, replies, tool output or diff content.

## Setup

- A fresh worktree of `origin/dev`, `pnpm install --frozen-lockfile`, `pnpm build`.
- The built server in live mode on port 7461 with a new temporary data folder and an empty Claude
  folder (`ACP_CLAUDE_DIR`). Port 7420 was not touched.
- A new temporary git repository with a tiny Node project: `package.json` with `npm test`
  (`node --test`), one function `add`, one test. `.acp/harness.json` declares one required check,
  `npm test` (120 s limit). One commit on `main`.
- Sign-in: the one that `sbx` stores and injects. No token was read, passed or logged.
- Global `sbx` policy: `default-deny-all` before and after. ACP added two per-VM rules (the kit's rule
  with 8 allowed hosts and its own rule with the 6 default hosts: npm, PyPI, GitHub). Both are gone
  after the VM was removed.
- Disk: 21 GB free at the start (limit 10 GB). VM memory: 2048 MiB.

Every step went through the HTTP API with the CSRF token, the way the web client calls it.

## Results

| Step                                          | Result                                                         |
| --------------------------------------------- | -------------------------------------------------------------- |
| Add the project                               | 201                                                            |
| Checks                                        | harness `ready`, 1 required check                              |
| Workflow                                      | planner, helper, change reviewer, tester (see below)           |
| Create the VM (`memoryMiB` 2048)              | `running` after 17 s                                           |
| Save the policy                               | `applied`, sha256 `a1786259…cabd5bb`                           |
| Create the ticket and start it                | run `PLANNING` at t = 0                                        |
| Planner                                       | plan proposed at 35 s                                          |
| Owner approves the plan (API, as the UI does) | at about 80 s                                                  |
| Run reaches `REVIEW`                          | at 477 s (about 8 minutes); the limit was 45 minutes           |
| Ticket branch `acp/TINYMA-1`                  | 2 commits on `main`, 2 files, +19 −1, state `open`, not merged |
| Checks (required `npm test`)                  | 3 of 3 stored runs passed: 2 at merge, 1 on the branch tip     |

Agents of the run (5, all `runsIn` = `vm`):

| Agent    | Status    | Budget tokens used |
| -------- | --------- | ------------------ |
| Lead     | running\* | 16,803             |
| Planner  | succeeded | 9,423              |
| Worker   | succeeded | 12,930             |
| Reviewer | succeeded | 9,748              |
| Tester   | succeeded | 13,529             |

\* The lead stays `running` while the run waits in `REVIEW` for the owner.

Usage totals for the ticket (derived, 29 records, none with unavailable parts): input 62, output
1,266, cache creation 61,105, cache read 287,417. New work 1,328 tokens; total processed 349,850;
cache reuse share 0.82. The budget total above is 62,433.

## What was checked

| Check                               | Result                                                                                                                                                                |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Every agent row has `runsIn` = `vm` | Yes, 5 of 5 (API and database).                                                                                                                                       |
| Git broker tools offered to agents  | **No.** `origin/dev` has the git broker service (`packages/server/src/workspace/git-broker.ts`) but not the agent tools; those are on `feature/factory/broker-tools`. |
| Policy sha recorded on the run      | Yes. `orchestration_runs.policy_sha256` equals the saved policy's sha256.                                                                                             |
| Seal happened on the host           | Yes. The server logged `change sealed` twice (worker, 2 files; tester, 1 file) and merged both into the ticket branch.                                                |
| Ticket branch has the change        | Yes. `src/math.js` +4, `test/math.test.js` +15 −1.                                                                                                                    |
| Checks passed                       | Yes, see above.                                                                                                                                                       |
| Approvals                           | 3 by the project allowlist, 2 by the owner (below).                                                                                                                   |

## Findings

1. **Full auto was not reached.** `POST /api/tickets/:id/start` with `approvalMode: "full-auto"`
   sets a ceiling for the run. A ceiling can only tighten the project's mode, which was the default
   `auto-edits`; the run's mode stayed `auto-edits`. Full auto needs the project's approvals mode
   (`PUT /api/projects/:id/setup`) set to Full auto. The tester's shell commands then needed 2
   approvals, which were sent through `POST /api/approvals/:id` on the owner's behalf, as the UI's
   Approve button does.
2. **The default workflow has no tester.** The default graph is the lead, the pool and the change
   reviewer with Checks. The run used the `reviewer-helper-loop` template with a planner and a
   Tester block added (`test` arrow from the ticket branch, `review` arrow to the lead), saved with
   `PUT /api/projects/:id/workflow-graph`.
3. **The tester stored a test result with status `failed`** while every required check passed, and
   it sealed a one-file change. The note does not look into why: that needs the transcript, which
   this note does not keep. Worth a look in a follow-up.
4. **`DELETE /api/projects/:id/vm` answered `project_busy`** while the run waited in `REVIEW` (the
   lead counts as running). The VM was removed with `sbx rm --force` after the server stopped.
5. **A first server start without `ACP_CLAUDE_DIR`** ran for about 20 seconds against an empty data
   folder before the run was set up, then restarted with an empty Claude folder. Nothing was
   registered during those seconds.

## Clean-up

The VM `acp-p-…` was removed (`sbx ls`: no sandboxes; `sbx policy ls`: only the two global rules; no
retained volumes), the server stopped, and the temporary data folder, Claude folder and repository
deleted. Nothing was merged into the target branch and nothing was pushed.
