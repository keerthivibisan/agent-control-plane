import { createHash } from 'node:crypto';
import {
  canonicalPolicyJson,
  DEFAULT_PROJECT_POLICY,
  ProjectPolicyV1Schema,
  type ProjectPolicy,
} from '@acp/core';
import { DbError, StoredValueError } from '../../errors.js';
import type { RepositoryContext } from '../../internal/context.js';
import { lazy } from '../../internal/lazy.js';
import { parseInput, parseStoredJson, storedTimestamp } from '../../internal/validate.js';
import { guardWrite } from '../orchestration/shared.js';

/** A project's saved policy (ADR-0043 §7) and when the owner last saved it. */
export interface StoredProjectPolicy {
  projectId: string;
  /** The policy as saved (hosts sorted: the canonical form). */
  policy: ProjectPolicy;
  /** SHA-256 (lowercase hex) of `canonicalPolicyJson(policy)`. */
  sha256: string;
  updatedAt: string;
}

export interface ProjectPolicyRepository {
  /** The saved policy, or `undefined` when the project never saved one (it uses the default). */
  get(projectId: string): StoredProjectPolicy | undefined;
  /**
   * Creates or replaces the policy: the owner's action only. `invalid_input` for a policy core's
   * schema refuses, `not_found` for an unknown project.
   */
  put(projectId: string, policy: ProjectPolicy): StoredProjectPolicy;
  /**
   * Like `put`, but only when the stored policy's hash is `expectedSha256` (the default policy's
   * hash counts as the stored one while the project never saved a policy). The comparison and the
   * write are one transaction, so two editors that started from the same revision cannot both win:
   * the second gets `{ ok: false, current }` (`current` is undefined while the default stands) and
   * nothing is written.
   */
  putIfCurrent(
    projectId: string,
    policy: ProjectPolicy,
    expectedSha256: string,
  ):
    | { ok: true; stored: StoredProjectPolicy }
    | { ok: false; current: StoredProjectPolicy | undefined };
}

interface PolicyDbRow {
  project_id: string;
  policy_json: string;
  sha256: string;
  updated_at: string;
}

const T = 'project_policy';
const COLUMNS = 'project_id, policy_json, sha256, updated_at';

/** SHA-256 (lowercase hex) of the policy's canonical text: what the table's `sha256` holds. */
export function policySha256(policy: ProjectPolicy): string {
  return createHash('sha256').update(canonicalPolicyJson(policy), 'utf8').digest('hex');
}

function toStored(row: PolicyDbRow): StoredProjectPolicy {
  const policy = parseStoredJson(ProjectPolicyV1Schema, row.policy_json, T, 'policy_json');
  // A row edited by hand (text that is not the canonical form, or a hash that is not its hash)
  // is reported, never trusted: the hash is what a run would record.
  if (row.policy_json !== canonicalPolicyJson(policy)) {
    throw new StoredValueError(T, 'policy_json');
  }
  if (row.sha256 !== policySha256(policy)) throw new StoredValueError(T, 'sha256');
  return {
    projectId: row.project_id,
    policy,
    sha256: row.sha256,
    updatedAt: storedTimestamp(row.updated_at, T, 'updated_at'),
  };
}

export function createProjectPolicyRepository(ctx: RepositoryContext): ProjectPolicyRepository {
  const c = ctx.connection;
  const byProject = lazy(() => c.prepare(`SELECT ${COLUMNS} FROM ${T} WHERE project_id = ?`));
  const upsert = lazy(() =>
    c.prepare(
      `INSERT INTO ${T} (project_id, policy_json, sha256, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (project_id) DO UPDATE SET
         policy_json = excluded.policy_json, sha256 = excluded.sha256,
         updated_at = excluded.updated_at
       RETURNING ${COLUMNS}`,
    ),
  );

  const write = (projectId: string, policy: ProjectPolicy): StoredProjectPolicy => {
    const valid = parseInput(ProjectPolicyV1Schema, policy, 'project policy');
    const at = ctx.now().toISOString();
    return guardWrite('project policy', () =>
      toStored(
        upsert().get(projectId, canonicalPolicyJson(valid), policySha256(valid), at) as PolicyDbRow,
      ),
    );
  };
  const defaultSha = policySha256(DEFAULT_PROJECT_POLICY);
  const putIfCurrentTx = c.transaction(
    (projectId: string, policy: ProjectPolicy, expected: string) => {
      const row = byProject().get(projectId) as PolicyDbRow | undefined;
      const current = row ? toStored(row) : undefined;
      if ((current?.sha256 ?? defaultSha) !== expected) return { ok: false as const, current };
      return { ok: true as const, stored: write(projectId, policy) };
    },
  );

  return {
    get(projectId) {
      const row = byProject().get(projectId) as PolicyDbRow | undefined;
      return row ? toStored(row) : undefined;
    },
    put: write,
    putIfCurrent(projectId, policy, expectedSha256) {
      if (typeof expectedSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(expectedSha256)) {
        throw new DbError('invalid_input', 'invalid expected policy hash');
      }
      // `immediate`: the write lock is taken first, so another connection cannot slip in between
      // the comparison and the write.
      return putIfCurrentTx.immediate(projectId, policy, expectedSha256);
    },
  };
}
