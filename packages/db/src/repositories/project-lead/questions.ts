import {
  PROJECT_LEAD_MAX_CLOSED_QUESTIONS,
  PROJECT_LEAD_MAX_OPEN_QUESTIONS,
  ProjectLeadAnswerTextSchema,
  ProjectLeadQuestionDeliverySchema,
  ProjectLeadQuestionRecipientSchema,
  ProjectLeadQuestionSchema,
  ProjectLeadQuestionTextSchema,
  type ProjectLeadQuestion,
  type ProjectLeadQuestionDelivery,
  type ProjectLeadQuestionRecipient,
  type ProjectLeadQuestionState,
} from '@acp/core';
import { DbError } from '../../errors.js';
import type { RepositoryContext } from '../../internal/context.js';
import { lazy } from '../../internal/lazy.js';
import { parseInput, parseStored } from '../../internal/validate.js';
import { guardWrite } from '../orchestration/shared.js';

export interface ProjectLeadQuestionInput {
  ticketId?: string | null;
  runId?: string | null;
  /** The agent run that asked, when known. */
  askedByAgentRunId?: string | null;
  recipient: ProjectLeadQuestionRecipient;
  question: string;
}

export interface ProjectLeadQuestionsRepository {
  /** Newest first. */
  list(leadId: string, options?: { state?: ProjectLeadQuestionState }): ProjectLeadQuestion[];
  get(leadId: string, questionId: string): ProjectLeadQuestion | undefined;
  /**
   * Stores an open question. `invalid_input` for text the contract refuses and when the lead
   * already has 20 open questions (nothing is dropped to make room); `not_found` for an unknown
   * lead, run or ticket.
   */
  add(leadId: string, input: ProjectLeadQuestionInput): ProjectLeadQuestion;
  /**
   * Records the answer to an open question: `resolved`, delivery `pending`. `conflict` when the
   * question is not open; `undefined` for an unknown question.
   */
  answer(leadId: string, questionId: string, answer: string): ProjectLeadQuestion | undefined;
  /** An open question nobody needs now: `cancelled`. `conflict` when it is not open. */
  cancel(leadId: string, questionId: string): ProjectLeadQuestion | undefined;
  /** Records whether an answer reached the agent that asked. */
  setDelivery(
    leadId: string,
    questionId: string,
    delivery: ProjectLeadQuestionDelivery,
  ): ProjectLeadQuestion | undefined;
  /** The owner deletes a stored question. True when one was removed. */
  remove(leadId: string, questionId: string): boolean;
}

interface QuestionDbRow {
  id: string;
  ticket_id: string | null;
  run_id: string | null;
  asked_by_agent_run_id: string | null;
  recipient: string;
  question: string;
  state: string;
  answer: string | null;
  delivery: string;
  created_at: string;
  answered_at: string | null;
}

const T = 'project_lead_questions';
const COLUMNS =
  'id, ticket_id, run_id, asked_by_agent_run_id, recipient, question, state, answer, delivery, created_at, answered_at';

function toQuestion(row: QuestionDbRow): ProjectLeadQuestion {
  return parseStored(
    ProjectLeadQuestionSchema,
    {
      id: row.id,
      ticketId: row.ticket_id,
      runId: row.run_id,
      askedByAgentRunId: row.asked_by_agent_run_id,
      recipient: row.recipient,
      question: row.question,
      state: row.state,
      answer: row.answer,
      delivery: row.delivery,
      createdAt: row.created_at,
      answeredAt: row.answered_at,
    },
    T,
    'row',
  );
}

