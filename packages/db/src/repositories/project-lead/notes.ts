import {
  PROJECT_LEAD_MAX_NOTES,
  PROJECT_LEAD_MAX_NOTES_BYTES,
  ProjectLeadNoteAuthorSchema,
  ProjectLeadNoteSchema,
  ProjectLeadNoteSourcesSchema,
  ProjectLeadNoteTextSchema,
  ProjectLeadNoteUpdateSchema,
  utf8ByteLength,
  type ProjectLeadNote,
  type ProjectLeadNoteAuthor,
  type ProjectLeadNoteSource,
  type ProjectLeadNoteUpdate,
} from '@acp/core';
import { DbError } from '../../errors.js';
import type { RepositoryContext } from '../../internal/context.js';
import { lazy } from '../../internal/lazy.js';
import { parseInput, parseStored, parseStoredJson } from '../../internal/validate.js';
import { guardWrite } from '../orchestration/shared.js';

export interface ProjectLeadNoteInput {
  text: string;
  author: ProjectLeadNoteAuthor;
  sources?: ProjectLeadNoteSource[];
}

/** What the notes take up now, against the caps. */
export interface ProjectLeadNotesUsage {
  count: number;
  bytes: number;
}

export interface ProjectLeadNotesApplied {
  /** Every note of the lead after the changes, oldest first. */
  notes: ProjectLeadNote[];
  /** Changes that named a note that no longer exists (the owner deleted it): left out, not failed. */
  skipped: number;
}

export interface ProjectLeadNotesRepository {
  /** Oldest first. */
  list(leadId: string): ProjectLeadNote[];
  get(leadId: string, noteId: string): ProjectLeadNote | undefined;
  usage(leadId: string): ProjectLeadNotesUsage;
  /**
   * Adds a note. `invalid_input` for text the contract refuses, and when the lead's notes would go
   * over 8 KiB or 40 notes; `not_found` for an unknown lead.
   */
  add(leadId: string, input: ProjectLeadNoteInput): ProjectLeadNote;
  /** Replaces a note's text; `author` becomes the writer of the new text. `undefined` if no such note. */
  edit(
    leadId: string,
    noteId: string,
    text: string,
    author: ProjectLeadNoteAuthor,
  ): ProjectLeadNote | undefined;
  /** True when a note was removed. */
  remove(leadId: string, noteId: string): boolean;
  /**
   * The lead's own changes from `yield_lead`, all or none: one that breaks a cap throws and nothing
   * is kept. They run in order, so a removal makes room for an addition after it. The lead writes
   * them, so added and replaced notes carry `lead` as the author.
   */
  apply(leadId: string, updates: readonly ProjectLeadNoteUpdate[]): ProjectLeadNotesApplied;
}

interface NoteDbRow {
  id: string;
  text: string;
  author: string;
  sources: string;
  created_at: string;
  updated_at: string;
}

const T = 'project_lead_notes';
const COLUMNS = 'id, text, author, sources, created_at, updated_at';

function toNote(row: NoteDbRow): ProjectLeadNote {
  return parseStored(
    ProjectLeadNoteSchema,
    {
      id: row.id,
      text: row.text,
      author: row.author,
      sources: parseStoredJson(ProjectLeadNoteSourcesSchema, row.sources, T, 'sources'),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    },
    T,
    'row',
  );
}

