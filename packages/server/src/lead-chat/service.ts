import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  PROJECT_LEAD_MAX_NOTES,
  PROJECT_LEAD_MAX_NOTES_BYTES,
  PROJECT_LEAD_NOTE_MAX_CHARS,
  isLeadChatTool,
  LeadChatToolInputs,
  type AgentVmSpec,
  type LeadChatToolName,
  type ManagedAgentEvent,
  type ManagedAgentHandle,
  type ManagedAgentSpec,
  type ManagedExecutionAdapter,
  type ManagedProviderId,
  type NormalizedEvent,
  type ProjectLeadNoteUpdate as NoteUpdate,
} from '@acp/core';
import {
  LEAD_CHAT_BUDGET_TOKENS,
  LEAD_CHAT_IDLE_MS,
  LeadChatMessageRequestSchema,
  LeadChatModeRequestSchema,
  LeadChatStartRequestSchema,
  type LeadChatAttachmentDto,
  type LeadChatEndReason,
  type LeadChatMode,
  type LeadChatProposalDto,
  type LeadChatProposalKind,
  type LeadChatSessionDto,
  type LeadChatSessionStatus,
  type LeadChatStartCardDto,
  type LeadChatStreamEvent,
} from '@acp/core/api';
import { agentBudgetUsage, EMPTY_LEDGER, isOverBudget, recordUsage } from '@acp/orchestrator';
import type { UsageLedger } from '@acp/orchestrator';
import { DbError, type ProjectLeadRepositories } from '@acp/db';
import type { z } from 'zod';
import { vmProviderLine } from '../control/capabilities.js';
import { codeMapToolReply, repoMapText, type RunCodeMapSource } from '../control/code-map.js';
import {
  createSessionScheduler,
  type SessionScheduler,
  type SessionSlot,
} from '../control/session-scheduler.js';
import {
  managedSessionEvents,
  managedUsageEvent,
  SELF_RECORDED_USAGE,
} from '../control/managed-usage.js';
import { HttpError, notFound } from '../errors.js';
import { errorFields, type Logger } from '../logger.js';
import type { ProjectRef } from '../skills/index.js';
import { STOP_UNCONFIRMED_REASON, VM_CHANGED_REASON, type VmAgentRuntime } from '../vm/types.js';
import {
  checkProposal,
  problemOf,
  writeProposal,
  type CheckedProposal,
  type ProposalWriters,
} from './proposals.js';
import {
  createBoardTools,
  newBoardChatState,
  type BoardChatState,
  type BoardToolContext,
  type BoardToolDeps,
} from './board-tools.js';
import {
  chatFilesBrief,
  removeChatFiles,
  storeChatFile,
  type ChatFile,
  type ChatFileUpload,
} from './attachments.js';
import { leadChatFirstPrompt, noteLine, type LeadChatBriefInput } from './brief.js';
import {
  capAnswer,
  projectInfoAnswer,
  ticketStatusAnswer,
  type LeadChatToolSources,
} from './tools.js';

/**
 * The project lead's chat (ADR-0047, which folds in the project assistant of ADR-0035): one managed
 * agent session per project, of the read-only `assistant` role with the chat's tools, started
 * through the provider's adapter in the project's checkout. It is not a lead turn (ADR-0047 §2): it
 * has no row in `project_lead_turns`, holds a `root` slot of the session scheduler and has no tool
 * that reaches a ticket run. Its tools here are the assistant's five and `update_notes`; the board
 * tools and workflow proposals are answered by later phases.
 *
 * Everything lives in this process's memory and ends with the session: the session, its proposals
 * and the stream's short replay buffer. The only text the chat stores is a note the lead writes
 * with `update_notes`, which the owner can read, edit and delete (ADR-0047 §3). Nothing else about
 * the chat reaches the database or the logs (ADR-0009): logs carry ids, codes and counts only.
 * Usage is recorded as for any managed session (Codex through the managed channel, Claude from its
 * transcript like every Claude session).
 */

export type ProviderAvailability = { ok: true } | { ok: false; reason: string };

/** The latest ready map of a project, for the repository map and the `code_map` tool. */
export interface LeadChatCodeMapSource extends RunCodeMapSource {
  summary(projectId: string): { manifest: { commit: string } | null };
}

/**
 * ADR-0043: what the assistant needs to chat inside a project's VM. Omitted (demo mode): every
 * chat runs on the host as before.
 */
export interface LeadChatVm {
  runtime: Pick<
    VmAgentRuntime,
    'usesVm' | 'prepare' | 'stop' | 'stopUnconfirmed' | 'retryUnconfirmed'
  >;
  /**
   * A read checkout of the project's HEAD in its VM folder (the VM cannot see the owner's
   * checkout); resolves to the folder the chat works in. A refresh replaces the earlier one.
   */
  checkout(project: ProjectRef): Promise<{ cwd: string }>;
  /** Removes that checkout. Idempotent. */
  dropCheckout(project: ProjectRef): Promise<void>;
}

/**
 * ADR-0047 §4, §5: what the chat's board tools need beyond the lead's notes. `board` and `lead`
 * come from `LeadChatServiceDeps`; the rest is wired in the composition root.
 */
export type LeadChatBoardDeps = Pick<
  BoardToolDeps,
  'playbooksOf' | 'leadActive' | 'queueStart' | 'capacityWords'
>;

export interface LeadChatServiceDeps
  extends Omit<LeadChatToolSources, 'skills' | 'agents' | 'board'>, LeadChatBoardDeps {
  /** The board's own functions: the tools call them, so every board rule applies. */
  board: LeadChatToolSources['board'] & BoardToolDeps['board'];
  /** The ADR-0018 writers, also listed by `project_info`. */
  skills: ProposalWriters['skills'];
  agents: ProposalWriters['agents'];
  /**
   * ADR-0047 §3: the lead's stored notes. The brief of a chat reads them and `update_notes` writes
   * them, through the repository and its caps (the same as `yield_lead`'s).
   */
  lead: Pick<ProjectLeadRepositories, 'leads' | 'notes' | 'questions'>;
  adapters: ReadonlyMap<ManagedProviderId, ManagedExecutionAdapter>;
  /** The provider's availability (the control service's cached check, CX-4). */
  checkProvider: (provider: ManagedProviderId) => Promise<ProviderAvailability>;
  projectOf: (projectId: string) => ProjectRef | undefined;
  /** Omitted (or the code map switched off): no repository map, and `code_map` refuses. */
  codeMap?: LeadChatCodeMapSource;
  /** The deny-read list (CX-3b) for an adapter that enforces it. */
  denyRead: () => Promise<readonly string[]>;
  /** ADR-0043: chats of a project with a VM run inside it. */
  vm?: LeadChatVm;
  /**
   * An absolute folder for the files owners attach to a chat (`<dataDir>/lead-chat`): one folder
   * per chat, removed when it ends and emptied at start (a chat does not outlive the server).
   * Omitted: attaching is refused.
   */
  attachmentsDir?: string;
  /**
   * ADR-0044 §8 step 3: the machine's one session scheduler, shared with the control service. A
   * chat holds a slot from its first message until it ends. Omitted: the service makes its own.
   */
  sessions?: SessionScheduler;
  /** ADR-0032 §5: usage of a provider ACP does not observe from files (Codex). */
  ingestManaged?: (events: readonly NormalizedEvent[]) => void;
  now: () => Date;
  logger: Logger;
  newId?: () => string;
  /** Default `LEAD_CHAT_IDLE_MS`. */
  idleMs?: number;
  /** Default `LEAD_CHAT_BUDGET_TOKENS`. */
  budgetTokens?: number;
  /** The idle sweep's interval; null: no timer (tests call `sweep`). Default one minute. */
  sweepIntervalMs?: number | null;
}

