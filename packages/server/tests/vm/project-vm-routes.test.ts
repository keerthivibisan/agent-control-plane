import { existsSync } from 'node:fs';
import { join } from 'node:path';
import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { CSRF_HEADER, ErrorDtoSchema, ProjectVmDtoSchema } from '@acp/core/api';
import { createApp } from '../../src/app.js';
import { errorHandler, notFoundHandler, requestId } from '../../src/http/middleware.js';
import { createProjectVmRouter } from '../../src/routes/project-vm.js';
import { silentLogger } from '../../src/logger.js';
import { setupControl } from '../control/helpers.js';
import { PROJECT, setupVm } from './fakes.js';

/*
 * ADR-0043 (proposed): the project VM routes over the real service with a fake repository and a
 * scripted sbx client. Synthetic data only.
 */

const TOKEN = 'c'.repeat(64);

function setup() {
  const h = setupVm();
  const app = express();
  app.use(requestId);
  app.use('/api', createProjectVmRouter(h.service, TOKEN));
  app.use('/api', notFoundHandler);
  app.use(errorHandler(silentLogger));
  const url = `/api/projects/${PROJECT}/vm`;
  return { ...h, app, url };
}

function expectError(res: { status: number; body: unknown }, status: number, code: string) {
  expect(res.status).toBe(status);
  expect(ErrorDtoSchema.parse(res.body).error.code).toBe(code);
}

