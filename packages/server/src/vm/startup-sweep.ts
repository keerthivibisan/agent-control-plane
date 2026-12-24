import { lstat, readdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { projectVmName } from '@acp/core';
import type { ProjectVmRepository } from '@acp/db';
import { errorFields, type Logger } from '../logger.js';
import type { ProjectVmService, SbxClient } from './types.js';

/**
 * ADR-0043: which project folders the start-up cleanup may enter. An agent from before a crash may
 * still run in a project's VM and change its folder while it is removed, so a folder is swept
 * only when no VM can be running on it:
 * - a project with a VM record: its VM was stopped first (`sbx stop` succeeded);
 * - a folder with no VM record: `sbx ls` answered and lists no `acp-p-<id>` sandbox (a project
 *   that is gone included). When `sbx` cannot be asked, such folders are left this time.
 */
export interface VmStartupSweep {
  prepare: () => Promise<void>;
  sweepable: (projectId: string) => boolean;
}

export function createVmStartupSweep(deps: {
  dataDir: string;
  repo: Pick<ProjectVmRepository, 'list' | 'get'>;
  /** Absent (demo mode): there is no VM service, so no project folder is swept. */
  service: Pick<ProjectVmService, 'stop'> | undefined;
  sbx: Pick<SbxClient, 'list'> | undefined;
  logger: Logger;
}): VmStartupSweep {
  const safe = new Set<string>();

  /** The names of real folders (never links) in `<dataDir>/projects`; [] when there is none. */
  async function folderIds(): Promise<string[]> {
    try {
      const projects = join(await realpath(deps.dataDir), 'projects');
      if (!(await lstat(projects)).isDirectory()) return [];
      return (await readdir(projects, { withFileTypes: true }))
        .filter((e) => e.isDirectory())
        .map((e) => e.name);
    } catch {
      return [];
    }
  }

  return {
    async prepare() {
      const service = deps.service;
      if (service === undefined) return;
      await Promise.all(
        deps.repo.list().map(async (record) => {
          try {
            await service.stop(record.projectId);
            safe.add(record.projectId);
          } catch (error) {
            deps.logger.log('warn', 'project vm not stopped; its folder is not cleaned', {
              projectId: record.projectId,
              ...errorFields(error),
            });
          }
        }),
      );
      const unrecorded = (await folderIds()).filter((id) => deps.repo.get(id) === undefined);
      if (unrecorded.length === 0 || deps.sbx === undefined) return;
      const listed = await deps.sbx.list().catch(() => null);
      if (listed === null || !listed.ok) {
        deps.logger.log('warn', 'sbx not asked; folders without a VM are not cleaned', {
          folders: unrecorded.length,
        });
        return;
      }
      const names = new Set(listed.value.map((s) => s.name));
      for (const id of unrecorded) {
        let name: string;
        try {
          name = projectVmName(id);
        } catch {
          continue; // Not a project id: not a folder this app made.
        }
        if (!names.has(name)) safe.add(id);
      }
    },
    sweepable: (projectId) => safe.has(projectId),
  };
}