export type LeadChatListener = (event: LeadChatStreamEvent, id: number) => void;

export interface LeadChatService {
  start(projectId: string, body: unknown): Promise<LeadChatSessionDto>;
  /** The project's current session; 404 when there is none. */
  current(projectId: string): LeadChatSessionDto;
  send(projectId: string, body: unknown): Promise<LeadChatSessionDto>;
  /**
   * Stores one file for the chat's next message (the checks of a ticket's attachments). Refused
   * for a chat that runs in the project's VM, which cannot see the app's data folder.
   */
  attach(projectId: string, upload: ChatFileUpload): Promise<LeadChatAttachmentDto>;
  setMode(projectId: string, body: unknown): LeadChatSessionDto;
  end(projectId: string): void;
  apply(projectId: string, proposalId: string): Promise<LeadChatProposalDto>;
  discard(projectId: string, proposalId: string): LeadChatProposalDto;
  /**
   * ADR-0047 §5: the owner's Approve of a Start card (the same as the Start click, or a start
   * request when the standing lead is on) and the Discard. A refused start leaves the card
   * `failed` with its sentence, not an error.
   */
  approveCard(projectId: string, cardId: string): Promise<LeadChatStartCardDto>;
  discardCard(projectId: string, cardId: string): LeadChatStartCardDto;
  /**
   * The stream: the snapshot (status and pending proposals) or, with `lastEventId` inside the
   * current session's buffer, the events after it; then live events until `unsubscribe`.
   */
  subscribe(
    projectId: string,
    listener: LeadChatListener,
    lastEventId?: number,
  ): { replay: { event: LeadChatStreamEvent; id: number }[]; unsubscribe: () => void };
  /**
   * ADR-0043: whether the project's chat has its agent in the project's VM (starting or running).
   * Another project's VM start refuses while this is true.
   */
  vmInUse(projectId: string): boolean;
  /** Ends idle sessions (the timer calls it; tests too). */
  sweep(): void;
  /** Ends every session (server stop). */
  close(): void;
  /** Resolves when the VM steps of ended chats (stopping the agent, removing its checkout) are done. */
  idle(): Promise<void>;
}

/** The deny message for every permission request: the role only reads (ADR-0035 §6). */
export const LEAD_CHAT_READ_ONLY_MESSAGE =
  "The project lead's chat cannot change files or run commands.";
/** What the owner's Approve of a Start card tells the agent (the key and the app's own words). */
function approvedLine(card: LeadChatStartCardDto): string {
  if (card.state === 'failed') {
    return `The owner approved the start of ${card.ticketKey}, but it was refused: ${card.problem ?? 'unknown problem'}`;
  }
  if (card.state === 'queued') {
    return `The owner approved the start of ${card.ticketKey}. It waits in the project's queue for the standing lead.`;
  }
  return `The owner approved the start of ${card.ticketKey}. The run began.`;
}

/** The session title (ADR-0024): app text only. */
export const LEAD_CHAT_SESSION_TITLE = 'Project lead';
/** Events kept per project for a reconnect within the session. */
const REPLAY_LIMIT = 500;
const DEFAULT_SWEEP_MS = 60_000;
/**
 * The most an `update_notes` reply may be: 40 notes of at most 8 KiB, with their ids and quoting,
 * fit; a cut is a safeguard, said in its own words.
 */
const NOTES_ANSWER_BYTES = 16 * 1024;
const NOTES_CUT_NOTE = '[The notes were cut here. The Lead page shows all of them.]';

const END_MESSAGES: Readonly<Record<LeadChatEndReason, string>> = {
  owner: 'The chat was ended.',
  replaced: 'A new chat was started.',
  idle: 'The chat ended after 30 minutes without activity.',
  budget: 'The chat reached its budget of 300k tokens. Start a new chat to go on.',
  finished: 'The project lead stopped.',
  failed: 'The project lead stopped with an error.',
  'server-stop': 'The app stopped.',
};

/** ADR-0043: the chat could not be placed in its project's VM; `reason` is the app's sentence. */
class VmUnavailableError extends Error {}

/** A chat's VM hold that is kept because its agent was not confirmed stopped (ADR-0043). */
interface UnconfirmedStop {
  project: ProjectRef;
  /** The agent's place in the VM; undefined when only the checkout is left. */
  spec: AgentVmSpec | undefined;
  checkedOut: boolean;
  /** A stop attempt is queued or running. */
  retrying: boolean;
}

const FAILURE_MESSAGES: Readonly<Record<string, string>> = {
  'vm-unavailable': "The project's VM could not run the project lead.",
  'provider-unavailable': 'The provider could not start.',
  'unsafe-git-location': 'The project folder is in a place the provider cannot protect.',
  'sandbox-unavailable': 'The provider sandbox could not start.',
  'auto-mode-unavailable': 'The provider could not start.',
};

/** What `LeadChatToolInputs[name]` parses to. */
type LeadChatToolInput<N extends LeadChatToolName> = z.output<(typeof LeadChatToolInputs)[N]>;

/**
 * `LeadChatToolInputs` seen as one parser per name, each typed by its own output. Checked name by
 * name here, so `parseTool` needs no cast for a generic name.
 */
const PARSERS: { [N in LeadChatToolName]: z.ZodType<LeadChatToolInput<N>> } = LeadChatToolInputs;

interface Proposal {
  dto: LeadChatProposalDto;
  checked: CheckedProposal;
}

