// Synthetic data only: ids, names and graphs are fake (ADR-0046 step C, migration 0026).
import {
  DEFAULT_PLAYBOOK_NAME,
  MAX_PLAYBOOKS,
  defaultProjectWorkflow,
  migrateWorkflowV2,
  workflowTemplate,
  workflowTemplateV3,
  type WorkflowGraphV3,
} from '@acp/core';
import { copyFileSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { DbError } from '../../src/index.js';
import {
  createRedesignRepositories,
  loadMigrations,
  openDatabase,
  DEFAULT_MIGRATIONS_DIR,
  PlaybookConflictError,
  StoredValueError,
} from '../../src/index.js';
import { fixedClock, tempDir, thrown } from '../helpers.js';
import { setupWorkspace, ticketWithRun } from '../workspace/setup.js';

function setup() {
  const store = setupWorkspace();
  const redesign = createRedesignRepositories(store.db, {
    now: fixedClock('2026-12-28T09:00:00.000Z'),
  });
  const otherProject = store.repos.projects.insert({ name: 'api', rootPath: '/home/user/api' }).id;
  return { ...store, redesign, pb: redesign.playbooks, otherProject };
}

const LOOP: WorkflowGraphV3 = workflowTemplateV3('reviewer-helper-loop');
const LEAD_ONLY: WorkflowGraphV3 = workflowTemplateV3('lead-only');

function reason(fn: () => unknown): unknown {
  const e = thrown(fn);
  expect(e).toBeInstanceOf(PlaybookConflictError);
  expect((e as PlaybookConflictError).code).toBe('conflict');
  return (e as PlaybookConflictError).reason;
}

describe('migration 0026_project_playbooks', () => {
  it('lets the repositories be built over a database from before it (upgrade tests do)', () => {
    const dir = join(tempDir(), 'migrations');
    mkdirSync(dir);
    for (const f of readdirSync(DEFAULT_MIGRATIONS_DIR)) {
      if (Number(f.slice(0, 4)) <= 25) copyFileSync(join(DEFAULT_MIGRATIONS_DIR, f), join(dir, f));
    }
    const old = openDatabase(join(tempDir(), 'old.sqlite'), { migrationsDir: dir });
    try {
      const redesign = createRedesignRepositories(old);
      expect(() => redesign.playbooks.count('p')).toThrow(/no such table/);
      expect(redesign.workflow.stored('p')).toBeUndefined();
    } finally {
      old.close();
    }
  });

  it('ships after 0025 and adds nothing to project_workflow', () => {
    const versions = loadMigrations(DEFAULT_MIGRATIONS_DIR).map((m) => m.version);
    expect(versions).toContain(26);
    const { db } = setup();
    const cols = db.connection.prepare("PRAGMA table_info('project_workflow')").all() as {
      name: string;
    }[];
    expect(cols.map((c) => c.name)).toEqual(['project_id', 'workflow', 'updated_at']);
  });
});

describe('playbooks repository (ADR-0046 §1)', () => {
  it('makes the first playbook the default and later ones not', () => {
    const { pb, projectId } = setup();
    const first = pb.create({ projectId, name: 'Standard', graph: LOOP });
    const second = pb.create({ projectId, name: 'Quick fix', graph: LEAD_ONLY });
    expect(first.isDefault).toBe(true);
    expect(second.isDefault).toBe(false);
    expect(second).toMatchObject({
      description: '',
      selectableByLead: false,
      ticketTypes: [],
      graph: LEAD_ONLY,
    });
    expect(pb.getDefault(projectId)?.id).toBe(first.id);
    expect(pb.list(projectId).map((p) => p.name)).toEqual(['Standard', 'Quick fix']);
    expect(pb.count(projectId)).toBe(2);
  });

  it('keeps exactly one default at the database, and swaps it in one step', () => {
    const { pb, db, projectId } = setup();
    const a = pb.create({ projectId, name: 'A', graph: LOOP });
    const b = pb.create({ projectId, name: 'B', graph: LOOP });
    // The partial unique index refuses a second default even for code that bypasses the repository.
    expect(() =>
      db.connection.prepare('UPDATE project_playbooks SET is_default = 1 WHERE id = ?').run(b.id),
    ).toThrow(/UNIQUE/);
    expect(pb.setDefault(projectId, b.id)?.isDefault).toBe(true);
    expect(pb.get(projectId, a.id)?.isDefault).toBe(false);
    expect(pb.list(projectId).filter((p) => p.isDefault)).toHaveLength(1);
    expect(pb.list(projectId)[0]?.id).toBe(b.id);
    expect(pb.setDefault(projectId, 'nope')).toBeUndefined();
  });

  it('refuses to remove the default; any other playbook goes with its mappings', () => {
    const { pb, db, projectId } = setup();
    const a = pb.create({ projectId, name: 'A', graph: LOOP });
    const b = pb.create({ projectId, name: 'B', graph: LOOP, ticketTypes: ['bug', 'chore'] });
    expect(reason(() => pb.remove(projectId, a.id))).toBe('is_default');
    expect(pb.get(projectId, a.id)).toBeDefined();
    expect(pb.forType(projectId, 'bug')?.id).toBe(b.id);
    expect(pb.remove(projectId, b.id)).toBe(true);
    expect(pb.forType(projectId, 'bug')).toBeUndefined();
    expect(db.connection.prepare('SELECT COUNT(*) FROM project_playbook_types').pluck().get()).toBe(
      0,
    );
    expect(pb.remove(projectId, b.id)).toBe(false);
  });

  it('maps a ticket type to at most one playbook, at the database too', () => {
    const { pb, db, projectId } = setup();
    const a = pb.create({ projectId, name: 'A', graph: LOOP, ticketTypes: ['feature'] });
    const b = pb.create({ projectId, name: 'B', graph: LOOP });
    const e = thrown(() =>
      pb.setTypes(projectId, b.id, ['bug', 'feature']),
    ) as PlaybookConflictError;
    expect(e.reason).toBe('type_mapped');
    expect(e.ticketType).toBe('feature');
    expect(e.otherPlaybookId).toBe(a.id);
    // Nothing changed: not even the free type 'bug'.
    expect(pb.get(projectId, b.id)?.ticketTypes).toEqual([]);
    expect(() =>
      db.connection
        .prepare(
          "INSERT INTO project_playbook_types (project_id, ticket_type, playbook_id) VALUES (?, 'feature', ?)",
        )
        .run(projectId, b.id),
    ).toThrow(/UNIQUE|PRIMARY/);
    // Setting a playbook's own types again, and dropping one, is fine.
    expect(pb.setTypes(projectId, a.id, ['feature', 'harness'])?.ticketTypes).toEqual([
      'feature',
      'harness',
    ]);
    expect(pb.setTypes(projectId, a.id, ['harness'])?.ticketTypes).toEqual(['harness']);
    expect(pb.setTypes(projectId, b.id, ['feature'])?.ticketTypes).toEqual(['feature']);
    expect(pb.forType(projectId, 'feature')?.id).toBe(b.id);
    expect(pb.setTypes(projectId, 'nope', [])).toBeUndefined();
  });

  it('refuses a mapping to a playbook of another project', () => {
    const { pb, db, projectId, otherProject } = setup();
    const a = pb.create({ projectId, name: 'A', graph: LOOP });
    expect(() =>
      db.connection
        .prepare(
          "INSERT INTO project_playbook_types (project_id, ticket_type, playbook_id) VALUES (?, 'bug', ?)",
        )
        .run(otherProject, a.id),
    ).toThrow(/FOREIGN KEY/);
    expect(pb.get(otherProject, a.id)).toBeUndefined();
    expect(pb.setTypes(otherProject, a.id, ['bug'])).toBeUndefined();
  });

  it('keeps names unique per project ignoring case, 1 to 40 characters', () => {
    const { pb, projectId, otherProject } = setup();
    const a = pb.create({ projectId, name: '  Standard  ', graph: LOOP });
    expect(a.name).toBe('Standard');
    expect(reason(() => pb.create({ projectId, name: 'STANDARD', graph: LOOP }))).toBe(
      'name_taken',
    );
    expect(reason(() => pb.create({ projectId, name: 'sTANDARD ', graph: LOOP }))).toBe(
      'name_taken',
    );
    // Beyond ASCII too: the repository folds with Unicode lower-casing.
    pb.create({ projectId, name: 'Überholt', graph: LOOP });
    expect(reason(() => pb.create({ projectId, name: 'überholt', graph: LOOP }))).toBe(
      'name_taken',
    );
    // Another project may use the name.
    expect(pb.create({ projectId: otherProject, name: 'Standard', graph: LOOP }).isDefault).toBe(
      true,
    );
    for (const name of ['', '   ', 'x'.repeat(41)]) {
      expect((thrown(() => pb.create({ projectId, name, graph: LOOP })) as DbError).code).toBe(
        'invalid_input',
      );
    }
    expect(pb.create({ projectId, name: 'x'.repeat(40), graph: LOOP }).name).toHaveLength(40);
    const b = pb.create({ projectId, name: 'B', graph: LOOP });
    expect(reason(() => pb.update(projectId, b.id, { name: 'standard' }))).toBe('name_taken');
    // A playbook may change the case of its own name.
    expect(pb.update(projectId, b.id, { name: 'b' })?.name).toBe('b');
  });

  it('limits a project to 12 playbooks', () => {
    const { pb, projectId, otherProject } = setup();
    for (let i = 0; i < MAX_PLAYBOOKS; i += 1) pb.create({ projectId, name: `P${i}`, graph: LOOP });
    expect(reason(() => pb.create({ projectId, name: 'one more', graph: LOOP }))).toBe('limit');
    expect(pb.count(projectId)).toBe(MAX_PLAYBOOKS);
    expect(pb.create({ projectId: otherProject, name: 'P0', graph: LOOP }).id).toBeDefined();
  });

  it('updates the description, the lead flag and the graph, and bumps updatedAt', () => {
    const { pb, projectId } = setup();
    const a = pb.create({ projectId, name: 'A', graph: LOOP });
    const u = pb.update(projectId, a.id, { description: ' Owner text ', selectableByLead: true });
    expect(u).toMatchObject({ name: 'A', description: 'Owner text', selectableByLead: true });
    expect((u?.updatedAt ?? '') > a.updatedAt).toBe(true);
    expect(
      (thrown(() => pb.update(projectId, a.id, { description: 'x'.repeat(301) })) as DbError).code,
    ).toBe('invalid_input');
    const g = pb.putGraph(projectId, a.id, LEAD_ONLY);
    expect(g?.graph).toEqual(LEAD_ONLY);
    expect(g?.name).toBe('A');
    expect(pb.update(projectId, 'nope', { name: 'X' })).toBeUndefined();
    expect(pb.putGraph(projectId, 'nope', LOOP)).toBeUndefined();
    expect(
      (thrown(() => pb.putGraph(projectId, a.id, { ...LOOP, nodes: [] })) as DbError).code,
    ).toBe('invalid_input');
  });

  it('stores a version 2 graph as version 3, losslessly', () => {
    const { pb, projectId } = setup();
    const v2 = workflowTemplate('reviewer-helper-loop');
    const made = pb.create({ projectId, name: 'A', graph: v2 });
    expect(made.graph).toEqual(migrateWorkflowV2(v2));
    expect(made.graph.version).toBe(3);
  });

  it('cascades with the project', () => {
    const { pb, db, repos, projectId } = setup();
    pb.create({ projectId, name: 'A', graph: LOOP, ticketTypes: ['bug'] });
    pb.create({ projectId, name: 'B', graph: LOOP });
    db.connection.prepare('DELETE FROM projects WHERE id = ?').run(projectId);
    expect(db.connection.prepare('SELECT COUNT(*) FROM project_playbooks').pluck().get()).toBe(0);
    expect(db.connection.prepare('SELECT COUNT(*) FROM project_playbook_types').pluck().get()).toBe(
      0,
    );
    expect(repos.projects.getById(projectId)).toBeUndefined();
  });

  it('says not_found for an unknown project', () => {
    const { pb } = setup();
    expect(
      (thrown(() => pb.create({ projectId: 'nope', name: 'A', graph: LOOP })) as DbError).code,
    ).toBe('not_found');
    expect(pb.list('nope')).toEqual([]);
    expect(pb.materialiseDefault('nope', LOOP)).toBeUndefined();
  });

  it('reads a damaged stored graph as a stored-value error, not a playbook', () => {
    const { pb, db, projectId } = setup();
    const a = pb.create({ projectId, name: 'A', graph: LOOP });
    db.connection
      .prepare('UPDATE project_playbooks SET graph = ? WHERE id = ?')
      .run('{"x":1}', a.id);
    expect(thrown(() => pb.get(projectId, a.id))).toBeInstanceOf(StoredValueError);
  });
});

describe('materialising the default playbook (ADR-0046 §11)', () => {
  it('makes the default from a graph once, and again changes nothing', () => {
    const { pb, db, projectId } = setup();
    const made = pb.materialiseDefault(projectId, LOOP);
    expect(made).toMatchObject({
      name: DEFAULT_PLAYBOOK_NAME,
      isDefault: true,
      ticketTypes: [],
      selectableByLead: false,
      graph: LOOP,
    });
    const again = pb.materialiseDefault(projectId, LEAD_ONLY);
    expect(again).toEqual(made);
    expect(pb.count(projectId)).toBe(1);
    expect(db.connection.prepare('SELECT COUNT(*) FROM project_playbooks').pluck().get()).toBe(1);
  });

  it('makes the computed default and the new playbook in one transaction, or neither', () => {
    const { db, pb, projectId, otherProject } = setup();
    // A name the default is about to take, ignoring case: refused before anything is written.
    expect(
      reason(() =>
        pb.createWithComputedDefault(
          { projectId, name: 'default WORKFLOW', graph: LEAD_ONLY },
          LOOP,
        ),
      ),
    ).toBe('name_taken');
    expect(pb.count(projectId)).toBe(0);
    // An unknown ticket type is refused before the default is written.
    expect(() =>
      pb.createWithComputedDefault(
        { projectId, name: 'Quick', graph: LEAD_ONLY, ticketTypes: ['nope' as never] },
        LOOP,
      ),
    ).toThrow();
    expect(pb.count(projectId)).toBe(0);
    // A failure at the new playbook's own insert, after the default was written in the same
    // transaction, rolls the default back too: a trigger refuses only the name 'Quick'.
    db.connection.exec(
      `CREATE TEMP TRIGGER refuse_quick BEFORE INSERT ON project_playbooks
       WHEN NEW.name = 'Quick' BEGIN SELECT RAISE(ABORT, 'refused'); END`,
    );
    expect(() =>
      pb.createWithComputedDefault({ projectId, name: 'Quick', graph: LEAD_ONLY }, LOOP),
    ).toThrow();
    expect(pb.count(projectId)).toBe(0);
    expect(db.connection.prepare('SELECT COUNT(*) FROM project_playbooks').pluck().get()).toBe(0);
    db.connection.exec('DROP TRIGGER refuse_quick');
    expect(() =>
      pb.createWithComputedDefault({ projectId: 'missing', name: 'Q', graph: LEAD_ONLY }, LOOP),
    ).toThrow(/does not exist/);
    // Success: the default first, the new one beside it, not the default.
    const made = pb.createWithComputedDefault(
      { projectId, name: 'Quick', graph: LEAD_ONLY, ticketTypes: ['bug'] },
      LOOP,
    );
    expect(made).toMatchObject({ name: 'Quick', isDefault: false, ticketTypes: ['bug'] });
    expect(pb.getDefault(projectId)).toMatchObject({ name: DEFAULT_PLAYBOOK_NAME, graph: LOOP });
    expect(pb.count(projectId)).toBe(2);
    // With playbooks already there it is `create`: the computed graph is ignored.
    pb.createWithComputedDefault({ projectId, name: 'Third', graph: LEAD_ONLY }, LEAD_ONLY);
    expect(pb.getDefault(projectId)?.graph).toEqual(LOOP);
    expect(pb.count(otherProject)).toBe(0);
  });

  it('does nothing for a project that already has a playbook of its own', () => {
    const { pb, projectId } = setup();
    const own = pb.create({ projectId, name: 'Mine', graph: LEAD_ONLY });
    expect(pb.materialiseDefault(projectId, LOOP)).toEqual(own);
    expect(pb.list(projectId)).toHaveLength(1);
  });

  it('leaves one playbook when two connections race', () => {
    const path = join(tempDir(), 'race.sqlite');
    const store = setupWorkspace({ path });
    // A second connection to the same file, as a second process would have.
    const other = openDatabase(path);
    try {
      const first = createRedesignRepositories(store.db, { now: fixedClock() });
      const second = createRedesignRepositories(other, { now: fixedClock() });
      const a = first.playbooks.materialiseDefault(store.projectId, LOOP);
      const b = second.playbooks.materialiseDefault(store.projectId, LEAD_ONLY);
      expect(b?.id).toBe(a?.id);
      expect(b?.graph).toEqual(LOOP);
      expect(first.playbooks.count(store.projectId)).toBe(1);
    } finally {
      other.close();
    }
  });
});

describe('materialising what project_workflow stores (ADR-0046 §11.2)', () => {
  function workflowRow(db: ReturnType<typeof setup>['db'], projectId: string): unknown {
    return db.connection
      .prepare('SELECT * FROM project_workflow WHERE project_id = ?')
      .get(projectId);
  }

  it('makes the default playbook from a stored version 3 graph, losslessly, leaving the row as it was', () => {
    const { pb, redesign, db, projectId } = setup();
    redesign.workflow.putGraph(projectId, LOOP);
    const before = workflowRow(db, projectId);
    const result = pb.materialiseStored();
    expect(result).toEqual({ made: [projectId], failed: [] });
    const made = pb.getDefault(projectId);
    expect(made).toMatchObject({
      name: DEFAULT_PLAYBOOK_NAME,
      graph: LOOP,
      ticketTypes: [],
      selectableByLead: false,
      createdAt: (before as { updated_at: string }).updated_at,
    });
    expect(workflowRow(db, projectId)).toEqual(before);
  });

  it('migrates a stored version 2 graph to version 3 in code', () => {
    const { pb, db, projectId } = setup();
    const v2 = workflowTemplate('reviewer-helper-loop');
    db.connection
      .prepare('INSERT INTO project_workflow (project_id, workflow, updated_at) VALUES (?, ?, ?)')
      .run(projectId, JSON.stringify({ version: 2, graph: v2 }), '2026-12-01T00:00:00.000Z');
    expect(pb.materialiseStored(projectId).made).toEqual([projectId]);
    expect(pb.getDefault(projectId)?.graph).toEqual(migrateWorkflowV2(v2));
  });

  it('does not make one for a version 1 workflow or none, so each Start computes it again', () => {
    const { pb, redesign, projectId, otherProject } = setup();
    redesign.workflow.put({
      projectId,
      plannerMode: 'separate',
      stages: defaultProjectWorkflow(projectId, '2026-12-01T00:00:00.000Z').stages,
    });
    expect(pb.materialiseStored()).toEqual({ made: [], failed: [] });
    expect(pb.count(projectId)).toBe(0);
    expect(pb.count(otherProject)).toBe(0);
  });

  it('is idempotent, and leaves a project with a playbook of its own alone', () => {
    const { pb, redesign, projectId, otherProject } = setup();
    redesign.workflow.putGraph(projectId, LOOP);
    redesign.workflow.putGraph(otherProject, LOOP);
    const own = pb.create({ projectId: otherProject, name: 'Mine', graph: LEAD_ONLY });
    expect(pb.materialiseStored().made).toEqual([projectId]);
    const first = pb.getDefault(projectId);
    expect(pb.materialiseStored()).toEqual({ made: [], failed: [] });
    expect(pb.getDefault(projectId)).toEqual(first);
    expect(pb.list(otherProject).map((p) => p.id)).toEqual([own.id]);
    // The owner edits the playbook; a later sweep never takes it back to the stored graph.
    pb.putGraph(projectId, first?.id ?? '', LEAD_ONLY);
    pb.materialiseStored();
    expect(pb.getDefault(projectId)?.graph).toEqual(LEAD_ONLY);
  });

  it('counts a row it cannot read and goes on with the others', () => {
    const { pb, redesign, db, projectId, otherProject } = setup();
    redesign.workflow.putGraph(otherProject, LOOP);
    db.connection
      .prepare('INSERT INTO project_workflow (project_id, workflow, updated_at) VALUES (?, ?, ?)')
      .run(
        projectId,
        JSON.stringify({ version: 3, graph: { nodes: [] } }),
        '2026-12-01T00:00:00.000Z',
      );
    expect(pb.materialiseStored()).toEqual({ made: [otherProject], failed: [projectId] });
  });
});

describe('the run records its playbook (migration 0026)', () => {
  it('writes it once, and a removed playbook changes nothing in the run', () => {
    const s = setup();
    const { run } = ticketWithRun(s);
    expect(s.orch.runs.getPlaybook(run.id)).toBeNull();
    expect(s.orch.runs.getPlaybook('nope')).toBeUndefined();
    const pbk = s.pb.create({ projectId: s.projectId, name: 'A', graph: LOOP });
    const other = s.pb.create({ projectId: s.projectId, name: 'B', graph: LOOP });
    expect(s.orch.runs.setPlaybook(run.id, { id: other.id, name: 'B', source: 'owner' })).toBe(
      true,
    );
    expect(s.orch.runs.setPlaybook(run.id, { id: pbk.id, name: 'A', source: 'default' })).toBe(
      false,
    );
    s.pb.remove(s.projectId, other.id);
    s.pb.update(s.projectId, pbk.id, { name: 'Renamed' });
    expect(s.orch.runs.getPlaybook(run.id)).toEqual({ id: other.id, name: 'B', source: 'owner' });
  });

  it('keeps id and name empty for the computed default, and refuses a source it does not know', () => {
    const s = setup();
    const { run } = ticketWithRun(s);
    expect(s.orch.runs.setPlaybook(run.id, { id: null, name: null, source: 'default' })).toBe(true);
    expect(s.orch.runs.getPlaybook(run.id)).toEqual({ id: null, name: null, source: 'default' });
    const bad = thrown(() =>
      s.orch.runs.setPlaybook(run.id, { id: null, name: null, source: 'whim' as 'owner' }),
    ) as DbError;
    expect(bad.code).toBe('invalid_input');
  });
});
