import request from 'supertest';
import { describe, expect, it } from 'vitest';
import {
  CandidateRootDtoSchema,
  CapabilitiesDtoSchema,
  DiagnosticsDtoSchema,
  ErrorDtoSchema,
  HealthDtoSchema,
  OverviewDtoSchema,
  ProjectDtoSchema,
  SessionDetailDtoSchema,
  SessionSummaryDtoSchema,
  SessionTreeDtoSchema,
  UsageSummaryDtoSchema,
  EventDtoSchema,
  pageSchema,
} from '@acp/core/api';
import type { AdapterDiagnostics, NormalizedEvent, ObservationAdapter } from '@acp/core';
import { API_NOW, envelope, setupApp } from './helpers.js';

/** An adapter whose poll always fails and whose diagnostics are fixed. */
function fakeAdapter(diagnostics: AdapterDiagnostics): ObservationAdapter {
  return {
    provider: 'claude-code',
    capabilities: () =>
      Promise.resolve({
        provider: 'claude-code',
        observation: {
          transcripts: true,
          lifecycleHooks: false,
          subagentRelationships: false,
          perTurnUsage: false,
          cumulativeSnapshots: false,
        },
        managedExecution: false,
        providerVersionsSeen: [],
        limitations: [],
      }),
    discoverCandidates: () => Promise.resolve([]),
    // A poll that fails before yielding anything; the message quotes a path on purpose.
    poll: () => ({
      [Symbol.asyncIterator]: () => ({
        next: () => Promise.reject(new TypeError('/home/tester/.claude/projects/-r/a.jsonl: boom')),
      }),
    }),
    normalizeHook: () => [],
    diagnostics: () => diagnostics,
  };
}

const SessionPage = pageSchema(SessionSummaryDtoSchema);
const EventPage = pageSchema(EventDtoSchema);

