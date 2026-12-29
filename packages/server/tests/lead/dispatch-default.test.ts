// Scripted fake adapter, temp data folder: never sbx, claude or the Agent SDK. Synthetic ids only.
import { afterEach, describe, expect, it } from 'vitest';
import { ProjectLeadDtoSchema } from '@acp/core/api';
import { createRepositories, openDatabase } from '@acp/db';
import { startServer, type RunningServer } from '../../src/bootstrap.js';
import { loadConfig } from '../../src/config.js';
import { silentLogger } from '../../src/logger.js';
import { createGitRunner } from '../../src/workspace/index.js';
import { createFakeManagedAdapter } from '../control/fake-adapter.js';
import { GIT_TEST_ENV, tempDir } from '../workspace/helpers.js';

/*
 * ADR-0044 §8 step 6 through `startServer`: dispatch is on for a live server unless a test turns it
 * off (and off in demo mode, which has no project VM store). On, the owner's view says so; a project's lead is still off until its
 * owner switches it on.
 */

const open: RunningServer[] = [];
afterEach(async () => {
  for (const s of open.splice(0)) await s.close();
});

function seed() {
  const config = loadConfig({
    ACP_MODE: 'live',
    ACP_DATA_DIR: tempDir('acp-lead-default-'),
    ACP_PORT: '7743',
    ACP_CLAUDE_DIR: tempDir('acp-lead-default-claude-'),
    ACP_POLL_INTERVAL_MS: '1000',
  });
  const db = openDatabase(config.databasePath);
  const project = createRepositories(db).projects.insert({
    name: 'web',
    rootPath: '/home/user/web',
  });
  db.close();
  return { config, projectId: project.id };
}

async function boot(config: ReturnType<typeof loadConfig>, leadDispatch?: boolean) {
  const server = await startServer({
    config,
    port: 0,
    logger: silentLogger,
    managedAdapter: createFakeManagedAdapter().adapter,
    git: createGitRunner({ env: GIT_TEST_ENV }),
    ...(leadDispatch !== undefined && { leadDispatch }),
  });
  open.push(server);
  return server;
}

const view = (server: RunningServer, projectId: string) =>
  fetch(`http://127.0.0.1:${server.port}/api/projects/${projectId}/lead`);

describe('the dispatch default', () => {
  it('is on for a live server, and the lead of a project is still off', async () => {
    const s = seed();
    const res = await view(await boot(s.config), s.projectId);
    expect(res.status).toBe(200);
    expect(ProjectLeadDtoSchema.parse(await res.json())).toMatchObject({
      dispatch: 'enabled',
      enabled: false,
      state: 'idle',
    });
  });

  it('can be turned off by the one that composes the server', async () => {
    const s = seed();
    const res = await view(await boot(s.config, false), s.projectId);
    expect(ProjectLeadDtoSchema.parse(await res.json()).dispatch).toBe('disabled');
  });
});
