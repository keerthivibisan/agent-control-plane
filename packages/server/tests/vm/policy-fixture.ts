import { join } from 'node:path';
import { afterEach } from 'vitest';
import { projectVmName, type ProjectPolicy } from '@acp/core';
import {
  createRepositories,
  createWorkspaceRepositories,
  openDatabase,
  policySha256,
  type PendingRuleRecord,
  type PolicyApplyRecord,
  type PolicyRuleRecord,
  type ProjectPolicyApplyRepository,
  type StoredProjectPolicy,
} from '@acp/db';
import { tempDir } from '../helpers.js';
import { createPolicyEnforcer, type PolicyOps } from '../../src/vm/policy-enforcer.js';
import { DENY_ALL_RULES, PROJECT, createFakeSbx, setupVm, type VmHarness } from './fakes.js';

/*
 * ADR-0043 §7 tests: the real policy repositories over a temp-file database, a scripted sbx whose
 * global policy is deny-all unless a test says otherwise, and the real enforcer. Synthetic data.
 */

const open: { close(): void }[] = [];
afterEach(() => {
  for (const db of open.splice(0)) db.close();
});

export const policyOf = (...hosts: string[]): ProjectPolicy => ({
  version: 1,
  egress: { allowHosts: hosts },
});

export function setupEnforcer(options: { withVm?: boolean } = {}) {
  const db = openDatabase(join(tempDir(), 'acp.sqlite'));
  open.push(db);
  const repos = createRepositories(db);
  const ws = createWorkspaceRepositories(db);
  const projectId = repos.projects.insert({ name: 'web', rootPath: '/home/user/web' }).id;
  const name = projectVmName(projectId);
  if (options.withVm !== false) {
    ws.projectVm.insert({
      projectId,
      name,
      memoryMiB: 3072,
      workspace: `/home/user/.acp/projects/${projectId}`,
    });
  }
  const sbx = createFakeSbx();
  sbx.globalRules = DENY_ALL_RULES.map((r) => ({ ...r }));
  sbx.add(name, 'running', [`/home/user/.acp/projects/${projectId}`]);
  const logs: { message: string; fields: Record<string, unknown> }[] = [];
  const enforcer = createPolicyEnforcer({
    vms: ws.projectVm,
    policies: ws.projectPolicy,
    applyState: ws.projectPolicyApply,
    sbx,
    logger: { log: (_level, message, fields = {}) => void logs.push({ message, fields }) },
  });
  const ops: PolicyOps = {
    rules: (n) => sbx.policyRules(n),
    allow: (n, host) => sbx.policyAllow(n, host),
    remove: (n, id) => sbx.policyRemove(n, id),
  };
  /** The resources of the allow rules the app (not the kit) has on the VM now. */
  const allowed = (): string[] =>
    (sbx.sandboxRules.get(name) ?? []).flatMap((r) => r.resources).sort();
  /** The sbx calls that change something. */
  const changes = (): string[] =>
    sbx.calls.filter((c) => c.startsWith('policy-allow') || c.startsWith('policy-rm'));
  return { db, ws, projectId, name, sbx, enforcer, ops, logs, allowed, changes };
}

// ---- the VM service with an enforcer, over in-memory policy repositories ----

export interface MemoryPolicyStore {
  policies: Map<string, StoredProjectPolicy>;
  apply: ProjectPolicyApplyRepository & {
    records: Map<string, PolicyApplyRecord>;
    rules: Map<string, PolicyRuleRecord[]>;
    pending: Map<string, PendingRuleRecord[]>;
  };
  save(projectId: string, policy: ProjectPolicy): StoredProjectPolicy;
}

export function memoryPolicyStore(): MemoryPolicyStore {
  const policies = new Map<string, StoredProjectPolicy>();
  const records = new Map<string, PolicyApplyRecord>();
  const rules = new Map<string, PolicyRuleRecord[]>();
  const pending = new Map<string, PendingRuleRecord[]>();
  const at = '2026-12-24T10:00:00.000Z';
  const write = (projectId: string, sha: string | null, error: string | null) => {
    const record = {
      projectId,
      appliedSha256: sha,
      lastError: error,
      updatedAt: at,
      enforcedSince: records.get(projectId)?.enforcedSince ?? null,
    };
    records.set(projectId, record);
    return record;
  };
  return {
    policies,
    save(projectId, policy) {
      const stored = { projectId, policy, sha256: policySha256(policy), updatedAt: at };
      policies.set(projectId, stored);
      return stored;
    },
    apply: {
      records,
      rules,
      pending,
      get: (id) => records.get(id),
      markEnforced(id) {
        const old = records.get(id);
        records.set(id, {
          projectId: id,
          appliedSha256: old?.appliedSha256 ?? null,
          lastError: old?.lastError ?? null,
          updatedAt: at,
          enforcedSince: old?.enforcedSince ?? at,
        });
      },
      addPending(id, resource, existingRuleIds) {
        const now = pending.get(id) ?? [];
        if (!now.some((r) => r.resource === resource)) {
          pending.set(id, [
            ...now,
            { resource, existingRuleIds: [...existingRuleIds], ambiguousAt: null },
          ]);
        }
      },
      markPendingAmbiguous(id, resource) {
        const row = (pending.get(id) ?? []).find((r) => r.resource === resource);
        if (row === undefined || row.ambiguousAt !== null) return false;
        row.ambiguousAt = at;
        return true;
      },
      listPending: (id) => [...(pending.get(id) ?? [])],
      removePending(id, resource) {
        const now = pending.get(id) ?? [];
        pending.set(
          id,
          now.filter((r) => r.resource !== resource),
        );
        return now.some((r) => r.resource === resource);
      },
      setApplied: (id, sha) => write(id, sha, null),
      setFailed: (id, error) => write(id, null, error),
      setNotApplied: (id) => void records.delete(id),
      listRules: (id) => [...(rules.get(id) ?? [])],
      addRule: (id, rule) => void rules.set(id, [...(rules.get(id) ?? []), rule]),
      removeRule(id, ruleId) {
        const before = rules.get(id) ?? [];
        rules.set(
          id,
          before.filter((r) => r.ruleId !== ruleId),
        );
        return before.some((r) => r.ruleId === ruleId);
      },
      clear(id) {
        records.delete(id);
        rules.delete(id);
        pending.delete(id);
      },
    },
  };
}

export function setupVmWithPolicy(options: { denyAll?: boolean } = {}) {
  const store = memoryPolicyStore();
  // The enforcer reads the harness's repository and sbx; they are made first, so build in two steps.
  const holder: { h?: VmHarness } = {};
  const enforcer = createPolicyEnforcer({
    vms: { get: (id) => holder.h?.repo.get(id) },
    policies: { get: (id) => store.policies.get(id) },
    applyState: store.apply,
    sbx: {
      policyRules: (name) => {
        const sbx = holder.h?.sbx;
        if (sbx === undefined) throw new Error('harness not ready');
        return sbx.policyRules(name);
      },
    },
    logger: { log: () => undefined },
  });
  const h = setupVm({ deps: { policy: enforcer } });
  holder.h = h;
  if (options.denyAll !== false) h.sbx.globalRules = DENY_ALL_RULES.map((r) => ({ ...r }));
  /** The resources of the allow rules the app has on a project's VM now. */
  const allowed = (projectId = PROJECT): string[] =>
    (h.sbx.sandboxRules.get(h.nameOf(projectId)) ?? []).flatMap((r) => r.resources).sort();
  return { ...h, store, enforcer, allowed };
}
