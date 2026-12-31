import type { z } from 'zod';
import {
  LEAD_CHAT_MAX_COMMENTS_PER_TICKET,
  LEAD_CHAT_MAX_TICKETS_PER_DAY,
  LEAD_CHAT_MAX_TICKETS_PER_SESSION,
  PROJECT_LEAD_MAX_OPEN_QUESTIONS,
  type LeadChatToolInputs,
  type LeadChatToolName,
  type TicketStage,
} from '@acp/core';
import type {
  LeadChatBoardActionDto,
  LeadChatStartCardDto,
  TicketCardDto,
  TicketCommentDto,
  TicketDto,
} from '@acp/core/api';
import { DbError, type ProjectLeadRepositories } from '@acp/db';
import type { BoardService } from '../board/service.js';
import { HttpError } from '../errors.js';
import { errorFields, type Logger } from '../logger.js';

/**
 * ADR-0047 §4 and §5: the board tools of the project lead's chat. Each one is a thin call into the
 * board's own functions or the lead's own tables, checked here against the rules of the ADR; the
 * model's text never grants anything. The chat has no run-scoped tool and starts nothing: a ticket
 * runs only after the owner's Approve of a Start card (the same as the Start click), or through a
 * start request the owner's standing consent made (ADR-0048 §6).
 *
 * Replies go to the model in plain words. Log lines carry ids, tool names and codes only, never a
 * ticket's text, a comment or a question.
 */

/** Most Start cards waiting for the owner in one chat. */
export const LEAD_CHAT_MAX_PENDING_CARDS = 10;
/** Most Start cards one chat may make in all, whatever their state (the Map never grows past it). */
export const LEAD_CHAT_MAX_CARDS_PER_SESSION = 50;

export interface BoardToolDeps {
  board: Pick<
    BoardService,
    | 'listTickets'
    | 'createTicket'
    | 'addLeadComment'
    | 'leadCreatedSince'
    | 'leadChangeTicket'
    | 'ticketCardOf'
    | 'checkStartable'
    | 'startTicket'
  >;
  lead: Pick<ProjectLeadRepositories, 'leads' | 'questions'>;
  /** The project's playbooks, for `queue_ticket`'s optional `playbook` (a name or an id). */
  playbooksOf: (projectId: string) => readonly { id: string; name: string }[];
  /**
   * Whether the project's standing lead serves it (the board's own test: on, dispatch on, a VM, no
   * flow issues): an Approve then makes a start request for the lead to admit; otherwise it is a
   * plain Start. Read again at Approve, so a change since the offer counts.
   */
  leadActive: (projectId: string) => boolean;
  /**
   * Makes the start request an Approve stands for (lead active). The caller wires the project's
   * lead and the request's origin (`chat`, ADR-0048 §1); a refusal is an `HttpError` or `DbError`.
   */
  queueStart: (projectId: string, ticketId: string) => { requestId: string };
  /** The capacity in words for a card (ADR-0048 §2); omitted: the card shows none. */
  capacityWords?: (projectId: string) => string | null;
  now: () => Date;
  newId: () => string;
  logger: Logger;
}

/** What a chat session keeps for the board tools; lives and ends with the session. */
export interface BoardChatState {
  /** Tickets this chat created (`LEAD_CHAT_MAX_TICKETS_PER_SESSION`). */
  created: number;
  /** Comments this chat added, by ticket id (`LEAD_CHAT_MAX_COMMENTS_PER_TICKET`). */
  comments: Map<string, number>;
  cards: Map<string, StartCard>;
}

export interface StartCard {
  dto: LeadChatStartCardDto;
  ticketId: string;
}

export function newBoardChatState(): BoardChatState {
  return { created: 0, comments: new Map(), cards: new Map() };
}

/** What the tools need from the chat session that calls them. */
export interface BoardToolContext {
  projectId: string;
  sessionId: string;
  state: BoardChatState;
  /** Tells the chat what a tool did (a short line with a link). */
  action: (action: LeadChatBoardActionDto) => void;
  /** Tells the chat a Start card is new or changed. */
  card: (card: LeadChatStartCardDto) => void;
}

export type BoardToolName =
  | 'create_ticket'
  | 'update_ticket'
  | 'move_ticket'
  | 'comment_ticket'
  | 'ask_owner'
  | 'queue_ticket';

export const BOARD_TOOL_NAMES: readonly BoardToolName[] = [
  'create_ticket',
  'update_ticket',
  'move_ticket',
  'comment_ticket',
  'ask_owner',
  'queue_ticket',
];

