// Synthetic data only (migration 0029: owner actions waiting for a slot; the P5 review, finding 1).
import { describe, expect, it } from 'vitest';
import { createProjectLeadRepositories, type AcpDatabase } from '../../src/index.js';
import { fixedClock, thrown } from '../helpers.js';
import { setupInput, setupWorkspace, ticketWithRun } from './setup.js';

function leadRepos(db: AcpDatabase) {
  let n = 0;
  return createProjectLeadRepositories(db, {
    now: fixedClock('2026-12-30T09:00:00.000Z'),
    newId: () => `R-${String(++n).padStart(5, '0')}`,
  });
}

function started() {
  const store = setupWorkspace();
  const repos = leadRepos(store.db);
  const lead = repos.leads.setEnabled(store.projectId, true);
  const work = ticketWithRun(store);
  return { store, repos, leadId: lead.id, work };
}

const APPROVE = { type: 'plan', planId: 'plan-1', decision: 'approve' } as const;

describe('resume requests (migration 0029)', () => {
  it('keeps one waiting action per run, oldest first, and ends it once', () => {
    const { store, repos, leadId, work } = started();
    const kept = repos.resumes.enqueue(leadId, work.run.id, work.ticket.id, APPROVE);
    expect(kept).toMatchObject({ state: 'queued', action: APPROVE, reason: null });
    expect(repos.resumes.queuedFor(work.run.id)?.id).toBe(kept.id);
    expect(
      thrown(() =>
        repos.resumes.enqueue(leadId, work.run.id, work.ticket.id, { type: 'continue' }),
      ),
    ).toMatchObject({ code: 'conflict' });
    const second = ticketWithRun(store, 'Second');
    const other = repos.resumes.enqueue(leadId, second.run.id, second.ticket.id, {
      type: 'continue',
    });
    expect(repos.resumes.queued(leadId).map((r) => r.id)).toEqual([kept.id, other.id]);
    expect(repos.resumes.queuedOnMachine().map((r) => r.id)).toEqual([kept.id, other.id]);
    expect(repos.resumes.end(leadId, kept.id, 'resumed')?.state).toBe('resumed');
    expect(thrown(() => repos.resumes.end(leadId, kept.id, 'cancelled'))).toMatchObject({
      code: 'conflict',
    });
    expect(repos.resumes.end(leadId, 'no-such', 'cancelled')).toBeUndefined();
    // Ended, the run may wait again.
    expect(
      repos.resumes.enqueue(leadId, work.run.id, work.ticket.id, { type: 'continue' }).state,
    ).toBe('queued');
  });

  it('refuses an action core refuses, and a run of another ticket or project', () => {
    const { store, repos, leadId, work } = started();
    expect(
      thrown(() =>
        repos.resumes.enqueue(leadId, work.run.id, work.ticket.id, {
          type: 'chat',
        } as unknown as typeof APPROVE),
      ),
    ).toMatchObject({ code: 'invalid_input' });
    const second = ticketWithRun(store, 'Second');
    expect(
      thrown(() => repos.resumes.enqueue(leadId, second.run.id, work.ticket.id, APPROVE)),
    ).toMatchObject({ code: 'invalid_input' });
    const otherProject = store.repos.projects.insert({ name: 'api', rootPath: '/home/user/api' });
    store.ws.projectSetup.upsert(setupInput(otherProject.id, 'API'));
    const otherLead = repos.leads.setEnabled(otherProject.id, true);
    expect(
      thrown(() => repos.resumes.enqueue(otherLead.id, work.run.id, work.ticket.id, APPROVE)),
    ).toMatchObject({ code: 'invalid_input' });
    // A row never changes its action.
    const kept = repos.resumes.enqueue(leadId, work.run.id, work.ticket.id, APPROVE);
    expect(() =>
      store.db.connection
        .prepare("UPDATE project_lead_resume_requests SET action = '{}' WHERE id = ?")
        .run(kept.id),
    ).toThrow(/keeps its lead/);
  });

  it('drops the redundant (lead_id, state) index: 0023 already has one with it as a prefix', () => {
    const { store } = started();
    const names = store.db.connection
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'project_lead_start_requests'",
      )
      .pluck()
      .all();
    expect(names).toContain('project_lead_start_requests_lead');
    expect(names).not.toContain('project_lead_start_requests_state');
  });
});
