// Temp folders, a temp git repository and the scripted fake adapter: never sbx or claude.
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createGitRunner, createWorkspaceManager } from '../../src/workspace/index.js';
import { GIT_TEST_ENV, tempDir } from '../workspace/helpers.js';
import { emulatedVm } from '../workspace/vm-reach.js';
import { setupControl } from './helpers.js';

/*
 * ADR-0043 (proposed): after a crash an agent may still run in a project's VM. On start the app
 * stops each project VM before it removes anything in that project's folder, and leaves the folder
 * of a VM that did not stop (it cannot know what the agent is doing there).
 */

const RUN = '3f1c2a9e-0b4d-4c55-9b0e-5a7d2f1e8c01';
const AGENT = 'b7e4d2a1-6c3f-4e8a-9d10-2f5b7c9e0a12';
const LEFTOVERS = [
  ['runs', RUN, 'attachments'],
  ['read', 'assistant'],
  ['ticket-checkouts', RUN, AGENT],
  ['review-checkouts', RUN, AGENT],
  ['worktrees', RUN, AGENT],
];

describe('start-up cleanup of VM folders (ADR-0043)', () => {
  it('stops the VMs first and leaves the folder of a VM that did not stop', async () => {
    const dataDir = tempDir('acp-vmstart-data-');
    const folderOf = (id: string) => join(dataDir, 'projects', id);
    for (const id of ['proj-stopped', 'proj-running']) {
      for (const parts of LEFTOVERS) mkdirSync(join(folderOf(id), ...parts), { recursive: true });
    }
    const stopped = new Set<string>();
    const seenAtPrepare: boolean[] = [];
    const vmSweep = {
      prepare() {
        // Nothing was removed before the VMs were stopped.
        for (const parts of LEFTOVERS) {
          seenAtPrepare.push(existsSync(join(folderOf('proj-stopped'), ...parts)));
        }
        stopped.add('proj-stopped'); // `sbx stop` worked; for proj-running it failed.
        return Promise.resolve();
      },
      sweepable: (id: string) => stopped.has(id),
    };
    const projectRootOf = (id: string) => folderOf(id);
    // After `prepare` the VMs are stopped: the sweep removes on the host, with each VM held so.
    const vmReach = emulatedVm(projectRootOf);
    vmReach.state.running = false;
    const workspaces = createWorkspaceManager({
      dataDir,
      git: createGitRunner({ env: GIT_TEST_ENV }),
      projectRootOf,
      vmSweepable: vmSweep.sweepable,
      vmReach,
    });

    await setupControl({ dataDir, overrides: { workspaces, vmSweep, projectRootOf, vmReach } });

    expect(seenAtPrepare).toEqual(LEFTOVERS.map(() => true));
    for (const parts of LEFTOVERS) {
      expect(existsSync(join(folderOf('proj-stopped'), ...parts))).toBe(false);
      expect(existsSync(join(folderOf('proj-running'), ...parts))).toBe(true);
    }
  });
});
