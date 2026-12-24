import { join } from 'node:path';
import { afterEach } from 'vitest';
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
  const state = { hasVm: false, runActive: false };
  const deps: ProjectPolicyServiceDeps = {
    repo: ws.projectPolicy,
    projectExists: (id) => repos.projects.getById(id) !== undefined,
    hasVm: () => state.hasVm,
    runActive: () => state.runActive,
  };
  return { db, ws, projectId, state, service: createProjectPolicyService(deps) };
}

export const policyOf = (...hosts: string[]) => ({
  version: 1 as const,
  egress: { allowHosts: hosts },
});

/** What `run` throws; fails the test when it does not throw. */
export function thrown(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error('expected the call to throw');
}
