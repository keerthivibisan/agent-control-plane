import type { ProjectVmDto } from '@acp/core/api';
import { useEffect, useId, useState, type FormEvent, type ReactNode } from 'react';
import { Button } from '../../components/Button';
import { Card } from '../../components/Card';
import { Details } from '../../components/Details';
import { ErrorNotice } from '../../components/ErrorNotice';
import { AlertIcon } from '../../components/icons';
import { TextInput, hintClass, labelClass } from '../../components/Input';
import { QueryView } from '../../components/QueryView';
import { RelativeTime } from '../../components/RelativeTime';
import { isVmUnavailable, projectVmPaths, projectVmSchemas, type ApiError } from '../../lib/api';
import { PROJECT_VM_COPY } from '../../lib/copy';
import { useApiQuery, useQueryStore } from '../../lib/query';
import { alertClass, ConfirmAction, StatusWord } from '../control/bits';
import { NetworkAllowlist } from './NetworkAllowlist';
import { useProjectVmActions, type VmActionName } from './vm-actions';
import { DEFAULT_MEMORY_TEXT, hasVm, parseMemory, vmButtons } from './vm-form';

const C = PROJECT_VM_COPY;

/** While a VM action runs (here or in another tab) the VM is read again this often. */
export const VM_POLL_MS = 2_000;

const STATUS_TONE = {
  absent: 'problem',
  creating: 'working',
  running: 'passed',
  stopped: 'stopped',
  unavailable: 'waiting',
} as const;

/** The sentence for a refused or failed VM action: a known 409 in plain words, else the server's. */
function VmActionError({ action, error }: { action: VmActionName; error: ApiError }) {
  const known =
    error.kind === 'http' && error.code !== null
      ? (C.conflicts as Record<string, string | undefined>)[error.code]
      : undefined;
  return (
    <div className="flex flex-col gap-1.5" data-testid="vm-error">
      <p role="alert" className={alertClass}>
        <AlertIcon size={16} className="mt-0.5 shrink-0" />
        <span className="min-w-0">
          {known ?? `${C.failed[action]}${error.kind === 'http' ? ` ${error.message}` : ''}`}
        </span>
      </p>
      <Details>
        <ErrorNotice error={error} />
      </Details>
    </div>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <dt className={labelClass}>{label}</dt>
      <dd className="min-w-0 break-words text-dim">{children}</dd>
    </div>
  );
}

/** No VM yet: where agents run, what a VM is, the memory field and Create VM. */
function NoVm({ projectId, vm }: { projectId: string; vm: ProjectVmDto }) {
  const actions = useProjectVmActions(projectId);
  // The network sentence is said only when the allowlist exists here (the policy routes answer).
  const hasPolicy = useApiQuery(projectVmPaths.policy(projectId), projectVmSchemas.policy).data;
  const [memory, setMemory] = useState(DEFAULT_MEMORY_TEXT);
  const [problem, setProblem] = useState<string | null>(null);
  const memoryId = useId();
  const hintId = useId();
  const creating = actions.running === 'create' || vm.status === 'creating';
  const blocked = !vm.sbx.available;
  const disabled = blocked || creating || vm.busy || actions.running !== null;

  const create = (e: FormEvent) => {
    e.preventDefault();
    const parsed = parseMemory(memory);
    if (!parsed.ok) {
      setProblem(parsed.message);
      return;
    }
    setProblem(null);
    void actions.run('create', parsed.memoryMiB);
  };

  return (
    <div className="flex flex-col gap-4" data-testid="vm-none">
      <div>
        <p className="font-medium">{C.host.headline}</p>
        <p className="text-dim">{C.host.text}</p>
      </div>
      <p className="text-dim">{C.whatIsAVm}</p>
      {hasPolicy !== undefined ? (
        <p className="text-dim" data-testid="vm-network-note">
          {C.networkNote}
        </p>
      ) : null}
      {blocked ? (
        <p role="status" className={alertClass} data-testid="vm-sbx-problem">
          <AlertIcon size={16} className="mt-0.5 shrink-0" />
          <span className="min-w-0">{C.sbxProblem(vm.sbx.problem)}</span>
        </p>
      ) : null}
      <form onSubmit={create} noValidate className="flex flex-col gap-1.5">
        <label htmlFor={memoryId} className={labelClass}>
          {C.memory.label}
        </label>
        <div className="flex flex-wrap items-start gap-2">
          <TextInput
            id={memoryId}
            inputMode="numeric"
            value={memory}
            onChange={(e) => {
              setMemory(e.target.value);
              setProblem(null);
            }}
            aria-invalid={problem !== null}
            aria-describedby={hintId}
            className="max-w-40 tabular-nums"
            disabled={disabled}
          />
          <Button type="submit" variant="primary" disabled={disabled}>
            {creating ? C.creating : C.create}
          </Button>
        </div>
        <span id={hintId} className={hintClass}>
          {problem !== null ? (
            <span role="alert" className="text-danger">
              {problem}
            </span>
          ) : (
            C.memory.hint
          )}
        </span>
      </form>
      {creating ? (
        <p role="status" className="text-dim" data-testid="vm-creating">
          {C.creatingNote}
        </p>
      ) : null}
      {actions.failed !== null ? (
        <VmActionError action={actions.failed.action} error={actions.failed.error} />
      ) : null}
    </div>
  );
}

