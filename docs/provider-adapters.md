# Provider adapters

> **Status:** the adapter contracts are **[core v1 types]** in
> [`packages/core/src/adapters/`](../packages/core/src/adapters/contract.ts). The Claude Code
> observation adapter (§1–§10) and its managed mode (§11) are **[implemented]** in
> `@acp/adapter-claude-code`. The Codex managed adapter (§12) is **[implemented on
> `feat/codex-integration`]** in `@acp/adapter-codex`, tested against a fake app-server. They are tested against synthetic fixtures and a fake SDK, and were
> checked in consented real runs (aggregates only, [research/](research/)); §10 and §11.2 list what
> is still unverified against a real runtime.
> Interface facts are labeled **verified-local** (seen in local data on 2026-10-10), **documented**
> (Claude Code docs), or **unverified**. Verify unverified items with sanitized fixtures before
> relying on them.

## 1. Contract

The adapter contract is internal. It is not a provider API. **The source of truth is
`contract.ts`.** Summary:

- `ObservationAdapter`:
  - `capabilities()`
  - `discoverCandidates(roots)`: first-`cwd` peeks only, no content
  - `poll(roots, checkpoints)`: an `AsyncIterable<IngestionBatch>`
  - `normalizeHook(body, receivedAt)`
- `IngestionBatch`: `{ sourcePath, events, nextCheckpoint }`. The pipeline commits the events and the
  checkpoint in **one transaction**. Adapters never write the database.
- `ProviderCapabilities`: observation flags, `managedExecution: false`, `providerVersionsSeen`, and
  `limitations[]` (shown in the UI).

`ManagedExecutionAdapter` (`packages/core/src/adapters/managed.ts`) is a separate contract:
`start(spec, callbacks)` returns a handle with an event stream and `send`, `interrupt` and `abort`.
The Claude Code adapter implements it over the Agent SDK (§11); its observation capabilities still
report `managedExecution: false`, since observation and managed mode are separate objects. The
Codex adapter (`@acp/adapter-codex`) implements `ManagedExecutionAdapter` over the Codex
app-server (§12, **[implemented on `feat/codex-integration`]**, ADR-0031). Observation of Codex
session files (an `ObservationAdapter` for Codex) stays **[planned, Phase 6]** by owner decision.
Nothing Claude-specific may leak into `@acp/core` types.

## 2. Claude Code interfaces

| Interface                                                                            | Status                                                                                          | What it gives                                                                                                                                                                                                       | Use in Phase 1                                                                       |
| ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Transcripts `~/.claude/projects/<encoded-cwd>/<sessionId>.jsonl`                     | documented path; **format documented as internal and changes between versions**; verified-local | full message stream, `message.id`, `requestId`, `model`, per-line usage, `cwd`, `gitBranch`, `version`, `entrypoint`, `cost-state` snapshots                                                                        | **Source of record** for messages, tools, usage                                      |
| Subagent files `<sessionId>/subagents/agent-<agentId>.jsonl` and `.meta.json`        | directory documented; file names verified-local only                                            | `agentType`, `description`, `toolUseId`, `spawnDepth`, sometimes `model` and worktree info                                                                                                                          | Subagent sessions and edges                                                          |
| Hooks (`type: "http"` POSTs JSON to a URL)                                           | documented; shapes verified-local with 2.1.296 (§10.4)                                          | `session_id`, `transcript_path`, `cwd`, `hook_event_name`; SessionStart `source` and `model`; SessionEnd `reason`; SubagentStart/Stop `agent_id`, `agent_type`, `agent_transcript_path`. **No general token usage** | Live lifecycle, end-of-session evidence, faster tailing                              |
| OpenTelemetry (`CLAUDE_CODE_ENABLE_TELEMETRY=1`, OTLP)                               | documented                                                                                      | `claude_code.token.usage` / `cost.usage` metrics; `claude_code.api_request` log events with tokens and `request_id`; `query_source` (main, subagent, auxiliary)                                                     | **Deferred** (Phase 2 candidate: second usage source and auxiliary-usage visibility) |
| Agent SDK `@anthropic-ai/claude-agent-sdk` / `claude -p --output-format stream-json` | documented                                                                                      | launch, `session_id`, abort, and a result with `usage`, `modelUsage`, `total_cost_usd` (client-side estimate)                                                                                                       | **Phase 3** managed execution only                                                   |

Versions:

- The installed CLI was **2.1.263** on 2026-10-10 and **2.1.296** at the hook capture on 2026-10-11.
- Local transcripts contain **16 different `version` values (2.1.202 to 2.1.293)**. The desktop app runs
  its own runtime, which can be newer than the CLI, so feature availability must be checked per
  record, not from `claude --version`.
- `entrypoint` values seen: `claude-desktop`, `sdk-cli`, `claude-vscode`.

## 3. File access allowlist (security-critical)

The Claude data root is `$CLAUDE_CONFIG_DIR`, else `~/.claude` (override: `ACP_CLAUDE_DIR`). The
adapter may open **only** paths matching these patterns, after `realpath` and confirming the path stays
under `<root>/projects/`:

| Pattern (relative to `<root>/projects/`)                                                                 | Purpose              |
| -------------------------------------------------------------------------------------------------------- | -------------------- |
| `<dir>/<uuid>.jsonl`, where `<uuid>` is `^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$` | top-level transcript |
| `<dir>/<uuid>/subagents/agent-<id>.jsonl`, where `<id>` is `^[A-Za-z0-9]+$`                              | subagent transcript  |
| `<dir>/<uuid>/subagents/agent-<id>.meta.json`                                                            | subagent metadata    |

**Everything else is denied**, including:

- `~/.claude/sessions/**` (contains peer tokens and `.key` files);
- `settings*.json` and `history.jsonl`;
- `memory/`, `tool-results/`, and `file-history/`;
- `custom-title.json` and other per-session files;
- `*.orphaned-*` and `*.superseded-*` (documented set-aside transcripts);
- symlinks resolving outside `<root>/projects/`;
- anything over the size cap (default 512 MiB per file; reported in diagnostics).

A hook's `transcript_path` is used only if it passes the same allowlist.

The adapter never writes to the Claude data directory and never edits Claude Code settings (ADR-0005).

## 4. Observation mode: ingestion algorithm

1. **Discovery.** List `<root>/projects/*/`. For each allowlisted transcript, peek at records until the
   first one with a `cwd`, reading at most 64 KiB. Do not decode the directory name: the encoding
   replaces non-alphanumerics with `-` and truncates long names, so it is lossy.
   - If `cwd` is inside a registered root, the file is eligible.
   - Otherwise the `cwd` is reported only as a candidate root for the "register this project?" UI.
     No further reading happens.
2. **Incremental read.** Open the file and compare it with the checkpoint (`dev:ino`, size, `headHash`).
   On a mismatch, reset the offset to 0. Read from `byteOffset` up to the last `\n`, in bounded chunks
   (default 1 MiB).
