import { MAX_EGRESS_HOSTS } from '@acp/core';
import type { ProjectPolicyDto } from '@acp/core/api';
import { useId, useMemo, useState, type FormEvent } from 'react';
import { Button } from '../../components/Button';
import { AlertIcon, CheckIcon } from '../../components/icons';
import { InfoTip } from '../../components/InfoTip';
import { TextInput, hintClass, labelClass } from '../../components/Input';
import { Pill, type PillTone } from '../../components/Pill';
import {
  isPolicyUnavailable,
  isProjectVmPath,
  projectVmPaths,
  projectVmSchemas,
  saveProjectPolicy,
} from '../../lib/api';
import { PROJECT_VM_COPY } from '../../lib/copy';
import { useApiQuery } from '../../lib/query';
import { ActionError, alertClass } from '../control/bits';
import { DeleteIcon } from '../workflow/icons';
import { useSetupAction } from './actions';
import { addHost, sameHosts } from './vm-form';

const A = PROJECT_VM_COPY.allowlist;

const APPLY_TONE: Record<ProjectPolicyDto['applied']['state'], PillTone> = {
  applied: 'success',
  pending: 'warning',
  failed: 'danger',
  'no-vm': 'neutral',
  unenforced: 'warning',
};

/** The short form of the policy's SHA-256 (the first seven characters, as git shows a commit). */
export function shortSha(sha256: string): string {
  return sha256.slice(0, 7);
}

/**
 * ADR-0043 §7: the hosts the project's VM may reach (its egress allowlist, version 1 of the
 * project policy). The owner adds and removes hosts, then saves; each host is checked with core's
 * `EgressHostSchema` before it joins the list. A server without the policy routes answers 404
 * and the editor is replaced by a note.
 */
export function NetworkAllowlist({ projectId }: { projectId: string }) {
  const query = useApiQuery(projectVmPaths.policy(projectId), projectVmSchemas.policy);
  if (query.data === undefined) {
    if (isPolicyUnavailable(query.error)) {
      return (
        <p className={hintClass} data-testid="allowlist-unavailable">
          {A.unavailable}
        </p>
      );
    }
    if (query.error !== null) {
      return (
        <p role="alert" className={alertClass} data-testid="allowlist-error">
          <AlertIcon size={16} className="mt-0.5 shrink-0" />
          <span>{A.loadFailed}</span>
        </p>
      );
    }
    return null;
  }
  return <AllowlistEditor projectId={projectId} policy={query.data} />;
}

/** The policy a draft is based on: the hash a save must send, and the hosts the draft started from. */
interface Base {
  sha256: string;
  hosts: readonly string[];
}

const baseOf = (dto: ProjectPolicyDto): Base => ({
  sha256: dto.sha256,
  hosts: dto.policy.egress.allowHosts,
});