describe('API: contracts (every response is parsed by its DTO schema)', () => {
  it('health, capabilities, candidates, diagnostics', async () => {
    const { app } = await setupApp();
    expect(HealthDtoSchema.parse((await request(app).get('/api/health')).body).mode).toBe('demo');

    const caps = CapabilitiesDtoSchema.parse((await request(app).get('/api/capabilities')).body);
    expect(caps.providers[0]?.provider).toBe('demo');
    expect(caps.hooks.receivedAny).toBe(false);

    const diag = DiagnosticsDtoSchema.parse(
      (await request(app).get('/api/diagnostics/ingestion')).body,
    );
    expect(diag.sources.length).toBe(6);
    expect(diag.sources.every((s) => s.sourcePath.startsWith('demo://'))).toBe(true);
    expect(diag.unrecognized.length).toBe(1); // the demo's unrecognized record

    const res = await request(app).get('/api/discovery/candidates');
    expect(CandidateRootDtoSchema.array().parse(res.body)).toEqual([]);
  });

  it('reports adapter diagnostics with relative paths and the ingestion counters', async () => {
    const failing = fakeAdapter({
      fileIssues: [
        { path: '/home/tester/.claude/projects/-repo/big.jsonl', reason: 'size-cap', detail: null },
        { path: '/elsewhere/secret/dir/x.jsonl', reason: 'io-error', detail: 'EACCES' },
        { path: 'projects/-repo/agent-1.meta.json', reason: 'invalid-meta', detail: '' },
      ],
      ignoredRecords: { 'queue-operation': 3, 'file-history-snapshot': 40, 'last-prompt': 3 },
      parseErrors: 2,
    });
    const { app, scheduler, pipeline } = await setupApp({ extraAdapters: [failing] });
    pipeline.ingestEvents([{ not: 'an event' } as unknown as NormalizedEvent]);
    await scheduler.pollNow();

    const res = await request(app).get('/api/diagnostics/ingestion');
    const diag = DiagnosticsDtoSchema.parse(res.body);
    expect(diag.adapters.map((a) => a.provider)).toEqual(['demo', 'claude-code']);
    expect(diag.adapters[0]).toEqual({
      provider: 'demo',
      fileIssues: [],
      ignoredRecords: [],
      parseErrors: 0,
    });
    const cc = diag.adapters[1];
    expect(cc?.fileIssues).toEqual([
      { path: 'projects/-repo/big.jsonl', reason: 'size-cap', detail: null },
      { path: 'dir/x.jsonl', reason: 'io-error', detail: 'EACCES' },
      { path: 'projects/-repo/agent-1.meta.json', reason: 'invalid-meta', detail: null },
    ]);
    expect(cc?.ignoredRecords).toEqual([
      { recordType: 'file-history-snapshot', count: 40 },
      { recordType: 'last-prompt', count: 3 },
      { recordType: 'queue-operation', count: 3 },
    ]);
    expect(cc?.parseErrors).toBe(2);
    expect(diag.ingestion).toEqual({
      pipeline: { eventsInvalid: 1, batchesFailed: 0 },
      scheduler: { polls: 1, pollErrors: 1, lastPollAt: API_NOW.toISOString() },
    });
    // No absolute or home path anywhere in the response.
    expect(JSON.stringify(res.body)).not.toMatch(/\/home\/|\/elsewhere|"\/|~\//);
  });

  it('lists candidates outside registered roots', async () => {
    const { app, repos } = await setupApp();
    const web = repos.projects.list().find((p) => p.name === 'demo-web');
    repos.projects.remove(web!.id);
    const res = await request(app).get('/api/discovery/candidates');
    expect(
      CandidateRootDtoSchema.array()
        .parse(res.body)
        .map((c) => c.cwd),
    ).toEqual(['/home/user/demo-web']);
  });

  it('overview counts statuses from the data and never invents totals', async () => {
    const { app, queries } = await setupApp();
    const o = OverviewDtoSchema.parse((await request(app).get('/api/overview')).body);
    expect(o.projectCount).toBe(2);
    expect(Object.values(o.sessionsByStatus).reduce((a, b) => a + b, 0)).toBe(6);
    expect(
      o.sessionsByStatus.stale +
        o.sessionsByStatus.active +
        o.sessionsByStatus.idle +
        o.sessionsByStatus.ended +
        o.sessionsByStatus.unknown,
    ).toBe(6);
    expect(o.totals.recordCount).toBe(
      queries.usageSummary('model').reduce((n, g) => n + g.totals.recordCount, 0),
    );
    expect(o.recentEvents.length).toBe(20);
    expect(o.needsAttention.every((s) => s.lastAttentionAt !== null)).toBe(true);
  });

  it('overview lists each recent top-level session latest snapshot, never summed', async () => {
    const { app, pipeline } = await setupApp();
    const time = (minute: number) => new Date(Date.UTC(2027, 0, 1, 0, minute)).toISOString();
    const snapshot = (
      key: string,
      session: string,
      minute: number,
      cost: number | null,
      agentId: string | null = null,
    ): NormalizedEvent => ({
      ...envelope({ dedupKey: key, sessionId: session, agentId, occurredAt: time(minute) }),
      eventType: 'usage.snapshot',
      payload: {
        kind: 'cumulative-snapshot',
        scope: 'unknown',
        byModel: {},
        reportedCostUsd: cost,
      },
    });
    const events: NormalizedEvent[] = [];
    for (let i = 0; i < 12; i++) {
      events.push(snapshot(`snap-${i}`, `cost-${i}`, i, i === 9 ? null : i + 0.25));
    }
    // An older and a newer snapshot of one session: only the newer is shown, never their sum.
    events.push(snapshot('snap-11-old', 'cost-11', 0, 100));
    // A subagent's snapshot is the newest of all but is not a top-level session.
    events.push(snapshot('snap-sub', 'cost-11', 30, 7, 'agent-1'));
    pipeline.ingestEvents(events);

    const res = await request(app).get('/api/overview');
    const o = OverviewDtoSchema.parse(res.body);
    expect(o.latestSnapshots.length).toBe(10);
    const sessions = SessionPage.parse((await request(app).get('/api/sessions?limit=200')).body);
    const providerId = (id: string) =>
      sessions.items.find((s) => s.id === id)?.providerSessionId ?? 'missing';
    expect(o.latestSnapshots.map((s) => providerId(s.sessionId))).toEqual([
      'cost-11',
      'cost-10',
      'cost-9',
      'cost-8',
      'cost-7',
      'cost-6',
      'cost-5',
      'cost-4',
      'cost-3',
      'cost-2',
    ]);
    expect(o.latestSnapshots[0]?.reportedCostUsd).toEqual({
      provenance: 'estimated',
      value: 11.25,
    });
    expect(o.latestSnapshots[0]?.occurredAt).toBe(time(11));
    expect(o.latestSnapshots[2]?.reportedCostUsd).toEqual({
      provenance: 'unavailable',
      value: null,
    });
    // No total cost anywhere in the response.
    expect(JSON.stringify(res.body)).not.toMatch(/"(total|sum)[A-Za-z]*Cost/i);
    expect(JSON.stringify(o.latestSnapshots)).not.toContain('111.25');
  });

  it('sessions list, detail and events', async () => {
    const { app } = await setupApp();
    const list = SessionPage.parse((await request(app).get('/api/sessions?limit=200')).body);
    expect(list.items.length).toBe(6);
    expect(list.page.nextCursor).toBeNull();

    const main = list.items.find((s) => s.title !== null && s.childCount === 2);
    expect(main).toBeDefined();
    const detail = SessionDetailDtoSchema.parse(
      (await request(app).get(`/api/sessions/${main!.id}`)).body,
    );
    expect(detail.parent).toEqual({ state: 'unknown' });
    // Aggregate includes the two subagents; direct usage does not.
    expect(detail.aggregateUsage.recordCount).toBeGreaterThan(detail.directUsage.recordCount);
    expect(detail.latestSnapshot?.reportedCostUsd.provenance).toBe('estimated');

    const events = EventPage.parse(
      (await request(app).get(`/api/sessions/${main!.id}/events?limit=5`)).body,
    );
    expect(events.items.length).toBe(5);
    expect(events.page.nextCursor).not.toBeNull();
    const next = EventPage.parse(
      (
        await request(app).get(
          `/api/sessions/${main!.id}/events?limit=5&cursor=${events.page.nextCursor}`,
        )
      ).body,
    );
    expect(next.items[0]!.id).toBeLessThan(events.items.at(-1)!.id);

    const all = EventPage.parse((await request(app).get('/api/events?limit=3')).body);
    expect(all.items.length).toBe(3);
  });

  it('subagent detail names its parent with evidence; tree is rooted at the topmost ancestor', async () => {
    const { app } = await setupApp();
    const list = SessionPage.parse((await request(app).get('/api/sessions?limit=200')).body);
    const child = list.items.find((s) => s.providerAgentId !== null)!;
    const detail = SessionDetailDtoSchema.parse(
      (await request(app).get(`/api/sessions/${child.id}`)).body,
    );
    expect(detail.parent).toMatchObject({
      state: 'known',
      kind: 'subagent',
      provenance: 'observed',
    });

    const tree = SessionTreeDtoSchema.parse(
      (await request(app).get(`/api/sessions/${child.id}/tree`)).body,
    );
    const root = tree.nodes.find((n) => n.session.id === tree.rootId)!;
    expect(root.session.providerAgentId).toBeNull();
    // main + two subagents + the fork (a continuation edge, derived from shared message ids)
    expect(tree.nodes.length).toBe(4);
    expect(tree.edges.filter((e) => e.kind === 'subagent').length).toBe(2);
    const continuation = tree.edges.filter((e) => e.kind === 'continuation');
    expect(continuation).toHaveLength(1);
    expect(continuation[0]).toMatchObject({ provenance: 'derived', parentId: tree.rootId });
    expect(continuation[0]?.evidence).toEqual(['shared-message-history']);
    expect(tree.edges.every((e) => e.evidence.length > 0)).toBe(true);
    expect(root.aggregateUsage.recordCount).toBeGreaterThan(root.session.directUsage.recordCount);
  });

  it('usage summary for every grouping: groups sum direct usage and match totals', async () => {
    const { app } = await setupApp();
    for (const groupBy of ['project', 'session', 'model', 'day']) {
      const res = await request(app).get(`/api/usage/summary?groupBy=${groupBy}`);
      const s = UsageSummaryDtoSchema.parse(res.body);
      expect(s.groupBy).toBe(groupBy);
      expect(s.groups.length).toBeGreaterThan(0);
      expect(s.groups.reduce((n, g) => n + g.usage.recordCount, 0)).toBe(s.totals.recordCount);
    }
    const byProject = UsageSummaryDtoSchema.parse(
      (await request(app).get('/api/usage/summary?groupBy=project')).body,
    );
    expect(byProject.groups.map((g) => g.label).sort()).toEqual(['demo-api', 'demo-web']);
  });

  it('keeps unavailable usage as null in responses', async () => {
    const { app } = await setupApp();
    const s = UsageSummaryDtoSchema.parse(
      (await request(app).get('/api/usage/summary?groupBy=session')).body,
    );
    const anyNull = s.groups.some((g) => Object.values(g.usage.tokens).some((v) => v === null));
    const anyPartial = s.groups.some((g) =>
      Object.values(g.usage.recordsWithUnavailable).some((n) => n > 0),
    );
    expect(anyNull || anyPartial).toBe(true);
  });
});

describe('API: filters and pagination', () => {
  it('paginates with an opaque keyset cursor without gaps or repeats', async () => {
    const { app } = await setupApp();
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 10; i++) {
      const res = await request(app).get(
        `/api/sessions?limit=2${cursor ? `&cursor=${cursor}` : ''}`,
      );
      const page = SessionPage.parse(res.body);
      seen.push(...page.items.map((s) => s.id));
      cursor = page.page.nextCursor;
      if (cursor === null) break;
    }
    expect(seen.length).toBe(6);
    expect(new Set(seen).size).toBe(6);
  });

  it('filters by status, project, provider, model and search', async () => {
    const { app, repos } = await setupApp();
    const all = SessionPage.parse((await request(app).get('/api/sessions?limit=200')).body).items;
    const statuses = new Set(all.map((s) => s.status.value));
    for (const status of statuses) {
      const page = SessionPage.parse(
        (await request(app).get(`/api/sessions?status=${status}&limit=200`)).body,
      );
      expect(page.items.length).toBe(all.filter((s) => s.status.value === status).length);
      expect(page.items.every((s) => s.status.value === status)).toBe(true);
    }
    const api = repos.projects.list().find((p) => p.name === 'demo-api')!;
    const byProject = SessionPage.parse(
      (await request(app).get(`/api/sessions?projectId=${api.id}`)).body,
    );
    expect(byProject.items.length).toBe(4);
    const paged = SessionPage.parse(
      (await request(app).get(`/api/projects/${api.id}/sessions`)).body,
    );
    expect(paged.items.length).toBe(4);
    expect(
      SessionPage.parse((await request(app).get('/api/sessions?provider=claude-code')).body).items,
    ).toEqual([]);
    const firstModel = all.flatMap((s) => s.models)[0]!;
    const byModel = SessionPage.parse(
      (await request(app).get(`/api/sessions?model=${firstModel}&limit=200`)).body,
    );
    expect(byModel.items.length).toBeGreaterThan(0);
    const search = SessionPage.parse(
      (await request(app).get(`/api/sessions?q=${all[0]!.providerSessionId.slice(0, 12)}`)).body,
    );
    expect(search.items.length).toBeGreaterThan(0);
  });
});

describe('API: errors', () => {
  it('returns ErrorDto with a matching request id for 400 and 404', async () => {
    const { app } = await setupApp();
    const cases: [string, number, string][] = [
      ['/api/sessions?status=completed', 400, 'invalid_request'],
      ['/api/sessions?limit=0', 400, 'invalid_request'],
      ['/api/sessions?cursor=%25%25', 400, 'invalid_cursor'],
      ['/api/usage/summary', 400, 'invalid_request'],
      ['/api/usage/summary?groupBy=weekday', 400, 'invalid_request'],
      ['/api/usage/summary?groupBy=day&from=yesterday', 400, 'invalid_request'],
      ['/api/sessions/does-not-exist', 404, 'not_found'],
      ['/api/sessions/does-not-exist/tree', 404, 'not_found'],
      ['/api/sessions/does-not-exist/events', 404, 'not_found'],
      ['/api/projects/nope', 404, 'not_found'],
      ['/api/projects/nope/sessions', 404, 'not_found'],
      ['/api/unknown', 404, 'unknown_route'],
    ];
    for (const [url, status, code] of cases) {
      const res = await request(app).get(url);
      expect(res.status, url).toBe(status);
      const body = ErrorDtoSchema.parse(res.body);
      expect(body.error.code, url).toBe(code);
      expect(body.error.requestId).toBe(res.headers['x-request-id']);
    }
  });
});

describe('API: project registration', () => {
  it('registers a project, re-associates unassigned sessions, notifies and requests a poll', async () => {
    const s = await setupApp({ ingestDemo: false });
    // A session observed before any project exists stays unassigned.
    s.pipeline.ingestEvents([
      {
        schemaVersion: 1,
        provider: 'claude-code',
        dedupKey: 'o',
        sourceEventId: null,
        providerSessionId: 'early',
        providerAgentId: null,
        occurredAt: '2026-10-10T08:00:00.000Z',
        observedAt: '2026-10-10T08:00:01.000Z',
        provenance: 'observed',
        source: {
          channel: 'transcript',
          providerVersion: null,
          path: null,
          byteOffset: null,
          hookEvent: null,
        },
        eventType: 'session.observed',
        payload: { cwd: '/work/app/sub', gitBranch: null, entrypoint: null },
      },
    ]);
    s.pipeline.ingestEvents([
      {
        ...envelope({ dedupKey: 'sub', sessionId: 'early', agentId: 'a1' }),
        eventType: 'session.observed',
        payload: { cwd: '/elsewhere/worktree', gitBranch: null, entrypoint: null },
      },
    ]);
    s.notices.length = 0;

    const res = await request(s.app)
      .post('/api/projects')
      .send({ name: 'app', rootPath: '/work/app' });
    expect(res.status).toBe(201);
    const project = ProjectDtoSchema.parse(res.body);
    expect(project.sessionCount).toBe(2);
    expect(s.notices).toMatchObject([{ kind: 'projects-changed', projectIds: [project.id] }]);
    expect(s.polls.length).toBe(1);

    // The subagent (cwd outside the root) follows its parent on registration.
    expect(s.notices[0]?.sessionIds.length).toBe(2);

    const list = ProjectDtoSchema.array().parse((await request(s.app).get('/api/projects')).body);
    expect(list.map((p) => p.name)).toEqual(['app']);
    expect(
      ProjectDtoSchema.parse((await request(s.app).get(`/api/projects/${project.id}`)).body).id,
    ).toBe(project.id);
  });

  it('rejects bad input (400), duplicate roots (409) and unusable paths with ErrorDto', async () => {
    const s = await setupApp({
      ingestDemo: false,
      normalizeRoot: async (p) => {
        if (p.includes('missing')) {
          const { HttpError } = await import('../src/errors.js');
          throw new HttpError(400, 'invalid_root', 'Root path does not exist');
        }
        return p;
      },
    });
    const post = (body: unknown) =>
      request(s.app)
        .post('/api/projects')
        .send(body as object);
    expect((await post({ name: '', rootPath: '/x' })).status).toBe(400);
    expect((await post({ name: 'n', rootPath: 'relative/path' })).status).toBe(400);
    expect((await post({ name: 'n' })).status).toBe(400);
    const missing = await post({ name: 'n', rootPath: '/missing/dir' });
    expect(missing.status).toBe(400);
    expect(ErrorDtoSchema.parse(missing.body).error.code).toBe('invalid_root');
    expect(
      (
        await request(s.app)
          .post('/api/projects')
          .set('Content-Type', 'application/json')
          .send('{bad')
      ).status,
    ).toBe(400);

    expect((await post({ name: 'n', rootPath: '/ok' })).status).toBe(201);
    const dup = await post({ name: 'other', rootPath: '/ok' });
    expect(dup.status).toBe(409);
    expect(ErrorDtoSchema.parse(dup.body).error.code).toBe('conflict');
  });
});

describe('API: PATCH /api/projects/:id', () => {
  async function setup() {
    const s = await setupApp({
      ingestDemo: false,
      normalizeRoot: async (p) => {
        if (p.includes('missing')) {
          const { HttpError } = await import('../src/errors.js');
          throw new HttpError(400, 'invalid_root', 'Root path does not exist');
        }
        return p;
      },
    });
    const create = async (name: string, rootPath: string) =>
      ProjectDtoSchema.parse(
        (await request(s.app).post('/api/projects').send({ name, rootPath })).body,
      );
    const patch = (id: string, body: unknown) =>
      request(s.app)
        .patch(`/api/projects/${id}`)
        .send(body as object);
    return { s, create, patch };
  }

  it('changes the root, publishes projects-changed and requests a poll', async () => {
    const { s, create, patch } = await setup();
    const p = await create('app', '/work/app');
    s.notices.length = 0;
    const before = s.polls.length;
    const res = await patch(p.id, { rootPath: '/work/moved' });
    expect(res.status).toBe(200);
    expect(ProjectDtoSchema.parse(res.body)).toMatchObject({
      id: p.id,
      name: 'app',
      rootPath: '/work/moved',
    });
    expect(s.notices).toMatchObject([{ kind: 'projects-changed', projectIds: [p.id] }]);
    expect(s.polls.length).toBe(before + 1);
  });

  it('updates only the name', async () => {
    const { create, patch } = await setup();
    const p = await create('app', '/work/app');
    const res = await patch(p.id, { name: 'renamed' });
    expect(res.status).toBe(200);
    expect(ProjectDtoSchema.parse(res.body)).toMatchObject({
      name: 'renamed',
      rootPath: '/work/app',
    });
  });

  it('rejects a missing path (400), a duplicate root (409), unknown ids (404) and bad bodies', async () => {
    const { create, patch } = await setup();
    const p = await create('app', '/work/app');
    await create('other', '/work/other');
    const missing = await patch(p.id, { rootPath: '/missing/dir' });
    expect(missing.status).toBe(400);
    expect(ErrorDtoSchema.parse(missing.body).error.code).toBe('invalid_root');
    const dup = await patch(p.id, { rootPath: '/work/other' });
    expect(dup.status).toBe(409);
    expect(ErrorDtoSchema.parse(dup.body).error.code).toBe('conflict');
    expect((await patch('nope', { name: 'x' })).status).toBe(404);
    const empty = await patch(p.id, {});
    expect(empty.status).toBe(400);
    expect(ErrorDtoSchema.parse(empty.body).error.code).toBe('invalid_request');
    expect((await patch(p.id, { name: '' })).status).toBe(400);
  });

  it.each(['.', '..', 'work/app', '~/app'])(
    'refuses the relative root %j with 400 and leaves the project as it was',
    async (rootPath) => {
      // Without the absolute-path rule the root would be resolved against the server's own cwd.
      const { s, create, patch } = await setup();
      const p = await create('app', '/work/app');
      s.notices.length = 0;
      const before = s.polls.length;
      const res = await patch(p.id, { rootPath });
      expect(res.status).toBe(400);
      const error = ErrorDtoSchema.parse(res.body).error;
      expect(error.code).toBe('invalid_request');
      expect(error.message).toContain('rootPath');
      expect(s.notices).toEqual([]);
      expect(s.polls.length).toBe(before);
      const after = await request(s.app).get(`/api/projects/${p.id}`);
      expect(ProjectDtoSchema.parse(after.body).rootPath).toBe('/work/app');
    },
  );
});

describe('API: PATCH /api/projects/:id folder change and ADR-0036 busy projects', () => {
  const build = (blocker: 'active-runs' | 'checks-running' | undefined) => {
    const changed: string[] = [];
    return setupApp({
      ingestDemo: false,
      rootChangeBlocker: () => blocker,
      onRootChanged: (id) => changed.push(id),
    }).then((s) => ({ s, changed }));
  };
  const makeProject = async (s: Awaited<ReturnType<typeof build>>['s']) =>
    ProjectDtoSchema.parse(
      (await request(s.app).post('/api/projects').send({ name: 'app', rootPath: '/work/app' }))
        .body,
    );

  it.each([
    ['active-runs', 'runs that have not ended'],
    ['checks-running', 'Checks or setup steps'],
  ] as const)('refuses a new folder with 409 project_busy while %s', async (why, text) => {
    const { s, changed } = await build(why);
    const p = await makeProject(s);
    s.notices.length = 0;
    const res = await request(s.app)
      .patch(`/api/projects/${p.id}`)
      .send({ rootPath: '/work/moved' });
    expect(res.status).toBe(409);
    const error = ErrorDtoSchema.parse(res.body).error;
    expect(error.code).toBe('project_busy');
    expect(error.message).toContain(text);
    // Nothing changed: not the folder, not the name sent with it, no notice, no hook call.
    const again = await request(s.app)
      .patch(`/api/projects/${p.id}`)
      .send({ name: 'sneaky', rootPath: '/work/moved' });
    expect(again.status).toBe(409);
    expect(
      ProjectDtoSchema.parse((await request(s.app).get(`/api/projects/${p.id}`)).body),
    ).toMatchObject({
      name: 'app',
      rootPath: '/work/app',
    });
    expect(s.notices).toEqual([]);
    expect(changed).toEqual([]);
  });

  it('still renames, and accepts the same folder again, while the project is busy', async () => {
    const { s, changed } = await build('active-runs');
    const p = await makeProject(s);
    const res = await request(s.app)
      .patch(`/api/projects/${p.id}`)
      .send({ name: 'renamed', rootPath: '/work/app' });
    expect(res.status).toBe(200);
    expect(ProjectDtoSchema.parse(res.body)).toMatchObject({
      name: 'renamed',
      rootPath: '/work/app',
    });
    expect(changed).toEqual([]);
  });

  it('tells the composition root once when an idle project gets a new folder', async () => {
    const { s, changed } = await build(undefined);
    const p = await makeProject(s);
    const res = await request(s.app)
      .patch(`/api/projects/${p.id}`)
      .send({ rootPath: '/work/moved' });
    expect(res.status).toBe(200);
    expect(changed).toEqual([p.id]);
  });
});

describe('API: local-only guard', () => {
  it('rejects foreign hosts, foreign origins and CORS preflights; allows the dev UI origin', async () => {
    const { app } = await setupApp({ ingestDemo: false });
    const foreignHost = await request(app).get('/api/health').set('Host', 'evil.example');
    expect(foreignHost.status).toBe(403);
    const foreignOrigin = await request(app)
      .get('/api/health')
      .set('Origin', 'https://evil.example');
    expect(foreignOrigin.status).toBe(403);
    expect(foreignOrigin.headers['access-control-allow-origin']).toBeUndefined();
    const preflight = await request(app)
      .options('/api/projects')
      .set('Origin', 'http://127.0.0.1:5173')
      .set('Access-Control-Request-Method', 'POST');
    expect(preflight.status).toBe(403);
    const dev = await request(app).get('/api/health').set('Origin', 'http://127.0.0.1:5173');
    expect(dev.status).toBe(200);
    expect(ErrorDtoSchema.safeParse(foreignOrigin.body).success).toBe(true);
  });
});

describe('API: project sessions page size', () => {
  it('honours ?limit on /projects/:id/sessions', async () => {
    const { app, repos } = await setupApp();
    const api = repos.projects.list().find((p) => p.name === 'demo-api')!;
    const page = SessionPage.parse(
      (await request(app).get(`/api/projects/${api.id}/sessions?limit=2`)).body,
    );
    expect(page.items).toHaveLength(2);
    expect(page.page.nextCursor).not.toBeNull();
  });
});