3. **Parse.** `JSON.parse` each complete line, then validate with a tolerant per-type Zod schema
   (`z.looseObject`) that reads only the fields we use. Unknown fields are ignored. On a parse failure,
   count it and skip the line.
4. **Record-type allowlist.**

   | `type`                             | Events                                                                                                                     |
   | ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
   | `user`                             | `message.user`; plus `tool.result` per `tool_result` block (ids and `is_error` only)                                       |
   | `assistant`                        | `message.assistant`; `tool.called` per `tool_use` block (name and id only); `usage.reported` if `message.usage` is present |
   | `system` with `subtype: api_error` | `provider.error`                                                                                                           |
   | `cost-state`                       | `usage.snapshot` (`scope: unknown`)                                                                                        |
   | first record with `cwd`            | `session.observed`; a later different `cwd` gives `session.cwd_changed`                                                    |
   | `custom-title` / `ai-title`        | `session.titled` (redacted, at most 200 chars; `titleSource` user or ai)                                                   |
   | known, ignored types (below)       | no event; counted by type in `diagnostics().ignoredRecords` (ADR-0011)                                                     |
   | **anything else**                  | `record.unrecognized` with `recordType` only                                                                               |

   Records such as `bridge-session` and `artifact-autoreact-ledger` contain account and organization
   ids. They fall into the last two rows and **their fields are never read**.

   **Known, ignored record types [implemented].** The P1-F real-data run counted 12,601
   `record.unrecognized` events across 14 types ([research note](research/p1-f-real-data-2026-10-10.md)).
   Each type was classified from its **name, its count, the fact that usage totals matched the
   reference without it, and public knowledge of Claude Code features only**. No record content was
   read to decide (assumption: the names mean what they say). A type is ignored only when it clearly
   carries no usage, no session lifecycle, and no relationship; anything uncertain stays
   unrecognized, so a change in meaning stays visible. Ignored records are read for `type` only (a
   `system` record still applies its envelope `cwd`/`version`), emit no event, and are counted in
   `recordsByVersion.total` and `ignoredRecords`.

   | Type (count in P1-F)             | Decision         | Why                                                                                                                 |
   | -------------------------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------- |
   | `attachment` (7,860)             | ignored          | Context attached to a user turn (files, reminders, hook output): content only; the turn itself is the `user` record |
   | `last-prompt` (2,089)            | ignored          | The last prompt text kept for resume: content only                                                                  |
   | `queue-operation` (1,208)        | ignored          | Queued-input bookkeeping (enqueue/dequeue of typed input): content, no usage or lifecycle the control plane uses    |
   | `file-history-snapshot` (333)    | ignored          | File checkpoint backups for rewind: file state, no usage                                                            |
   | `file-history-delta` (267)       | ignored          | Incremental file checkpoint data, same feature as above                                                             |
   | `system:stop_hook_summary` (410) | ignored          | Summary of Stop hooks that ran; turn end is already visible from the transcript and the `Stop` hook                 |
   | `artifact-comment-monitor` (2)   | ignored          | Artifact comment subscription state; carries account ids; unrelated to sessions                                     |
   | `artifact-autoreact-ledger` (1)  | ignored          | Artifact auto-reaction ledger; carries account ids; unrelated to sessions                                           |
   | `frame-link` (401)               | **unrecognized** | Meaning unknown; a "link" may express a relationship between sessions or frames                                     |
   | `system:compact_boundary` (7)    | **unrecognized** | Marks a compaction, a session lifecycle point that a later change may want to show                                  |
   | `relocated` (2)                  | **unrecognized** | Suggests the session or transcript moved: possible lifecycle or continuation evidence                               |
   | `agent-name` (6)                 | **unrecognized** | Possibly a session or agent name, close to titles                                                                   |
   | `mode` (5)                       | **unrecognized** | Probably a permission or plan mode switch, but not confirmed                                                        |
   | `atis-latch` (10)                | **unrecognized** | Meaning unknown                                                                                                     |

   With this list, the P1-F project would have shown 431 unrecognized records instead of 12,601
   (computed from the counts above, not re-run).

5. **Content minimization.** Message text, thinking, tool inputs, and tool outputs are never copied
   into events (ADR-0009). Only identifiers, names, counts, model, and timestamps are copied.

## 5. Parent-child relationships

| Evidence                                                                                | Edge                                                                                                                                                                                                                            | Provenance |
| --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| Meta file `<S>/subagents/agent-<A>.meta.json` exists                                    | `subagent`: parent `(S, null)` to child `(S, A)`, evidence `subagent-metadata`                                                                                                                                                  | observed   |
| …and `meta.toolUseId` equals a `tool.called` (`Agent`/`Task`) in the parent transcript  | adds `spawn-tool-use`                                                                                                                                                                                                           | observed   |
| `spawnDepth > 1`                                                                        | Parent is the session (top-level or subagent) whose transcript contains `tool.called` with id `meta.toolUseId`. **No match means parent unknown**. Never default to the root session                                            | observed   |
| SubagentStart/SubagentStop hook with `agent_id` in session S                            | adds `subagent-hook` to the `(S, A)` edge                                                                                                                                                                                       | observed   |
| Session B's file contains message ids first seen in session A **strictly earlier** in A | `continuation` A to B, evidence `shared-message-history`. The parent is the single session holding all of B's inherited ids. **On a timestamp tie, which is normal for forks, the direction is unknown and no edge is created** | derived    |
| Subagent transcript **without** a meta file                                             | **no edge**. The child is shown with parent _unknown_                                                                                                                                                                           | —          |

Verified locally:

- 197 of 197 meta files had a matching `jsonl`;
- 197 of 197 `toolUseId` values matched an `Agent` tool call;
- every `spawnDepth` was 1.

Depth above 1 is **unverified**. A synthetic fixture marked as such covers it (§10.3).

Implemented rules in `@acp/core` (`deriveSubagentEdge`, `deriveContinuationEdges`):

- Spawn tool calls are matched only within the same provider session, so fork copies of `Agent`
  calls are ignored.
- If a depth above 1 matches calls in more than one session, the match is ambiguous and the parent
  is unknown.
- Ambiguous parents and cycles produce no edge.
- A null `occurredAt` is never strictly earlier or later, so undated sightings never create a
  continuation edge.

## 6. Hooks (live channel)

- **Receiver:** `POST http://127.0.0.1:<port>/api/hooks/claude-code`.
  - Requires the header `X-ACP-Hook-Token: <token>`. The token is generated on first run and stored in
    `<ACP_DATA_DIR>/hook-token` with mode 0600.
  - Requires `Content-Type: application/json` and a body of at most 256 KiB.
  - Responds `204` quickly with no body, so it never returns a decision that could block the user.
- **Hook to event mapping:**
  - `SessionStart` → `session.started`
  - `SessionEnd` → `session.ended`
  - `SubagentStart` → `subagent.spawned` (hook evidence)
  - `SubagentStop` → `subagent.stopped`
  - `Stop` → `session.turn_ended`
  - `Notification` → `session.attention` (type only)
  - `CwdChanged` → `session.cwd_changed`