describe('project VM routes', () => {
  it('GET answers the status as a ProjectVmDto, with no CSRF token', async () => {
    const s = setup();
    const res = await request(s.app).get(s.url);
    expect(res.status).toBe(200);
    expect(ProjectVmDtoSchema.parse(res.body)).toMatchObject({
      projectId: PROJECT,
      name: 'acp-p-p-111',
      status: 'absent',
      busy: false,
    });
    expectError(await request(s.app).get('/api/projects/nope/vm'), 404, 'not_found');
  });

  it('every mutation needs the CSRF token and does nothing without it', async () => {
    const s = setup();
    for (const [method, path] of [
      ['post', s.url],
      ['post', `${s.url}/start`],
      ['post', `${s.url}/stop`],
      ['delete', s.url],
    ] as const) {
      expectError(await request(s.app)[method](path), 403, 'csrf_missing');
      expectError(
        await request(s.app)[method](path).set(CSRF_HEADER, 'x'.repeat(64)),
        403,
        'csrf_invalid',
      );
    }
    expect(s.sbx.calls).toEqual([]);
    expect(s.repo.list()).toEqual([]);
    expect(existsSync(join(s.projectsDir, PROJECT))).toBe(false);
  });

  it('POST creates (201) with the default size when there is no body', async () => {
    const s = setup();
    const res = await request(s.app).post(s.url).set(CSRF_HEADER, TOKEN);
    expect(res.status).toBe(201);
    expect(ProjectVmDtoSchema.parse(res.body)).toMatchObject({
      status: 'running',
      memoryMiB: 3072,
    });
  });

  it('POST takes the memory size from the body', async () => {
    const s = setup();
    const res = await request(s.app).post(s.url).set(CSRF_HEADER, TOKEN).send({ memoryMiB: 2048 });
    expect(res.status).toBe(201);
    expect(ProjectVmDtoSchema.parse(res.body).memoryMiB).toBe(2048);
  });

  it('POST validates the body: range, type, unknown keys, bad JSON and size', async () => {
    const s = setup();
    const post = () => request(s.app).post(s.url).set(CSRF_HEADER, TOKEN);
    expectError(await post().send({ memoryMiB: 100 }), 400, 'invalid_request');
    expectError(await post().send({ memoryMiB: '3072' }), 400, 'invalid_request');
    expectError(await post().send({ memoryMiB: 1024.5 }), 400, 'invalid_request');
    expectError(await post().send({ workspace: '/etc' }), 400, 'invalid_request');
    expectError(
      await post().set('Content-Type', 'application/json').send('{not json'),
      400,
      'invalid_json',
    );
    expectError(
      await post().send({ memoryMiB: 3072, pad: 'x'.repeat(5000) }),
      413,
      'payload_too_large',
    );
    expect(s.sbx.calls).toEqual([]);
  });

  it('maps the service errors to their statuses', async () => {
    const s = setup();
    const auth = (r: request.Test) => r.set(CSRF_HEADER, TOKEN);
    expectError(await auth(request(s.app).post(`${s.url}/start`)), 404, 'vm_absent');
    expectError(await auth(request(s.app).post(`${s.url}/stop`)), 404, 'vm_absent');
    expectError(await auth(request(s.app).delete(s.url)), 404, 'vm_absent');
    expectError(await auth(request(s.app).post('/api/projects/nope/vm')), 404, 'not_found');
    expect((await auth(request(s.app).post(s.url))).status).toBe(201);
    expectError(await auth(request(s.app).post(s.url)), 409, 'vm_exists');
    s.sbx.fail.stop = 'exit';
    expectError(await auth(request(s.app).post(`${s.url}/stop`)), 502, 'vm_stop_failed');
    s.sbx.fail.available = 'not-installed';
    s.clock.now = new Date(s.clock.now.getTime() + 60_000); // the cached answer expires
    expectError(await auth(request(s.app).post(`${s.url}/start`)), 503, 'sbx_unavailable');
  });

  it('start, stop and DELETE answer the new status', async () => {
    const s = setup();
    const auth = (r: request.Test) => r.set(CSRF_HEADER, TOKEN);
    await auth(request(s.app).post(s.url));
    const stopped = await auth(request(s.app).post(`${s.url}/stop`));
    expect(stopped.status).toBe(200);
    expect(ProjectVmDtoSchema.parse(stopped.body).status).toBe('stopped');
    const started = await auth(request(s.app).post(`${s.url}/start`));
    expect(started.status).toBe(200);
    expect(ProjectVmDtoSchema.parse(started.body).status).toBe('running');
    const removed = await auth(request(s.app).delete(s.url));
    expect(removed.status).toBe(200);
    expect(ProjectVmDtoSchema.parse(removed.body)).toMatchObject({
      status: 'absent',
      memoryMiB: null,
    });
    // The project folder stays.
    expect(existsSync(join(s.projectsDir, PROJECT))).toBe(true);
  });

  it('answers 409 vm_busy to a second create while one runs, and GET still answers', async () => {
    const s = setup();
    const release = s.sbx.hold('create');
    const auth = (r: request.Test) => r.set(CSRF_HEADER, TOKEN);
    const first = auth(request(s.app).post(s.url)).then((r) => r);
    for (let i = 0; i < 200 && !s.sbx.calls.some((c) => c.startsWith('create')); i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expectError(await auth(request(s.app).post(s.url)), 409, 'vm_busy');
    const during = await request(s.app).get(s.url);
    expect(ProjectVmDtoSchema.parse(during.body)).toMatchObject({ status: 'creating', busy: true });
    release();
    expect((await first).status).toBe(201);
  });
});

describe('createApp mounts the project VM routes', () => {
  it('with the control panel and the service, behind the same CSRF token', async () => {
    const c = await setupControl();
    const h = setupVm({ projectIds: [c.project.id] });
    const app = createApp({
      config: c.config,
      logger: silentLogger,
      services: c.services,
      stream: { repos: c.repos, notifier: c.notifier, heartbeatMs: 20 },
      hooks: {
        token: c.hookToken,
        adapter: undefined,
        pipeline: c.pipeline,
        hookState: c.hookState,
        requestPoll: () => {},
        logger: silentLogger,
        now: () => new Date(),
      },
      control: c.control,
      projectVm: h.service,
    });
    const res = await request(app).get(`/api/projects/${c.project.id}/vm`);
    expect(res.status).toBe(200);
    expect(ProjectVmDtoSchema.parse(res.body).status).toBe('absent');
    expectError(await request(app).post(`/api/projects/${c.project.id}/vm`), 403, 'csrf_missing');
    const created = await request(app)
      .post(`/api/projects/${c.project.id}/vm`)
      .set(CSRF_HEADER, c.token);
    expect(created.status).toBe(201);
  });

  it('is not mounted without the service, or without the control panel', async () => {
    const c = await setupControl();
    const h = setupVm({ projectIds: [c.project.id] });
    const common = {
      config: c.config,
      logger: silentLogger,
      services: c.services,
      stream: { repos: c.repos, notifier: c.notifier, heartbeatMs: 20 },
      hooks: {
        token: c.hookToken,
        adapter: undefined,
        pipeline: c.pipeline,
        hookState: c.hookState,
        requestPoll: () => {},
        logger: silentLogger,
        now: () => new Date(),
      },
    };
    const url = `/api/projects/${c.project.id}/vm`;
    const noService = createApp({ ...common, control: c.control });
    expectError(await request(noService).get(url), 404, 'unknown_route');
    const noControl = createApp({ ...common, projectVm: h.service });
    expectError(await request(noControl).get(url), 404, 'unknown_route');
  });
});
