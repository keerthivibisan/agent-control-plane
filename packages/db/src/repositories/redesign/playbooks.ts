import {
  DEFAULT_PLAYBOOK_NAME,
  MAX_PLAYBOOKS,
  PlaybookDescriptionSchema,
  PlaybookNameSchema,
  PlaybookSchema,
  PlaybookTicketTypesSchema,
  StoredWorkflowJsonSchema,
  TicketTypeSchema,
  WorkflowGraphSchema,
  WorkflowGraphV3Schema,
  migrateWorkflowV2,
  playbookNameKey,
  sortTicketTypes,
  type AnyWorkflowGraph,
  type Playbook,
  type TicketType,
  type WorkflowGraphV3,
} from '@acp/core';
import { DbError } from '../../errors.js';
import type { RepositoryContext } from '../../internal/context.js';
import { parseInput, parseStored, parseStoredJson } from '../../internal/validate.js';
import { lazy } from '../../internal/lazy.js';
import { guardWrite } from '../orchestration/shared.js';

/**
 * Why a playbook write was refused (ADR-0046 §1), all with code `conflict`:
 * - `name_taken`: another playbook of the project has this name, ignoring case;
 * - `limit`: the project already has `MAX_PLAYBOOKS` playbooks;
 * - `is_default`: the default playbook cannot be removed (make another the default first);
 * - `type_mapped`: a ticket type already maps to another playbook, `otherPlaybookId`.
 */
export type PlaybookConflictReason = 'name_taken' | 'limit' | 'is_default' | 'type_mapped';

export class PlaybookConflictError extends DbError {
  readonly reason: PlaybookConflictReason;
  readonly ticketType: TicketType | null;
  readonly otherPlaybookId: string | null;

  constructor(
    reason: PlaybookConflictReason,
    message: string,
    detail: { ticketType?: TicketType; otherPlaybookId?: string } = {},
  ) {
    super('conflict', message);
    this.name = 'PlaybookConflictError';
    this.reason = reason;
    this.ticketType = detail.ticketType ?? null;
    this.otherPlaybookId = detail.otherPlaybookId ?? null;
  }
}

export interface PlaybookCreateInput {
  projectId: string;
  name: string;
  description?: string;
  /** A version 3 graph, or a version 2 graph, which is migrated (`migrateWorkflowV2`, lossless). */
  graph: AnyWorkflowGraph;
  selectableByLead?: boolean;
  /** Ticket types that map to the new playbook (each must be unmapped). */
  ticketTypes?: readonly TicketType[];
}

export interface PlaybookPatch {
  name?: string;
  description?: string;
  selectableByLead?: boolean;
}

/**
 * A project's playbooks (ADR-0046, migration 0026). Only the shape of a graph is checked here;
 * whether it may run is `validateWorkflowGraphV3`'s answer, which the server asks first. Every
 * method that changes more than one row runs in one transaction.
 */