interface Session {
  id: string;
  project: ProjectRef;
  provider: ManagedProviderId;
  model: string | null;
  effort: LeadChatSessionDto['effort'];
  mode: LeadChatMode;
  status: LeadChatSessionStatus;
  failure: string | null;
  startedAt: string;
  adapter: ManagedExecutionAdapter;
  handle: ManagedAgentHandle | null;
  /** Set once the session is ending, so the pump's `finished` changes nothing. */
  ending: boolean;
  ledger: UsageLedger;
  used: number;
  lastActivity: number;
  proposals: Map<string, Proposal>;
  /** ADR-0047 §4: what the board tools keep for this chat: counts and Start cards. */
  board: BoardChatState;
  /** The repository map's commit, for `code_map` (the latest ready map when the chat started). */
  mapCommit: string | null;
  providerSessionId: string | null;
  /** ADR-0043: the chat's place in its project's VM, from the first message until it ends. */
  vm?: AgentVmSpec | undefined;
  /** ADR-0043: set once the chat made its read checkout, which `finish` then removes. */
  checkedOut?: boolean | undefined;
  /** ADR-0044 §8 step 3: the chat's session slot, from the first message until it has ended. */
  slot?: SessionSlot | undefined;
  /** The files attached to this chat, by id (ADR-0047 §1); their folder goes with the chat. */
  files: Map<string, ChatFile>;
  /** The one launch of this chat while it is starting; later first messages join it. */
  launching?: Promise<void> | undefined;
  /** The chat's event pump: settles when its stream has really ended (`endSlot` waits for it). */
  pumping?: Promise<void> | undefined;
}

interface Channel {
  listeners: Set<LeadChatListener>;
  buffer: { event: LeadChatStreamEvent; id: number }[];
  /** The session the buffer belongs to. */
  sessionId: string | null;
}

