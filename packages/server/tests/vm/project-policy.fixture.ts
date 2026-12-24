import { join } from 'node:path';
import { afterEach } from 'vitest';
import type { GlobalMode } from '../../src/vm/policy-enforcer.js';
import { createRepositories, createWorkspaceRepositories, openDatabase } from '@acp/db';
import { tempDir } from '../helpers.js';
import {
  createProjectPolicyService,
  type ProjectPolicyServiceDeps,
} from '../../src/vm/project-policy-service.js';

/*
 * ADR-0043 §7 tests: the real repository over a temp-file database, with switches for the two
 * things the service asks the rest of the app (a VM record, an active run). Synthetic data only.
 */

const open: { close(): void }[] = [];
afterEach(() => {
  for (const db of open.splice(0)) db.close();
});

export function setupPolicy() {
  const db = openDatabase(join(tempDir(), 'acp.sqlite'));
  open.push(db);
  const repos = createRepositories(db);
  const ws = createWorkspaceRepositories(db);
  const projectId = repos.projects.insert({ name: 'web', rootPath: '/home/user/web' }).id;
  const state = {
    hasVm: false,
    runActive: false,
    mode: 'deny-all' as GlobalMode,
    /** Projects `applyNow` was asked for, in order. */
    applied: [] as string[],
    /** What `applyNow` does: nothing, or throws. */
    applyThrows: false,
  };
  const deps: ProjectPolicyServiceDeps = {
    repo: ws.projectPolicy,
    applyState: ws.projectPolicyApply,
    projectExists: (id) => repos.projects.getById(id) !== undefined,
    hasVm: () => state.hasVm,
    runActive: () => state.runActive,
    globalMode: () => Promise.resolve(state.mode),
    applyNow: (id) => {
      state.applied.push(id);
      return state.applyThrows ? Promise.reject(new Error('boom')) : Promise.resolve();
    },
  };
  return { db, ws, projectId, state, service: createProjectPolicyService(deps) };
}

export const policyOf = (...hosts: string[]) => ({
  version: 1 as const,
  egress: { allowHosts: hosts },
});

/** What `run` rejects with or throws; fails the test when it does neither. */
export async function thrown(run: () => unknown): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error('expected the call to throw');
}

/** A save by an editor that has just read the stored policy: the usual, non-stale `PUT`. */
export async function edit(
  s: { service: ReturnType<typeof setupPolicy>['service']; projectId: string },
  policy: ReturnType<typeof policyOf>,
) {
  const current = await s.service.get(s.projectId);
  return s.service.put(s.projectId, policy, current.sha256);
}
