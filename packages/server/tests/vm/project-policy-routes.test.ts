import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { DEFAULT_PROJECT_POLICY } from '@acp/core';
import {
  CSRF_HEADER,
  ErrorDtoSchema,
  PolicyChangedDtoSchema,
  ProjectPolicyDtoSchema,
} from '@acp/core/api';
import { policySha256 } from '@acp/db';
import { errorHandler, notFoundHandler, requestId } from '../../src/http/middleware.js';
import { silentLogger } from '../../src/logger.js';
import { createProjectPolicyRouter } from '../../src/routes/project-policy.js';
import { POLICY_UNENFORCED } from '../../src/vm/project-policy-service.js';
import { policyOf, setupPolicy } from './project-policy.fixture.js';

/* ADR-0043 §7 (proposed): the policy routes over the real service and repository. */

const TOKEN = 'c'.repeat(64);
const DEFAULT_SHA = policySha256(DEFAULT_PROJECT_POLICY);

function setup() {
  const s = setupPolicy();
  const app = express();
  app.use(requestId);
  app.use('/api', createProjectPolicyRouter(s.service, TOKEN));
  app.use('/api', notFoundHandler);
  app.use(errorHandler(silentLogger));
  return { ...s, app, url: `/api/projects/${s.projectId}/policy` };
}

function expectError(res: { status: number; body: unknown }, status: number, code: string) {
  expect(res.status).toBe(status);
  expect(ErrorDtoSchema.parse(res.body).error.code).toBe(code);
}

