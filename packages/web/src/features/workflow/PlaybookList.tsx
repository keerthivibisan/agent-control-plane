import {
  TicketTypeSchema,
  WORKFLOW_TEMPLATES,
  workflowTemplateV3,
  type TicketType,
  type WorkflowTemplateId,
} from '@acp/core';
import type { PlaybookListDto, PlaybookSummaryDto } from '@acp/core/api';
import { useId, useMemo, useState, type ReactNode } from 'react';
import { Button } from '../../components/Button';
import { Dialog } from '../../components/Dialog';
import { ErrorNotice } from '../../components/ErrorNotice';
import { InfoTip } from '../../components/InfoTip';
import { TextArea, TextInput, hintClass, labelClass } from '../../components/Input';
import { Badge, Pill } from '../../components/Pill';
import type { ApiError } from '../../lib/api';
import {
  createPlaybook,
  isWorkflowOrPlaybookPath,
  makePlaybookDefault,
  removePlaybook,
  setPlaybookTypes,
  updatePlaybook,
} from '../../lib/api';
import { PLAYBOOKS_COPY, TICKET_TYPE_COPY } from '../../lib/copy';
import { CheckboxField, ChoiceCards } from '../project-setup/fields';
import { useSetupAction } from '../project-setup/actions';

const C = PLAYBOOKS_COPY;
const TYPES = TicketTypeSchema.options;

/** The ticket types in words: "Bug, Chore". */
function typeWords(types: readonly TicketType[]): string {
  return types.map((t) => TICKET_TYPE_COPY[t].word).join(', ');
}

function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <span className={labelClass}>{label}</span>
      {children}
      {hint !== undefined ? <span className={hintClass}>{hint}</span> : null}
    </div>
  );
}

/** "New playbook": a name, a description and a template (the editor opens on it afterwards). */
function NewPlaybookDialog({
  projectId,
  onCreated,
  onClose,
}: {
  projectId: string;
  onCreated: (id: string) => void;
  onClose: () => void;
}) {
  const id = useId();
  const invalidate = useMemo(() => isWorkflowOrPlaybookPath(projectId), [projectId]);
  const action = useSetupAction(createPlaybook, invalidate);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [template, setTemplate] = useState<WorkflowTemplateId>('todays-setup');
  const [planner, setPlanner] = useState(false);
  const T = C.create;
  const valid = name.trim().length > 0 && name.trim().length <= 40;

  return (
    <Dialog
      title={T.title}
      description={T.description}
      onClose={onClose}
      closeLabel={T.cancel}
      testId="new-playbook"
    >
      <form
        noValidate
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (!valid || action.pending) return;
          void action
            .run(projectId, {
              name: name.trim(),
              ...(description.trim() === '' ? {} : { description: description.trim() }),
              graph: workflowTemplateV3(template, { planner }),
            })
            .then((made) => {
              if (made !== null) onCreated(made.id);
            });
        }}
      >
        <Field label={T.name} hint={T.nameHint}>
          <TextInput
            id={`${id}-name`}
            aria-label={T.name}
            value={name}
            maxLength={40}
            data-autofocus
            onChange={(e) => setName(e.target.value)}
          />
        </Field>
        <Field label={T.descriptionLabel}>
          <TextArea
            aria-label={T.descriptionLabel}
            rows={2}
            maxLength={300}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
          />
        </Field>
        <ChoiceCards<WorkflowTemplateId>
          legend={T.template}
          name={`${id}-template`}
          value={template}
          columns={1}
          options={WORKFLOW_TEMPLATES.map((t) => ({
            value: t.id,
            label: t.name,
            hint: t.description,
          }))}
          onChange={setTemplate}
        />
        <CheckboxField
          label="With a separate planner"
          hint="A planner agent writes the plan; the lead hands it out."
          checked={planner}
          onChange={setPlanner}
        />
        {action.error !== null ? <ActionFailure message={T.failed} error={action.error} /> : null}
        <div className="flex justify-end gap-2">
          <Button onClick={onClose} disabled={action.pending}>
            {T.cancel}
          </Button>
          <Button type="submit" variant="primary" disabled={!valid || action.pending}>
            {action.pending ? T.creating : T.submit}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function ActionFailure({ message, error }: { message: string; error: ApiError }) {
  return (
    <div className="flex flex-col gap-1.5" data-testid="playbook-failure">
      <p role="alert" className="text-danger">
        {message} {error.kind === 'http' ? error.message : ''}
      </p>
      <ErrorNotice error={error} />
    </div>
  );
}

