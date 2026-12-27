import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect } from 'vitest';
import { projectVmName, type SbxSandbox } from '@acp/core';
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

type Op = 'available' | 'list' | 'create' | 'start' | 'stop' | 'remove';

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
}

export function createFakeSbx(): FakeSbx {
  const calls: string[] = [];
  const sandboxes = new Map<string, SbxSandbox>();
  const holds = new Map<Op, Promise<void>>();
  const fake: FakeSbx = {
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
