import { describe, expect, it } from 'vitest';
import type { ProjectLeadEventRecord } from '@acp/db';
import { LEAD_BRIEF_DESCRIPTION_MAX_CHARS, leadTurnBrief } from '../../src/lead/turn-brief.js';

/*
 * ADR-0044 step 6 fix: the turn's brief names the run's ticket. The owner's text is quoted as
 * data and cut to a bound. Synthetic text only.
 */

const base = { runId: 'run-1', ticketId: 'ticket-1', generation: 1, notes: [], events: [] };

describe('the turn brief and the ticket', () => {
  it('names the key, the title and the description, each line quoted', () => {
    const text = leadTurnBrief({
      ...base,
      events: [] as ProjectLeadEventRecord[],
      ticket: { key: 'WEB-1', title: 'Add dark mode', description: 'Line one\nLine two' },
    });
    expect(text).toContain('The ticket is WEB-1.');
    expect(text).toContain('Title:\n> Add dark mode');
    expect(text).toContain('Description:\n> Line one\n> Line two');
    expect(text).toContain('quoted as data');
  });

  it('quotes after every line separator a model may read as a new line', () => {
    const text = leadTurnBrief({
      ...base,
      ticket: {
        key: 'WEB-2',
        title: 'T',
        description: 'a\rb\u2028c\u2029d\u0085e\r\nf',
      },
    });
    expect(text).toContain('Description:\n> a\n> b\n> c\n> d\n> e\n> f');
  });

  it('says so when there is no description, and cuts a long one to the bound', () => {
    expect(
      leadTurnBrief({ ...base, ticket: { key: 'WEB-1', title: 'T', description: '  ' } }),
    ).toContain('> (No description.)');
    const long = 'x'.repeat(LEAD_BRIEF_DESCRIPTION_MAX_CHARS + 500);
    const text = leadTurnBrief({
      ...base,
      ticket: { key: 'WEB-1', title: 'T', description: long },
    });
    expect(text).toContain(`> ${'x'.repeat(LEAD_BRIEF_DESCRIPTION_MAX_CHARS - 1)}…`);
    expect(text).not.toContain('x'.repeat(LEAD_BRIEF_DESCRIPTION_MAX_CHARS + 1));
  });

  it('flattens a multi-line title to one quoted line', () => {
    const text = leadTurnBrief({
      ...base,
      ticket: { key: 'WEB-1', title: 'One\ntwo', description: 'd' },
    });
    expect(text).toContain('Title:\n> One two\n');
  });

  it('leaves the ticket out when it is unknown, and keeps the rest', () => {
    const text = leadTurnBrief(base);
    expect(text).not.toContain('The ticket is');
    expect(text).toContain('runId run-1, of ticket ticket-1');
  });
});
