import { SBX_RULE_ID } from '@acp/core';
import type { RepositoryContext } from '../../internal/context.js';
import { lazy } from '../../internal/lazy.js';
import { parseInput, parseStored, storedTimestamp, type Parser } from '../../internal/validate.js';
import { guardWrite, textParser } from '../orchestration/shared.js';

/**
 * What applying a project's policy to its VM left behind (ADR-0043 §6 and §7, migration 0021):
 * the hash the VM's rules were made to match, the app's sentence about a failed attempt, and the
 * `sbx` rules the app added (the only ones it ever removes).
 */
export interface PolicyApplyRecord {
  projectId: string;
  /** SHA-256 of the policy the VM's rules match; null when nothing was applied or an attempt failed. */
  appliedSha256: string | null;
  /** The app's own sentence about the last failed attempt, never `sbx` output. */
  lastError: string | null;
  updatedAt: string;
}

export interface PolicyRuleRecord {
  ruleId: string;
  /** The allowlist host the rule stands for, as it was passed to `sbx`. */
  resource: string;
}

export interface ProjectPolicyApplyRepository {
  get(projectId: string): PolicyApplyRecord | undefined;
  /** The policy with this hash is applied: records it and clears the last error. */
  setApplied(projectId: string, sha256: string): PolicyApplyRecord;
  /** An attempt failed: records the sentence and forgets the applied hash (the rules are unknown). */
  setFailed(projectId: string, lastError: string): PolicyApplyRecord;
  /** Nothing is applied and nothing failed (the policy is not enforced): clears both. */
  setNotApplied(projectId: string): void;
  /** The rules the app added to the project's VM, oldest first. */
  listRules(projectId: string): PolicyRuleRecord[];
  addRule(projectId: string, rule: PolicyRuleRecord): void;
  /** True when a row was removed. */
  removeRule(projectId: string, ruleId: string): boolean;
  /** The VM is gone: forgets the apply state and every rule. */
  clear(projectId: string): void;
}

interface ApplyDbRow {
  project_id: string;
  applied_sha256: string | null;
  last_error: string | null;
  updated_at: string;
}

const T = 'project_policy_apply';
const R = 'project_policy_rule';
export const MAX_POLICY_APPLY_ERROR_LENGTH = 500;

const hex64: Parser<string> = {
  safeParse(value) {
    return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
      ? { success: true, data: value }
      : { success: false, error: new Error('not a SHA-256') };
  },
};
const ruleIdText: Parser<string> = {
  safeParse(value) {
    return typeof value === 'string' && SBX_RULE_ID.test(value)
      ? { success: true, data: value }
      : { success: false, error: new Error('not a rule id') };
  },
};
const resourceText = textParser(1, 260);
const errorText = textParser(1, MAX_POLICY_APPLY_ERROR_LENGTH);

function toRecord(row: ApplyDbRow): PolicyApplyRecord {
  return {
    projectId: row.project_id,
    appliedSha256:
      row.applied_sha256 === null
        ? null
        : parseStored(hex64, row.applied_sha256, T, 'applied_sha256'),
    lastError:
      row.last_error === null ? null : parseStored(errorText, row.last_error, T, 'last_error'),
    updatedAt: storedTimestamp(row.updated_at, T, 'updated_at'),
  };
}

export function createProjectPolicyApplyRepository(
  ctx: RepositoryContext,
): ProjectPolicyApplyRepository {
  const c = ctx.connection;
  const COLUMNS = 'project_id, applied_sha256, last_error, updated_at';
  const byProject = lazy(() => c.prepare(`SELECT ${COLUMNS} FROM ${T} WHERE project_id = ?`));
  const upsert = lazy(() =>
    c.prepare(
      `INSERT INTO ${T} (project_id, applied_sha256, last_error, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (project_id) DO UPDATE SET
         applied_sha256 = excluded.applied_sha256, last_error = excluded.last_error,
         updated_at = excluded.updated_at
       RETURNING ${COLUMNS}`,
    ),
  );
  const deleteApply = lazy(() => c.prepare(`DELETE FROM ${T} WHERE project_id = ?`));
  const rules = lazy(() =>
    c.prepare(`SELECT rule_id, resource FROM ${R} WHERE project_id = ? ORDER BY rowid`),
  );
  const addRule = lazy(() =>
    c.prepare(`INSERT INTO ${R} (project_id, rule_id, resource) VALUES (?, ?, ?)`),
  );
  const removeRule = lazy(() => c.prepare(`DELETE FROM ${R} WHERE project_id = ? AND rule_id = ?`));
  const deleteRules = lazy(() => c.prepare(`DELETE FROM ${R} WHERE project_id = ?`));

  function write(projectId: string, sha: string | null, error: string | null): PolicyApplyRecord {
    return guardWrite('policy apply state', () =>
      toRecord(upsert().get(projectId, sha, error, ctx.now().toISOString()) as ApplyDbRow),
    );
  }

  return {
    get(projectId) {
      const row = byProject().get(projectId) as ApplyDbRow | undefined;
      return row ? toRecord(row) : undefined;
    },
    setApplied(projectId, sha256) {
      return write(projectId, parseInput(hex64, sha256, 'applied policy hash'), null);
    },
    setFailed(projectId, lastError) {
      return write(projectId, null, parseInput(errorText, lastError, 'policy apply error'));
    },
    setNotApplied(projectId) {
      deleteApply().run(projectId);
    },
    listRules(projectId) {
      return (rules().all(projectId) as { rule_id: string; resource: string }[]).map((r) => ({
        ruleId: parseStored(ruleIdText, r.rule_id, R, 'rule_id'),
        resource: parseStored(resourceText, r.resource, R, 'resource'),
      }));
    },
    addRule(projectId, rule) {
      const ruleId = parseInput(ruleIdText, rule.ruleId, 'policy rule id');
      const resource = parseInput(resourceText, rule.resource, 'policy rule resource');
      guardWrite('policy rule', () => addRule().run(projectId, ruleId, resource));
    },
    removeRule(projectId, ruleId) {
      return removeRule().run(projectId, ruleId).changes > 0;
    },
    clear(projectId) {
      deleteApply().run(projectId);
      deleteRules().run(projectId);
    },
  };
}