/** A project with a VM: its status, size and age, and Start, Stop and Remove. */
function HasVm({ projectId, vm }: { projectId: string; vm: ProjectVmDto }) {
  const actions = useProjectVmActions(projectId);
  const buttons = vmButtons(vm, actions.running !== null);
  const status = vm.status;
  const working = actions.running !== null || vm.busy;
  return (
    <div className="flex flex-col gap-4" data-testid="vm-present" data-status={status}>
      <div>
        <p className="font-medium">{C.vm.headline}</p>
        <p className="text-dim">{C.vm.text}</p>
      </div>
      <dl className="grid gap-4 sm:grid-cols-3">
        <Fact label={C.facts.status}>
          <StatusWord
            status={{
              word: C.status[status],
              tone: STATUS_TONE[status],
              tip: C.statusText[status],
            }}
            value={status}
          />
        </Fact>
        <Fact label={C.facts.memory}>
          {vm.memoryMiB === null ? '—' : C.memoryValue(vm.memoryMiB)}
        </Fact>
        <Fact label={C.facts.created}>
          <RelativeTime iso={vm.createdAt} />
        </Fact>
      </dl>
      <p className="text-dim" data-testid="vm-status-text">
        {C.statusText[status]}
      </p>
      {!vm.sbx.available ? (
        <p role="status" className={alertClass} data-testid="vm-sbx-problem">
          <AlertIcon size={16} className="mt-0.5 shrink-0" />
          <span className="min-w-0">{C.sbxProblem(vm.sbx.problem)}</span>
        </p>
      ) : null}
      {vm.lastError !== null ? (
        <p role="alert" className={alertClass} data-testid="vm-last-error">
          <AlertIcon size={16} className="mt-0.5 shrink-0" />
          <span className="min-w-0">
            {C.lastError} {vm.lastError}
          </span>
        </p>
      ) : null}
      <div className="flex flex-wrap items-start gap-2">
        <Button disabled={!buttons.start} onClick={() => void actions.run('start')}>
          {actions.running === 'start' ? C.starting : C.start}
        </Button>
        <Button disabled={!buttons.stop} onClick={() => void actions.run('stop')}>
          {actions.running === 'stop' ? C.stopping : C.stop}
        </Button>
        <ConfirmAction
          label={C.remove}
          question={C.removeQuestion}
          confirmLabel={C.removeConfirm}
          cancelLabel={C.removeKeep}
          pendingLabel={C.removing}
          pending={actions.running === 'remove'}
          onConfirm={() => actions.run('remove')}
          disabled={!buttons.remove}
        />
      </div>
      {status === 'running' ? <p className={hintClass}>{C.stopNote}</p> : null}
      {working && actions.running === null ? (
        <p role="status" className="text-dim" data-testid="vm-busy">
          {C.busy}
        </p>
      ) : null}
      {actions.failed !== null ? (
        <VmActionError action={actions.failed.action} error={actions.failed.error} />
      ) : null}
    </div>
  );
}

/**
 * ADR-0043 (proposed): "Where this project runs". Whether the project's agents run on this
 * computer or in its VM, the owner's Create, Start, Stop and Remove, and the VM's network
 * allowlist. A create is one blocking request, so while an action runs (or the VM reports `busy`)
 * the VM is read again every `pollMs`, which shows `creating` and the end of the action, also
 * when it was started in another tab.
 */
export function ProjectVmCard({
  projectId,
  pollMs = VM_POLL_MS,
}: {
  projectId: string;
  pollMs?: number;
}) {
  const store = useQueryStore();
  const path = projectVmPaths.vm(projectId);
  const vm = useApiQuery(path, projectVmSchemas.vm);
  const actions = useProjectVmActions(projectId);
  const polling = actions.running !== null || vm.data?.busy === true;
  useEffect(() => {
    if (!polling) return;
    const timer = setInterval(() => store.invalidate((key) => key === path), pollMs);
    return () => clearInterval(timer);
  }, [polling, pollMs, store, path]);

  return (
    <Card title={C.title} description={C.description} tip={C.tip} testId="settings-vm">
      {vm.data === undefined && isVmUnavailable(vm.error) ? (
        <p className={hintClass} data-testid="vm-unavailable">
          {C.noVms}
        </p>
      ) : (
        <div className="flex flex-col gap-6">
          <QueryView query={vm}>
            {(data) =>
              hasVm(data) ? (
                <HasVm projectId={projectId} vm={data} />
              ) : (
                <NoVm projectId={projectId} vm={data} />
              )
            }
          </QueryView>
          {vm.data !== undefined ? <NetworkAllowlist projectId={projectId} /> : null}
        </div>
      )}
    </Card>
  );
}
