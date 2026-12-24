import { describe, expect, it } from 'vitest';
import { FULL_AUTO_FAILURE_ACTIVITY, fullAutoFailureNote } from '../src/commands.js';

/** ADR-0043: an agent whose project VM could not be prepared is reported as that, not as Full auto. */
describe('vm-unavailable failure text', () => {
  it('the activity line names the project VM and Docker Sandboxes', () => {
    expect(FULL_AUTO_FAILURE_ACTIVITY['vm-unavailable']).toContain('virtual machine');
    expect(FULL_AUTO_FAILURE_ACTIVITY['vm-unavailable']).toContain('Docker Sandboxes');
  });

  it('the lead note names the VM, says nothing ran, and stops more helpers', () => {
    const note = fullAutoFailureNote('Builder', 'a1', 'vm-unavailable');
    expect(note).toContain('virtual machine');
    expect(note).toContain('did no work');
    expect(note).toContain('do not start more of them');
    expect(note).not.toContain('could not start in Full auto');
  });
});