- **Events to subscribe:** `SessionEnd`, `SubagentStart`, `SubagentStop`, `Stop`,
  `Notification` (the "needs attention" signal), `CwdChanged` over `type: "http"`. **verified-local
  (2.1.296, 2026-10-11)** for all but `Notification`
  ([capture note](research/p1-c6-hook-capture-2026-10-11.md)). `SessionStart` is **not delivered to
  http hooks** in that version (a `command` hook in the same run fired), so the snippet omits it;
  `normalizeHook` still maps a `SessionStart` body if one arrives (for example forwarded by a user's
  own command hook). Session start is otherwise known from the transcript (`session.observed`).
- **Configuration is opt-in and manual.** The app _prints_ a settings snippet (`"type": "http"`,
  `"timeout": 2`, header via `allowedEnvVars`). The user pastes it into their own settings. The app
  never writes `~/.claude/settings.json` or a project's `.claude/settings*.json`. Verified with
  2.1.296: the POST carries `Content-Type: application/json`, keeps the URL path, and the
  `$ACP_HOOK_TOKEN` header value is expanded from the environment.
- **Failure behavior (documented):** a non-2xx response or connection failure is a non-blocking hook
  error. When the server is not running, the user may see hook error notices. This must be documented
  in the UI next to the snippet.

## 7. Status and staleness

The pipeline records evidence: `lastEventAt`, plus `endedAt` and `endReason` from `SessionEnd`. Status is
derived on read by `deriveSessionStatus` in `@acp/core` **[implemented]**. Without hooks, sessions never reach `ended`; they become `stale`, which is the
truthful answer. Stale never means completed.

## 8. Errors and version drift

- Any per-file error (permission, size cap, symlink escape, invalid meta) is surfaced in diagnostics
  (`adapter.diagnostics()`, §10), because the core `Checkpoint` has no error field. Schema-invalid
  lines are counted in the checkpoint's `parseErrors`. Other files continue.
- `capabilities().limitations` lists known gaps, for example:
  - "hooks not configured: end-of-session not observable";
  - "transcript format is internal to Claude Code";
  - "cumulative snapshot scope unknown".
- When a new `version` value appears with more than 5% unrecognized records, the diagnostics endpoint
  flags it.

## 9. Demo adapter (`@acp/adapter-demo`)

- It replays committed sanitized fixtures deterministically, with fixed clock offsets.
- It emits `provider: "demo"` and `source.channel: "demo"`, and runs only in `ACP_MODE=demo` (separate
  `demo.sqlite`) or in tests.
- The UI shows a persistent **DEMO DATA** banner (ADR-0007).

## 10. Claude Code adapter: implementation notes and unverified assumptions **[implemented]**

`createClaudeCodeAdapter({ claudeDir, now?, maxFileBytes?, chunkBytes? })` returns an
`ObservationAdapter` plus `diagnostics()`. `hookSettingsSnippet({ port, tokenEnvVar })` returns the
settings JSON as text. Both come from `src/index.ts`. Goldens for scenarios 1-16 are in
`test-fixtures/claude-code/*/expected/`.

### 10.1 Implemented behavior worth knowing

- **Identity comes from the path, not the line.** `providerSessionId` and `providerAgentId` are
  taken from the allowlisted file name. A forked file therefore yields events under its own session
  even though its copied lines carry the old `sessionId`.
- **Record keys.** `cc:tx:{sid}:{agentId|main}:{uuid}` or `…:h:{sha256(line bytes)}` when a line has
  no uuid (every unrecognized record, `cost-state`, and title records without a uuid). Event suffixes:
  `#session #cwd #user #assistant #tool:{id} #result:{id} #usage #snapshot #title #error
#unrecognized`. Meta: `cc:meta:{sid}:{aid}:h:{sha256(file bytes)}#spawned`. Hook:
  `cc:hook:{sid}:{event}:{tool_use_id|sha256(canonical body)}`. Two identical lines in one file
  share a hash key and are stored once.
- **Subagent meta** (`subagent.spawned`, channel `subagent-meta`, `occurredAt` null) is read whole
  (at most 1 MiB), only for `agentType`, `description` (redacted, 200 chars), `toolUseId`,
  `spawnDepth`, and `model`. The parent field is the session directory; the adapter never guesses a
  deeper parent (core matches `spawnToolUseId`). Invalid JSON gives an `invalid-meta` diagnostic and
  no event, and is retried on the next poll.
- **Hooks** (`normalizeHook`): `session_id` must be a UUID. Unknown `hook_event_name` gives `[]`.
  `SubagentStart/Stop` need a valid `agent_id`. `source.path` is the real path of the hook's
  transcript only when it passes the allowlist **and** names the same session (SubagentStop prefers
  `agent_transcript_path` and requires the same agent id); otherwise null. Only short
  identifier-like values are copied (`source`, `reason`, `notification_type`, `agent_type`, `model`);
  `last_assistant_message`, `message`, `title`, `prompt_id`, `effort`, `background_tasks`,
  `session_crons`, and tool fields are never read (they still enter the body hash of the key).
- **Titles and descriptions** use the core `redact()`, whitespace collapse, and a 200 code point cap.
- **Non-`user`/`assistant`/`system` records** are identified by `type` only. Their other fields,
  including a `cwd`, are never read. A `system` record that is not `api_error` becomes
  `record.unrecognized` with `recordType: system:<subtype>`, unless the type is a known, ignored one
  (§4.4).
- **Diagnostics** (core `AdapterDiagnostics`, ADR-0011). The core `Checkpoint` has no error field, so
  per-file issues (size cap, symlink escape, I/O error, `invalid-meta`) are exposed through
  `adapter.diagnostics()`, with paths relative to the Claude data root. It also returns
  `ignoredRecords` (counts by type, §4.4), `parseErrors`, and the Claude-specific
  `recordsByVersion`. Schema-invalid complete lines are added to the checkpoint's `parseErrors`.
  Counts are in memory since the adapter was created.
- **Meta and unchanged files** are skipped by checkpoint (identity, size, mtime).

### 10.2 Unverified assumptions (all synthetic-fixture based)

