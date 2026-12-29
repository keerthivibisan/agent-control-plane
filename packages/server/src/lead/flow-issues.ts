import {
  approvalsOf,
  DEFAULT_APPROVAL_MODE,
  projectLeadFlowIssues,
  type ProjectAgentSetup,
} from '@acp/core';
import type { RedesignRepositories } from '@acp/db';
import { errorFields, type Logger } from '../logger.js';
import { effectiveWorkflow } from '../workflow/graph.js';

/**
 * ADR-0044 step 6: why the project's workflow is not one the standing lead supports right now,
 * read without waiting (the stored graph, or its migration, with the project's approval mode).
 * Empty when it is supported. `undefined` when it cannot be read (no project, or an error): the
 * lead then serves nothing, which is the safe side. A project that has no setup row yet (made on
 * the first Start) is read with the mode a new setup starts with.
 */
export function createLeadFlowIssues(deps: {
  workflow: Pick<RedesignRepositories['workflow'], 'stored'>;
  /** The default playbook, when the project has one (ADR-0046 §11). */
  playbooks?: Pick<RedesignRepositories['playbooks'], 'getDefault' | 'materialiseStored'>;
  setup: { get(projectId: string): Pick<ProjectAgentSetup, 'allowlist' | 'approvals'> | undefined };
  logger: Logger;
}): (projectId: string) => readonly string[] | undefined {
  return (projectId) => {
    try {
      const stored = deps.workflow.stored(projectId);
      const setup = deps.setup.get(projectId);
      if (stored === undefined) return undefined;
      // ADR-0046 §11: the default playbook is the project's workflow once it exists.
      deps.playbooks?.materialiseStored(projectId);
      const playbook = deps.playbooks?.getDefault(projectId);
      if (playbook !== undefined) return projectLeadFlowIssues(playbook.graph);
      const mode = setup === undefined ? DEFAULT_APPROVAL_MODE : approvalsOf(setup).mode;
      return projectLeadFlowIssues(effectiveWorkflow(stored, mode).graph);
    } catch (error) {
      deps.logger.log('warn', 'lead workflow unreadable', { projectId, ...errorFields(error) });
      return undefined;
    }
  };
}