export function createProjectLeadQuestionsRepository(
  ctx: RepositoryContext,
): ProjectLeadQuestionsRepository {
  const c = ctx.connection;
  const all = lazy(() =>
    c.prepare(`SELECT ${COLUMNS} FROM ${T} WHERE lead_id = ? ORDER BY created_at DESC, rowid DESC`),
  );
  const byState = lazy(() =>
    c.prepare(
      `SELECT ${COLUMNS} FROM ${T} WHERE lead_id = ? AND state = ? ORDER BY created_at DESC, rowid DESC`,
    ),
  );
  const one = lazy(() => c.prepare(`SELECT ${COLUMNS} FROM ${T} WHERE lead_id = ? AND id = ?`));
  const openCount = lazy(() =>
    c.prepare(`SELECT COUNT(*) AS n FROM ${T} WHERE lead_id = ? AND state = 'open'`),
  );
  const insert = lazy(() =>
    c.prepare(
      `INSERT INTO ${T} (id, lead_id, ticket_id, run_id, asked_by_agent_run_id, recipient, question, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ),
  );
  const resolve = lazy(() =>
    c.prepare(
      `UPDATE ${T} SET state = 'resolved', answer = ?, answered_at = ?
       WHERE lead_id = ? AND id = ? AND state = 'open'`,
    ),
  );
  const cancel = lazy(() =>
    c.prepare(
      `UPDATE ${T} SET state = 'cancelled' WHERE lead_id = ? AND id = ? AND state = 'open'`,
    ),
  );
  const delivery = lazy(() =>
    c.prepare(`UPDATE ${T} SET delivery = ? WHERE lead_id = ? AND id = ?`),
  );
  const remove = lazy(() => c.prepare(`DELETE FROM ${T} WHERE lead_id = ? AND id = ?`));
  // The oldest closed questions beyond the kept number go; open ones never do.
  const prune = lazy(() =>
    c.prepare(
      `DELETE FROM ${T} WHERE lead_id = ? AND state <> 'open' AND id NOT IN (
         SELECT id FROM ${T} WHERE lead_id = ? AND state <> 'open'
         ORDER BY created_at DESC, rowid DESC LIMIT ${PROJECT_LEAD_MAX_CLOSED_QUESTIONS}
       )`,
    ),
  );

  const get = (leadId: string, questionId: string): ProjectLeadQuestion | undefined => {
    const row = one().get(leadId, questionId) as QuestionDbRow | undefined;
    return row ? toQuestion(row) : undefined;
  };

  /** Closes an open question with `close`, or says why not. */
  function closeOpen(
    leadId: string,
    questionId: string,
    close: () => number,
  ): ProjectLeadQuestion | undefined {
    const current = get(leadId, questionId);
    if (current === undefined) return undefined;
    if (current.state !== 'open') {
      throw new DbError('conflict', `project lead question is ${current.state}, not open`);
    }
    close();
    prune().run(leadId, leadId);
    return get(leadId, questionId);
  }

  return {
    list(leadId, options = {}) {
      const rows =
        options.state === undefined
          ? (all().all(leadId) as QuestionDbRow[])
          : (byState().all(leadId, options.state) as QuestionDbRow[]);
      return rows.map(toQuestion);
    },
    get,
    add: c.transaction((leadId: string, input: ProjectLeadQuestionInput) => {
      const question = parseInput(ProjectLeadQuestionTextSchema, input.question, 'question');
      const recipient = parseInput(
        ProjectLeadQuestionRecipientSchema,
        input.recipient,
        'question recipient',
      );
      if ((openCount().get(leadId) as { n: number }).n >= PROJECT_LEAD_MAX_OPEN_QUESTIONS) {
        throw new DbError(
          'invalid_input',
          `a project lead keeps at most ${PROJECT_LEAD_MAX_OPEN_QUESTIONS} open questions`,
        );
      }
      const id = ctx.newId();
      guardWrite('project lead question', () =>
        insert().run(
          id,
          leadId,
          input.ticketId ?? null,
          input.runId ?? null,
          input.askedByAgentRunId ?? null,
          recipient,
          question,
          ctx.now().toISOString(),
        ),
      );
      const stored = get(leadId, id);
      if (stored === undefined) throw new Error('project lead question missing after insert');
      return stored;
    }),
    answer: c.transaction((leadId: string, questionId: string, answerIn: string) => {
      const answer = parseInput(ProjectLeadAnswerTextSchema, answerIn, 'answer');
      return closeOpen(
        leadId,
        questionId,
        () => resolve().run(answer, ctx.now().toISOString(), leadId, questionId).changes,
      );
    }),
    cancel: c.transaction((leadId: string, questionId: string) =>
      closeOpen(leadId, questionId, () => cancel().run(leadId, questionId).changes),
    ),
    setDelivery: c.transaction(
      (leadId: string, questionId: string, value: ProjectLeadQuestionDelivery) => {
        const next = parseInput(ProjectLeadQuestionDeliverySchema, value, 'delivery');
        if (get(leadId, questionId) === undefined) return undefined;
        delivery().run(next, leadId, questionId);
        return get(leadId, questionId);
      },
    ),
    remove: (leadId, questionId) => remove().run(leadId, questionId).changes > 0,
  };
}