function RenameDialog({
  projectId,
  playbook,
  onClose,
}: {
  projectId: string;
  playbook: PlaybookSummaryDto;
  onClose: () => void;
}) {
  const invalidate = useMemo(() => isWorkflowOrPlaybookPath(projectId), [projectId]);
  const action = useSetupAction(updatePlaybook, invalidate);
  const [name, setName] = useState(playbook.name);
  const [description, setDescription] = useState(playbook.description);
  const [lead, setLead] = useState(playbook.selectableByLead);
  const T = C.rename;
  const valid = name.trim().length > 0 && name.trim().length <= 40;
  const patch = {
    ...(name.trim() === playbook.name ? {} : { name: name.trim() }),
    ...(description.trim() === playbook.description ? {} : { description: description.trim() }),
    ...(lead === playbook.selectableByLead ? {} : { selectableByLead: lead }),
  };
  const changed = Object.keys(patch).length > 0;

  return (
    <Dialog title={T.title} onClose={onClose} closeLabel={T.cancel} testId="rename-playbook">
      <form
        noValidate
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (!valid || !changed || action.pending) return;
          void action.run(projectId, playbook.id, patch).then((saved) => {
            if (saved !== null) onClose();
          });
        }}
      >
        <Field label={T.name}>
          <TextInput
            aria-label={T.name}
            value={name}
            maxLength={40}
            data-autofocus
            onChange={(e) => setName(e.target.value)}
          />
        </Field>
        <Field label={T.descriptionLabel}>
          <TextArea
            aria-label={T.descriptionLabel}
            rows={2}
            maxLength={300}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
          />
        </Field>
        <CheckboxField label={T.lead} hint={T.leadHint} checked={lead} onChange={setLead} />
        {action.error !== null ? <ActionFailure message={T.failed} error={action.error} /> : null}
        <div className="flex justify-end gap-2">
          <Button onClick={onClose} disabled={action.pending}>
            {T.cancel}
          </Button>
          <Button type="submit" variant="primary" disabled={!valid || !changed || action.pending}>
            {action.pending ? T.saving : T.submit}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function TypesDialog({
  projectId,
  playbook,
  all,
  onClose,
}: {
  projectId: string;
  playbook: PlaybookSummaryDto;
  all: readonly PlaybookSummaryDto[];
  onClose: () => void;
}) {
  const invalidate = useMemo(() => isWorkflowOrPlaybookPath(projectId), [projectId]);
  const action = useSetupAction(setPlaybookTypes, invalidate);
  const [picked, setPicked] = useState<readonly TicketType[]>(playbook.ticketTypes);
  const T = C.types;
  const owner = (type: TicketType) =>
    all.find((p) => p.id !== playbook.id && p.ticketTypes.includes(type));
  const same =
    picked.length === playbook.ticketTypes.length &&
    picked.every((t) => playbook.ticketTypes.includes(t));

  return (
    <Dialog
      title={T.title(playbook.name)}
      description={T.description}
      onClose={onClose}
      closeLabel={T.cancel}
      testId="playbook-types"
    >
      <form
        noValidate
        className="flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (same || action.pending) return;
          void action
            .run(projectId, playbook.id, { ticketTypes: TYPES.filter((t) => picked.includes(t)) })
            .then((saved) => {
              if (saved !== null) onClose();
            });
        }}
      >
        {TYPES.map((type) => {
          const taken = owner(type);
          return (
            <CheckboxField
              key={type}
              label={TICKET_TYPE_COPY[type].word}
              hint={TICKET_TYPE_COPY[type].tip}
              checked={picked.includes(type)}
              disabled={taken !== undefined}
              note={taken === undefined ? undefined : T.taken(taken.name)}
              testId={`type-${type}`}
              onChange={(on) =>
                setPicked((p) =>
                  on ? [...p.filter((t) => t !== type), type] : p.filter((t) => t !== type),
                )
              }
            />
          );
        })}
        {action.error !== null ? <ActionFailure message={T.failed} error={action.error} /> : null}
        <div className="flex justify-end gap-2">
          <Button onClick={onClose} disabled={action.pending}>
            {T.cancel}
          </Button>
          <Button type="submit" variant="primary" disabled={same || action.pending}>
            {action.pending ? T.saving : T.submit}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function RemoveDialog({
  projectId,
  playbook,
  onRemoved,
  onClose,
}: {
  projectId: string;
  playbook: PlaybookSummaryDto;
  onRemoved: () => void;
  onClose: () => void;
}) {
  const invalidate = useMemo(() => isWorkflowOrPlaybookPath(projectId), [projectId]);
  const action = useSetupAction(removePlaybook, invalidate);
  const T = C.remove;
  return (
    <Dialog
      title={T.title(playbook.name)}
      description={T.text}
      onClose={onClose}
      closeLabel={T.cancel}
      testId="remove-playbook"
    >
      <div className="flex flex-col gap-4">
        {action.error !== null ? <ActionFailure message={T.failed} error={action.error} /> : null}
        <div className="flex justify-end gap-2">
          <Button onClick={onClose} disabled={action.pending}>
            {T.cancel}
          </Button>
          <Button
            variant="danger"
            disabled={action.pending}
            data-autofocus
            onClick={() =>
              void action.run(projectId, playbook.id).then((done) => {
                // `removePlaybook` answers nothing: a null here is the failure.
                if (done !== null) onRemoved();
              })
            }
          >
            {action.pending ? T.removing : T.submit}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

type Open =
  { kind: 'new' } | { kind: 'rename' | 'types' | 'remove'; playbook: PlaybookSummaryDto } | null;

/**
 * The project's playbooks (ADR-0046 step C): one row each with its name, the ticket types set to
 * it, whether it is the default and how many blocks are required; Edit opens the editor below on
 * it. With no playbook saved yet there is one row for the computed workflow, which the editor
 * saves as the first playbook.
 */
export function PlaybookList({
  projectId,
  list,
  selectedId,
  onSelect,
}: {
  projectId: string;
  list: PlaybookListDto;
  /** The playbook the editor shows; null: the computed default workflow (nothing saved yet). */
  selectedId: string | null;
  onSelect: (playbookId: string) => void;
}) {
  const [open, setOpen] = useState<Open>(null);
  const invalidate = useMemo(() => isWorkflowOrPlaybookPath(projectId), [projectId]);
  const makeDefault = useSetupAction(makePlaybookDefault, invalidate);
  const full = list.playbooks.length >= list.max;
  const close = () => setOpen(null);

  return (
    <section
      aria-label={C.listLabel}
      data-testid="playbooks"
      className="flex flex-col gap-3 rounded-card border border-line bg-panel p-4 shadow-card"
    >
      <header className="flex flex-wrap items-center gap-2">
        <h2 className="flex items-center gap-2 text-title font-semibold">
          {C.title}
          <InfoTip tip={C.tip} label={C.title} />
        </h2>
        <p className="min-w-0 flex-1 basis-64 text-caption text-dim">{C.description}</p>
        <Button
          variant="primary"
          size="sm"
          onClick={() => setOpen({ kind: 'new' })}
          disabled={full}
          title={full ? C.limit(list.max) : undefined}
          data-testid="new-playbook-button"
        >
          {C.newPlaybook}
        </Button>
      </header>
      {list.unsaved !== null ? (
        <div
          className="flex flex-col gap-1 rounded-control border border-accent/50 bg-accent-soft/30 px-3 py-2.5"
          data-testid="playbook-unsaved"
        >
          <span className="flex items-center gap-2 font-medium">
            {C.unsaved.name}
            <Pill tone="accent" dot={false}>
              {C.defaultBadge}
            </Pill>
          </span>
          <span className="text-caption text-dim">{C.unsaved.text}</span>
        </div>
      ) : null}
      <ul className="flex flex-col gap-2">
        {list.playbooks.map((p) => {
          const selected = p.id === selectedId;
          return (
            <li
              key={p.id}
              data-testid="playbook-row"
              data-selected={selected}
              className={`flex flex-col gap-2 rounded-control border px-3 py-2.5 sm:flex-row sm:items-center ${
                selected ? 'border-accent/50 bg-accent-soft/30' : 'border-line'
              }`}
            >
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <span className="flex flex-wrap items-center gap-2 font-medium">
                  <span className="min-w-0 break-words">{p.name}</span>
                  {p.isDefault ? (
                    <Pill tone="accent" dot={false} testId="playbook-default">
                      {C.defaultBadge}
                    </Pill>
                  ) : null}
                  {p.selectableByLead ? <Badge title={C.lead}>{C.lead}</Badge> : null}
                </span>
                {p.description !== '' ? (
                  <span className="text-caption text-dim">{p.description}</span>
                ) : null}
                <span className="text-caption text-dim">
                  {p.ticketTypes.length === 0 ? C.runsForNone : C.runsFor(typeWords(p.ticketTypes))}
                  {' · '}
                  {C.counts(p.blockCount, p.requiredCount)}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  size="sm"
                  variant={selected ? 'primary' : 'secondary'}
                  aria-pressed={selected}
                  aria-label={`${selected ? C.actions.editing : C.actions.edit} ${p.name}`}
                  onClick={() => onSelect(p.id)}
                  data-testid="playbook-edit"
                >
                  {selected ? C.actions.editing : C.actions.edit}
                </Button>
                <Button
                  size="sm"
                  aria-label={`${C.actions.rename} ${p.name}`}
                  onClick={() => setOpen({ kind: 'rename', playbook: p })}
                >
                  {C.actions.rename}
                </Button>
                <Button
                  size="sm"
                  aria-label={`${C.actions.types} ${p.name}`}
                  onClick={() => setOpen({ kind: 'types', playbook: p })}
                >
                  {C.actions.types}
                </Button>
                {p.isDefault ? null : (
                  <Button
                    size="sm"
                    aria-label={`${C.actions.makeDefault} ${p.name}`}
                    disabled={makeDefault.pending}
                    onClick={() => void makeDefault.run(projectId, p.id)}
                  >
                    {C.actions.makeDefault}
                  </Button>
                )}
                {p.isDefault ? null : (
                  <Button
                    size="sm"
                    variant="danger"
                    aria-label={`${C.actions.remove} ${p.name}`}
                    onClick={() => setOpen({ kind: 'remove', playbook: p })}
                  >
                    {C.actions.remove}
                  </Button>
                )}
              </div>
            </li>
          );
        })}
      </ul>
      {makeDefault.error !== null ? (
        <ActionFailure message={C.makeDefaultFailed} error={makeDefault.error} />
      ) : null}
      {open?.kind === 'new' ? (
        <NewPlaybookDialog
          projectId={projectId}
          onClose={close}
          onCreated={(id) => {
            close();
            onSelect(id);
          }}
        />
      ) : null}
      {open?.kind === 'rename' ? (
        <RenameDialog projectId={projectId} playbook={open.playbook} onClose={close} />
      ) : null}
      {open?.kind === 'types' ? (
        <TypesDialog
          projectId={projectId}
          playbook={open.playbook}
          all={list.playbooks}
          onClose={close}
        />
      ) : null}
      {open?.kind === 'remove' ? (
        <RemoveDialog
          projectId={projectId}
          playbook={open.playbook}
          onClose={close}
          onRemoved={() => {
            const gone = open.playbook.id;
            close();
            // The editor was on it: it falls back to the default.
            if (gone === selectedId) {
              const next = list.playbooks.find((p) => p.isDefault)?.id;
              if (next !== undefined) onSelect(next);
            }
          }}
        />
      ) : null}
    </section>
  );
}
