import { PROJECT_LEAD_NOTE_MAX_CHARS } from '@acp/core';
import type { ProjectLeadDto } from '@acp/core/api';
import { useId, useState, type FormEvent } from 'react';
import { Button } from '../../components/Button';
import { Card } from '../../components/Card';
import { EmptyState } from '../../components/EmptyState';
import { TextArea, hintClass, labelClass } from '../../components/Input';
import { Pill } from '../../components/Pill';
import { RelativeTime } from '../../components/RelativeTime';
import { deleteProjectLeadNote, editProjectLeadNote } from '../../lib/api';
import { LEAD_COPY } from '../../lib/copy';
import { ConfirmAction } from '../control/bits';
import { LeadError } from './LeadError';
import type { useLeadActions } from './lead-actions';

const C = LEAD_COPY.notes;

type Note = ProjectLeadDto['notes'][number];
type Actions = ReturnType<typeof useLeadActions>;

function NoteItem({
  projectId,
  note,
  actions,
}: {
  projectId: string;
  note: Note;
  actions: Actions;
}) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(note.text);
  const [problem, setProblem] = useState<string | null>(null);
  const fieldId = useId();
  const hintId = useId();
  const saveKey = `note:${note.id}`;
  const deleteKey = `delete-note:${note.id}`;
  const busy = actions.pending !== null;
  const failed =
    actions.failed !== null && (actions.failed.key === saveKey || actions.failed.key === deleteKey)
      ? actions.failed
      : null;

  const save = (e: FormEvent) => {
    e.preventDefault();
    if (text.trim() === '') {
      setProblem(C.blank);
      return;
    }
    if (text.length > PROJECT_LEAD_NOTE_MAX_CHARS) {
      setProblem(C.tooLong(PROJECT_LEAD_NOTE_MAX_CHARS));
      return;
    }
    setProblem(null);
    void actions
      .run(saveKey, (client) => editProjectLeadNote(client, projectId, note.id, text))
      .then((ok) => {
        if (ok) setEditing(false);
      });
  };

  return (
    <li
      className="flex flex-col gap-2 rounded-control border border-line bg-panel p-3"
      data-testid="lead-note"
      data-note-id={note.id}
    >
      {editing ? (
        <form onSubmit={save} noValidate className="flex flex-col gap-1.5">
          <label htmlFor={fieldId} className={labelClass}>
            {C.editLabel}
          </label>
          <TextArea
            id={fieldId}
            rows={3}
            value={text}
            onChange={(e) => {
              setText(e.target.value);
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
              `${text.length.toLocaleString('en-US')} / ${PROJECT_LEAD_NOTE_MAX_CHARS.toLocaleString('en-US')}`
            )}
          </span>
          <div className="flex flex-wrap gap-2">
            <Button type="submit" variant="primary" disabled={busy}>
              {actions.pending === saveKey ? C.saving : C.save}
            </Button>
            <Button
              disabled={busy}
              onClick={() => {
                setEditing(false);
                setText(note.text);
                setProblem(null);
              }}
            >
              {C.cancel}
            </Button>
          </div>
        </form>
      ) : (
        <>
          <p className="break-words whitespace-pre-wrap">{note.text}</p>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <Pill tone={note.author === 'owner' ? 'accent' : 'neutral'} dot={false}>
              {C.by[note.author]}
            </Pill>
            <span className={hintClass}>
              {C.updated} <RelativeTime iso={note.updatedAt} />
            </span>
            <span className="ml-auto flex flex-wrap items-start gap-2">
              <Button size="sm" disabled={busy} onClick={() => setEditing(true)}>
                {C.edit}
              </Button>
              <ConfirmAction
                label={C.delete}
                question={C.deleteQuestion}
                confirmLabel={C.confirmDelete}
                cancelLabel={C.keep}
                pendingLabel={C.deleting}
                pending={actions.pending === deleteKey}
                disabled={busy}
                onConfirm={() =>
                  actions.run(deleteKey, (client) =>
                    deleteProjectLeadNote(client, projectId, note.id),
                  )
                }
              />
            </span>
          </div>
        </>
      )}
      {failed !== null ? <LeadError error={failed.error} fallback={C.failed} /> : null}
    </li>
  );
}

/** What the lead remembers: its notes, which the owner can change or delete. */
export function LeadNotes({
  projectId,
  notes,
  bytes,
  maxBytes,
  actions,
}: {
  projectId: string;
  notes: readonly Note[];
  bytes: number;
  maxBytes: number;
  actions: Actions;
}) {
  return (
    <Card
      title={C.title}
      description={C.description}
      testId="lead-notes"
      actions={
        <span className={hintClass} data-testid="lead-notes-bytes">
          {C.used(bytes, maxBytes)}
        </span>
      }
    >
      {notes.length === 0 ? (
        <EmptyState title={C.empty} />
      ) : (
        <ul className="flex flex-col gap-3">
          {notes.map((n) => (
            <NoteItem key={n.id} projectId={projectId} note={n} actions={actions} />
          ))}
        </ul>
      )}
    </Card>
  );
}
