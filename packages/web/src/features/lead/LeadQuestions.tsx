import { PROJECT_LEAD_ANSWER_MAX_CHARS } from '@acp/core';
import type { ProjectLeadDto } from '@acp/core/api';
import { useId, useState, type FormEvent } from 'react';
import { Button } from '../../components/Button';
import { Card } from '../../components/Card';
import { EmptyState } from '../../components/EmptyState';
import { TextArea, hintClass, labelClass } from '../../components/Input';
import { RelativeTime } from '../../components/RelativeTime';
import { answerProjectLeadQuestion, deleteProjectLeadQuestion } from '../../lib/api';
import { LEAD_COPY } from '../../lib/copy';
import { href } from '../../lib/router';
import { ConfirmAction } from '../control/bits';
import { LeadError } from './LeadError';
import type { useLeadActions } from './lead-actions';

const C = LEAD_COPY.questions;

type Question = ProjectLeadDto['openQuestions'][number];
type Actions = ReturnType<typeof useLeadActions>;

function QuestionItem({
  projectId,
  question,
  actions,
}: {
  projectId: string;
  question: Question;
  actions: Actions;
}) {
  const [answer, setAnswer] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const fieldId = useId();
  const hintId = useId();
  const key = `answer:${question.id}`;
  const dismissKey = `dismiss:${question.id}`;
  const sending = actions.pending === key;
  const busy = actions.pending !== null;
  const failed =
    actions.failed !== null && (actions.failed.key === key || actions.failed.key === dismissKey)
      ? actions.failed
      : null;

  const send = (e: FormEvent) => {
    e.preventDefault();
    if (answer.trim() === '') {
      setProblem(C.blank);
      return;
    }
    if (answer.length > PROJECT_LEAD_ANSWER_MAX_CHARS) {
      setProblem(C.tooLong(PROJECT_LEAD_ANSWER_MAX_CHARS));
      return;
    }
    setProblem(null);
    void actions
      .run(key, (client) => answerProjectLeadQuestion(client, projectId, question.id, answer))
      .then((ok) => {
        if (ok) setAnswer('');
      });
  };

  return (
    <li
      className="flex flex-col gap-3 rounded-control border border-line bg-panel p-3"
      data-testid="lead-question"
      data-question-id={question.id}
    >
      <div className="flex flex-col gap-1">
        <p className="font-medium break-words whitespace-pre-wrap">{question.question}</p>
        <p className={hintClass}>
          {question.ticketId !== null ? (
            <>
              <a
                className="text-accent underline"
                href={href.ticket({ id: question.ticketId, projectId })}
              >
                {C.ticket}
              </a>
              {' · '}
            </>
          ) : null}
          {C.asked} <RelativeTime iso={question.createdAt} />
        </p>
      </div>
      <form onSubmit={send} noValidate className="flex flex-col gap-1.5">
        <label htmlFor={fieldId} className={labelClass}>
          {C.answerLabel}
        </label>
        <TextArea
          id={fieldId}
          rows={3}
          value={answer}
          onChange={(e) => {
            setAnswer(e.target.value);
            setProblem(null);
          }}
          aria-invalid={problem !== null}
          aria-describedby={hintId}
          disabled={busy}
        />
        <span id={hintId} className={hintClass}>
          {problem !== null ? (
            <span role="alert" className="text-danger">
              {problem}
            </span>
          ) : (
            `${answer.length.toLocaleString('en-US')} / ${PROJECT_LEAD_ANSWER_MAX_CHARS.toLocaleString('en-US')}`
          )}
        </span>
        <div className="flex flex-wrap items-start gap-2">
          <Button type="submit" variant="primary" disabled={busy}>
            {sending ? C.sending : C.send}
          </Button>
          <ConfirmAction
            label={C.dismiss}
            question={C.dismissQuestion}
            confirmLabel={C.dismiss}
            cancelLabel={C.keep}
            pendingLabel={C.dismissing}
            pending={actions.pending === dismissKey}
            disabled={busy}
            onConfirm={() =>
              actions.run(dismissKey, (client) =>
                deleteProjectLeadQuestion(client, projectId, question.id),
              )
            }
          />
        </div>
      </form>
      {failed !== null ? <LeadError error={failed.error} fallback={C.failed} /> : null}
    </li>
  );
}

/** The questions the lead asked the owner, each with an answer box. */
export function LeadQuestions({
  projectId,
  questions,
  actions,
}: {
  projectId: string;
  questions: readonly Question[];
  actions: Actions;
}) {
  return (
    <Card title={C.title} description={C.description} testId="lead-questions">
      {questions.length === 0 ? (
        <EmptyState title={C.empty} />
      ) : (
        <ul className="flex flex-col gap-3">
          {questions.map((q) => (
            <QuestionItem key={q.id} projectId={projectId} question={q} actions={actions} />
          ))}
        </ul>
      )}
    </Card>
  );
}