| Assumption                                                                                                                                                                                           | Where it matters                      |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| `cost-state` per-model keys are `inputTokens`, `outputTokens`, `cacheReadInputTokens`, `cacheCreationInputTokens`, plus `totalCostUSD`                                                               | `usage.snapshot` payload              |
| Title records use `customTitle` / `aiTitle` (fallback `title`)                                                                                                                                       | `session.titled`                      |
| `system`/`api_error` `error` mirrors the Anthropic SDK error (`status`, nested `error.error.type`)                                                                                                   | `provider.error` kind and status      |
| Hook field names `notification_type` (Notification) and `model` (SessionStart; absent in the captured `startup` payload). All other hook fields the adapter reads were verified with 2.1.296 (§10.4) | Notification, SessionStart            |
| A hook's `transcript_path` / `agent_transcript_path` names the same session / agent as `session_id` / `agent_id` (the layout was verified, the id equality was not)                                  | `source.path` of hook events          |
| Nested (depth above 1) subagent files live flat under the top-level session's `subagents/`                                                                                                           | discovery of nested subagents         |
| A subagent's `cwd` may be in a worktree, so a subagent file is eligible when its parent transcript is                                                                                                | eligibility                           |
| A candidate root's `lastSeenAt` is the transcript file mtime (no content read)                                                                                                                       | `discoverCandidates`                  |
| Lines without a `uuid` (and unrecognized lines) are keyed by line hash, so identical duplicate lines collapse                                                                                        | dedup keys                            |
| Identical hook bodies without `tool_use_id` share a key. With 2.1.296 bodies carry a per-prompt `prompt_id`, so only a repeat within one prompt collapses (§10.4)                                    | "needs attention" freshness           |
| Records without a `version` inherit the last `version` seen earlier in the same file                                                                                                                 | `providerVersion`, per-version counts |
| `cost-state`, title, and unrecognized records carry no usable timestamp, so `occurredAt` is null                                                                                                     | ordering                              |
| Hooks never carry usage; `PostToolUse` usage is ignored on purpose                                                                                                                                   | usage-accounting scenario 2           |

### 10.3 Known gaps

- Hook payloads were captured from one runtime version (2.1.296) in two non-interactive `claude -p`
  runs. `Notification` (never fires in `-p`), interactive-only values (other `source`/`reason`
  values, `permission_mode` other than `default`) and SessionStart `model` were not observed.
- Depth above 1 is covered by a synthetic fixture only (scenario 5).
- Transcript ingestion was verified against one real project on 2026-10-10
  ([real-data note](research/p1-f-real-data-2026-10-10.md)); the field-name assumptions in §10.2 that the
  F2 totals do not exercise (titles, `cost-state` per-model keys, `api_error`) remain unverified.

### 10.4 Hook payloads observed with 2.1.296 **[verified-local, 2026-10-11]**

Shape-only capture (key names, value types, string lengths; no values), approved by the project
owner, in a throwaway directory with project-level `.claude/settings.local.json` generated by
`hookSettingsSnippet` ([research note](research/p1-c6-hook-capture-2026-10-11.md)).

