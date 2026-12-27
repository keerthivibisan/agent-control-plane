// Synthetic data only. ADR-0043: the git broker's tools in the engine: the role gate and the input
// check. The server answers them; the engine changes nothing.
import { describe, expect, it } from 'vitest';
import { GIT_BROKER_TOOL_NAMES } from '@acp/core';
import { controlToolsFor } from '../src/index.js';
import { LEAD, ok, refused, runningRun, startWorker } from './helpers.js';
import { A, helper, leadTool, loopRunning, readyForReview, RA } from './loop-helpers.js';

const VALID = {
  git_status: {},
  git_diff: { comparison: 'workspace-vs-head' },
  git_log: { anchor: 'workspace-head' },
  git_show: { commit: 'a'.repeat(40) },
} as const;

describe('git broker tools (ADR-0043)', () => {
  it('are in no role’s engine tool list: the VM decides, and the engine does not know it', () => {
    const s = readyForReview(helper(loopRunning(), 'API', 'wa'), A);
    for (const id of [LEAD, A, RA]) {
      for (const name of GIT_BROKER_TOOL_NAMES) expect(controlToolsFor(s, id)).not.toContain(name);
    }
  });

  it('the lead, a helper and a change reviewer get an empty value, with no state change', () => {
    const s = readyForReview(helper(loopRunning(), 'API', 'wa'), A);
    for (const caller of [LEAD, A, RA]) {
      for (const name of GIT_BROKER_TOOL_NAMES) {
        const r = ok(leadTool(s, name, VALID[name as keyof typeof VALID], 'g', caller));
        expect(r.state).toBe(s);
        expect(r.effects).toEqual([]);
        expect(r.value).toBe('');
      }
    }
  });

  it('refuses a researcher, a final reviewer and a planner, which have no view', () => {
    const { state, id } = startWorker(runningRun());
    // A plain worker (no change yet) is allowed, and so is a tester (its own workspace).
    for (const name of GIT_BROKER_TOOL_NAMES) {
      expect(ok(leadTool(state, name, VALID[name as keyof typeof VALID], 'g', id)).value).toBe('');
    }
    for (const kind of ['tester'] as const) {
      const as = {
        ...state,
        agents: state.agents.map((a) => (a.id === id ? { ...a, kind } : a)),
      };
      for (const name of GIT_BROKER_TOOL_NAMES) {
        expect(ok(leadTool(as, name, VALID[name as keyof typeof VALID], 'g', id)).value).toBe('');
      }
    }
    for (const kind of ['researcher', 'planner'] as const) {
      const as = {
        ...state,
        agents: state.agents.map((a) => (a.id === id ? { ...a, kind } : a)),
      };
      for (const name of GIT_BROKER_TOOL_NAMES) {
        expect(refused(leadTool(as, name, VALID[name as keyof typeof VALID], 'g', id))).toBe(
          'not-lead',
        );
      }
    }
  });

  it('refuses invalid input, a view id and an unknown caller', () => {
    const s = loopRunning();
    expect(refused(leadTool(s, 'git_status', { viewId: 'ws:other' }))).toBe('invalid-input');
    expect(refused(leadTool(s, 'git_diff', { comparison: 'HEAD~1' }))).toBe('invalid-input');
    expect(refused(leadTool(s, 'git_log', { anchor: 'target', path: '../x' }))).toBe(
      'invalid-input',
    );
    expect(refused(leadTool(s, 'git_show', { commit: '--output=x' }))).toBe('invalid-input');
    expect(refused(leadTool(s, 'git_status', {}, 'g', 'nobody'))).toBe('unknown-agent');
  });
});