export function createLeadChatService(deps: LeadChatServiceDeps): LeadChatService {
  const { logger } = deps;
  const newId = deps.newId ?? (() => randomUUID());
  const idleMs = deps.idleMs ?? LEAD_CHAT_IDLE_MS;
  const budgetLimit = deps.budgetTokens ?? LEAD_CHAT_BUDGET_TOKENS;
  const boardTools = createBoardTools({
    board: deps.board,
    lead: deps.lead,
    playbooksOf: deps.playbooksOf,
    leadActive: deps.leadActive,
    queueStart: deps.queueStart,
    ...(deps.capacityWords !== undefined && { capacityWords: deps.capacityWords }),
    now: deps.now,
    newId,
    logger,
  });
  const sessions = new Map<string, Session>();
  /**
   * ADR-0043: the VM steps of a project's chats (checkout, stop, drop) run one after another, so a
   * replaced chat's removal of the checkout can never undo the new chat's.
   */
  const vmChain = new Map<string, Promise<unknown>>();
  const vmPending = new Set<Promise<unknown>>();
  /**
   * ADR-0043: chats whose agent was not confirmed stopped, by chat id. Each keeps its hold on the VM
   * (`vmInUse`) and its checkout, and is stopped again on every sweep until it is confirmed.
   */
  const unconfirmed = new Map<string, UnconfirmedStop>();
  const scheduler = deps.sessions ?? createSessionScheduler({ logger });
  /** Slots of chats that ended while their agent was not confirmed stopped, by chat id. */
  const slotsAwaitingStop = new Map<string, SessionSlot>();
  const channels = new Map<string, Channel>();
  let seq = 0;
  let closed = false;
  // Chats do not outlive the server: files left by a crash are not any chat's.
  if (deps.attachmentsDir !== undefined) void removeChatFiles(deps.attachmentsDir);

  const sweepMs = deps.sweepIntervalMs === undefined ? DEFAULT_SWEEP_MS : deps.sweepIntervalMs;
  const timer = sweepMs === null ? undefined : setInterval(() => sweep(), sweepMs);
  timer?.unref?.();

  function channel(projectId: string): Channel {
    let c = channels.get(projectId);
    if (c === undefined) {
      c = { listeners: new Set(), buffer: [], sessionId: null };
      channels.set(projectId, c);
    }
    return c;
  }

  function emit(projectId: string, event: LeadChatStreamEvent): void {
    const c = channel(projectId);
    const id = ++seq;
    c.buffer.push({ event, id });
    if (c.buffer.length > REPLAY_LIMIT) c.buffer.splice(0, c.buffer.length - REPLAY_LIMIT);
    for (const listener of c.listeners) {
      try {
        listener(event, id);
      } catch (error) {
        logger.log('warn', 'lead chat listener failed', errorFields(error));
      }
    }
  }

  function dto(s: Session): LeadChatSessionDto {
    return {
      id: s.id,
      projectId: s.project.id,
      provider: s.provider,
      model: s.model,
      effort: s.effort,
      mode: s.mode,
      status: s.status,
      failure: s.failure,
      budget: { used: s.used, limit: budgetLimit },
      startedAt: s.startedAt,
    };
  }

  function setStatus(s: Session, status: LeadChatSessionStatus): void {
    if (s.status === status) return;
    s.status = status;
    emit(s.project.id, { type: 'status', session: dto(s) });
  }

  function projectOrThrow(projectId: string): ProjectRef {
    const project = deps.projectOf(projectId);
    if (project === undefined) throw notFound(`Project ${projectId} not found`);
    return project;
  }

  function sessionOrThrow(projectId: string): Session {
    const s = sessions.get(projectId);
    if (s === undefined) throw notFound('There is no project lead chat for this project');
    return s;
  }

  function parse<T>(
    schema: { safeParse(v: unknown): { success: true; data: T } | { success: false } },
    body: unknown,
  ): T {
    const parsed = schema.safeParse(body);
    if (!parsed.success) throw new HttpError(400, 'invalid_request', 'The request is not valid');
    return parsed.data;
  }

  /** Ends a session: aborts its agent, tells the stream, forgets everything about it. */
  function finish(s: Session, reason: LeadChatEndReason, failure: string | null = null): void {
    if (s.ending) return;
    s.ending = true;
    if (sessions.get(s.project.id) === s) sessions.delete(s.project.id);
    try {
      s.handle?.abort();
    } catch (error) {
      logger.log('warn', 'lead chat abort failed', errorFields(error));
    }
    // ADR-0043: the chat's agent in the VM is stopped and its checkout removed, once.
    releaseVm(s);
    // ADR-0044 §8 step 3: a chat still waiting for a slot never starts; one that has a slot gives
    // it back once its stop is confirmed.
    scheduler.cancel(s.id);
    endSlot(s);
    s.failure = failure;
    setStatus(s, failure !== null ? 'failed' : 'ended');
    emit(s.project.id, { type: 'ended', reason, message: failure ?? END_MESSAGES[reason] });
    // The replay buffer holds the chat's text: it goes with the session.
    const c = channel(s.project.id);
    if (c.sessionId === s.id) {
      c.buffer.length = 0;
      c.sessionId = null;
    }
    s.proposals.clear();
    s.board.cards.clear();
    if (deps.attachmentsDir !== undefined && s.files.size > 0) {
      void removeChatFiles(join(deps.attachmentsDir, s.id));
    }
    s.files.clear();
    logger.log('info', 'lead chat session ended', {
      projectId: s.project.id,
      sessionId: s.id,
      reason,
      budgetTokens: s.used,
    });
  }

  /** A VM step of the project's chats, run after the earlier ones (see `vmChain`). */
  function inVmChain<T>(projectId: string, step: () => Promise<T>): Promise<T> {
    const before = vmChain.get(projectId) ?? Promise.resolve();
    const run = before.then(step);
    // The chain carries on whether this step worked or not.
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    vmChain.set(projectId, settled);
    vmPending.add(settled);
    void settled.finally(() => {
      vmPending.delete(settled);
      if (vmChain.get(projectId) === settled) vmChain.delete(projectId);
    });
    return run;
  }

  /** A VM step nobody waits for: a failure is logged. */
  function vmStep(projectId: string, step: () => Promise<void>): void {
    inVmChain(projectId, step).catch((error: unknown) => {
      logger.log('warn', 'lead chat vm step failed', { projectId, ...errorFields(error) });
    });
  }

  /**
   * ADR-0043: stops the chat's agent in its VM, then removes its checkout. Once per chat. When the
   * agent is not confirmed stopped, the chat keeps its hold and its checkout, no agent of the
   * project starts, and every sweep asks again (`retryUnconfirmed`).
   */
  function releaseVm(s: Session): void {
    const vm = deps.vm;
    if (vm === undefined) return;
    const spec = s.vm;
    const checkedOut = s.checkedOut === true;
    s.vm = undefined;
    s.checkedOut = false;
    if (spec === undefined && !checkedOut) return;
    const hold: UnconfirmedStop = { project: s.project, spec, checkedOut, retrying: true };
    // Counted as held from now: a stop that is under way is not yet a confirmed one.
    unconfirmed.set(s.id, hold);
    stopHold(s.id, hold);
  }

  /**
   * The chat's slot frees when its agent has really ended: its stream is over (asking it to stop
   * is not enough) and, in a VM, its stop is confirmed (`stopHold`).
   */
  function endSlot(s: Session): void {
    const slot = s.slot;
    if (slot === undefined) return;
    s.slot = undefined;
    // `pump` never rejects: it ends when the stream does, or when it failed.
    void (s.pumping ?? Promise.resolve()).then(() => {
      if (unconfirmed.has(s.id)) slotsAwaitingStop.set(s.id, slot);
      else slot.release();
    });
  }

  /** One attempt to stop a chat's agent and, once it is confirmed gone, drop its checkout. */
  function stopHold(chatId: string, hold: UnconfirmedStop): void {
    const vm = deps.vm;
    if (vm === undefined) return;
    hold.retrying = true;
    vmStep(hold.project.id, async () => {
      let stopped = true;
      try {
        if (hold.spec !== undefined) stopped = (await vm.runtime.stop(hold.spec)).stopped;
      } catch (error) {
        stopped = false;
        logger.log('warn', 'lead chat vm stop failed', {
          projectId: hold.project.id,
          ...errorFields(error),
        });
      } finally {
        hold.retrying = false;
      }
      if (!stopped) {
        logger.log('error', 'lead chat agent in its vm not confirmed stopped', {
          projectId: hold.project.id,
        });
        return;
      }
      // Files under an agent that may still run stay until it is confirmed gone.
      unconfirmed.delete(chatId);
      slotsAwaitingStop.get(chatId)?.release();
      slotsAwaitingStop.delete(chatId);
      if (hold.checkedOut) await vm.dropCheckout(hold.project);
    });
  }

  /** Asks again for every chat whose agent was not confirmed stopped and is not being stopped now. */
  function retryUnconfirmed(): void {
    // The retry is the VM runtime's (one registry for runs and chats); a hold here learns its answer.
    deps.vm?.runtime.retryUnconfirmed();
    for (const [chatId, hold] of unconfirmed) {
      if (!hold.retrying) stopHold(chatId, hold);
    }
  }

  /** A chat's agent, or any turn of the project the VM runtime knows of, not confirmed stopped. */
  function stopUnconfirmed(projectId: string): boolean {
    for (const hold of unconfirmed.values()) if (hold.project.id === projectId) return true;
    return deps.vm?.runtime.stopUnconfirmed(projectId) === true;
  }

  /**
   * ADR-0043: where the chat works when its project has a VM: a read checkout of the project's
   * HEAD in the VM folder, with the VM running and the chat's own config folder made. Throws
   * `VmUnavailableError` (the app's own sentence) when any step fails: the chat never runs on the
   * host instead.
   */
  async function placeInVm(s: Session, vm: LeadChatVm): Promise<string> {
    if (s.adapter.capabilities.projectVm !== true) {
      throw new VmUnavailableError(vmProviderLine(s.provider));
    }
    let cwd: string;
    try {
      cwd = (
        await inVmChain(s.project.id, () => {
          // After the earlier chats' stops (the chain): an agent not confirmed gone blocks this one.
          if (stopUnconfirmed(s.project.id)) {
            retryUnconfirmed();
            throw new VmUnavailableError(STOP_UNCONFIRMED_REASON);
          }
          return vm.checkout(s.project);
        })
      ).cwd;
    } catch (error) {
      if (error instanceof VmUnavailableError) throw error;
      logger.log('warn', 'lead chat checkout failed', {
        projectId: s.project.id,
        ...errorFields(error),
      });
      throw new VmUnavailableError("The project's files could not be prepared in its VM folder.");
    }
    s.checkedOut = true;
    if (s.ending) {
      releaseVm(s);
      throw new VmUnavailableError('This chat has ended.');
    }
    let prepared: Awaited<ReturnType<LeadChatVm['runtime']['prepare']>>;
    try {
      prepared = await vm.runtime.prepare({ projectId: s.project.id, agentRunId: s.id });
    } catch (error) {
      logger.log('warn', 'lead chat vm prepare failed', {
        projectId: s.project.id,
        ...errorFields(error),
      });
      throw new VmUnavailableError("The project's VM could not be prepared.");
    }
    if (!prepared.ok) throw new VmUnavailableError(prepared.reason);
    s.vm = prepared.vm;
    // Held by the chat now (`vmInUse`): the start's lease on the VM ends.
    prepared.release();
    if (s.ending) {
      releaseVm(s);
      throw new VmUnavailableError('This chat has ended.');
    }
    return cwd;
  }

  function touch(s: Session): void {
    s.lastActivity = deps.now().getTime();
  }

  // ---------------------------------------------------------------- tools

  async function proposeTool(
    s: Session,
    kind: LeadChatProposalKind,
    input: { slug: string; content: string; replace?: boolean | undefined },
  ): Promise<string> {
    const replace = input.replace === true;
    let checked: CheckedProposal;
    try {
      checked = await checkProposal(deps, s.project, {
        kind,
        slug: input.slug,
        content: input.content,
        replace,
      });
    } catch (error) {
      throw new Error(problemOf(error), { cause: error });
    }
    const proposal: Proposal = {
      checked,
      dto: {
        id: newId(),
        kind,
        slug: checked.slug,
        path: checked.path,
        content: checked.content,
        replace: replace && checked.exists,
        state: 'pending',
        problem: null,
      },
    };
    if (s.mode === 'approve') {
      s.proposals.set(proposal.dto.id, proposal);
      emit(s.project.id, { type: 'proposal', proposal: { ...proposal.dto } });
      logger.log('info', 'lead chat proposal shown', {
        projectId: s.project.id,
        sessionId: s.id,
        kind,
      });
      return `Proposal for ${checked.path} shown to the owner; wait for their decision.`;
    }
    // Auto (ADR-0035 §5): the owner's switch is the action; written at once through the writer.
    const ok = await write(s, proposal, 'written');
    s.proposals.set(proposal.dto.id, proposal);
    emit(s.project.id, { type: 'proposal', proposal: { ...proposal.dto } });
    return ok
      ? `Written ${checked.path} (Auto mode). It is not committed; the owner commits it.`
      : `Writing ${checked.path} failed: ${proposal.dto.problem ?? 'unknown problem'}`;
  }

  /** Writes through the ADR-0018 writer; sets the proposal's state. */
  async function write(
    s: Session,
    proposal: Proposal,
    success: 'applied' | 'written',
  ): Promise<boolean> {
    const { checked } = proposal;
    try {
      await writeProposal(deps, s.project, {
        kind: checked.kind,
        slug: checked.slug,
        request: checked.request,
        replace: proposal.dto.replace,
      });
      proposal.dto.state = success;
      proposal.dto.problem = null;
      logger.log('info', 'lead chat proposal written', {
        projectId: s.project.id,
        sessionId: s.id,
        kind: checked.kind,
      });
      return true;
    } catch (error) {
      proposal.dto.state = 'failed';
      proposal.dto.problem = problemOf(error);
      logger.log('warn', 'lead chat proposal not written', {
        projectId: s.project.id,
        sessionId: s.id,
        kind: checked.kind,
        ...errorFields(error),
      });
      return false;
    }
  }

  /**
   * `update_notes` (ADR-0047 §3): the lead's own changes to its notes, all or none, through the
   * repository and its caps. Works with the standing lead off too: the notes are the lead's
   * either way, and the owner can read, edit and delete them on the Lead page. The chat may not
   * replace or remove a note the owner wrote (the repository would turn it into the lead's), so
   * such a change is refused before anything is written; the check and the write run with no
   * await between them. The reply lists the notes as they are now, so a chat that lasts while
   * turns and the owner change the notes stays in step. Log lines carry counts and codes only.
   */
  function updateNotes(s: Session, input: { noteUpdates: readonly NoteUpdate[] }): string {
    const lead = deps.lead.leads.ensure(s.project.id);
    const base = { projectId: s.project.id, sessionId: s.id, changes: input.noteUpdates.length };
    for (const update of input.noteUpdates) {
      if (update.op === 'add') continue;
      if (deps.lead.notes.get(lead.id, update.noteId)?.author === 'owner') {
        logger.log('info', 'lead chat notes refused', { ...base, code: 'owner-note' });
        throw new Error(
          `The note changes were refused: note ${update.noteId} was written by the owner, and only the owner changes it. Nothing changed. Add a new note instead, or ask the owner to edit it.`,
        );
      }
    }
    let applied;
    try {
      applied = deps.lead.notes.apply(lead.id, input.noteUpdates);
    } catch (error) {
      const code = error instanceof DbError ? error.code : 'unexpected';
      logger.log('info', 'lead chat notes refused', { ...base, code });
      if (error instanceof DbError && error.code === 'invalid_input') {
        throw new Error(
          `The note changes were refused: a change breaks a rule of the notes (at most ${PROJECT_LEAD_MAX_NOTES} notes, ${PROJECT_LEAD_MAX_NOTES_BYTES / 1024} KiB together, each note at most ${PROJECT_LEAD_NOTE_MAX_CHARS} characters). Nothing changed; shorten or remove notes and call update_notes again.`,
          { cause: error },
        );
      }
      // Never the database's own words to the model: a fixed sentence, the code in the log.
      throw new Error('The notes could not be changed. Nothing changed.', { cause: error });
    }
    logger.log('info', 'lead chat notes updated', {
      ...base,
      skipped: applied.skipped,
      notes: applied.notes.length,
    });
    const done = input.noteUpdates.length - applied.skipped;
    const parts = [
      `Notes updated: ${done} change${done === 1 ? '' : 's'} applied`,
      `${applied.notes.length} note${applied.notes.length === 1 ? '' : 's'} now`,
    ];
    if (applied.skipped > 0)
      parts.push(`${applied.skipped} skipped because that note no longer exists`);
    const current =
      applied.notes.length === 0 ? ['- nothing'] : applied.notes.map((note) => noteLine(note));
    return capAnswer(
      [
        `${parts.join(', ')}.`,
        'The notes now (noteId, then the text as a quoted string):',
        ...current,
      ].join('\n'),
      NOTES_ANSWER_BYTES,
      NOTES_CUT_NOTE,
    );
  }

  /** The chat's side of the board tools: what to show the owner when one of them acts. */
  function boardContext(s: Session): BoardToolContext {
    return {
      projectId: s.project.id,
      sessionId: s.id,
      state: s.board,
      action: (action) => emit(s.project.id, { type: 'board', action }),
      card: (card) => emit(s.project.id, { type: 'start-card', card }),
    };
  }

  async function tool(s: Session, name: LeadChatToolName, raw: unknown): Promise<string> {
    if (!isLeadChatTool(name)) throw new Error("The project lead's chat cannot use this tool.");
    if (s.ending) throw new Error('This chat has ended.');
    touch(s);
    // The adapters offer the schemas' shapes only; the refinements are checked here (core's
    // `LeadChatToolHandler` contract). Each case parses with its own schema, so its input is typed.
    switch (name) {
      case 'ticket_status':
        return ticketStatusAnswer(deps, s.project.id, parseTool(name, raw).ticketKey);
      case 'project_info':
        parseTool(name, raw);
        return projectInfoAnswer(deps, s.project);
      case 'code_map': {
        parseTool(name, raw);
        const source = deps.codeMap;
        if (source === undefined) throw new Error('The code map is switched off.');
        return codeMapToolReply(source, s.project.id, s.mapCommit, raw);
      }
      case 'propose_skill':
        return proposeTool(s, 'skill', parseTool(name, raw));
      case 'propose_agent':
        return proposeTool(s, 'agent', parseTool(name, raw));
      case 'update_notes':
        return updateNotes(s, parseTool(name, raw));
      case 'create_ticket':
      case 'update_ticket':
      case 'move_ticket':
      case 'comment_ticket':
      case 'ask_owner':
      case 'queue_ticket':
        return boardTools.run(boardContext(s), name, parseTool(name, raw));
      default:
        // `view_playbook` and `propose_workflow_change` (ADR-0047 §6) are offered by core's list but
        // answered by a later phase of 0.7.0; until then the chat says so, and nothing happens.
        logger.log('info', 'lead chat tool not available', {
          projectId: s.project.id,
          sessionId: s.id,
          tool: name,
        });
        throw new Error(`The tool ${name} is not available in this version yet.`);
    }
  }

  function parseTool<N extends LeadChatToolName>(name: N, raw: unknown): LeadChatToolInput<N> {
    const schema = PARSERS[name];
    const parsed = schema.safeParse(raw);
    if (!parsed.success) {
      const issues = parsed.error.issues
        .slice(0, 3)
        .map((i) => `${i.path.length > 0 ? i.path.join('.') : 'input'}: ${i.message}`)
        .join('; ');
      throw new Error(`Invalid input for ${name}: ${issues}`);
    }
    return parsed.data;
  }

  // ---------------------------------------------------------------- the agent

  function onEvent(s: Session, event: ManagedAgentEvent, record: (e: ManagedAgentEvent) => void) {
    if (s.ending) return;
    touch(s);
    record(event);
    switch (event.type) {
      case 'started':
        s.providerSessionId = event.providerSessionId;
        if (event.model !== null) s.model = event.model;
        return;
      case 'activity':
        emit(s.project.id, { type: 'activity', summary: event.summary.slice(0, 300) });
        setStatus(s, 'working');
        return;
      case 'tool-use':
        return;
      case 'usage': {
        s.ledger = recordUsage(s.ledger, s.id, s.provider, event.messageId, event.tokens);
        s.used = agentBudgetUsage(s.ledger, s.id).used;
        if (isOverBudget(s.used, budgetLimit)) finish(s, 'budget');
        return;
      }
      case 'lead-text':
        if (event.text.trim() === '') return;
        emit(s.project.id, { type: 'text', full: event.text });
        setStatus(s, 'ready');
        return;
      case 'finished':
        if (event.outcome === 'error') {
          finish(s, 'failed', FAILURE_MESSAGES[event.failure ?? ''] ?? END_MESSAGES.failed);
        } else finish(s, 'finished');
        return;
    }
  }

  /**
   * ADR-0032 §5: Codex's usage enters the database through the pipeline; Claude's from files on
   * the host. ADR-0043 §6: a chat in the project's VM has its usage from the stream too (the host
   * reads no file of its config folder).
   */
  function usageRecorder(s: Session): (event: ManagedAgentEvent) => void {
    const ingest = deps.ingestManaged;
    const fromStream = SELF_RECORDED_USAGE.has(s.provider) || s.vm !== undefined;
    if (ingest === undefined || !fromStream) return () => undefined;
    return (event) => {
      if (event.type !== 'started' && event.type !== 'usage') return;
      const observedAt = deps.now().toISOString();
      const sessionId = event.type === 'started' ? event.providerSessionId : s.providerSessionId;
      if (sessionId === null) return;
      const events =
        event.type === 'started'
          ? managedSessionEvents({
              provider: s.provider,
              providerSessionId: sessionId,
              observedAt,
              cwd: s.project.rootPath,
              model: event.model ?? s.model,
            })
          : [
              managedUsageEvent({
                provider: s.provider,
                providerSessionId: sessionId,
                observedAt,
                messageId: event.messageId,
                model: s.model,
                tokens: event.tokens,
              }),
            ];
      try {
        ingest(events);
      } catch (error) {
        logger.log('error', 'lead chat usage not recorded', {
          projectId: s.project.id,
          ...errorFields(error),
        });
      }
    };
  }

  async function pump(s: Session, handle: ManagedAgentHandle): Promise<void> {
    const record = usageRecorder(s);
    try {
      for await (const event of handle.events) onEvent(s, event, record);
    } catch (error) {
      logger.log('error', 'lead chat pump failed', errorFields(error));
      finish(s, 'failed', END_MESSAGES.failed);
      return;
    }
    // The stream ended without `finished` (it should not): the chat cannot go on.
    if (!s.ending) finish(s, 'finished');
  }

  /** An answer that cannot be read counts as "has a VM": the chat is then refused, not run on the host. */
  function vmPlacementChanged(projectId: string, placedInVm: boolean): boolean {
    let uses: boolean;
    try {
      uses = deps.vm?.runtime.usesVm(projectId) === true;
    } catch (error) {
      logger.log('warn', 'lead chat vm placement unreadable', { projectId, ...errorFields(error) });
      uses = true;
    }
    return uses !== placedInVm;
  }

  /** ADR-0047 §3: the lead's switch and notes, read when the chat's first message starts it. */
  function briefOf(projectId: string): LeadChatBriefInput {
    const lead = deps.lead.leads.get(projectId);
    return {
      leadEnabled: lead?.enabled === true,
      notes: lead === undefined ? [] : deps.lead.notes.list(lead.id),
    };
  }

  async function launch(s: Session, prompt: string): Promise<void> {
    const adapter = s.adapter;
    // ADR-0043: a project with a VM chats in it, in a checkout inside its VM folder.
    const vm = deps.vm;
    const cwd =
      vm !== undefined && vm.runtime.usesVm(s.project.id)
        ? await placeInVm(s, vm)
        : s.project.rootPath;
    const spec: ManagedAgentSpec = {
      agentRunId: s.id,
      kind: 'assistant',
      cwd,
      prompt: leadChatFirstPrompt(briefOf(s.project.id), prompt),
      model: s.model,
      effort: s.effort,
      title: LEAD_CHAT_SESSION_TITLE,
      leadChatTools: (name, input) => tool(s, name, input),
    };
    // The chat's own folder of attached files, readable without asking (the host only: a VM
    // chat takes no files, see `attach`).
    if (deps.attachmentsDir !== undefined && s.vm === undefined) {
      spec.readOnlyDirs = [join(deps.attachmentsDir, s.id)];
    }
    if (s.vm !== undefined) spec.vm = s.vm;
    const source = deps.codeMap;
    if (source !== undefined) {
      s.mapCommit = source.summary(s.project.id).manifest?.commit ?? null;
      const repoMap = repoMapText(source, s.project.id, s.mapCommit, {});
      if (repoMap !== undefined) spec.repoMap = repoMap;
    }
    if (adapter.capabilities.denyRead) spec.denyRead = [...(await deps.denyRead())];
    if (s.ending) {
      releaseVm(s);
      return;
    }
    // ADR-0044 §8 step 3: the chat waits for a session slot, `starting`, behind older launches. Its
    // end (`finish`) cancels the wait.
    const ticket = scheduler.acquire({ class: 'root', key: s.id });
    const slot = ticket.slot ?? (await ticket.granted);
    if (slot === null || s.ending) {
      slot?.release();
      releaseVm(s);
      return;
    }
    s.slot = slot;
    // ADR-0043: the placement was decided before several awaits. A VM that appeared or went
    // meanwhile must not leave the chat on the host: the start is refused instead.
    if (vmPlacementChanged(s.project.id, s.vm !== undefined)) {
      releaseVm(s);
      throw new VmUnavailableError(VM_CHANGED_REASON);
    }
    const handle = adapter.start(spec, {
      requestPermission: () => {
        logger.log('info', 'lead chat tool use denied', {
          projectId: s.project.id,
          sessionId: s.id,
        });
        return Promise.resolve({ allow: false, message: LEAD_CHAT_READ_ONLY_MESSAGE });
      },
    });
    s.handle = handle;
    s.pumping = pump(s, handle);
  }

  // ---------------------------------------------------------------- API

  function sweep(): void {
    retryUnconfirmed();
    const now = deps.now().getTime();
    for (const s of [...sessions.values()]) {
      if (now - s.lastActivity >= idleMs) finish(s, 'idle');
    }
  }

  return {
    async start(projectId, body) {
      if (closed) throw new HttpError(503, 'shutting_down', 'The app is stopping');
      const project = projectOrThrow(projectId);
      const request = parse(LeadChatStartRequestSchema, body);
      const adapter = deps.adapters.get(request.provider);
      if (adapter === undefined) {
        throw new HttpError(409, 'provider_unavailable', 'This provider is not set up here');
      }
      if (!adapter.capabilities.leadTools) {
        throw new HttpError(
          409,
          'provider_unavailable',
          "This provider cannot offer the project lead's chat tools",
        );
      }
      // ADR-0043: a project with a VM chats in it; a provider that cannot run there is refused
      // here, never run on the host.
      if (deps.vm?.runtime.usesVm(projectId) === true && adapter.capabilities.projectVm !== true) {
        throw new HttpError(
          409,
          'provider_unavailable',
          "This provider cannot run inside the project's VM yet",
        );
      }
      // A project whose folder was moved or deleted: the provider cannot start there, and the SDK's
      // own error for a missing folder is misleading ("binary failed to launch").
      if (!(await isFolder(project.rootPath))) {
        throw new HttpError(
          409,
          'project_folder_missing',
          "The project's folder was not found. It may have been moved or deleted.",
        );
      }
      const available = await deps.checkProvider(request.provider);
      if (!available.ok) {
        throw new HttpError(409, 'provider_unavailable', available.reason.slice(0, 300));
      }
      // The awaits above leave room for a folder change (ADR-0036): its hook ends the chat that is
      // open then, and a start still waiting has none to end. Nothing awaits from here to
      // `sessions.set`, so a root seen now is the root this chat is installed with. A changed
      // root is refused, not followed: the checks above were made for the old folder.
      const latest = projectOrThrow(projectId);
      if (latest.rootPath !== project.rootPath) {
        throw new HttpError(
          409,
          'project_folder_changed',
          "The project's folder changed while the chat was starting. Start it again.",
        );
      }
      const previous = sessions.get(projectId);
      if (previous !== undefined) finish(previous, 'replaced');
      const s: Session = {
        id: newId(),
        project,
        provider: request.provider,
        // ADR-0035 §2: `sonnet` for Claude by default; Codex's own default otherwise.
        model: request.model ?? (request.provider === 'claude-code' ? 'sonnet' : null),
        effort: request.effort,
        mode: request.mode,
        status: 'ready',
        failure: null,
        startedAt: deps.now().toISOString(),
        adapter,
        handle: null,
        ending: false,
        ledger: EMPTY_LEDGER,
        used: 0,
        lastActivity: deps.now().getTime(),
        proposals: new Map(),
        board: newBoardChatState(),
        mapCommit: null,
        providerSessionId: null,
        files: new Map(),
      };
      sessions.set(projectId, s);
      const c = channel(projectId);
      c.buffer.length = 0;
      c.sessionId = s.id;
      emit(projectId, { type: 'status', session: dto(s) });
      logger.log('info', 'lead chat session started', {
        projectId,
        sessionId: s.id,
        provider: s.provider,
        mode: s.mode,
      });
      return dto(s);
    },

    current(projectId) {
      return dto(sessionOrThrow(projectId));
    },

    async attach(projectId, upload) {
      const s = sessionOrThrow(projectId);
      const root = deps.attachmentsDir;
      const inVm = deps.vm?.runtime.usesVm(projectId) === true;
      if (root === undefined || inVm) {
        throw new HttpError(
          409,
          'attachments_unavailable',
          inVm
            ? "Files cannot be attached to a chat that runs in the project's VM yet."
            : 'This server does not take files in the chat.',
        );
      }
      touch(s);
      const file = await storeChatFile(join(root, s.id), s.files, upload);
      // Sizes only: never the name or the content.
      logger.log('info', 'lead chat file attached', { projectId, sizeBytes: file.sizeBytes });
      return { id: file.id, name: file.name, mimeType: file.mimeType, sizeBytes: file.sizeBytes };
    },

    async send(projectId, body) {
      const s = sessionOrThrow(projectId);
      const request = parse(LeadChatMessageRequestSchema, body);
      // The files go to the lead as read-only paths after the owner's words.
      const carried = request.attachmentIds?.map((id) => {
        const file = s.files.get(id);
        if (file === undefined) {
          throw new HttpError(
            400,
            'unknown_attachment',
            'A file in this message is not in this chat',
          );
        }
        return file;
      });
      const text =
        `${request.text}${carried === undefined ? '' : `\n\n${chatFilesBrief(carried)}`}`.trimEnd();
      touch(s);
      if (s.handle === null && s.launching === undefined) {
        // The agent starts with the owner's first message, so an opened panel costs nothing. One
        // launch per chat: a message that arrives meanwhile joins it (below).
        setStatus(s, 'starting');
        try {
          s.launching = launch(s, text);
          await s.launching;
        } catch (error) {
          logger.log('warn', 'lead chat start failed', { projectId, ...errorFields(error) });
          if (error instanceof VmUnavailableError) {
            // The app's own sentence (a VM step failed): the chat says why, and never ran.
            finish(s, 'failed', error.message);
            throw new HttpError(409, 'vm_unavailable', error.message);
          }
          finish(s, 'failed', 'The project lead could not start.');
          throw new HttpError(409, 'assistant_failed', 'The project lead could not start');
        } finally {
          s.launching = undefined;
        }
      } else {
        // Joins the launch under way: its own message is the first prompt, this one follows it.
        if (s.launching !== undefined) await s.launching.catch(() => undefined);
        if (s.ending || s.handle === null) {
          throw new HttpError(409, 'assistant_ended', 'The project lead chat has ended');
        }
        try {
          await s.handle.send(text);
        } catch (error) {
          logger.log('warn', 'lead chat message not delivered', {
            projectId,
            ...errorFields(error),
          });
          finish(s, 'failed', END_MESSAGES.failed);
          throw new HttpError(409, 'assistant_ended', 'The project lead chat has ended');
        }
      }
      if (!s.ending) setStatus(s, 'working');
      return dto(s);
    },

    setMode(projectId, body) {
      const s = sessionOrThrow(projectId);
      const { mode } = parse(LeadChatModeRequestSchema, body);
      if (s.mode !== mode) {
        s.mode = mode;
        emit(projectId, { type: 'status', session: dto(s) });
      }
      return dto(s);
    },

    end(projectId) {
      finish(sessionOrThrow(projectId), 'owner');
    },

    async apply(projectId, proposalId) {
      const s = sessionOrThrow(projectId);
      const proposal = s.proposals.get(proposalId);
      if (proposal === undefined) throw notFound('No such proposal in this chat');
      if (proposal.dto.state !== 'pending') {
        throw new HttpError(409, 'proposal_decided', 'This proposal was already decided');
      }
      touch(s);
      // A decision in flight: a second click finds it decided.
      proposal.dto.state = 'applied';
      const ok = await write(s, proposal, 'applied');
      emit(projectId, { type: 'proposal', proposal: { ...proposal.dto } });
      void tell(
        s,
        ok
          ? `The owner applied ${proposal.dto.path}.`
          : `The owner applied ${proposal.dto.path}, but writing it failed: ${proposal.dto.problem ?? 'unknown problem'}`,
      );
      return { ...proposal.dto };
    },

    discard(projectId, proposalId) {
      const s = sessionOrThrow(projectId);
      const proposal = s.proposals.get(proposalId);
      if (proposal === undefined) throw notFound('No such proposal in this chat');
      if (proposal.dto.state !== 'pending') {
        throw new HttpError(409, 'proposal_decided', 'This proposal was already decided');
      }
      touch(s);
      proposal.dto.state = 'discarded';
      emit(projectId, { type: 'proposal', proposal: { ...proposal.dto } });
      void tell(s, `The owner discarded ${proposal.dto.path}.`);
      return { ...proposal.dto };
    },

    async approveCard(projectId, cardId) {
      const s = sessionOrThrow(projectId);
      touch(s);
      const card = await boardTools.approve(boardContext(s), cardId);
      void tell(s, approvedLine(card));
      return card;
    },

    discardCard(projectId, cardId) {
      const s = sessionOrThrow(projectId);
      touch(s);
      const card = boardTools.discard(boardContext(s), cardId);
      void tell(s, `The owner discarded the Start card for ${card.ticketKey}.`);
      return card;
    },

    subscribe(projectId, listener, lastEventId) {
      const c = channel(projectId);
      const s = sessions.get(projectId);
      const first = c.buffer[0];
      const canReplay =
        s !== undefined &&
        c.sessionId === s.id &&
        lastEventId !== undefined &&
        first !== undefined &&
        lastEventId >= first.id - 1;
      let replay: { event: LeadChatStreamEvent; id: number }[];
      if (canReplay) {
        replay = c.buffer.filter((e) => e.id > lastEventId);
      } else {
        // A fresh connection: the current state, never the chat's history.
        replay = [{ event: { type: 'status', session: s === undefined ? null : dto(s) }, id: seq }];
        for (const p of s?.proposals.values() ?? []) {
          if (p.dto.state === 'pending') {
            replay.push({ event: { type: 'proposal', proposal: { ...p.dto } }, id: seq });
          }
        }
        for (const c of s?.board.cards.values() ?? []) {
          if (c.dto.state === 'pending') {
            replay.push({ event: { type: 'start-card', card: { ...c.dto } }, id: seq });
          }
        }
      }
      c.listeners.add(listener);
      return { replay, unsubscribe: () => c.listeners.delete(listener) };
    },

    vmInUse(projectId) {
      // A chat whose agent was not confirmed stopped keeps its hold on the VM until it is.
      if (stopUnconfirmed(projectId)) return true;
      const s = sessions.get(projectId);
      if (s === undefined || s.ending) return false;
      // From the first message (the agent is being placed) until the chat ends.
      return s.vm !== undefined || s.checkedOut === true || s.status === 'starting';
    },

    sweep,

    close() {
      closed = true;
      if (timer !== undefined) clearInterval(timer);
      for (const s of [...sessions.values()]) finish(s, 'server-stop');
    },

    async idle() {
      while (vmPending.size > 0) await Promise.allSettled([...vmPending]);
    },
  };

  /** A short note to the assistant about the owner's decision; lost when the chat has ended. */
  async function tell(s: Session, text: string): Promise<void> {
    if (s.ending || s.handle === null) return;
    try {
      await s.handle.send(text);
      setStatus(s, 'working');
    } catch (error) {
      logger.log('warn', 'lead chat note not delivered', {
        projectId: s.project.id,
        ...errorFields(error),
      });
    }
  }
}

async function isFolder(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}