| Event           | Keys (in delivery order)                                                                                                                                                                                                                              |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SessionStart`  | `session_id`, `transcript_path`, `cwd`, `hook_event_name`, `source` (`startup`). Only via a `command` hook; never delivered to the `http` hook                                                                                                        |
| `CwdChanged`    | `session_id`, `transcript_path`, `cwd` (the new directory), `prompt_id`, `hook_event_name`, `old_cwd`, `new_cwd`                                                                                                                                      |
| `SubagentStart` | `session_id`, `transcript_path`, `cwd`, `prompt_id`, `agent_id`, `agent_type`, `hook_event_name`                                                                                                                                                      |
| `SubagentStop`  | `session_id`, `transcript_path`, `cwd`, `prompt_id`, `permission_mode`, `agent_id`, `agent_type`, `effort` (`{level}`), `hook_event_name`, `stop_hook_active`, `agent_transcript_path`, `last_assistant_message`, `background_tasks`, `session_crons` |
| `Stop`          | `session_id`, `transcript_path`, `cwd`, `prompt_id`, `permission_mode`, `effort`, `hook_event_name`, `stop_hook_active`, `last_assistant_message`, `background_tasks`, `session_crons`                                                                |
| `SessionEnd`    | `session_id`, `transcript_path`, `cwd`, `prompt_id`, `hook_event_name`, `reason` (`other` for a `-p` exit)                                                                                                                                            |

- `session_id` and `prompt_id` are UUIDs; `agent_id` is 17 alphanumeric characters (matches the
  allowlist's agent id pattern). `transcript_path` has the top-level transcript layout,
  `agent_transcript_path` the `subagents/agent-<id>.jsonl` layout.
- **Dedup key finding.** No delivery id or timestamp exists. `prompt_id` is the same for every event
  of one prompt and changes with the next prompt: one session delivered two `Stop`s with different
  `prompt_id`s, and their bodies differed, so they got different keys. A `Stop` body also contains
  `last_assistant_message`. A repeated delivery that is identical in every field (same event, same
  prompt) still collapses; none was seen. **No discriminator was added**; the §3 key is unchanged.

## 11. Managed mode: Claude Agent SDK **[implemented; fake-query tests, real runs]**

`createManagedClaudeCode({ query? })` in `@acp/adapter-claude-code` (`src/managed/**`) implements
core's `ManagedExecutionAdapter` (ADR-0012, ADR-0013). Everything below was read from the pinned
SDK's type declarations (`@anthropic-ai/claude-agent-sdk` 0.3.296, `sdk.d.ts`), and the tests
exercise it against a scripted fake `query`.

**Real runs** (each with the owner's consent in chat, against SDK 0.3.296, in a throwaway git
repository on a separate server with an empty temp `ACP_CLAUDE_DIR`; aggregates only):

- **P3-F smoke, 2026-10-13** (`docs/research/p3-f-smoke-2026-10-13.md`), on the Phase 3 adapter:
  a lead started one helper through `start_agent`; the helper's `Write` reached the owner as one
  approval; the review held the one file; the merge completed the run.
- **R-V real run and R-K re-check, 2026-10-16** (`docs/research/r-v-real-run-2026-10-16.md`): the
  redesigned workflow (a separate planner with a stage skill, the lead, one helper, the final code
  review with a stage agent file, unit tests) and one follow-up turn. Both runs completed. The
  re-check confirmed each role's `system/init` tool list (below).

Only statements that say "verified in a real run" were observed there; everything else is checked
against the fake `query` only.

### 11.1 How the adapter uses the SDK

- One `query({ prompt, options })` per agent. `prompt` is an async iterable of `SDKUserMessage`
  (streaming input); the first message is `spec.prompt`, and `send()` pushes more.
- Options: `cwd`, `abortController`, `permissionMode: 'default'`, `settingSources: []` (isolation),
  `canUseTool`, `strictMcpConfig: true`, `model` only when the spec names one, and `mcpServers`.
  It never sets `bypassPermissions`, `allowDangerouslySkipPermissions` or `allowedTools`.
- `mcpServers` (ADR-0013 amendment): `{ acp: createSdkMcpServer(...) }` with the role's own
  tools: for the lead every lead tool except `post_review`, `submit_review`, `report_work` and
  `ask_lead` (`LEAD_ROLE_TOOL_NAMES`, which includes `get_review_findings`, ADR-0033); `submit_plan`
  for the planner; `post_review` for a final reviewer; `submit_review` for a change reviewer;
  `report_findings` and `ask_lead` for a researcher (ADR-0037 §3);
  `report_work` for helpers and the tester (ADR-0026); `report_test_results` for the tester
  (ADR-0038 §1); `reroute_fix` and `view_workflow` for the lead only (ADR-0038 §4–5, part of the
  lead's set on both adapters); `ask_lead` for helpers, the tester and both
  reviewers (ADR-0033); plus `start_agent`, `list_agents`, `message_agent`, `stop_agent` and
  `agent_status` for a helper with `canStartHelpers` (a depth-2 parent helper; the engine scopes
  each call to its own children); nothing for a follow-up turn. The Codex adapter offers the same
  sets as dynamic tools. Since ADR-0033 the server gives every role a tool handler. One list (`managedToolNames`) drives both the server and
  `canUseTool`. A standing lead's turn (ADR-0044 §5, `spec.standingLeadTools`) gets a different
  set from core (`STANDING_LEAD_TOOL_NAMES`: the lead's ticket tools with a required `runId`, `ask_owner`,
  `yield_lead`) through the same in-process server (Claude) or dynamic tools (Codex), and its role
  instructions (`STANDING_LEAD_INSTRUCTIONS`) are appended to the system prompt (Claude) or the
  developer instructions (Codex). The host checks each call (`lead/tool-bridge.ts`); the adapters
  only offer and relay.
- `systemPrompt` (ADR-0012 amendment): always `{ type: 'preset', preset: 'claude_code' }`.
  When `spec.context` is present and not blank, it is the `append`, cut to at most
  `MAX_CONTEXT_BYTES` (32 KiB) of UTF-8 on a character boundary.
- **Stage agent file** (`spec.profile`, ADR-0019 §6) **[implemented; real run checked]**:
  - The server reads `<project root>/.claude/agents/<name>.md` from the owner's checkout (never an
    agent worktree) with the ADR-0018 path rules and uses only its body, `model` and `tools`.
    The model follows stage > file > project > provider default. A missing, unsafe, oversize or
    unparsable file starts the agent without a profile and counts `agent-file-unavailable`.
  - The body is appended to the system prompt after the context, under the heading
    `=== Stage agent file .claude/agents/<name>.md (…) ===`, capped at `MAX_AGENT_BYTES` (64 KiB).
  - A non-null `profile.tools` narrows the role's base set (next bullet): only tools in both
    stay, so a file never adds one (`Bash` for a reviewer or the lead, `Agent`/`Task`,
    `WebFetch`). MCP entries in the file do nothing; the role's `mcp__acp__*` tools always stay
    (MCP, unaffected by `tools`). `Skill` comes only with a skills plugin, whatever the file
    lists. `canUseTool` denies a role tool the file does not list ("This stage's agent file does
    not list this tool."). Null `tools` keeps the role's base set. `allowedTools` is never set.
  - Verified in a real run (R-V, docs/research/r-v-real-run-2026-10-16.md): the reviewer's
    `system/init` tools were exactly its narrowed `tools` (`Read`) plus `mcp__acp__post_review`,
    and the file's marker word reached its review comment (the instructions were applied).
- **Role tool base sets** (ADR-0019 §7) **[implemented; real run checked]**: every
  managed agent gets an explicit SDK `tools` list (`agentToolNames`):

  | Role                                | `tools`                                                                |
  | ----------------------------------- | ---------------------------------------------------------------------- |
  | lead, planner, reviewer, researcher | `Read`, `Grep`, `Glob` (`READ_ONLY_BASE_TOOLS`)                        |
  | worker, tester                      | `Read`, `Grep`, `Glob`, `Edit`, `Write`, `Bash` (`EDITING_BASE_TOOLS`) |
  | follow-up turn (ADR-0020)           | `Read`, `Grep`, `Glob` (unchanged)                                     |
  - `Skill` is appended exactly when the run has a skills plugin (never for a follow-up turn).
  - Why: without a base set, the R-V real run's `system/init` listed 28–37 tools for the planner,
    lead, worker and tester, including `SendMessage`, `ListAgents`, `CronCreate`,
    `ScheduleWakeup`, `RemoteTrigger`, `PushNotification`, `WebFetch`, `WebSearch`, `Monitor`,
    `EnterWorktree`, `Artifact*` and `Task`, and the lead had `Bash`, `Edit` and `Write`, held back
    only by the approval gate (ADR-0013 §2 says the lead is read-only). Some of these may run
    without reaching `canUseTool` (research 2026-10-16 §6).
  - Left out on purpose: `MultiEdit` (the R-V worker's `init` did not offer it), `NotebookEdit`
    (no stage edits notebooks; `Edit` and `Write` cover the work), `BashOutput`/`KillShell` (no
    background shells), the older `LS` name, and everything ADR-0019 §7 lists as never in a base
    set (subagents, web, cron, messaging, remote triggers, notifications, artifacts, worktree and
    plan-mode tools).
  - The planner, reviewer and researcher keep `disallowedTools` = `READ_ONLY_DISALLOWED_TOOLS`; the lead,
    worker and tester set none (the base set already excludes the lead's edit and shell tools).
  - Verified in a real run (the R-K re-check, docs/research/r-v-real-run-2026-10-16.md): each
    role's `system/init` tools were exactly its base set, plus `Skill` for the planner with the
    plugin and the role's `mcp__acp__*` tools; the reviewer was narrowed to `Read` by its agent
    file. None of the extra install tools (`SendMessage`, `CronCreate`, `RemoteTrigger`, web
    tools, `Task`) came back.

- **The project assistant** (`kind: 'assistant'`, ADR-0035) **[implemented; fake-query tests]**:
  - `tools: ['Read', 'Grep', 'Glob']`, `disallowedTools` = `READ_ONLY_DISALLOWED_TOOLS`,
    `permissionMode: 'default'`, `settingSources: []`, no skills plugin and no agent file.
  - Its `acp` server offers only `code_map`, `ticket_status`, `project_info`, `propose_skill` and
    `propose_agent` (`ASSISTANT_TOOL_NAMES`). The gate denies every other `mcp__acp__*` tool
    without asking ("The project assistant can only use …"), its own tools from another MCP
    server, and anything that is not a read inside its folder (a read-only role).
  - The system prompt's `append` is the repository map (when one is ready) and then
    `ASSISTANT_INSTRUCTIONS` from core.
  - Its text is `lead-text`, and its input stays open after a turn, like the lead's chat.
- **The researcher** (`kind: 'researcher'`, ADR-0037 §3) **[implemented; fake-query and
  scripted app-server tests]**: on Claude Code, `tools: ['Read', 'Grep', 'Glob']`,
  `disallowedTools` = `READ_ONLY_DISALLOWED_TOOLS`, `permissionMode: 'default'`, and an `acp`
  server with `ask_lead`, `report_findings` and `code_map`; on Codex, the `:read-only` profile with
  `never` and the same dynamic tools. It works in the project folder (no worktree). Its kind comes
  from the workflow's arrows (`deriveRoles`), and no arrow, block setting or run mode changes these
  options (adversarial A-AR1, [testing/adversarial.md](testing/adversarial.md)). Not yet checked in
  a real run.
- `canUseTool`:
  - Denies, without asking, any built-in (non-`mcp__`) tool outside the agent's effective set
    (`agentToolNames`), a second layer behind the SDK `tools` list: "This tool is not part of
    this agent's role.", or for an edit or shell tool of the lead, planner, reviewer or researcher "This agent
    only reads files inside its folder.". So the lead is never asked about edits or commands.
  - A `Skill` call (in the set only with a plugin) is allowed without asking only when its input
    parses as `{ skill: string }` and names one of the run's `acp-skills:*` skills (a leading `/`
    is accepted). Bundled skills such as `update-config` load even with `settingSources: []`, so
    any other name, or any other input shape, is denied ("Only this stage's project skills …").
    The input is never logged.
  - Allows `Read`, `Glob` and `Grep` when their target path is inside the agent's `cwd`
    (lexically) and Claude Code did not flag a `blockedPath`.
  - Allows the agent's own `mcp__acp__<tool>` (from `managedToolNames`) when
    `mcpServer.source === 'sdk'`, or when the field is absent (older CLIs). The SDK says trust is
    keyed on `source`, not on the name.
  - Denies a worker any other `mcp__acp__*` without asking: every one for a plain worker, and
    `submit_plan`, `request_review`, unknown names or another server's tools for a parent helper.
  - The planner, reviewer and researcher are denied anything else without asking (a researcher's
    other `mcp__acp__*` tools with "The researcher can only report its findings …").
  - Everything else (a worker's or tester's `Edit`, `Write` or `Bash`, a lead's read outside its
    folder, another MCP server's tool) goes to `requestPermission`, with a summary of the tool name
    plus its target path (or, for `Bash`, only the command name), redacted and at most 200
    characters.
  - A rejected request, or an aborted signal, gives a deny.
- Message mapping:
  - `system/init` → `started` (once; the CLI re-sends `init` on each turn of a headless run).
  - Assistant `tool_use` blocks → `activity` with the same summary.
  - Assistant `message.usage` → `usage` for each frame, keyed by `message.id`.
  - The lead's main-thread `text` blocks → `lead-text`.
  - `result` marks the end of a turn.
  - Worker text, thinking, tool input and output, and the result text are never emitted.
- `finished`:
  - **Lead:** the input stays open for chat; `finished` comes only on abort or an SDK failure.
  - **Worker:** the input is closed after a `result` whose `queued_turn_count` is 0 or absent, so
    the query ends and `finished` follows. After that, `send()` throws `ManagedAgentEndedError`.
  - `abort()` aborts the controller, calls `Query.close()`, and ends the event stream at once with
    `finished: cancelled`. Messages that are still in flight are dropped; the transcript still has
    them for observation.
  - `reportedCostUsd` is the latest result's `total_cost_usd`.
- **Follow-up turn of an ended lead** (`spec.followUp`, ADR-0020) **[implemented; real run
  checked]**:
  - `resume: spec.followUp.resumeSessionId` with `forkSession: false`, in `spec.cwd` (the server
    passes the lead's own folder, the project root, where the session is stored). The session keeps
    its id, so the transcript tailer keeps attributing usage to the lead through its existing
    `agent_run_sessions` link; no new link is made.
  - Answers only: `tools: ['Read', 'Grep', 'Glob']` (narrowed further by the lead stage's agent
    file, never widened), `disallowedTools` = `READ_ONLY_DISALLOWED_TOOLS` plus `Agent` and `Task`,
    `mcpServers: {}` (no `acp` server, so no control-plane tool), no skills plugin. The gate
    allows only those tools for targets inside `cwd` and denies anything else without asking
    ("This run has ended: …"). `permissionMode: 'default'`, `settingSources: []` and
    `strictMcpConfig: true` as always; `allowedTools` is never set. Every option is passed again,
    since a resumed process restores none of them (research 2026-10-16 §3).
  - One turn: the input is closed after the first `result` with nothing queued, so `finished`
    follows; `send()` rejects with `ManagedFollowUpSendError`.
  - The system prompt is passed as for the lead but is not rebuilt on resume (research §4); the
    answers-only rule is stated in the app's preface to the owner's message (engine
    `FOLLOW_UP_PREFACE`) and enforced by the options and the gate.
  - A failed resume (an error result, or a throw) ends with `finished: error`. The adapter does
    not pre-check with `getSessionInfo`: it returns `undefined` also for a session "with no
    extractable summary", which would wrongly report a session as gone, and it reads the session
    store from the server process. The engine treats an error before the session answered (no
    usage, no reply) as `session-gone`.
  - Verified in a real run (R-V, docs/research/r-v-real-run-2026-10-16.md): `resume` was the
    lead's session id with `forkSession: false`, and the turn's `system/init` session id was the
    same; its `init` tools were exactly `Read`, `Grep` and `Glob`; the reply was stored with
    `followUp: true`; the run status and the lead's record did not change.
  - Still unverified: that the model keeps the earlier conversation (not observable without
    reading content), that the stream carries only new messages, and the exact failure shape for
    a missing session.

- **Rework turn whose session cannot be resumed** (`spec.rework.resumeSessionId`, v0.3.1)
  **[implemented; fake-query tests; the real failure shape unverified]**:
  - When the resumed query ends in an error (an error result, or a throw) **before the session
    answered** (no assistant usage and no tool call), the adapter starts the same rework turn once
    more without `resume`, in the same `cwd` (the helper's worktree), with the same options, and
    the prompt prefixed by `REWORK_NEW_SESSION_NOTE` ("Your earlier conversation for this task
    could not be continued, so this is a new session. …"). The engine still sees one turn: the new
    session's `started`, its events, and one `finished`.
  - Never after the session answered, never after `abort()`, never for a Full auto failure (the
    sandbox or auto mode unavailable), never for a first turn, a fresh rework or a follow-up, and
    at most once per turn (a second failure ends it with `finished: error`, as before).
  - The engine keeps the new session id for the next rework (a resume keeps the id, so another
    id means a new session), tells the lead, and the server posts an `app` line on the ticket and
    links the new session to the same agent run as `retry`.
  - Why: before v0.3.1 a rework turn that could not resume ended in an error every time the change
    was sent back, so the helper's work could only be merged as it was or discarded.

- **Session title** (`spec.title`, ADR-0024 §1, v0.3.0) **[implemented; fake-query tests, real run]**:
  passed as `Options.title` when a session starts; left out when the options `resume` a session
  (a follow-up, or a rework turn resuming the helper's session) and when it is blank. The
  0.3.296 declaration reads: a custom session title that "skips automatic title generation" and
  "has no effect on the persisted title when resuming an existing session". A consented real run
  ([S-V note](research/s-v-real-run-2026-10-21.md)) saw it recorded as the session's custom title,
  with Claude Code's automatic title request skipped.

### 11.2 SDK facts from the 0.3.296 declarations (unverified at runtime)

- **Streamed assistant frames share `message.id`.** The CLI emits one assistant message per finished
  content block, and they share `message.id`. Their `usage` is not final, so the engine has to keep
  one observation per id (usage-accounting §4).
- **`total_cost_usd` is a running total.** In streaming-input sessions it is cumulative across turns.
  Read the latest result; never sum results. Crash and startup-error results "may carry zeroed
  values", so the adapter reports a 0 cost on an error result as unavailable (`null`).
- **`modelUsage` covers more than `usage`.** It includes subagents and internal calls, while
  `result.usage` covers the main loop only. The adapter uses neither: budget usage comes from
  per-message `usage`.
- **What subagent frames carry.** They have `parent_tool_use_id` set. By default only their
  `tool_use`/`tool_result` blocks are forwarded (`forwardSubagentText` is off).
- **Permission rules can skip `canUseTool`.** The callback runs only when the permission system would
  prompt. With `settingSources: ['project']`, a project's `.claude/settings.json` `permissions.allow`
  rules (and its hooks) would apply, so an allow rule would approve a tool without asking the owner.
  **Resolved (ADR-0012 amendment):** managed runs use `settingSources: []`, the SDK's
  isolation mode, so no settings file is loaded. Cost: the project's CLAUDE.md is not loaded.
- **`strictMcpConfig` ignores other MCP configuration.** It ignores project `.mcp.json`, user
  settings, plugins and agent frontmatter MCP servers, so only `mcpServers` from the options load.
- **`env` is inherited.** When `env` is omitted, the CLI subprocess inherits `process.env`. The
  server passes the environment without `CLAUDE_CODE_EXIT_AFTER_STOP_DELAY` (v0.3.1), which the
  CLI reads as an idle timer that would end a lead waiting for the owner.
- **Omitting `systemPrompt` means an empty system prompt.** In `sdk.mjs` (0.3.296) an undefined
  `systemPrompt` becomes the custom prompt `""`; only `{ type: 'preset', preset: 'claude_code' }`
  selects Claude Code's own prompt. The P3-F smoke ran without one. **Resolved (ADR-0012
  amendment):** the adapter always passes the preset (§11.1), with the context and the stage agent
  file appended when present.
- **`snapshot` defaults to on.** The rendered preset plus `append` is recorded on the first request
  and reused for the session, so a context change only reaches new agents.
- **The binary comes from an optional dependency, not a script.** The SDK ships its platform binary
  as an optional dependency (`@anthropic-ai/claude-agent-sdk-darwin-arm64` here). It has no install
  script, so pnpm 10's build-script block does not affect it.

## 12. Managed mode: Codex app-server **[implemented on `feat/codex-integration`; fake app-server tests]**

`createManagedCodex({ bin?, spawn?, env?, tmpRoots? })` in `@acp/adapter-codex` implements
core's `ManagedExecutionAdapter` with provider `codex` (ADR-0031, plan in
[codex/](codex/README.md)). It was written against **Codex CLI 0.166.0**: the protocol shapes come
from the bindings that CLI generates, and the CX-1 and CX-1b spikes ran it for real with the
owner's consent ([research note](research/codex-app-server-2026-11-07.md)). The tests use a
scripted in-memory app-server (`packages/adapters/codex/tests/helpers/fake-app-server.ts`); the
real `codex` never runs in tests. The protocol is marked experimental by Codex, so a new CLI version
must be checked against the note before it is trusted.

### 12.1 Transport and spawn

- **One process per agent.** `codex app-server` (the server's `ACP_CODEX_BIN`, default `codex` on
  `PATH`) is spawned with `spawn(…, { shell: false, stdio: 'pipe' })` as an argument array. It speaks
  JSON-RPC 2.0 over stdio, one message per line. Stderr is counted, never logged. The process
  ends with its agent.
- **Environment** (`codexEnv`): the server's environment without any `ACP_*` or `GIT_*` variable
  and without the owner's GitHub tokens (`GH_TOKEN`, `GITHUB_TOKEN`, `GH_ENTERPRISE_TOKEN`,
  `GITHUB_ENTERPRISE_TOKEN`: only the server's own read-only `gh` calls use them).
  `HOME` stays, so Codex finds the owner's own login. ACP never reads Codex's credentials. A
  protected agent's `TMPDIR` is the run's temp folder.
- **Flags** (`codexArgs`, each one checked in CX-1): `--disable` for `hooks`, `multi_agent`,
  `plugins`, `apps`, `remote_plugin`, `goals`, `memories`, `image_generation`, `browser_use`,
  `computer_use`, `guardian_approval`, `tool_suggest`, `skill_mcp_dependency_install`,
  `daemon_auto_start` and `in_app_browser`; `-c project_doc_max_bytes=0` (no project `AGENTS.md`),
  `-c mcp_servers={}` and `-c web_search="disabled"`. Then the agent's permission profile as three
  `-c` overrides (§12.3).
- **Handshake:** `initialize` with `experimentalApi: true` (dynamic tools need it), then
  `initialized`. `thread/start` carries the model, the folder, the approval policy, `permissions`
  (the profile id, never the legacy `sandbox` field, which would override it),
  `approvalsReviewer: 'user'`, `developerInstructions` and the role's dynamic tools. A follow-up or
  rework uses `thread/resume` with the same settings. Messages go as `turn/start`, or `turn/steer`
  during a turn. `interrupt()` is `turn/interrupt`; `abort()` closes stdin and kills the process.
- **Instructions:** Codex has no Claude Code preset, so `developerInstructions` states the role,
  the folder, the git rule for writing roles, the role's tools, the read-only folders, the project
  context and the stage agent file's text. With `project_doc_max_bytes=0`, no repository file is
  loaded (CX-1 result 2).
- **Availability** (`checkAvailable`): the app-server starts, answers `initialize`, and
  `account/read` names an account type. Nothing else about the account is read. The server caches
  a failure for a minute and an ok for its lifetime.

### 12.2 Approval modes

| Agent                                              | Profile extends | Codex approval policy |
| -------------------------------------------------- | --------------- | --------------------- |
| lead, planner, reviewer, researcher, any follow-up | `:read-only`    | `never`               |
| worker or tester, `manual` (or absent)             | `:read-only`    | `on-request`          |
| worker or tester, `auto-edits`                     | `:workspace`    | `untrusted`           |
| worker or tester, `auto`                           | `:workspace`    | `on-request`          |
| worker or tester, Full auto                        | `:workspace`    | `never`               |

`codexModes` (`src/modes.ts`) builds this from the spec. A `full-auto` mode without its Full auto
spec (`spec.fullAuto`, the run's temp folder) is read as `auto`, never as unprotected.

Requests from the app-server (`src/approvals.ts`):

- `item/commandExecution/requestApproval`: the command is unwrapped from a `bash -lc`/`zsh -lc`
  wrapper. Core's git guard (`checkGitCommand`) reads both the inner and the outer form first. A git
  write is declined without asking, with an activity line. Anything else goes to the server's
  gate as `Bash` with `input.command`, so the approval mode and the project's command allowlist
  apply unchanged.
- `item/fileChange/requestApproval`: the server's gate as `Edit`, with a short reason. **The
  request carries no path**, so the gate cannot tell an edit inside the worktree from one outside.
  The profile keeps writes inside the worktree and the run's temp folder.
- A reading role (lead, planner, reviewer, researcher) and a follow-up never ask the owner: every
  approval is declined.
- `item/permissions/requestApproval` grants nothing; `item/tool/requestUserInput` gets no answers;
  MCP elicitation is declined; the legacy `applyPatchApproval` and `execCommandApproval` are
  denied; anything else is "method not found".

### 12.3 Permission profiles

Each agent gets one profile, defined at spawn and selected by `thread/start` (CX-1b):

```
-c permissions.<id>.extends=":workspace" | ":read-only"
-c permissions.<id>.filesystem={"<path>"="deny"|"read"|"write", …}
-c default_permissions="<id>"
```

`<id>` is `acp-write` (`:workspace`) or `acp-read` (`:read-only`). The filesystem entries
(`profileFilesystem`), in order:

1. `deny`: the server's deny list (`spec.denyRead`, given to every Codex agent: the home secret
   folders, the app's data folder, `~/.claude`, `~/.codex` and `CODEX_HOME`), plus the Full auto or
   tightened sandbox's own list;
2. `deny`: `/tmp` (`:slash_tmp`) and the temp folder (`:tmpdir`, or, when the run's temp folder is
   the agent's `TMPDIR`, the host's temp folders by path);
3. `read`: the repository's git directories (F-1) and the read-only folders (ADR-0026 §4);
4. the agent's folder: `write` with its `.git` kept `read` for `:workspace`, else `read`;
5. `write`: the run's temp folder, for a worker or tester only (AR-6, `tempDirOf`). Any other
   role is treated as having no temp folder (`:tmpdir` denied), even if its spec carried Full auto
   or sandbox paths; the server sets those only for editing roles anyway.

The more specific entry wins in Codex, so the worktree and the temp folder (inside the denied data
folder) stay usable. On the same exact path, the first entry stays, so a deny is never loosened.
Paths are TOML basic strings (`tomlString`): `\` and `"` are escaped. A control character, a
newline or a lone surrogate ends the agent with `sandbox-unavailable` before any process starts.
After `thread/start` (or `thread/resume`), the thread's `activePermissionProfile.id` must be the
agent's profile; otherwise the agent ends `sandbox-unavailable` and no turn starts (ADR-0022
fail closed).

A writing agent whose repository's git directory or common git directory lies in a writable temp
folder (`/tmp`, `/private/tmp`, the OS temp folder, `$TMPDIR` or the run's temp folder) ends with
`unsafe-git-location` before spawn (`checkGitLocation`; CX-1 result 8).

### 12.4 Lead tools as dynamic tools

The role's control-plane tools (`managedToolNames` from core, the same set the Claude adapter
offers through its MCP server) are given on `thread/start` as `function` dynamic tools. Their input
schemas come from the contract's Zod schemas, with `additionalProperties: false`. Codex calls them
through `item/tool/call`. A tool the role was not offered, a namespaced name or a bad call answers
`success: false` without reaching the engine. A throw answers `success: false` with a redacted
message. A follow-up turn gets no tools. CX-1 result 5 confirmed dynamic tools on a real server;
dynamic tools after `thread/resume` (a rework turn's `report_work`) are not yet verified.

**The project assistant** (`kind: 'assistant'`, ADR-0035) **[implemented; fake app-server
tests]**: it runs the read-only profile (`acp-read`, extending `:read-only`) with the server's deny
list and approval policy `never`, and the adapter declines every command or file-change approval
it asks for. Its dynamic tools are `ticket_status`, `project_info`, `propose_skill`,
`propose_agent` and `code_map`; any other tool, or a namespaced one, answers `success: false`. Its
developer instructions are `ASSISTANT_INSTRUCTIONS`, the same words the Claude adapter appends.
Its input stays open after a turn, and its text is `lead-text`.

### 12.5 Events and usage

- `started` (thread id as the provider session id, the model the thread reports), `activity`
  (command, file change and tool items, summarised and redacted), `lead-text` for the lead's
  streamed text (never stored), and one `finished` with `reportedCostUsd: null`.
- A worker, tester, reviewer or follow-up ends when its turn ends with no message on its way; the
  lead's and the planner's input stays open until `abort()`.
- `usage`: one event per `thread/tokenUsage/updated`, from `last`, keyed
  `<threadId>:<turnId>:<total.totalTokens>` ([usage-accounting §10](usage-accounting.md)).

### 12.6 Capabilities

`CODEX_CAPABILITIES`: `skills: false`, `profileTools: false`, `fullAuto: true`, `denyRead: true`,
`leadTools: true`, `followUp: true`. The server (`control/capabilities.ts`) refuses a spec that
would lose a guarantee and strips one that would only lose help:

- an agent file whose `tools` narrow the role: refused at save (`codex-agent-tools`) and at launch
  (`provider-unavailable`), since dropping the narrowing would widen the agent's tools;
- a block's project skills: dropped, with a ticket line and a graph warning
  (`codex-skills-ignored`);
- a deny list that could not be built: the agent does not start (ADR-0022).

A follow-up or rework resumes only a thread of the agent's own provider; a Claude session id is
never passed to Codex, nor the reverse (ADR-0031 §7). An agent's provider is fixed when it starts.

### 12.7 Differences from Claude

- **No project skills.** Codex cannot load ACP's skill plugin yet.
- **No tool narrowing from agent files.** The file's instructions are passed; its `tools` are not
  applied, so such a block is refused on Codex.
- **Reads outside the project are not prompted.** Claude's lead asks before reading outside its
  folder; on Codex only the deny list is blocked, and other folders stay readable.
- **`fileChange` approvals carry no path.** The owner sees "Edit files" with Codex's short reason,
  not the file names.
- **Codex reports no cost.** `reportedCostUsd` is always `null`; cost is unavailable until the
  pricing table (Phase 2).
- **A refused git command gets no reason.** A Codex `decline` carries no message, so the rule is
  stated in the instructions instead.
- **Commands inside the sandbox are not screened.** In Auto edits, Auto and Full auto, Codex runs a
  command that stays inside its sandbox without asking. The git guard sees only escalations; git
  writes are blocked by the profile (`.git` and the repository's git directories are read-only).

### 12.8 Not verified against a real server

That a more specific `read` or `write` entry wins over a broader `deny` (the worktree and temp
folder inside the data folder); that an explicit `write` on the worktree keeps its `.git`
read-only; `permissions` on `thread/resume`; `turn/interrupt` timing; dynamic tools after
`thread/resume`; and `fileChange` approvals in manual mode.