export function createProjectLeadNotesRepository(
  ctx: RepositoryContext,
): ProjectLeadNotesRepository {
  const c = ctx.connection;
  const list = lazy(() =>
    c.prepare(`SELECT ${COLUMNS} FROM ${T} WHERE lead_id = ? ORDER BY created_at, rowid`),
  );
  const one = lazy(() => c.prepare(`SELECT ${COLUMNS} FROM ${T} WHERE lead_id = ? AND id = ?`));
  const used = lazy(() =>
    c.prepare(
      `SELECT COUNT(*) AS count, COALESCE(SUM(length(CAST(text AS BLOB))), 0) AS bytes
       FROM ${T} WHERE lead_id = ?`,
    ),
  );
  const insert = lazy(() =>
    c.prepare(
      `INSERT INTO ${T} (id, lead_id, text, author, sources, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ),
  );
  const update = lazy(() =>
    c.prepare(`UPDATE ${T} SET text = ?, author = ?, updated_at = ? WHERE lead_id = ? AND id = ?`),
  );
  const remove = lazy(() => c.prepare(`DELETE FROM ${T} WHERE lead_id = ? AND id = ?`));
  const bump = lazy(() =>
    c.prepare(
      'UPDATE project_leads SET memory_version = memory_version + 1, updated_at = ? WHERE id = ?',
    ),
  );

  const usage = (leadId: string): ProjectLeadNotesUsage =>
    used().get(leadId) as ProjectLeadNotesUsage;
  const get = (leadId: string, noteId: string): ProjectLeadNote | undefined => {
    const row = one().get(leadId, noteId) as NoteDbRow | undefined;
    return row ? toNote(row) : undefined;
  };
  const touch = (leadId: string): void => {
    bump().run(ctx.now().toISOString(), leadId);
  };

  /** The refusal names the cap, so the owner or the lead can act on it. */
  function assertRoom(leadId: string, addedBytes: number, replacedBytes: number, adds: boolean) {
    const now = usage(leadId);
    if (adds && now.count >= PROJECT_LEAD_MAX_NOTES) {
      throw new DbError(
        'invalid_input',
        `a project lead keeps at most ${PROJECT_LEAD_MAX_NOTES} notes`,
      );
    }
    if (now.bytes - replacedBytes + addedBytes > PROJECT_LEAD_MAX_NOTES_BYTES) {
      throw new DbError(
        'invalid_input',
        `the notes would be over ${PROJECT_LEAD_MAX_NOTES_BYTES / 1024} KiB`,
      );
    }
  }

  const add = (leadId: string, input: ProjectLeadNoteInput, author: ProjectLeadNoteAuthor) => {
    const text = parseInput(ProjectLeadNoteTextSchema, input.text, 'project lead note');
    const sources = parseInput(
      ProjectLeadNoteSourcesSchema,
      input.sources ?? [],
      'project lead note sources',
    );
    assertRoom(leadId, utf8ByteLength(text), 0, true);
    const id = ctx.newId();
    const at = ctx.now().toISOString();
    guardWrite('project lead note', () =>
      insert().run(id, leadId, text, author, JSON.stringify(sources), at, at),
    );
    touch(leadId);
    const note = get(leadId, id);
    if (note === undefined) throw new Error('project lead note missing after insert');
    return note;
  };

  const edit = (
    leadId: string,
    noteId: string,
    textIn: string,
    author: ProjectLeadNoteAuthor,
  ): ProjectLeadNote | undefined => {
    const text = parseInput(ProjectLeadNoteTextSchema, textIn, 'project lead note');
    const current = get(leadId, noteId);
    if (current === undefined) return undefined;
    assertRoom(leadId, utf8ByteLength(text), utf8ByteLength(current.text), false);
    guardWrite('project lead note', () =>
      update().run(text, author, ctx.now().toISOString(), leadId, noteId),
    );
    touch(leadId);
    return get(leadId, noteId);
  };

  const removeNote = (leadId: string, noteId: string): boolean => {
    const removed = remove().run(leadId, noteId).changes > 0;
    if (removed) touch(leadId);
    return removed;
  };

  const apply = c.transaction(
    (leadId: string, updates: readonly ProjectLeadNoteUpdate[]): ProjectLeadNotesApplied => {
      let skipped = 0;
      for (const raw of updates) {
        const change = parseInput(ProjectLeadNoteUpdateSchema, raw, 'project lead note update');
        if (change.op === 'add') {
          add(leadId, { text: change.text, author: 'lead', sources: change.sources }, 'lead');
        } else if (change.op === 'replace') {
          if (edit(leadId, change.noteId, change.text, 'lead') === undefined) skipped += 1;
        } else if (!removeNote(leadId, change.noteId)) {
          skipped += 1;
        }
      }
      return { notes: (list().all(leadId) as NoteDbRow[]).map(toNote), skipped };
    },
  );

  return {
    list: (leadId) => (list().all(leadId) as NoteDbRow[]).map(toNote),
    get,
    usage,
    add: c.transaction((leadId: string, input: ProjectLeadNoteInput) =>
      add(leadId, input, parseInput(ProjectLeadNoteAuthorSchema, input.author, 'note author')),
    ),
    edit: c.transaction(
      (leadId: string, noteId: string, text: string, author: ProjectLeadNoteAuthor) =>
        edit(leadId, noteId, text, parseInput(ProjectLeadNoteAuthorSchema, author, 'note author')),
    ),
    remove: c.transaction((leadId: string, noteId: string) => removeNote(leadId, noteId)),
    apply: (leadId, updates) => apply(leadId, updates),
  };
}