describe('project policy routes', () => {
  it('GET answers the default as a ProjectPolicyDto, with no CSRF token', async () => {
    const s = setup();
    const res = await request(s.app).get(s.url);
    expect(res.status).toBe(200);
    expect(ProjectPolicyDtoSchema.parse(res.body)).toMatchObject({
      projectId: s.projectId,
      updatedAt: null,
      applied: { state: 'no-vm' },
    });
    expectError(await request(s.app).get('/api/projects/nope/policy'), 404, 'not_found');
  });

  it('GET and PUT say unenforced, with the sentence to run, for a VM under a global policy that is not deny-all', async () => {
    const s = setup();
    s.state.hasVm = true;
    s.state.mode = 'other';
    const get = await request(s.app).get(s.url);
    expect(ProjectPolicyDtoSchema.parse(get.body).applied).toEqual({
      state: 'unenforced',
      lastError: POLICY_UNENFORCED,
    });
    const put = await request(s.app)
      .put(s.url)
      .set(CSRF_HEADER, TOKEN)
      .send({ policy: policyOf('a.example.org'), expectedSha256: DEFAULT_SHA });
    expect(ProjectPolicyDtoSchema.parse(put.body).applied.state).toBe('unenforced');
    // The save was applied to the VM (and the VM service decides what that means).
    expect(s.state.applied).toEqual([s.projectId]);
  });

  it('PUT needs the CSRF token and stores nothing without it', async () => {
    const s = setup();
    const body = { policy: policyOf('a.example.org'), expectedSha256: DEFAULT_SHA };
    expectError(await request(s.app).put(s.url).send(body), 403, 'csrf_missing');
    expectError(
      await request(s.app).put(s.url).set(CSRF_HEADER, 'x'.repeat(64)).send(body),
      403,
      'csrf_invalid',
    );
    expect(s.ws.projectPolicy.get(s.projectId)).toBeUndefined();
  });

  it('PUT saves the policy and GET reads the same answer back', async () => {
    const s = setup();
    const res = await request(s.app)
      .put(s.url)
      .set(CSRF_HEADER, TOKEN)
      .send({
        policy: policyOf('b.example.org:443', 'a.example.org'),
        expectedSha256: DEFAULT_SHA,
      });
    expect(res.status).toBe(200);
    const dto = ProjectPolicyDtoSchema.parse(res.body);
    expect(dto.policy).toEqual(policyOf('a.example.org', 'b.example.org:443'));
    expect(dto.updatedAt).not.toBeNull();
    expect((await request(s.app).get(s.url)).body).toEqual(dto);
  });

  it('PUT is 404 for an unknown project', async () => {
    const s = setup();
    expectError(
      await request(s.app)
        .put('/api/projects/nope/policy')
        .set(CSRF_HEADER, TOKEN)
        .send({ policy: policyOf(), expectedSha256: DEFAULT_SHA }),
      404,
      'not_found',
    );
  });

  it('PUT is 400 for a body the schema refuses, and stores nothing', async () => {
    const s = setup();
    const bad: unknown[] = [
      {},
      { policy: policyOf() },
      { policy: policyOf(), expectedSha256: 'abc' },
      { policy: policyOf(), expectedSha256: DEFAULT_SHA.toUpperCase() },
      { policy: policyOf(), expectedSha256: null },
      { policy: null, expectedSha256: DEFAULT_SHA },
      { policy: policyOf('https://a.example.org'), expectedSha256: DEFAULT_SHA },
      { policy: policyOf('203.0.113.7'), expectedSha256: DEFAULT_SHA },
      { policy: policyOf('**'), expectedSha256: DEFAULT_SHA },
      { policy: policyOf('a.example.org', 'a.example.org'), expectedSha256: DEFAULT_SHA },
      { policy: policyOf('a.example.org:99999'), expectedSha256: DEFAULT_SHA },
      { policy: { version: 2, egress: { allowHosts: [] } }, expectedSha256: DEFAULT_SHA },
      {
        policy: { version: 1, egress: { allowHosts: [], extra: true } },
        expectedSha256: DEFAULT_SHA,
      },
      { policy: policyOf(), extra: true, expectedSha256: DEFAULT_SHA },
      {
        policy: policyOf(...Array.from({ length: 101 }, (_, i) => `h${i}.example.org`)),
        expectedSha256: DEFAULT_SHA,
      },
    ];
    for (const body of bad) {
      expectError(
        await request(s.app)
          .put(s.url)
          .set(CSRF_HEADER, TOKEN)
          .send(body as object),
        400,
        'invalid_request',
      );
    }
    expect(s.ws.projectPolicy.get(s.projectId)).toBeUndefined();
  });

  it('PUT is 409 for a widening change while an agent runs', async () => {
    const s = setup();
    await request(s.app)
      .put(s.url)
      .set(CSRF_HEADER, TOKEN)
      .send({ policy: policyOf('a.example.org'), expectedSha256: DEFAULT_SHA });
    s.state.runActive = true;
    expectError(
      await request(s.app)
        .put(s.url)
        .set(CSRF_HEADER, TOKEN)
        .send({
          policy: policyOf('a.example.org', 'b.example.org'),
          expectedSha256: policySha256(policyOf('a.example.org')),
        }),
      409,
      'policy_widening_during_run',
    );
    const tighter = await request(s.app)
      .put(s.url)
      .set(CSRF_HEADER, TOKEN)
      .send({ policy: policyOf(), expectedSha256: policySha256(policyOf('a.example.org')) });
    expect(tighter.status).toBe(200);
  });

  it('PUT refuses a body over the size limit', async () => {
    const s = setup();
    const res = await request(s.app)
      .put(s.url)
      .set(CSRF_HEADER, TOKEN)
      .send({ policy: policyOf(), expectedSha256: DEFAULT_SHA, pad: 'x'.repeat(70_000) });
    expect(res.status).toBe(413);
    expect(s.ws.projectPolicy.get(s.projectId)).toBeUndefined();
  });

  it('PUT is 409 policy_changed with the stored policy when the editor started from a stale revision', async () => {
    const s = setup();
    const first = await request(s.app)
      .put(s.url)
      .set(CSRF_HEADER, TOKEN)
      .send({ policy: policyOf('a.example.org', 'b.example.org'), expectedSha256: DEFAULT_SHA });
    expect(first.status).toBe(200);
    const stale = ProjectPolicyDtoSchema.parse(first.body).sha256;
    // Two tabs read [a, b]: the first removes a, the second (stale) removes b.
    expect(
      (
        await request(s.app)
          .put(s.url)
          .set(CSRF_HEADER, TOKEN)
          .send({ policy: policyOf('b.example.org'), expectedSha256: stale })
      ).status,
    ).toBe(200);
    const late = await request(s.app)
      .put(s.url)
      .set(CSRF_HEADER, TOKEN)
      .send({ policy: policyOf('a.example.org'), expectedSha256: stale });
    expect(late.status).toBe(409);
    const body = PolicyChangedDtoSchema.parse(late.body);
    expect(body.error.code).toBe('policy_changed');
    expect(body.current.policy).toEqual(policyOf('b.example.org'));
    expect(body.current.sha256).toBe(policySha256(policyOf('b.example.org')));
    expect(ProjectPolicyDtoSchema.parse((await request(s.app).get(s.url)).body)).toEqual(
      body.current,
    );
  });
});