export interface PlaybookRepository {
  /** The project's playbooks: the default first, then by name. */
  list(projectId: string): Playbook[];
  count(projectId: string): number;
  get(projectId: string, playbookId: string): Playbook | undefined;
  getDefault(projectId: string): Playbook | undefined;
  /** The playbook a ticket type maps to, if any (the default is the caller's fallback). */
  forType(projectId: string, type: TicketType): Playbook | undefined;
  /**
   * Makes a playbook. The project's first becomes its default. `not_found` for an unknown project;
   * `PlaybookConflictError` for a taken name, the limit, or a ticket type mapped elsewhere.
   */
  create(input: PlaybookCreateInput): Playbook;
  /**
   * The first playbook of a project that has none, made next to what the project runs now
   * (ADR-0046 §11.2): in ONE transaction the computed workflow becomes the default "Default
   * workflow" and the new playbook is made. A refusal (a taken name, the limit, a type mapped
   * elsewhere, an unknown project) is checked before anything is written and leaves the project
   * with no playbook, so its computed workflow keeps following the project's mode. When the project
   * already has playbooks this is `create`.
   */
  createWithComputedDefault(input: PlaybookCreateInput, computed: AnyWorkflowGraph): Playbook;
  /** Renames, re-describes or marks a playbook. Undefined for an unknown playbook. */
  update(projectId: string, playbookId: string, patch: PlaybookPatch): Playbook | undefined;
  /** Replaces a playbook's graph. Undefined for an unknown playbook. */
  putGraph(projectId: string, playbookId: string, graph: AnyWorkflowGraph): Playbook | undefined;
  /**
   * Sets the ticket types that map to a playbook, replacing its mappings. A type already mapped to
   * another playbook is a `PlaybookConflictError('type_mapped')`; nothing is changed then.
   * Undefined for an unknown playbook.
   */
  setTypes(
    projectId: string,
    playbookId: string,
    types: readonly TicketType[],
  ): Playbook | undefined;
  /** Makes a playbook the project's default, in one step. Undefined for an unknown playbook. */
  setDefault(projectId: string, playbookId: string): Playbook | undefined;
  /**
   * Removes a playbook and its mappings. False for an unknown playbook; `PlaybookConflictError
   * ('is_default')` for the default one.
   */
  remove(projectId: string, playbookId: string): boolean;
  /**
   * Makes the project's default playbook from `graph`, only when the project has no playbook at
   * all (so it is idempotent, and two callers racing leave one). Returns the project's default
   * after the call, or undefined for an unknown project. `project_workflow` is not touched.
   */
  materialiseDefault(
    projectId: string,
    graph: AnyWorkflowGraph,
    options?: { at?: string },
  ): Playbook | undefined;
  /**
   * ADR-0046 §11.2: makes the default playbook "Default workflow" for each project (or the one
   * named) whose `project_workflow` row holds a version 2 or 3 graph and that has no playbook yet,
   * dated at the row's own time. A version 1 row, or none, is left alone. One transaction for each
   * project, idempotent. A row that cannot be read is counted in `failed` (its project id) and
   * the others still go on. `project_workflow` is read, never written.
   */
  materialiseStored(projectId?: string): { made: string[]; failed: string[] };
}

interface PlaybookDbRow {
  id: string;
  project_id: string;
  name: string;
  description: string;
  graph: string;
  selectable_by_lead: number;
  is_default: number;
  created_at: string;
  updated_at: string;
}

const T = 'project_playbooks';
const TT = 'project_playbook_types';
const COLUMNS =
  'id, project_id, name, description, graph, selectable_by_lead, is_default, created_at, updated_at';

function toV3(graph: AnyWorkflowGraph): WorkflowGraphV3 {
  return graph.version === 2
    ? migrateWorkflowV2(parseInput(WorkflowGraphSchema, graph, 'playbook graph'))
    : parseInput(WorkflowGraphV3Schema, graph, 'playbook graph');
}