export function isBoardTool(name: LeadChatToolName): name is BoardToolName {
  return (BOARD_TOOL_NAMES as readonly string[]).includes(name);
}

/** A tool refusal: its message goes to the model as the tool's error. */
class Refusal extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** The stages where the chat may edit and move a ticket: no run, not finished. */
const EDITABLE_STAGES: ReadonlySet<TicketStage> = new Set(['BACKLOG', 'READY']);
const COLUMN_WORDS = { BACKLOG: 'Backlog', READY: 'Ready' } as const;

/** Start of the UTC day of `now`, for the per-day cap. */
function utcDayStart(now: Date): string {
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
  ).toISOString();
}

/** A title as compared for duplicates: trimmed, spaces collapsed, lower case. */
function normalized(text: string): string {
  return text.trim().replace(/\s+/g, ' ').toLowerCase();
}

/** The sentence a failed Approve shows the owner; the app's own words, never a database's. */
function problemOf(error: unknown, ticketKey: string): string {
  if (error instanceof Refusal || error instanceof HttpError) return error.message;
  if (error instanceof DbError && error.code === 'conflict') {
    return `${ticketKey} already waits to start.`;
  }
  return 'The ticket could not be started.';
}

/** The code logged for a failed Approve. */
function codeOf(error: unknown): string {
  if (error instanceof Refusal || error instanceof HttpError || error instanceof DbError) {
    return error.code;
  }
  return 'unexpected';
}

/** What core's `LeadChatToolInputs[name]` parses to (the service has already parsed it). */
export type BoardToolInput<N extends BoardToolName> = z.output<(typeof LeadChatToolInputs)[N]>;

export interface BoardTools {
  /** Runs one board tool; returns the text for the model, or throws a refusal's sentence. */
  run<N extends BoardToolName>(
    ctx: BoardToolContext,
    name: N,
    input: BoardToolInput<N>,
  ): Promise<string>;
  /** The owner's Approve of a card: the same as the Start click, or a start request. */
  approve(ctx: BoardToolContext, cardId: string): Promise<LeadChatStartCardDto>;
  /** The owner's Discard of a card. */
  discard(ctx: BoardToolContext, cardId: string): LeadChatStartCardDto;
}

