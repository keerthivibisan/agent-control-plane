import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect } from 'vitest';
import { projectVmName, sbxSandboxScope, type SbxPolicyRule, type SbxSandbox } from '@acp/core';
import type { ProjectVmInsertInput, ProjectVmRecord, ProjectVmRepository } from '@acp/db';
import {
  createProjectVmService,
  type ProjectVmServiceDeps,
} from '../../src/vm/project-vm-service.js';
import type { SbxAvailability, SbxClient, SbxFailure, SbxResult } from '../../src/vm/types.js';

/*
 * ADR-0043 (proposed) tests: an in-memory repository and a scripted `sbx` client. Nothing here
 * runs `sbx` or `docker`, reads a real user folder or touches the network.
 */

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

/** A fresh temp folder, removed after the test. */
export function tempFolder(prefix = 'acp-vm-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export const GIB = 1024 ** 3;
export const T0 = new Date('2026-12-22T10:00:00.000Z');

export interface FakeRepo extends ProjectVmRepository {
  /** Project ids the repository accepts, like the foreign key does. */
  readonly known: Set<string>;
  /** Makes the next `remove` throw. */
  failRemove: boolean;
}

export function createFakeRepo(known: readonly string[]): FakeRepo {
  const rows = new Map<string, ProjectVmRecord>();
  const repo: FakeRepo = {
    known: new Set(known),
    failRemove: false,
    get: (id) => rows.get(id),
    insert(input: ProjectVmInsertInput) {
      if (!repo.known.has(input.projectId)) throw new Error('not_found');
      if (rows.has(input.projectId)) throw new Error('conflict');
      const row: ProjectVmRecord = {
        ...input,
        createdAt: T0.toISOString(),
        lastError: null,
        updatedAt: T0.toISOString(),
      };
      rows.set(input.projectId, row);
      return row;
    },
    setLastError(id, lastError) {
      const row = rows.get(id);
      if (row === undefined) return undefined;
      const next = { ...row, lastError };
      rows.set(id, next);
      return next;
    },
    remove(id) {
      if (repo.failRemove) throw new Error('db down');
      return rows.delete(id);
    },
    list: () => [...rows.values()].sort((a, b) => a.projectId.localeCompare(b.projectId)),
  };
  return repo;
}

type Op =
  | 'available'
  | 'list'
  | 'create'
  | 'start'
  | 'stop'
  | 'remove'
  | 'policyLs'
  | 'policyAllow'
  | 'policyRemove';

export interface FakeSbx extends SbxClient {
  /** Every call, in order: `create acp-p-x`, `stop acp-p-x`, `list`, ... */
  readonly calls: string[];
  readonly sandboxes: Map<string, SbxSandbox>;
  /** Makes an operation fail with this kind (`available` fails as `not installed`). */
  fail: Partial<Record<Op, SbxFailure>>;
  /** Makes a failing `create` leave its half-made sandbox in the list, as a real sbx can. */
  leaveOnCreateFail: boolean;
  /** Makes an operation throw, as a bug in the client would. */
  explode: Partial<Record<Op, boolean>>;
  /** Holds an operation until the returned function is called. */
  hold(op: Op): () => void;
  /** Adds a sandbox as if it had been made outside the app, or by another data folder. */
  add(name: string, status: string, workspaces: string[]): void;
  /** The machine's global rules (default: the "balanced" shape, which is not deny-all). */
  globalRules: SbxPolicyRule[];
  /** The rules scoped to each sandbox (the kit's rule is added at read time, never stored). */
  readonly sandboxRules: Map<string, SbxPolicyRule[]>;
  /** Hosts for which `policyAllow` fails with this kind, before any rule is made. */
  failAllowHost: Map<string, SbxFailure>;
  /** Hosts for which `policyAllow` makes the rule and then fails (the answer never came). */
  failAfterAddHost: Map<string, SbxFailure>;
  /** The numbers (1 is the first) of the `policyRules` calls that fail with a timeout. */
  failLsCalls: Set<number>;
  /** Makes the host's rule a `covered` answer (no new rule), as sbx does when another covers it. */
  coveredHosts: Set<string>;
}

export const KIT_RULE_ID = 'kit-rule';
const rule = (over: Partial<SbxPolicyRule>): SbxPolicyRule => ({
  id: 'r',
  name: null,
  scope: 'global',
  decision: 'allow',
  resourceType: 'network',
  status: 'active',
  editable: true,
  resources: [],
  ...over,
});
/** What `sbx policy init balanced` leaves: allow rules and the fallback deny. */
export const BALANCED_RULES: SbxPolicyRule[] = [
  rule({ id: 'default-ai-services', resources: ['api.anthropic.com:443'] }),
  rule({ id: 'default-package-managers', resources: ['registry.npmjs.org:443'] }),
  rule({ id: 'default-deny-all', decision: 'deny', editable: false, resources: ['**'] }),
];
/** What `sbx policy init deny-all` is taken to leave (the shape the detector is written against). */
export const DENY_ALL_RULES: SbxPolicyRule[] = [
  rule({ id: 'default-fs', resourceType: 'filesystem:read', editable: false, resources: ['**'] }),
  rule({ id: 'default-deny-all', decision: 'deny', editable: false, resources: ['**'] }),
];

export function createFakeSbx(): FakeSbx {
  const calls: string[] = [];
  const sandboxes = new Map<string, SbxSandbox>();
  const holds = new Map<Op, Promise<void>>();
  let ruleCounter = 0;
  let lsCalls = 0;
  const fake: FakeSbx = {
    globalRules: [...BALANCED_RULES],
    sandboxRules: new Map(),
    failAllowHost: new Map(),
    failAfterAddHost: new Map(),
    failLsCalls: new Set(),
    coveredHosts: new Set(),
    calls,
    sandboxes,
    fail: {},
    leaveOnCreateFail: false,
    explode: {},
    hold(op) {
      let release!: () => void;
      holds.set(
        op,
        new Promise<void>((resolve) => {
          release = () => {
            holds.delete(op);
            resolve();
          };
        }),
      );
      return release;
    },
    add(name, status, workspaces) {
      sandboxes.set(name, { name, status, memoryMiB: 3072, workspaces, createdAt: null });
    },
    async available(): Promise<SbxAvailability> {
      calls.push('available');
      await holds.get('available');
      if (fake.fail.available !== undefined) return { ok: false, reason: 'sbx is not installed.' };
      return { ok: true, version: '0.99.0' };
    },
    async list() {
      calls.push('list');
      await holds.get('list');
      if (fake.explode.list === true) throw new Error('boom');
      const failure = fake.fail.list;
      if (failure !== undefined) return { ok: false, failure };
      return { ok: true, value: [...sandboxes.values()].map((s) => ({ ...s })) };
    },
    async create(input) {
      calls.push(`create ${input.name}`);
      await holds.get('create');
      const failure = fake.fail.create;
      if (failure === undefined || fake.leaveOnCreateFail) {
        sandboxes.set(input.name, {
          name: input.name,
          status: failure === undefined ? 'running' : 'stopped',
          memoryMiB: input.memoryMiB,
          workspaces: [input.workspace],
          createdAt: null,
        });
      }
      if (failure !== undefined) return { ok: false, failure };
      return { ok: true, value: undefined };
    },
    async start(name) {
      calls.push(`start ${name}`);
      await holds.get('start');
      const failure = fake.fail.start;
      if (failure !== undefined) return { ok: false, failure };
      const s = sandboxes.get(name);
      if (s !== undefined) sandboxes.set(name, { ...s, status: 'running' });
      return { ok: true, value: undefined };
    },
    async stop(name) {
      calls.push(`stop ${name}`);
      await holds.get('stop');
      const failure = fake.fail.stop;
      if (failure !== undefined) return { ok: false, failure };
      const s = sandboxes.get(name);
      if (s !== undefined) sandboxes.set(name, { ...s, status: 'stopped' });
      return { ok: true, value: undefined };
    },
    async remove(name): Promise<SbxResult<void>> {
      calls.push(`remove ${name}`);
      await holds.get('remove');
      if (fake.explode.remove === true) throw new Error('boom');
      const failure = fake.fail.remove;
      if (failure !== undefined) return { ok: false, failure };
      sandboxes.delete(name);
      // A VM's rules go with it.
      fake.sandboxRules.delete(name);
      return { ok: true, value: undefined };
    },
    async policyRules(name) {
      calls.push(name === undefined ? 'policy-ls' : `policy-ls ${name}`);
      await holds.get('policyLs');
      if (fake.explode.policyLs === true) throw new Error('boom');
      lsCalls += 1;
      if (fake.failLsCalls.has(lsCalls)) return { ok: false, failure: 'timeout' };
      const failure = fake.fail.policyLs;
      if (failure !== undefined) return { ok: false, failure };
      const own =
        name === undefined
          ? []
          : [
              rule({
                id: KIT_RULE_ID,
                name: `kit:${name}`,
                scope: sbxSandboxScope(name),
                editable: false,
                resources: ['api.anthropic.com:443', 'platform.claude.com:443'],
              }),
              ...(fake.sandboxRules.get(name) ?? []),
            ];
      return { ok: true, value: [...fake.globalRules.map((r) => ({ ...r })), ...own] };
    },
    async policyAllow(name, host) {
      calls.push(`policy-allow ${name} ${host}`);
      await holds.get('policyAllow');
      if (fake.explode.policyAllow === true) throw new Error('boom');
      const failure = fake.failAllowHost.get(host) ?? fake.fail.policyAllow;
      if (failure !== undefined) return { ok: false, failure };
      const existing = fake.sandboxRules.get(name) ?? [];
      if (fake.coveredHosts.has(host) || existing.some((r) => r.resources.includes(host))) {
        return { ok: true, value: { kind: 'covered' } };
      }
      const id = `rule-${String(++ruleCounter)}`;
      fake.sandboxRules.set(name, [
        ...existing,
        rule({ id, scope: sbxSandboxScope(name), resources: [host] }),
      ]);
      const late = fake.failAfterAddHost.get(host);
      if (late !== undefined) return { ok: false, failure: late };
      return { ok: true, value: { kind: 'added', ruleId: id } };
    },
    async policyRemove(name, ruleId) {
      calls.push(`policy-rm ${name} ${ruleId}`);
      await holds.get('policyRemove');
      const failure = fake.fail.policyRemove;
      if (failure !== undefined) return { ok: false, failure };
      const existing = fake.sandboxRules.get(name) ?? [];
      // Like sbx: a rule that is not there, or the kit's, cannot be removed.
      if (!existing.some((r) => r.id === ruleId)) return { ok: false, failure: 'exit' };
      fake.sandboxRules.set(
        name,
        existing.filter((r) => r.id !== ruleId),
      );
      return { ok: true, value: undefined };
    },
  };
  return fake;
}

export interface VmHarness {
  service: ReturnType<typeof createProjectVmService>;
  repo: FakeRepo;
  sbx: FakeSbx;
  dataDir: string;
  /** `<dataDir>/projects` */
  projectsDir: string;
  /** The clock `now()` reads; set `clock.now` to move time. */
  clock: { now: Date };
  logs: { level: string; message: string; fields: Record<string, unknown> }[];
  /** Free bytes the fake disk reports. */
  disk: { free: number | Error };
  projectIds: Set<string>;
  /** The VM name for a project id. */
  nameOf: (id: string) => string;
}

export const PROJECT = 'p-111';
export const OTHER = 'p-222';

export function setupVm(
  options: {
    projectIds?: readonly string[];
    deps?: Partial<ProjectVmServiceDeps>;
  } = {},
): VmHarness {
  const ids = options.projectIds ?? [PROJECT, OTHER];
  const dataDir = tempFolder();
  const repo = createFakeRepo(ids);
  const sbx = createFakeSbx();
  const clock = { now: T0 };
  const logs: VmHarness['logs'] = [];
  const disk: VmHarness['disk'] = { free: 100 * GIB };
  const projectIds = new Set(ids);
  const service = createProjectVmService({
    repo,
    projects: { getById: (id) => (projectIds.has(id) ? { id } : undefined) },
    sbx,
    dataDir,
    logger: {
      log: (level, message, fields = {}) => void logs.push({ level, message, fields }),
    },
    now: () => clock.now,
    freeBytes: () =>
      disk.free instanceof Error ? Promise.reject(disk.free) : Promise.resolve(disk.free),
    ...options.deps,
  });
  return {
    service,
    repo,
    sbx,
    dataDir,
    projectsDir: join(dataDir, 'projects'),
    clock,
    logs,
    disk,
    projectIds,
    nameOf: projectVmName,
  };
}

/** Matches any function (an `expect.any` typed as the value it stands for in an expected object). */
export const anyFunction: unknown = expect.any(Function);

/** Matches a string against `pattern`, typed as a string so it can stand in a typed object. */
export function stringMatching(pattern: RegExp): string {
  return expect.stringMatching(pattern) as string;
}