export function createPlaybookRepository(ctx: RepositoryContext): PlaybookRepository {
  const c = ctx.connection;
  // Prepared on first use: the tables are migration 0026's, and a repository built over an older
  // database (the upgrade tests) must not need them.
  const q = lazy(() => ({
    rowsOf: c.prepare(
      `SELECT ${COLUMNS} FROM ${T} WHERE project_id = ? ORDER BY is_default DESC, name COLLATE NOCASE`,
    ),
    rowOf: c.prepare(`SELECT ${COLUMNS} FROM ${T} WHERE project_id = ? AND id = ?`),
    defaultRow: c.prepare(`SELECT ${COLUMNS} FROM ${T} WHERE project_id = ? AND is_default = 1`),
    typesOf: c.prepare(`SELECT ticket_type FROM ${TT} WHERE project_id = ? AND playbook_id = ?`),
    allTypes: c.prepare(`SELECT playbook_id, ticket_type FROM ${TT} WHERE project_id = ?`),
    mappedRow: c.prepare(
      `SELECT p.id, p.project_id, p.name, p.description, p.graph, p.selectable_by_lead,
            p.is_default, p.created_at, p.updated_at
       FROM ${TT} m JOIN ${T} p ON p.project_id = m.project_id AND p.id = m.playbook_id
      WHERE m.project_id = ? AND m.ticket_type = ?`,
    ),
    typeOwner: c
      .prepare(`SELECT playbook_id FROM ${TT} WHERE project_id = ? AND ticket_type = ?`)
      .pluck(),
    projectExists: c.prepare('SELECT 1 FROM projects WHERE id = ?').pluck(),
    insert: c.prepare(`INSERT INTO ${T} (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    // One statement: only for a project with no playbook, so racing callers cannot both insert.
    insertFirst: c.prepare(
      `INSERT INTO ${T} (${COLUMNS})
     SELECT ?, ?, ?, ?, ?, 0, 1, ?, ? WHERE NOT EXISTS (SELECT 1 FROM ${T} WHERE project_id = ?)`,
    ),
    // Rows of `project_workflow` that hold a graph (version 2 or 3) and whose project has no playbook.
    graphRows: c.prepare(
      `SELECT w.project_id, w.workflow, w.updated_at FROM project_workflow w
      WHERE json_type(w.workflow, '$.version') IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM ${T} p WHERE p.project_id = w.project_id)
      ORDER BY w.project_id`,
    ),
    names: c.prepare(`SELECT id, name FROM ${T} WHERE project_id = ?`),
    countOf: c.prepare(`SELECT COUNT(*) FROM ${T} WHERE project_id = ?`).pluck(),
    updateMeta: c.prepare(
      `UPDATE ${T} SET name = ?, description = ?, selectable_by_lead = ?, updated_at = ?
      WHERE project_id = ? AND id = ?`,
    ),
    updateGraph: c.prepare(
      `UPDATE ${T} SET graph = ?, updated_at = ? WHERE project_id = ? AND id = ?`,
    ),
    clearDefault: c.prepare(
      `UPDATE ${T} SET is_default = 0 WHERE project_id = ? AND is_default = 1`,
    ),
    markDefault: c.prepare(
      `UPDATE ${T} SET is_default = 1, updated_at = ? WHERE project_id = ? AND id = ?`,
    ),
    clearTypes: c.prepare(`DELETE FROM ${TT} WHERE project_id = ? AND playbook_id = ?`),
    addType: c.prepare(`INSERT INTO ${TT} (project_id, ticket_type, playbook_id) VALUES (?, ?, ?)`),
    remove: c.prepare(`DELETE FROM ${T} WHERE project_id = ? AND id = ?`),
  }));

  function toPlaybook(row: PlaybookDbRow, types: readonly string[]): Playbook {
    return parseStored(
      PlaybookSchema,
      {
        id: row.id,
        projectId: row.project_id,
        name: row.name,
        description: row.description,
        graph: parseStoredJson(WorkflowGraphV3Schema, row.graph, T, 'graph'),
        ticketTypes: sortTicketTypes(
          parseStored(PlaybookTicketTypesSchema, types, TT, 'ticket_type'),
        ),
        isDefault: row.is_default === 1,
        selectableByLead: row.selectable_by_lead === 1,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      },
      T,
      '*',
    );
  }

  function load(projectId: string, playbookId: string): Playbook | undefined {
    const row = q().rowOf.get(projectId, playbookId) as PlaybookDbRow | undefined;
    if (row === undefined) return undefined;
    const types = (q().typesOf.all(projectId, playbookId) as { ticket_type: string }[]).map(
      (r) => r.ticket_type,
    );
    return toPlaybook(row, types);
  }

  function nameTakenBy(projectId: string, name: string, exceptId: string | null): boolean {
    const key = playbookNameKey(name);
    return (q().names.all(projectId) as { id: string; name: string }[]).some(
      (r) => r.id !== exceptId && playbookNameKey(r.name) === key,
    );
  }

  function checkTypes(projectId: string, playbookId: string, types: readonly TicketType[]): void {
    for (const type of types) {
      const owner = q().typeOwner.get(projectId, type) as string | undefined;
      if (owner !== undefined && owner !== playbookId) {
        throw new PlaybookConflictError(
          'type_mapped',
          `playbook: the ${type} ticket type already maps to another playbook`,
          { ticketType: type, otherPlaybookId: owner },
        );
      }
    }
  }

  function parseTypes(types: readonly TicketType[]): TicketType[] {
    return sortTicketTypes(
      parseInput(PlaybookTicketTypesSchema, [...types], 'playbook ticket types'),
    );
  }

  function materialiseDefault(
    projectId: string,
    graph: AnyWorkflowGraph,
    options: { at?: string } = {},
  ): Playbook | undefined {
    const valid = toV3(graph);
    const at = options.at ?? ctx.now().toISOString();
    return c.transaction((): Playbook | undefined => {
      if (q().projectExists.get(projectId) === undefined) return undefined;
      q().insertFirst.run(
        ctx.newId(),
        projectId,
        DEFAULT_PLAYBOOK_NAME,
        '',
        JSON.stringify(valid),
        at,
        at,
        projectId,
      );
      const row = q().defaultRow.get(projectId) as PlaybookDbRow | undefined;
      return row === undefined ? undefined : load(projectId, row.id);
    })();
  }

  const api: PlaybookRepository = {
    list(projectId) {
      const rows = q().rowsOf.all(projectId) as PlaybookDbRow[];
      const byPlaybook = new Map<string, string[]>();
      for (const r of q().allTypes.all(projectId) as {
        playbook_id: string;
        ticket_type: string;
      }[]) {
        byPlaybook.set(r.playbook_id, [...(byPlaybook.get(r.playbook_id) ?? []), r.ticket_type]);
      }
      return rows.map((row) => toPlaybook(row, byPlaybook.get(row.id) ?? []));
    },
    count(projectId) {
      return q().countOf.get(projectId) as number;
    },
    get: load,
    getDefault(projectId) {
      const row = q().defaultRow.get(projectId) as PlaybookDbRow | undefined;
      return row === undefined ? undefined : load(projectId, row.id);
    },
    forType(projectId, type) {
      parseInput(TicketTypeSchema, type, 'ticket type');
      const row = q().mappedRow.get(projectId, type) as PlaybookDbRow | undefined;
      return row === undefined ? undefined : load(projectId, row.id);
    },
    create(input) {
      const name = parseInput(PlaybookNameSchema, input.name, 'playbook name');
      const description = parseInput(
        PlaybookDescriptionSchema,
        input.description ?? '',
        'playbook description',
      );
      const graph = toV3(input.graph);
      const types = parseTypes(input.ticketTypes ?? []);
      const id = ctx.newId();
      const at = ctx.now().toISOString();
      return c.transaction((): Playbook => {
        if (q().projectExists.get(input.projectId) === undefined) {
          throw new DbError('not_found', 'playbook: the project does not exist');
        }
        const count = q().countOf.get(input.projectId) as number;
        if (count >= MAX_PLAYBOOKS) {
          throw new PlaybookConflictError(
            'limit',
            `playbook: a project has at most ${MAX_PLAYBOOKS} playbooks`,
          );
        }
        if (nameTakenBy(input.projectId, name, null)) {
          throw new PlaybookConflictError('name_taken', 'playbook: this name is already used');
        }
        checkTypes(input.projectId, id, types);
        guardWrite('playbook', () =>
          q().insert.run(
            id,
            input.projectId,
            name,
            description,
            JSON.stringify(graph),
            input.selectableByLead === true ? 1 : 0,
            count === 0 ? 1 : 0,
            at,
            at,
          ),
        );
        for (const type of types) q().addType.run(input.projectId, type, id);
        const made = load(input.projectId, id);
        if (made === undefined)
          throw new DbError('invalid_stored_value', 'playbook: not read back');
        return made;
      })();
    },
    update(projectId, playbookId, patch) {
      return c.transaction((): Playbook | undefined => {
        const current = load(projectId, playbookId);
        if (current === undefined) return undefined;
        const name = parseInput(PlaybookNameSchema, patch.name ?? current.name, 'playbook name');
        const description = parseInput(
          PlaybookDescriptionSchema,
          patch.description ?? current.description,
          'playbook description',
        );
        if (nameTakenBy(projectId, name, playbookId)) {
          throw new PlaybookConflictError('name_taken', 'playbook: this name is already used');
        }
        const selectable = patch.selectableByLead ?? current.selectableByLead;
        guardWrite('playbook', () =>
          q().updateMeta.run(
            name,
            description,
            selectable ? 1 : 0,
            ctx.now().toISOString(),
            projectId,
            playbookId,
          ),
        );
        return load(projectId, playbookId);
      })();
    },
    putGraph(projectId, playbookId, graph) {
      const valid = toV3(graph);
      const changed = q().updateGraph.run(
        JSON.stringify(valid),
        ctx.now().toISOString(),
        projectId,
        playbookId,
      ).changes;
      return changed === 0 ? undefined : load(projectId, playbookId);
    },
    setTypes(projectId, playbookId, types) {
      const wanted = parseTypes(types);
      return c.transaction((): Playbook | undefined => {
        if (load(projectId, playbookId) === undefined) return undefined;
        checkTypes(projectId, playbookId, wanted);
        q().clearTypes.run(projectId, playbookId);
        for (const type of wanted) q().addType.run(projectId, type, playbookId);
        return load(projectId, playbookId);
      })();
    },
    setDefault(projectId, playbookId) {
      return c.transaction((): Playbook | undefined => {
        const current = load(projectId, playbookId);
        if (current === undefined) return undefined;
        if (current.isDefault) return current;
        // The partial unique index allows one default, so the old one is cleared first.
        q().clearDefault.run(projectId);
        q().markDefault.run(ctx.now().toISOString(), projectId, playbookId);
        return load(projectId, playbookId);
      })();
    },
    remove(projectId, playbookId) {
      return c.transaction((): boolean => {
        const current = load(projectId, playbookId);
        if (current === undefined) return false;
        if (current.isDefault) {
          throw new PlaybookConflictError(
            'is_default',
            'playbook: the default playbook cannot be removed',
          );
        }
        return q().remove.run(projectId, playbookId).changes > 0;
      })();
    },
    materialiseDefault,
    materialiseStored(projectId) {
      const made: string[] = [];
      const failed: string[] = [];
      const all = q().graphRows.all() as {
        project_id: string;
        workflow: string;
        updated_at: string;
      }[];
      const rows = projectId === undefined ? all : all.filter((r) => r.project_id === projectId);
      for (const row of rows) {
        try {
          const json = parseStoredJson(
            StoredWorkflowJsonSchema,
            row.workflow,
            'project_workflow',
            'workflow',
          );
          if (!('version' in json)) continue;
          const before = q().countOf.get(row.project_id) as number;
          const playbook = materialiseDefault(row.project_id, json.graph, { at: row.updated_at });
          if (playbook !== undefined && before === 0) made.push(row.project_id);
        } catch {
          failed.push(row.project_id);
        }
      }
      return { made, failed };
    },
    createWithComputedDefault(input, computed) {
      const name = parseInput(PlaybookNameSchema, input.name, 'playbook name');
      const defaultGraph = toV3(computed);
      return c.transaction((): Playbook => {
        if (q().projectExists.get(input.projectId) === undefined) {
          throw new DbError('not_found', 'playbook: the project does not exist');
        }
        if ((q().countOf.get(input.projectId) as number) === 0) {
          // The refusals the new playbook could meet, before the default is written: its name may
          // be the one the default is about to take.
          if (playbookNameKey(name) === playbookNameKey(DEFAULT_PLAYBOOK_NAME)) {
            throw new PlaybookConflictError('name_taken', 'playbook: this name is already used');
          }
          parseTypes(input.ticketTypes ?? []);
          materialiseDefault(input.projectId, defaultGraph);
        }
        return api.create(input);
      })();
    },
  };
  return api;
}