export function createBoardTools(deps: BoardToolDeps): BoardTools {
  const { board, logger } = deps;

  /** The project's ticket by key. A key of another project is not found, as an unknown one. */
  function ticketOf(projectId: string, key: string): TicketCardDto {
    const found = board.ticketCardOf(projectId, { key });
    if (found === undefined)
      throw new Refusal('unknown-ticket', `There is no ticket ${key} in this project.`);
    return found;
  }

  function mustBeEditable(ticket: TicketCardDto): void {
    if (!EDITABLE_STAGES.has(ticket.stage)) {
      throw new Refusal(
        'not-editable',
        `${ticket.key} is not in Backlog or Ready (it has a run, or it is finished), so the chat cannot change it.`,
      );
    }
  }

  /** The app's own sentence for a board refusal; never a database's or an unknown error's words. */
  function asRefusal(error: unknown, tool: string, ctx: BoardToolContext): Error {
    if (error instanceof Refusal) return error;
    if (error instanceof HttpError) return new Refusal(error.code, error.message);
    logger.log('warn', 'lead chat board tool failed', {
      projectId: ctx.projectId,
      sessionId: ctx.sessionId,
      tool,
      code: error instanceof DbError ? error.code : 'unexpected',
      ...errorFields(error),
    });
    return new Error('The board could not do that. Nothing changed.', { cause: error });
  }

  function done(ctx: BoardToolContext, tool: BoardToolName, action: LeadChatBoardActionDto): void {
    ctx.action(action);
    logger.log('info', 'lead chat board tool done', {
      projectId: ctx.projectId,
      sessionId: ctx.sessionId,
      tool,
    });
  }

  /**
   * `create_ticket` runs one at a time per project (also across chats), so a cap or a duplicate
   * title is judged after the previous create finished. Two parallel calls at 19 of 20 cannot both
   * pass, and the same title sent twice makes one ticket.
   */
  const createQueues = new Map<string, Promise<unknown>>();
  function oneAtATime<T>(projectId: string, work: () => Promise<T>): Promise<T> {
    const result = (createQueues.get(projectId) ?? Promise.resolve()).then(work, work);
    const tail = result.catch(() => undefined);
    createQueues.set(projectId, tail);
    void tail.then(() => {
      if (createQueues.get(projectId) === tail) createQueues.delete(projectId);
    });
    return result;
  }

  function createTicket(
    ctx: BoardToolContext,
    input: BoardToolInput<'create_ticket'>,
  ): Promise<string> {
    return oneAtATime(ctx.projectId, async () => {
      if (ctx.state.created >= LEAD_CHAT_MAX_TICKETS_PER_SESSION) {
        throw new Refusal(
          'session-cap',
          `This chat has already created ${LEAD_CHAT_MAX_TICKETS_PER_SESSION} tickets, the most it may. Ask the owner to create more.`,
        );
      }
      const today = board.leadCreatedSince(ctx.projectId, utcDayStart(deps.now()));
      if (today.length >= LEAD_CHAT_MAX_TICKETS_PER_DAY) {
        throw new Refusal(
          'day-cap',
          `The project lead has created ${LEAD_CHAT_MAX_TICKETS_PER_DAY} tickets in this project today, the most it may. Try again tomorrow, or ask the owner.`,
        );
      }
      // A retried call (a lost reply, the same line sent twice) must not make a second ticket.
      const title = normalized(input.title);
      const same = today.find((t) => t.status === 'BACKLOG' && normalized(t.title) === title);
      if (same !== undefined) {
        throw new Refusal(
          'duplicate-title',
          `${same.key} already has this title. Use update_ticket or comment_ticket on it instead.`,
        );
      }
      // Reserved before the await, given back if the board refuses.
      ctx.state.created += 1;
      let ticket: TicketDto;
      try {
        ticket = await board.createTicket(
          ctx.projectId,
          {
            title: input.title,
            ...(input.type !== undefined && { type: input.type }),
            ...(input.description !== undefined && { description: input.description }),
            ...(input.labels !== undefined && { labels: input.labels }),
            ...(input.priority !== undefined && { priority: input.priority }),
          },
          'lead',
        );
      } catch (error) {
        ctx.state.created -= 1;
        throw error;
      }
      done(ctx, 'create_ticket', {
        kind: 'created',
        ticketKey: ticket.key,
        summary: `Created ${ticket.key}`,
      });
      return `Created ${ticket.key} in the Backlog. It starts nothing.`;
    });
  }

  function updateTicket(ctx: BoardToolContext, input: BoardToolInput<'update_ticket'>): string {
    const ticket = ticketOf(ctx.projectId, input.ticketKey);
    mustBeEditable(ticket);
    // The board refuses a rewrite of an owner's title or description (409 `owner_ticket`), and
    // writes the "Changed by the lead" note in the same transaction as the change.
    board.leadChangeTicket(ticket.id, {
      edit: {
        ...(input.title !== undefined && { title: input.title }),
        ...(input.description !== undefined && { description: input.description }),
        ...(input.labels !== undefined && { labels: input.labels }),
      },
    });
    done(ctx, 'update_ticket', {
      kind: 'updated',
      ticketKey: ticket.key,
      summary: `Updated ${ticket.key}`,
    });
    return `Updated ${ticket.key}.`;
  }

  function moveTicket(ctx: BoardToolContext, input: BoardToolInput<'move_ticket'>): string {
    const ticket = ticketOf(ctx.projectId, input.ticketKey);
    mustBeEditable(ticket);
    if (ticket.status === input.to) return `${ticket.key} is already in ${COLUMN_WORDS[input.to]}.`;
    board.leadChangeTicket(ticket.id, { move: input.to });
    done(ctx, 'move_ticket', {
      kind: 'moved',
      ticketKey: ticket.key,
      summary: `Moved ${ticket.key} to ${COLUMN_WORDS[input.to]}`,
    });
    return `Moved ${ticket.key} to ${COLUMN_WORDS[input.to]}.`;
  }

  function commentTicket(ctx: BoardToolContext, input: BoardToolInput<'comment_ticket'>): string {
    const ticket = ticketOf(ctx.projectId, input.ticketKey);
    const soFar = ctx.state.comments.get(ticket.id) ?? 0;
    if (soFar >= LEAD_CHAT_MAX_COMMENTS_PER_TICKET) {
      throw new Refusal(
        'comment-cap',
        `This chat has already added ${LEAD_CHAT_MAX_COMMENTS_PER_TICKET} comments to ${ticket.key}, the most it may.`,
      );
    }
    const comment: TicketCommentDto = board.addLeadComment(ticket.id, input.text);
    ctx.state.comments.set(ticket.id, soFar + 1);
    done(ctx, 'comment_ticket', {
      kind: 'commented',
      ticketKey: ticket.key,
      summary: `Commented on ${ticket.key}`,
    });
    return `Comment added to ${ticket.key} (${comment.id}).`;
  }

  function askOwner(ctx: BoardToolContext, input: BoardToolInput<'ask_owner'>): string {
    const ticket =
      input.ticketKey === undefined ? undefined : ticketOf(ctx.projectId, input.ticketKey);
    const lead = deps.lead.leads.ensure(ctx.projectId);
    const open = deps.lead.questions.list(lead.id, { state: 'open' });
    const wanted = normalized(input.question);
    if (open.some((q) => normalized(q.question) === wanted)) {
      throw new Refusal(
        'question-open',
        'This question is already open for the owner. Wait for the answer.',
      );
    }
    if (open.length >= PROJECT_LEAD_MAX_OPEN_QUESTIONS) {
      throw new Refusal(
        'questions-full',
        `${PROJECT_LEAD_MAX_OPEN_QUESTIONS} questions are already open. Ask in the chat itself, or wait for the owner to answer.`,
      );
    }
    try {
      deps.lead.questions.add(lead.id, {
        ticketId: ticket?.id ?? null,
        runId: null,
        askedByAgentRunId: null,
        recipient: 'owner',
        question: input.question,
      });
    } catch (error) {
      if (error instanceof DbError && error.code === 'invalid_input') {
        throw new Refusal(
          'question-refused',
          `The question was refused: it must be 1 to 1000 characters, and at most ${PROJECT_LEAD_MAX_OPEN_QUESTIONS} may be open. Nothing was stored.`,
        );
      }
      throw error;
    }
    done(ctx, 'ask_owner', {
      kind: 'asked',
      ticketKey: ticket?.key ?? null,
      summary:
        ticket === undefined
          ? 'Left the owner a question'
          : `Left the owner a question about ${ticket.key}`,
    });
    return 'The question is stored for the owner, who can answer it after this chat has ended.';
  }

  function resolvePlaybook(projectId: string, ref: string): { id: string; name: string } {
    const all = deps.playbooksOf(projectId);
    const wanted = ref.trim().toLowerCase();
    const found =
      all.find((p) => p.id === ref.trim()) ?? all.find((p) => p.name.toLowerCase() === wanted);
    if (found === undefined) {
      const names = all.map((p) => p.name).join(', ');
      throw new Refusal(
        'unknown-playbook',
        `There is no playbook "${ref.slice(0, 100)}" in this project.${names === '' ? '' : ` Playbooks: ${names}.`}`,
      );
    }
    return found;
  }

  function queueTicket(ctx: BoardToolContext, input: BoardToolInput<'queue_ticket'>): string {
    const ticket = ticketOf(ctx.projectId, input.ticketKey);
    if (ticket.stage !== 'READY') {
      throw new Refusal(
        'not-ready',
        ticket.stage === 'BACKLOG'
          ? `${ticket.key} is in the Backlog. Move it to Ready first, then offer to start it.`
          : `${ticket.key} cannot be started: it has a run, or it is finished.`,
      );
    }
    const leadOn = deps.leadActive(ctx.projectId);
    // The queue carries a ticket and run options, not a playbook: with the lead on it picks the
    // playbook when it starts the ticket (ADR-0046), so a choice here could not be kept.
    if (input.playbook !== undefined && leadOn) {
      throw new Refusal(
        'playbook-with-lead',
        'The standing lead is on, so it chooses the playbook when it starts the ticket. Offer the start without a playbook.',
      );
    }
    for (const card of ctx.state.cards.values()) {
      if (card.ticketId !== ticket.id) continue;
      if (card.dto.state === 'discarded') {
        throw new Refusal(
          'declined',
          `The owner declined to start ${ticket.key}. Ask them in the chat before offering it again.`,
        );
      }
      // Pending, being approved (`started` until the board answers) or waiting in the queue.
      if (card.dto.state !== 'failed') {
        throw new Refusal(
          'already-offered',
          `A Start card for ${ticket.key} already exists in this chat.`,
        );
      }
    }
    if (ctx.state.cards.size >= LEAD_CHAT_MAX_CARDS_PER_SESSION) {
      throw new Refusal(
        'cards-total',
        `This chat has already made ${LEAD_CHAT_MAX_CARDS_PER_SESSION} Start cards, the most it may. Ask the owner to start tickets.`,
      );
    }
    const pending = [...ctx.state.cards.values()].filter((c) => c.dto.state === 'pending').length;
    if (pending >= LEAD_CHAT_MAX_PENDING_CARDS) {
      throw new Refusal(
        'cards-full',
        `${LEAD_CHAT_MAX_PENDING_CARDS} Start cards already wait for the owner. Wait for their decisions.`,
      );
    }
    const playbook =
      input.playbook === undefined ? null : resolvePlaybook(ctx.projectId, input.playbook);
    const card: StartCard = {
      ticketId: ticket.id,
      dto: {
        id: deps.newId(),
        ticketKey: ticket.key,
        playbookId: playbook?.id ?? null,
        playbookName: playbook?.name ?? null,
        capacity: deps.capacityWords?.(ctx.projectId) ?? null,
        state: 'pending',
        requestId: null,
        runId: null,
        problem: null,
      },
    };
    ctx.state.cards.set(card.dto.id, card);
    ctx.card({ ...card.dto });
    logger.log('info', 'lead chat start card shown', {
      projectId: ctx.projectId,
      sessionId: ctx.sessionId,
      cardId: card.dto.id,
    });
    return `A Start card for ${ticket.key} is shown to the owner. Nothing starts until they approve it; wait for their decision.`;
  }

  function cardOf(ctx: BoardToolContext, cardId: string): StartCard {
    const card = ctx.state.cards.get(cardId);
    if (card === undefined)
      throw new HttpError(404, 'not_found', 'No such Start card in this chat');
    if (card.dto.state !== 'pending') {
      throw new HttpError(409, 'card_decided', 'This Start card was already decided');
    }
    return card;
  }

  type Handler<N extends BoardToolName> = (
    ctx: BoardToolContext,
    input: BoardToolInput<N>,
  ) => string | Promise<string>;
  const handlers: { [N in BoardToolName]: Handler<N> } = {
    create_ticket: createTicket,
    update_ticket: updateTicket,
    move_ticket: moveTicket,
    comment_ticket: commentTicket,
    ask_owner: askOwner,
    queue_ticket: queueTicket,
  };

  return {
    async run(ctx, name, input) {
      try {
        return await handlers[name](ctx, input);
      } catch (error) {
        const refusal = asRefusal(error, name, ctx);
        if (refusal instanceof Refusal) {
          logger.log('info', 'lead chat board tool refused', {
            projectId: ctx.projectId,
            sessionId: ctx.sessionId,
            tool: name,
            code: refusal.code,
          });
        }
        throw refusal;
      }
    },

    async approve(ctx, cardId) {
      const card = cardOf(ctx, cardId);
      // Decided before the first await: a second click finds it decided.
      card.dto.state = 'started';
      try {
        const ticket = board.ticketCardOf(ctx.projectId, { id: card.ticketId });
        if (ticket === undefined || ticket.stage !== 'READY') {
          throw new Refusal(
            'not-ready',
            `${card.dto.ticketKey} is not in Ready any more, so it cannot be started.`,
          );
        }
        if (deps.leadActive(ctx.projectId)) {
          // The standing lead took the project over since the offer: it chooses the playbook.
          if (card.dto.playbookId !== null) {
            throw new Refusal(
              'playbook-with-lead',
              'The standing lead serves this project now, so it chooses the playbook. Ask the chat to offer the start again without one.',
            );
          }
          // The start checks of the board's own Start that do not make a run; the same refusals.
          await board.checkStartable(card.ticketId);
          const { requestId } = deps.queueStart(ctx.projectId, card.ticketId);
          card.dto.state = 'queued';
          card.dto.requestId = requestId;
        } else {
          const started = await board.startTicket(
            card.ticketId,
            card.dto.playbookId === null ? {} : { playbookId: card.dto.playbookId },
          );
          if ('queued' in started) {
            // The standing lead took the project over between the two checks: it waits in the
            // queue (ADR-0048 §1), as an Approve with the lead on would.
            card.dto.state = 'queued';
            card.dto.requestId = started.request.id;
          } else {
            card.dto.runId = started.currentRun?.id ?? null;
          }
        }
        logger.log('info', 'lead chat start card approved', {
          projectId: ctx.projectId,
          sessionId: ctx.sessionId,
          cardId,
          state: card.dto.state,
        });
      } catch (error) {
        card.dto.state = 'failed';
        card.dto.problem = problemOf(error, card.dto.ticketKey).slice(0, 500);
        logger.log('warn', 'lead chat start card failed', {
          projectId: ctx.projectId,
          sessionId: ctx.sessionId,
          cardId,
          code: codeOf(error),
        });
      }
      ctx.card({ ...card.dto });
      return { ...card.dto };
    },

    discard(ctx, cardId) {
      const card = cardOf(ctx, cardId);
      card.dto.state = 'discarded';
      ctx.card({ ...card.dto });
      logger.log('info', 'lead chat start card discarded', {
        projectId: ctx.projectId,
        sessionId: ctx.sessionId,
        cardId,
      });
      return { ...card.dto };
    },
  };
}
