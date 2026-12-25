import type { ApprovalMode, LegacyWorkflowV1, WorkflowGraph } from '@acp/core';
import { useState } from 'react';
import { Button } from '../../../components/Button';
import { Dialog } from '../../../components/Dialog';
import { AlertIcon } from '../../../components/icons';
import { WORKFLOW_GRAPH_COPY } from '../../../lib/copy';
import { patternGraph } from './patternGraph';
import {
  COORDINATION_TAX,
  ORCHESTRATION_PATTERNS,
  PATTERNS_SOURCE,
  type OrchestrationPattern,
} from './patterns';

const P = WORKFLOW_GRAPH_COPY.patterns;

function Section({ title, children }: { title: string; children: string }) {
  return (
    <div className="flex flex-col gap-1">
      <h4 className="text-caption font-semibold text-dim">{title}</h4>
      <p className="text-body">{children}</p>
    </div>
  );
}

/**
 * The seven orchestration patterns: what each is for, how it maps to ACP, and a prompt to copy.
 * The runnable ones (1, 2, 5, 6, 7) replace the editor's graph, like a template, after the same
 * confirm when there are unsaved changes; the others are guidance only. Nothing is stored until Save.
 */
export function PatternsDialog({
  dirty,
  projectMode,
  legacyV1,
  onApply,
  onClose,
  writeText = (t: string) => navigator.clipboard.writeText(t),
}: {
  dirty: boolean;
  projectMode: ApprovalMode;
  legacyV1?: LegacyWorkflowV1 | undefined;
  onApply: (graph: WorkflowGraph) => void;
  onClose: () => void;
  writeText?: (text: string) => Promise<void>;
}) {
  const [selected, setSelected] = useState<OrchestrationPattern>(
    ORCHESTRATION_PATTERNS[0] as OrchestrationPattern, // the list is a non-empty constant
  );
  const [pending, setPending] = useState<WorkflowGraph | null>(null);
  const [copied, setCopied] = useState(false);
  const setup = selected.setup;

  const use = () => {
    if (setup === null) return;
    const graph = patternGraph(setup, { projectMode, legacyV1 });
    if (dirty) setPending(graph);
    else onApply(graph);
  };
  const copy = () => {
    void writeText(selected.kickoff).then(
      () => setCopied(true),
      () => setCopied(false),
    );
  };

  return (
    <Dialog
      title={P.title}
      description={P.description}
      onClose={onClose}
      testId="patterns-dialog"
      closeLabel={P.cancel}
      wide
    >
      {pending !== null ? (
        <div className="flex flex-col gap-4" data-testid="patterns-confirm">
          <p
            role="alert"
            className="flex items-start gap-2 rounded-control border border-warning/25 bg-warning-soft px-3 py-2.5 text-caption text-warning"
          >
            <AlertIcon size={14} className="mt-px shrink-0" />
            {P.confirm}
          </p>
          <div className="flex justify-end gap-2">
            <Button variant="quiet" onClick={() => setPending(null)}>
              {P.cancel}
            </Button>
            <Button variant="primary" data-autofocus onClick={() => onApply(pending)}>
              {P.replace}
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-4 sm:flex-row">
          <nav aria-label={P.list} className="flex shrink-0 flex-col gap-1 sm:w-60">
            {ORCHESTRATION_PATTERNS.map((p) => (
              <button
                key={p.id}
                type="button"
                aria-current={p.id === selected.id}
                data-testid={`pattern-${p.number}`}
                onClick={() => {
                  setSelected(p);
                  setCopied(false);
                }}
                className="rounded-control border border-line px-3 py-2 text-left text-body aria-[current=true]:border-accent aria-[current=true]:bg-accent-soft"
              >
                <span className="font-semibold">
                  {p.number}. {p.name}
                </span>
                <span className="block text-caption text-dim">
                  {p.setup === null ? P.guidance : P.runnable}
                </span>
              </button>
            ))}
          </nav>
          <section className="flex min-w-0 flex-1 flex-col gap-3" data-testid="pattern-detail">
            <h3 className="text-title font-semibold">{selected.name}</h3>
            <Section title={P.idea}>{selected.idea}</Section>
            <Section title={P.when}>{selected.whenToUse}</Section>
            <Section title={P.inAcp}>{selected.inAcp}</Section>
            <Section title={P.caveat}>{selected.caveat}</Section>
            {setup?.finalReviewers !== undefined ? (
              <div className="flex flex-col gap-1">
                <h4 className="text-caption font-semibold text-dim">{P.agentFilesTitle}</h4>
                <p className="text-caption text-dim">{P.agentFilesText}</p>
                <p className="font-mono text-caption">
                  {setup.finalReviewers.map((r) => r.agent).join(', ')}
                </p>
              </div>
            ) : null}
            <div className="flex flex-col gap-1">
              <h4 className="text-caption font-semibold text-dim">{P.kickoff}</h4>
              <pre className="whitespace-pre-wrap rounded-control border border-line bg-sunken px-3 py-2 text-caption">
                {selected.kickoff}
              </pre>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {setup !== null ? (
                <Button variant="primary" onClick={use} data-testid="pattern-use">
                  {P.use}
                </Button>
              ) : (
                <p className="text-caption text-dim" data-testid="pattern-guidance">
                  {P.guidanceHint}
                </p>
              )}
              <Button onClick={copy} data-testid="pattern-copy">
                {copied ? P.copied : P.copy}
              </Button>
            </div>
            <p className="border-t border-line pt-3 text-caption text-dim">{COORDINATION_TAX}</p>
            <p className="text-caption text-dim">
              {P.sourcePrefix}{' '}
              <a
                href={PATTERNS_SOURCE.url}
                target="_blank"
                rel="noreferrer noopener"
                className="underline"
              >
                {PATTERNS_SOURCE.title}
              </a>
              . {PATTERNS_SOURCE.note}
            </p>
          </section>
        </div>
      )}
    </Dialog>
  );
}