function AllowlistEditor({ projectId, policy }: { projectId: string; policy: ProjectPolicyDto }) {
  const [base, setBase] = useState<Base>(() => baseOf(policy));
  const [hosts, setHosts] = useState<string[]>(() => [...base.hosts]);
  const [text, setText] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const [justSaved, setJustSaved] = useState(false);
  // A stored policy that is not the one the draft is based on, shown to the owner to choose from.
  const [changed, setChanged] = useState<ProjectPolicyDto | null>(null);
  // The hash of a change the owner chose to keep editing past (a refetch of it asks no more).
  const [dismissed, setDismissed] = useState<string | null>(null);
  const dirty = !sameHosts(hosts, base.hosts);

  const rebase = (dto: ProjectPolicyDto) => {
    setBase(baseOf(dto));
    setHosts([...dto.policy.egress.allowHosts]);
    setProblem(null);
    setChanged(null);
    setDismissed(null);
  };

  // The stored policy changed under this editor (this owner's save, or another tab's). A clean
  // draft follows it; a dirty one is never overwritten: the owner is asked.
  const [seen, setSeen] = useState(policy.sha256);
  if (seen !== policy.sha256) {
    setSeen(policy.sha256);
    if (policy.sha256 !== base.sha256) {
      if (!dirty) rebase(policy);
      else if (policy.sha256 !== dismissed) setChanged(policy);
    }
  }

  const invalidate = useMemo(() => isProjectVmPath(projectId), [projectId]);
  const save = useSetupAction(saveProjectPolicy, invalidate);
  const inputId = useId();
  const problemId = useId();
  const full = hosts.length >= MAX_EGRESS_HOSTS;
  const newHosts = new Set(hosts.filter((h) => !base.hosts.includes(h)));

  const add = (e: FormEvent) => {
    e.preventDefault();
    if (text.trim() === '') return;
    const next = addHost(hosts, text);
    if (!next.ok) {
      setProblem(next.message);
      return;
    }
    setProblem(null);
    setText('');
    setJustSaved(false);
    setHosts(next.hosts);
  };

  const submit = async () => {
    const result = await save.run(projectId, {
      policy: { version: 1, egress: { allowHosts: hosts } },
      expectedSha256: base.sha256,
    });
    if (result === null) return;
    if (result.kind === 'changed') {
      // Someone saved first: nothing was written. The stored policy is the server's, from the 409.
      setDismissed(null);
      setChanged(result.current);
      return;
    }
    rebase(result.policy);
    setJustSaved(true);
  };

  const widening = save.error?.kind === 'http' && save.error.code === 'policy_widening_during_run';
  const state = policy.applied.state;
  const explained = state === 'unenforced' || state === 'failed';
  // A failed apply refuses every agent start, and saving is the owner's retry (and what clears a
  // rule whose outcome was unknown), so an unchanged list can be saved again.
  const retry = state === 'failed';
  return (
    <div className="flex flex-col gap-3" data-testid="allowlist">
      <div>
        <h3 className="flex items-center gap-1 font-medium">{A.title}</h3>
        <p className="text-dim" data-testid="allowlist-text">
          {A.text[state]}
        </p>
      </div>
      <div
        className="flex flex-wrap items-center gap-x-3 gap-y-1 text-caption"
        data-testid="allowlist-state"
        data-state={state}
      >
        <Pill tone={APPLY_TONE[state]}>{A.apply[state]}</Pill>
        <span className="inline-flex items-center gap-1 text-dim">
          {A.version}
          <InfoTip tip={A.versionTip} label={A.version} />
          <code className="font-mono text-ink" data-testid="allowlist-sha">
            {shortSha(policy.sha256)}
          </code>
        </span>
      </div>
      {explained && policy.applied.lastError !== null ? (
        <p role="alert" className={alertClass} data-testid="allowlist-apply-error">
          <AlertIcon size={16} className="mt-0.5 shrink-0" />
          <span className="min-w-0">{policy.applied.lastError}</span>
        </p>
      ) : null}
      {state === 'failed' ? (
        <p className="text-dim" data-testid="allowlist-failed-help">
          {A.failedHelp}
        </p>
      ) : null}
      {state === 'unenforced' ? (
        <div className="flex flex-col gap-1" data-testid="allowlist-commands">
          <p className="text-dim">{A.commandsIntro}</p>
          {A.commands.map((command) => (
            <code key={command} className="w-fit rounded-control bg-sunken px-2 py-1 font-mono">
              {command}
            </code>
          ))}
        </div>
      ) : null}
      {changed !== null ? (
        <div role="alert" className={alertClass} data-testid="allowlist-changed">
          <AlertIcon size={16} className="mt-0.5 shrink-0" />
          <div className="flex min-w-0 flex-col gap-2">
            <p className="font-medium">{A.changed.title}</p>
            <p>{A.changed.text}</p>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="primary" onClick={() => rebase(changed)}>
                {A.changed.reload}
              </Button>
              <Button
                size="sm"
                onClick={() => {
                  setDismissed(changed.sha256);
                  setChanged(null);
                }}
              >
                {A.changed.keep}
              </Button>
            </div>
          </div>
        </div>
      ) : null}
      {hosts.length === 0 ? (
        <p className="text-dim" data-testid="allowlist-empty">
          {dirty ? A.empty.draft : state === 'applied' ? A.empty.applied : A.empty.other}
        </p>
      ) : (
        <ul
          aria-label={A.listLabel}
          className="flex flex-col divide-y divide-line rounded-control border border-line"
        >
          {hosts.map((host) => (
            <li key={host} className="flex items-center gap-3 px-3 py-1.5">
              <code className="min-w-0 flex-1 font-mono text-caption break-all">{host}</code>
              {newHosts.has(host) ? (
                <span className="text-caption text-dim">{A.notSaved}</span>
              ) : null}
              <Button
                size="sm"
                variant="quiet"
                aria-label={A.remove(host)}
                disabled={save.pending}
                onClick={() => {
                  setJustSaved(false);
                  setHosts((h) => h.filter((x) => x !== host));
                }}
              >
                <DeleteIcon size={14} />
              </Button>
            </li>
          ))}
        </ul>
      )}
      <form onSubmit={add} noValidate className="flex flex-col gap-1.5">
        <label htmlFor={inputId} className={labelClass}>
          {A.addLabel}
        </label>
        <div className="flex flex-wrap items-start gap-2">
          <TextInput
            id={inputId}
            value={text}
            onChange={(e) => {
              setText(e.target.value);
              setProblem(null);
            }}
            placeholder={A.addPlaceholder}
            autoComplete="off"
            spellCheck={false}
            aria-invalid={problem !== null}
            aria-describedby={problem !== null ? problemId : undefined}
            className="max-w-sm flex-1 font-mono"
            disabled={save.pending}
          />
          <Button type="submit" disabled={save.pending || full || text.trim() === ''}>
            {A.add}
          </Button>
        </div>
        {problem !== null ? (
          <p id={problemId} role="alert" className="text-caption text-danger">
            {problem}
          </p>
        ) : null}
      </form>
      {widening ? (
        <p role="alert" className={alertClass} data-testid="allowlist-widening">
          <AlertIcon size={16} className="mt-0.5 shrink-0" />
          <span>{A.wideningDuringRun}</span>
        </p>
      ) : (
        <ActionError error={save.error} message={A.saveFailed} />
      )}
      <div className="flex flex-wrap items-center gap-3">
        <Button
          variant="primary"
          disabled={(!dirty && !retry) || save.pending}
          onClick={() => void submit()}
        >
          {save.pending ? A.saving : dirty || !retry ? A.save : A.saveAgain}
        </Button>
        {dirty ? (
          <>
            <Button
              variant="quiet"
              disabled={save.pending}
              onClick={() => {
                setHosts([...base.hosts]);
                setProblem(null);
              }}
            >
              {A.reset}
            </Button>
            <span className="text-caption text-dim">{A.unsaved}</span>
          </>
        ) : justSaved ? (
          <span role="status" className="inline-flex items-center gap-1.5 text-success">
            <CheckIcon size={16} />
            {A.saved}
          </span>
        ) : null}
      </div>
    </div>
  );
}
