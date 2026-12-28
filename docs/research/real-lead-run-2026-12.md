# A real ticket run under the standing project lead (2026-12-28)

The owner approved one real run in chat (2026-12-28). It ran on `origin/dev` at `b01b4ae` (ADR-0044
steps 4 to 6, ADR-0043 project VMs). This note holds aggregates only: states, timings, token counts
and pass/fail. It holds no prompts, replies, notes, questions or diff content.

## Setup

- A fresh worktree of `origin/dev`, `pnpm install --frozen-lockfile`, `pnpm build`.
- The built server in live mode on port 7461, a new temporary data folder, an empty
  `ACP_CLAUDE_DIR` from the first start, and a new temporary git repository with a tiny Node
  project (`add`, one test, `.acp/harness.json` with a required `npm test`). Port 7420 was not
  touched.
- Sign-in: the one `sbx` stores and injects. No token was read, passed or logged.
- Global `sbx` policy: `default-deny-all` before and after; ACP added two per-VM rules (the kit's 8
  hosts and the project's 6 default hosts), which left with the VM.
- Workflow: the `reviewer-helper-loop` template with a planner (planner, helpers, change reviewer,
  Checks), saved through the API. `projectLeadFlowIssues` answered no issues. The project's approval
  mode was set to Full auto first (`PUT /api/projects/:id/setup`; a start option only tightens it).
- Disk 21 GB free; VM memory 2048 MiB.

## Results

| Step                                  | Result                                                                    |
| ------------------------------------- | ------------------------------------------------------------------------- |
| Add project, harness, workflow        | harness `ready`, workflow `v3`, no flow issues                            |
| Create VM                             | `running` after 18 s                                                      |
| Save policy                           | `applied`, sha256 `a1786259…cabd5bb`                                      |
| Switch the lead on                    | view: `enabled`, `dispatch: enabled`, `flowIssues` empty                  |
| Create, move to Ready, Start ticket 1 | run `PLANNING`; `lead_mode` = `standing`                                  |
| Per-ticket lead                       | not started: no `agent started` of kind lead in the log                   |
| Plan                                  | proposed at 23 s, approved by the owner through the API                   |
| Lead asks the owner a question        | 1 question, answered through the API; lead woke on the answer             |
| Start ticket 2 while ticket 1 is open | `409 lead_busy` ("The project lead is working on TINYMA-1…")              |
| Run reaches `REVIEW`                  | after 167 s of run time (about 4.5 minutes from Start); limit was 45 min  |
| Ticket branch `acp/TINYMA-1`          | `open`, not merged; 1 helper change, sealed on the host (2 files)         |
| Checks (required `npm test`)          | 2 of 2 stored runs passed (merge, branch); ticket-tip check run: 0 failed |

Agents: planner, helper, change reviewer, all `runsIn` = `vm` (3 of 3). The run's lead row is the
standing lead's: it stayed `STARTING` with 0 budget tokens and no `runsIn` until the run was stopped.
No approval waited (0 pending, 0 by owner). Budget tokens: planner 9,238, helper 14,920, reviewer
9,727.

### The lead's turns

Seven turns, six `yielded` before REVIEW. Events recorded: `run_started` 1, `owner_reply` 1,
`specialist_finished` 3, `handover_milestone` 3. The lead kept 2 notes (about 200 characters each at
first, 307 and 675 at the end) and asked 1 question.

| Turn | State       | Seconds | Input | Output | Cache creation | Cache read |
| ---- | ----------- | ------- | ----- | ------ | -------------- | ---------- |
| 1    | yielded     | 32      | 8     | 58     | 13,554         | 37,563     |
| 2    | yielded     | 17      | 6     | 56     | 5,506          | 32,723     |
| 3    | yielded     | 24      | 4     | 48     | 2,543          | 22,766     |
| 4    | yielded     | 21      | 4     | 29     | 3,008          | 22,643     |
| 5    | yielded     | 32      | 8     | 83     | 3,222          | 49,725     |
| 6    | yielded     | 26      | 6     | 35     | 3,294          | 35,068     |
| 7    | interrupted | 310     | 6     | 406    | 2,794          | 35,533     |

Turn 7 started when the run was stopped (the stop is an event for the lead). Totals of all seven
turns: input 42, output 715, cache creation 33,921, cache read 236,021.

Ticket totals for the run's agents (derived, 10 records, none unavailable): input 20, output 746,
cache creation 33,119, cache read 79,025; new work 766 tokens.

### Refusals seen

`lead tool refused` three times for the lead's tools while the run was open: `view_change`
(`change-not-found`) and `agent_status` (`unknown-agent`, twice); and twice `yield_lead` (`lead-off`)
in turn 7. Nothing was refused to an agent.

## Findings

1. **A turn that is running when the owner switches the lead off cannot end.** `yield_lead` is
   refused with `lead-off`, so turn 7 ran until the 5-minute turn timeout (`interrupted`, reason
   `timeout`). The project counted as busy meanwhile: `DELETE /api/projects/:id/vm` answered
   `project_busy` for about 5 minutes after the run was stopped and the lead was off, then worked.
2. **The lead woke before the plan was approved and had no ticket text.** Its first turn started at
   run creation, while the plan waited for the owner, and asked the owner what the ticket should
   change, saying its brief held only the ticket id. The owner's answer fixed it. The question and
   the plan approval were two separate owner actions.
3. **The run's lead row shows `STARTING`, 0 tokens and no `runsIn`** for the whole run, although the
   standing lead's turns ran. The turns' own usage is on the lead's view, not on that row.
4. **`DELETE .../vm` answered `vm_busy` once** right after the stop (a lead turn was starting the VM:
   `project vm started` was logged at that moment).
5. Starting a second ticket while the first is open is refused as intended (`lead_busy`).

## Clean-up

The run was stopped (`CANCELLED`), the lead switched off, the VM removed through the API (after the
turn timed out), the server stopped, and the temporary data folder, Claude folder and repository
deleted. `sbx ls` then listed one VM, `acp-p-353c81be…`, created by another ACP server (data folder
under the owner's home) while this run was going; it was not touched. The global policy is unchanged
and no volume is retained. Nothing was merged and nothing pushed.
