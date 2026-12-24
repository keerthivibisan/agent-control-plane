import { describe, expect, it } from 'vitest';
import {
  VM_AGENT_NOTHING_ALIVE,
  VM_AGENT_READY_MARKER,
  VM_AGENT_START_SCRIPT,
  VM_AGENT_STOP_SCRIPT,
} from '../src/index.js';

/*
 * ADR-0043: the fixed scripts that start and stop an agent inside the VM, as pure strings. They
 * are run for real under bash in the server's `tests/vm/agent-scripts.test.ts`.
 */

/** The script without its double-quoted parts: a positional argument must never be outside them. */
const outsideQuotes = (script: string): string => script.replace(/"[^"]*"/g, '""');

describe('VM_AGENT_START_SCRIPT', () => {
  it('records the group, then (with cgroup v2 and sudo) joins an own cgroup, then runs the command', () => {
    const s = VM_AGENT_START_SCRIPT;
    expect(s.indexOf('/tmp/acp/$1.pgid')).toBeGreaterThan(-1);
    // Only when the VM has cgroup v2, and never a failure of the setup stops the agent starting.
    expect(s).toContain('[ -f /sys/fs/cgroup/cgroup.controllers ]');
    expect(s).toContain('sudo -n mkdir -p "/sys/fs/cgroup/acp/$1"');
    expect(s).toContain('sudo -n tee "/sys/fs/cgroup/acp/$1/cgroup.procs"');
    expect(s.indexOf('/tmp/acp/$1.pgid')).toBeLessThan(s.indexOf('cgroup.procs'));
    // ADR-0043 §6: the line the exec gateway waits for, on stderr, last before the CLI.
    expect(s).toMatch(/; true; \} && echo acp-agent-started >&2 && shift && exec "\$@"$/);
    expect(s).toContain(VM_AGENT_READY_MARKER);
    // Every use of the id is quoted, and nothing else is spliced in.
    expect(outsideQuotes(s)).not.toMatch(/\$[0-9@*]/);
  });
});

describe('VM_AGENT_STOP_SCRIPT', () => {
  it('is one line with the id and the signal only as quoted positional arguments', () => {
    const s = VM_AGENT_STOP_SCRIPT;
    expect(s).not.toContain('\n');
    expect(s).toContain(`exit ${String(VM_AGENT_NOTHING_ALIVE)}`);
    // Group first, then the cgroup; TERM before KILL; the kill-switch of the cgroup on KILL.
    expect(s).toContain('k -0 -- "-$g"');
    expect(s).toContain('k -s TERM -- "-$g"');
    expect(s).toContain('k -s KILL -- "-$g"');
    expect(s).toContain('"$d/cgroup.kill"');
    expect(s).toContain('"$d/cgroup.procs"');
    // A group id from the agent's file is only used when it is a number above 1.
    expect(s).toContain('case "$g" in ""|*[!0-9]*|0|1) g="";; esac');
    expect(outsideQuotes(s)).not.toMatch(/\$[0-9@*]/);
  });
});
