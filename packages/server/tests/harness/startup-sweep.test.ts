import { DEFAULT_EXECUTION_LIMITS } from '@acp/core';
import { createRepositories, createWorkspaceRepositories, openDatabase } from '@acp/db';
import { describe, expect, it } from 'vitest';
import { startServer } from '../../src/bootstrap.js';
import { loadConfig } from '../../src/config.js';
import type { CheckRunner } from '../../src/harness/index.js';
import { silentLogger } from '../../src/logger.js';
import { tempDir } from '../helpers.js';

/*
 * ADR-0041 §6: the startup sweep of leftover check containers runs only when a project uses the
 * docker backend. A fake runner records it; nothing starts `docker`. Synthetic paths only.
 */

function fakeRunner(): { runner: CheckRunner; sweeps: ReadonlySet<string>[] } {
  const sweeps: ReadonlySet<string>[] = [];
  return {
    sweeps,
    runner: {
      run: () => Promise.resolve([]),
      runSetup: () => Promise.resolve([]),
      sweep: (projectIds) => {
        sweeps.push(projectIds);
        return Promise.resolve({ removed: 0 });
      },
    },
  };
}

/** A live data folder with two registered projects; `docker` sets the first to the docker backend. */
function dataDirWith(docker: boolean): { dataDir: string; ids: string[] } {
  const dataDir = tempDir();
  const config = loadConfig({ ACP_MODE: 'live', ACP_DATA_DIR: dataDir });
  const db = openDatabase(config.databasePath);
  try {
    const repos = createRepositories(db);
    const ids = ['web', 'api'].map(
      (name) => repos.projects.insert({ name, rootPath: `/home/user/${name}` }).id,
    );
    if (docker) {
      createWorkspaceRepositories(db).projectExecution.upsert(ids[0] ?? '', {
        backend: 'docker',
        image: 'node:22',
        limits: DEFAULT_EXECUTION_LIMITS,
        network: 'none',
      });
    }
    return { dataDir, ids };
  } finally {
    db.close();
  }
}

async function start(dataDir: string, runner: CheckRunner): Promise<void> {
  const server = await startServer({
    config: loadConfig({
      ACP_MODE: 'live',
      ACP_DATA_DIR: dataDir,
      ACP_CLAUDE_DIR: tempDir(),
      ACP_POLL_INTERVAL_MS: '60000',
    }),
    logger: silentLogger,
    port: 0,
    checkRunner: runner,
    normalizeRoot: (p) => Promise.resolve(p),
  });
  await server.close();
}

describe('startup sweep of check containers (ADR-0041 §6)', () => {
  it('sweeps with every registered project when a project uses docker', async () => {
    const { dataDir, ids } = dataDirWith(true);
    const { runner, sweeps } = fakeRunner();
    await start(dataDir, runner);
    expect(sweeps).toHaveLength(1);
    expect([...(sweeps[0] ?? [])].sort()).toEqual([...ids].sort());
  });

  it('never sweeps when every project runs on the host', async () => {
    const { dataDir } = dataDirWith(false);
    const { runner, sweeps } = fakeRunner();
    await start(dataDir, runner);
    expect(sweeps).toHaveLength(0);
  });
});
