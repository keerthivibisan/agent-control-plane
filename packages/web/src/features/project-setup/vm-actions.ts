import { useCallback, useSyncExternalStore } from 'react';
import {
  ApiError,
  createProjectVm,
  isProjectVmPath,
  removeProjectVm,
  startProjectVm,
  stopProjectVm,
  type ApiClient,
} from '../../lib/api';
import { useQueryStore } from '../../lib/query';
import type { QueryStore } from '../../lib/query-store';

export type VmActionName = 'create' | 'start' | 'stop' | 'remove';

/** What the owner's last VM action on a project did, kept for as long as the app is open. */
export interface VmActionState {
  /** The action whose request has not answered yet; null when none. */
  running: VmActionName | null;
  /** The last refused or failed action and why; cleared when the next one starts. */
  failed: { action: VmActionName; error: ApiError } | null;
}

const IDLE: VmActionState = Object.freeze({ running: null, failed: null });

function toApiError(e: unknown): ApiError {
  if (e instanceof ApiError) return e;
  return new ApiError({
    kind: 'parse',
    path: '',
    message: e instanceof Error ? e.message : 'unknown client error',
  });
}

/**
 * The owner's Create, Start, Stop and Remove of a project's VM. Each is one blocking POST (or
 * DELETE): the server answers when the VM is made, started, stopped or gone, which for a create
 * can take a minute. The request is kept here, not in the page, like the main-check runs
 * (`main-check-runs.ts`): leaving Settings and coming back still shows the action running, and
 * the page reads the VM's own `creating` status meanwhile. One action per project at a time (the
 * server would refuse a second with 409 `vm_busy` anyway). Afterwards, whatever the outcome, the
 * cached VM and allowlist reads are fetched again, because a refusal often means the state moved.
 */
export class ProjectVmActions {
  private readonly byProject = new Map<string, VmActionState>();
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly client: ApiClient,
    private readonly invalidate: (match: (key: string) => boolean) => void,
  ) {}

  /** The same object until something changes (for useSyncExternalStore). */
  state(projectId: string): VmActionState {
    return this.byProject.get(projectId) ?? IDLE;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Starts the action unless one is still going for this project. Resolves when the server has
   * answered; never rejects, a failure is kept in `state().failed`.
   */
  async run(projectId: string, action: VmActionName, memoryMiB?: number): Promise<void> {
    if (this.state(projectId).running !== null) return;
    this.put(projectId, { running: action, failed: null });
    let failed: VmActionState['failed'] = null;
    try {
      await this.send(projectId, action, memoryMiB);
    } catch (e) {
      failed = { action, error: toApiError(e) };
    }
    this.put(projectId, { running: null, failed });
    this.invalidate(isProjectVmPath(projectId));
  }

  private send(projectId: string, action: VmActionName, memoryMiB: number | undefined) {
    switch (action) {
      case 'create':
        return createProjectVm(
          this.client,
          projectId,
          memoryMiB === undefined ? {} : { memoryMiB },
        );
      case 'start':
        return startProjectVm(this.client, projectId);
      case 'stop':
        return stopProjectVm(this.client, projectId);
      case 'remove':
        return removeProjectVm(this.client, projectId);
    }
  }

  private put(projectId: string, next: VmActionState): void {
    this.byProject.set(projectId, next);
    for (const l of [...this.listeners]) l();
  }
}

/** One instance per query store, so every test (and the app) starts with nothing running. */
const instances = new WeakMap<QueryStore, ProjectVmActions>();

export function projectVmActionsFor(store: QueryStore): ProjectVmActions {
  let actions = instances.get(store);
  if (actions === undefined) {
    actions = new ProjectVmActions(store.client, (match) => store.invalidate(match));
    instances.set(store, actions);
  }
  return actions;
}

/** The project's VM action state and a stable `run`. */
export function useProjectVmActions(projectId: string) {
  const actions = projectVmActionsFor(useQueryStore());
  const subscribe = useCallback((l: () => void) => actions.subscribe(l), [actions]);
  const snapshot = useCallback(() => actions.state(projectId), [actions, projectId]);
  const state = useSyncExternalStore(subscribe, snapshot, snapshot);
  const run = useCallback(
    (action: VmActionName, memoryMiB?: number) => actions.run(projectId, action, memoryMiB),
    [actions, projectId],
  );
  return { ...state, run };
}
