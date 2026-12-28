import type { ProjectLeadDto } from '@acp/core/api';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { useLeadActions } from '../../src/features/lead/lead-actions';
import { LeadPage } from '../../src/features/lead/LeadPage';
import { answerProjectLeadQuestion, type ApiClient, type FetchLike } from '../../src/lib/api';
import { CSRF } from '../fixtures/control';
import { PROJECT_ID } from '../fixtures/project-setup';
import { lead, leadOn, note, question, turn, usage } from '../fixtures/project-lead';
import { fakeServer, jsonResponse, renderWithApi, type RouteTable } from '../helpers';

/*
 * ADR-0044 (proposed), step 6: the project's Lead page. The owner's opt-in (VM projects only), the
 * questions with an answer box, what the lead remembers, its turns with usage, and Continue.
 * A fake server over the real query store: no timers beyond the page's own poll.
 */

const P = `/api/projects/${PROJECT_ID}`;
const LEAD = `${P}/lead`;
const POLL_MS = 15;

interface World {
  lead: ProjectLeadDto;
}

/** A fake server whose lead the test changes; mutations record their CSRF header. */
function server(world: World, routes: RouteTable = {}) {
  const csrf: (string | null)[] = [];
  const base = fakeServer({
    '/api/control/token': { token: CSRF },
    [LEAD]: () => jsonResponse(200, world.lead),
    ...routes,
  });
  const fetch: FetchLike = (input, init) => {
    if (init?.method !== undefined && init.method !== 'GET') {
      csrf.push(((init.headers ?? {}) as Record<string, string>)['X-ACP-CSRF'] ?? null);
    }
    return base.fetch(input, init);
  };
  return { fetch, calls: base.calls, csrf };
}

const mutations = (s: ReturnType<typeof server>) => s.calls.filter((c) => c.method !== 'GET');

function renderPage(s: ReturnType<typeof server>, pollMs = 60_000) {
  return renderWithApi(<LeadPage projectId={PROJECT_ID} pollMs={pollMs} />, s);
}

const refusal = (status: number, code: string, message: string) =>
  jsonResponse(status, { error: { code, message, requestId: 'req-t' } });

describe('the opt-in', () => {
  it('shows an off lead for a VM project and switches it on with the owner token', async () => {
    const world: World = { lead: lead() };
    const s = server(world, {
      [`PUT ${LEAD}/settings`]: (body: unknown) => {
        world.lead = leadOn();
        return jsonResponse(200, { echo: body, ...world.lead });
      },
    });
    renderPage(s);
    const card = await screen.findByTestId('lead-opt-in');
    expect(within(card).getByTestId('lead-enabled').textContent).toBe('Off');
    // Off and with no history: nothing else to show yet.
    expect(screen.queryByTestId('lead-questions')).toBeNull();
    fireEvent.click(within(card).getByRole('button', { name: 'Switch on' }));
    await waitFor(() =>
      expect(
        within(screen.getByTestId('lead-opt-in')).getByTestId('lead-enabled').textContent,
      ).toBe('On'),
    );
    expect(mutations(s)).toEqual([
      { method: 'PUT', path: `${LEAD}/settings`, body: { enabled: true } },
    ]);
    expect(s.csrf).toEqual([CSRF]);
    expect(screen.getByRole('button', { name: 'Switch off' })).toBeTruthy();
    expect(screen.getByTestId('lead-questions')).toBeTruthy();
  });

  it('switches an on lead off', async () => {
    const world: World = { lead: leadOn() };
    const s = server(world, {
      [`PUT ${LEAD}/settings`]: () => {
        world.lead = lead();
        return jsonResponse(200, world.lead);
      },
    });
    renderPage(s);
    fireEvent.click(await screen.findByRole('button', { name: 'Switch off' }));
    await waitFor(() => expect(screen.getByTestId('lead-enabled').textContent).toBe('Off'));
    expect(mutations(s)[0]?.body).toEqual({ enabled: false });
  });

  it('refuses a project without a VM in the page itself, and sends nothing', async () => {
    const s = server({ lead: lead({ hasVm: false }) });
    renderPage(s);
    const blocked = await screen.findByTestId('lead-blocked');
    expect(blocked.textContent).toContain(
      'The project lead works inside the project’s VM. Create the VM first, in the project’s Settings.',
    );
    expect(within(blocked).getByRole('link').getAttribute('href')).toBe(
      `#/p/${PROJECT_ID}/settings`,
    );
    const button = screen.getByRole<HTMLButtonElement>('button', { name: 'Switch on' });
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    expect(mutations(s)).toEqual([]);
  });

  it('lists why the workflow is not supported and does not offer the switch', async () => {
    const s = server({
      lead: lead({
        flowIssues: ['The workflow has two planners.', 'A reviewer block is missing.'],
      }),
    });
    renderPage(s);
    const blocked = await screen.findByTestId('lead-blocked');
    expect(blocked.textContent).toContain('The lead cannot serve this project’s workflow:');
    expect(
      within(blocked)
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual(['The workflow has two planners.', 'A reviewer block is missing.']);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Switch on' }).disabled).toBe(
      true,
    );
  });

  describe('the lead-ready template', () => {
    const issue = 'The workflow has no lead block; the standing lead needs one.';

    it('asks first, says it replaces the workflow, then applies it with the owner token', async () => {
      const world: World = { lead: lead({ flowIssues: [issue] }) };
      const s = server(world, {
        [`POST ${LEAD}/template`]: () => {
          world.lead = lead();
          return jsonResponse(200, world.lead);
        },
      });
      renderPage(s);
      fireEvent.click(await screen.findByRole('button', { name: 'Use a lead-ready template' }));
      // Nothing is sent before the owner confirms.
      expect(mutations(s)).toEqual([]);
      expect(screen.getByText(/replaces the project’s whole workflow/)).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Replace the workflow' }));
      await waitFor(() => expect(screen.queryByTestId('lead-blocked')).toBeNull());
      expect(mutations(s)).toEqual([{ method: 'POST', path: `${LEAD}/template`, body: {} }]);
      expect(s.csrf).toEqual([CSRF]);
    });

    it('sends nothing when the owner keeps the workflow', async () => {
      const s = server({ lead: lead({ flowIssues: [issue] }) });
      renderPage(s);
      fireEvent.click(await screen.findByRole('button', { name: 'Use a lead-ready template' }));
      fireEvent.click(screen.getByRole('button', { name: 'Keep my workflow' }));
      expect(mutations(s)).toEqual([]);
      expect(screen.getByRole('button', { name: 'Use a lead-ready template' })).toBeTruthy();
    });

    it('says in plain words that a run is still open when the server refuses', async () => {
      const s = server(
        { lead: lead({ flowIssues: [issue] }) },
        { [`POST ${LEAD}/template`]: refusal(409, 'project_busy', 'Server words, not shown.') },
      );
      renderPage(s);
      fireEvent.click(await screen.findByRole('button', { name: 'Use a lead-ready template' }));
      fireEvent.click(screen.getByRole('button', { name: 'Replace the workflow' }));
      const alert = within(await screen.findByTestId('lead-error')).getAllByRole('alert')[0];
      if (alert === undefined) throw new Error('no alert');
      expect(alert.textContent).toContain('run that has not ended');
      expect(alert.textContent).not.toContain('Server words');
    });

    it('is not offered when the workflow has no issue', async () => {
      renderPage(server({ lead: lead() }));
      await screen.findByRole('button', { name: 'Switch on' });
      expect(screen.queryByRole('button', { name: 'Use a lead-ready template' })).toBeNull();
    });
  });

  it('says a lead that is on but lost its VM is not working, and still lets the owner switch it off', async () => {
    const s = server({ lead: leadOn({ hasVm: false }) });
    renderPage(s);
    const button = await screen.findByRole<HTMLButtonElement>('button', { name: 'Switch off' });
    expect(button.disabled).toBe(false);
    const note = screen.getByTestId('lead-not-working');
    expect(note.textContent).toContain(
      'The lead is on but not working right now. Tickets you start get a lead of their own until this is fixed.',
    );
    expect(note.textContent).toContain('Create the VM first, in the project’s Settings.');
    expect(within(note).getByRole('link').getAttribute('href')).toBe(`#/p/${PROJECT_ID}/settings`);
    // Not the "cannot switch on" block: the lead is on.
    expect(screen.queryByTestId('lead-blocked')).toBeNull();
  });

  it('lists why a lead that is on cannot work with the workflow as it is now', async () => {
    const s = server({
      lead: leadOn({ flowIssues: ['The workflow has no planner; the standing lead needs one.'] }),
    });
    renderPage(s);
    const note = await screen.findByTestId('lead-not-working');
    expect(
      within(note)
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual(['The workflow has no planner; the standing lead needs one.']);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Switch off' }).disabled).toBe(
      false,
    );
  });

  it('shows no "not working" note for a lead that is on and able to work', async () => {
    const s = server({ lead: leadOn() });
    renderPage(s);
    await screen.findByRole('button', { name: 'Switch off' });
    expect(screen.queryByTestId('lead-not-working')).toBeNull();
    expect(screen.queryByTestId('lead-blocked')).toBeNull();
  });

  it('says in plain words what the server refused when it refuses anyway', async () => {
    const s = server(
      { lead: lead() },
      {
        [`PUT ${LEAD}/settings`]: refusal(409, 'lead_needs_vm', 'Server words that are not shown.'),
      },
    );
    renderPage(s);
    fireEvent.click(await screen.findByRole('button', { name: 'Switch on' }));
    const error = await screen.findByTestId('lead-error');
    expect(error.textContent).toContain(
      'The project lead works inside the project’s VM. Create the VM first, in Settings.',
    );
    // The raw error stays under Technical details; the sentence above it is ours.
    expect(within(error).getAllByRole('alert')[0]?.textContent).not.toContain('Server words');
    expect(screen.getByTestId('lead-enabled').textContent).toBe('Off');
  });

  it('says so when this server does not start leads', async () => {
    const s = server({ lead: lead({ dispatch: 'disabled' }) });
    renderPage(s);
    expect((await screen.findByTestId('lead-dispatch-off')).textContent).toContain(
      'only stores the setting. Nothing runs.',
    );
  });

  it('does not say so when this server starts leads', async () => {
    renderPage(server({ lead: lead() }));
    await screen.findByTestId('lead-opt-in');
    expect(screen.queryByTestId('lead-dispatch-off')).toBeNull();
  });

  it('says there is no lead on a server without the routes', async () => {
    renderPage(server({ lead: lead() }, { [LEAD]: refusal(404, 'not_found', 'no route') }));
    expect((await screen.findByTestId('lead-unavailable')).textContent).toContain(
      'no project lead',
    );
    expect(screen.queryByTestId('lead-opt-in')).toBeNull();
  });
});

describe('questions for the owner', () => {
  it('lists open questions with the ticket link and sends the answer', async () => {
    const world: World = { lead: leadOn({ openQuestions: [question()] }) };
    const s = server(world, {
      [`POST ${LEAD}/questions/q-1/answer`]: () => {
        world.lead = leadOn();
        return jsonResponse(200, world.lead);
      },
    });
    renderPage(s);
    const item = await screen.findByTestId('lead-question');
    expect(item.textContent).toContain('Should dark mode follow the system setting?');
    expect(within(item).getByRole('link', { name: 'Open the ticket' }).getAttribute('href')).toBe(
      `#/p/${PROJECT_ID}/tickets/ticket-1`,
    );
    fireEvent.change(within(item).getByLabelText('Your answer'), {
      target: { value: 'Yes, follow it.' },
    });
    fireEvent.click(within(item).getByRole('button', { name: 'Send answer' }));
    await waitFor(() => expect(screen.queryByTestId('lead-question')).toBeNull());
    expect(screen.getByText('No open questions.')).toBeTruthy();
    expect(mutations(s)).toEqual([
      { method: 'POST', path: `${LEAD}/questions/q-1/answer`, body: { answer: 'Yes, follow it.' } },
    ]);
    expect(s.csrf).toEqual([CSRF]);
  });

  it.each([
    ['', 'Write an answer first.'],
    ['   ', 'Write an answer first.'],
    ['x'.repeat(2001), 'Keep the answer under 2000 characters.'],
  ])('refuses the answer %#, says why and sends nothing', async (text, sentence) => {
    const s = server({ lead: leadOn({ openQuestions: [question()] }) });
    renderPage(s);
    const item = await screen.findByTestId('lead-question');
    const field = within(item).getByLabelText('Your answer');
    fireEvent.change(field, { target: { value: text } });
    fireEvent.click(within(item).getByRole('button', { name: 'Send answer' }));
    expect((await within(item).findByRole('alert')).textContent).toBe(sentence);
    expect(field.getAttribute('aria-invalid')).toBe('true');
    expect(mutations(s)).toEqual([]);
  });

  it('keeps what the owner wrote and says a closed question is closed', async () => {
    const s = server(
      { lead: leadOn({ openQuestions: [question()] }) },
      { [`POST ${LEAD}/questions/q-1/answer`]: refusal(409, 'question_closed', 'Closed.') },
    );
    renderPage(s);
    const item = await screen.findByTestId('lead-question');
    const field = within(item).getByLabelText<HTMLTextAreaElement>('Your answer');
    fireEvent.change(field, { target: { value: 'Yes.' } });
    fireEvent.click(within(item).getByRole('button', { name: 'Send answer' }));
    expect((await within(item).findByTestId('lead-error')).textContent).toContain(
      'This question was already answered or dismissed.',
    );
    expect(field.value).toBe('Yes.');
  });

  it('dismisses a question only after the owner confirms', async () => {
    const world: World = { lead: leadOn({ openQuestions: [question()] }) };
    const s = server(world, {
      [`DELETE ${LEAD}/questions/q-1`]: () => {
        world.lead = leadOn();
        return jsonResponse(200, world.lead);
      },
    });
    renderPage(s);
    const item = await screen.findByTestId('lead-question');
    fireEvent.click(within(item).getByRole('button', { name: 'Dismiss' }));
    expect(mutations(s)).toEqual([]);
    fireEvent.click(
      within(await screen.findByTestId('confirm')).getByRole('button', { name: 'Dismiss' }),
    );
    await waitFor(() => expect(screen.queryByTestId('lead-question')).toBeNull());
    expect(mutations(s)).toEqual([
      { method: 'DELETE', path: `${LEAD}/questions/q-1`, body: undefined },
    ]);
  });
});

describe('what the lead remembers', () => {
  it('shows each note with who wrote it and the bytes used, and says when there are none', async () => {
    const s = server({
      lead: leadOn({
        notes: [note(), note({ id: 'n-2', text: 'Tests run with pnpm test.', author: 'owner' })],
        notesBytes: 80,
      }),
    });
    renderPage(s);
    const notes = await screen.findAllByTestId('lead-note');
    expect(notes.map((n) => n.textContent)).toEqual([
      expect.stringContaining('The app keeps its colors in one theme file.'),
      expect.stringContaining('Tests run with pnpm test.'),
    ]);
    expect(notes[0]?.textContent).toContain('Written by the lead');
    expect(notes[1]?.textContent).toContain('Edited by you');
    expect(screen.getByTestId('lead-notes-bytes').textContent).toBe('80 of 8,192 bytes used');
  });

  it('says the lead has no notes yet', async () => {
    renderPage(server({ lead: leadOn() }));
    expect(await screen.findByText('The lead has no notes yet.')).toBeTruthy();
  });

  it('edits a note and sends the new text', async () => {
    const world: World = { lead: leadOn({ notes: [note()] }) };
    const s = server(world, {
      [`PUT ${LEAD}/notes/n-1`]: (body: unknown) => {
        world.lead = leadOn({
          notes: [note({ text: (body as { text: string }).text, author: 'owner' })],
        });
        return jsonResponse(200, world.lead);
      },
    });
    renderPage(s);
    const item = await screen.findByTestId('lead-note');
    fireEvent.click(within(item).getByRole('button', { name: 'Edit' }));
    fireEvent.change(within(item).getByLabelText('Note text'), {
      target: { value: 'Colors live in theme.ts.' },
    });
    fireEvent.click(within(item).getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(screen.getByTestId('lead-note').textContent).toContain('Colors live in theme.ts.'),
    );
    expect(screen.getByTestId('lead-note').textContent).toContain('Edited by you');
    expect(mutations(s)).toEqual([
      { method: 'PUT', path: `${LEAD}/notes/n-1`, body: { text: 'Colors live in theme.ts.' } },
    ]);
  });

  it.each([
    ['', 'A note cannot be empty.'],
    ['y'.repeat(1001), 'Keep a note under 1000 characters.'],
  ])('refuses the note text %#', async (text, sentence) => {
    const s = server({ lead: leadOn({ notes: [note()] }) });
    renderPage(s);
    const item = await screen.findByTestId('lead-note');
    fireEvent.click(within(item).getByRole('button', { name: 'Edit' }));
    fireEvent.change(within(item).getByLabelText('Note text'), { target: { value: text } });
    fireEvent.click(within(item).getByRole('button', { name: 'Save' }));
    expect((await within(item).findByRole('alert')).textContent).toBe(sentence);
    expect(mutations(s)).toEqual([]);
  });

  it('says the notes are over their limit when the server says so, and stays in the editor', async () => {
    const s = server(
      { lead: leadOn({ notes: [note()] }) },
      { [`PUT ${LEAD}/notes/n-1`]: refusal(409, 'lead_notes_full', 'full') },
    );
    renderPage(s);
    const item = await screen.findByTestId('lead-note');
    fireEvent.click(within(item).getByRole('button', { name: 'Edit' }));
    fireEvent.change(within(item).getByLabelText('Note text'), { target: { value: 'Longer.' } });
    fireEvent.click(within(item).getByRole('button', { name: 'Save' }));
    expect((await within(item).findByTestId('lead-error')).textContent).toContain(
      'The notes would be over their size limit. Shorten them first.',
    );
    expect(within(item).getByLabelText('Note text')).toBeTruthy();
  });

  it('deletes a note only after the owner confirms', async () => {
    const world: World = { lead: leadOn({ notes: [note()] }) };
    const s = server(world, {
      [`DELETE ${LEAD}/notes/n-1`]: () => {
        world.lead = leadOn();
        return jsonResponse(200, world.lead);
      },
    });
    renderPage(s);
    const item = await screen.findByTestId('lead-note');
    fireEvent.click(within(item).getByRole('button', { name: 'Delete' }));
    expect(mutations(s)).toEqual([]);
    fireEvent.click(
      within(await screen.findByTestId('confirm')).getByRole('button', { name: 'Delete note' }),
    );
    await waitFor(() => expect(screen.queryByTestId('lead-note')).toBeNull());
    expect(mutations(s)).toEqual([
      { method: 'DELETE', path: `${LEAD}/notes/n-1`, body: undefined },
    ]);
  });
});

describe('the lead’s turns', () => {
  it('lists the newest first with state, reason and the tokens of each turn’s session', async () => {
    const s = server({
      lead: leadOn({
        turns: [
          turn({
            id: 't-3',
            generation: 3,
            state: 'interrupted',
            interruptReason: 'restart',
            usage: null,
          }),
          turn({
            id: 't-2',
            generation: 2,
            usage: usage({ input: 1200, output: 340, cacheCreation: null, cacheRead: 56_000 }),
          }),
          turn({ id: 't-1', generation: 1, state: 'yielded' }),
        ],
      }),
    });
    renderPage(s);
    const table = await screen.findByRole('table', { name: 'The lead’s turns' });
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows.map((r) => r.getAttribute('data-turn-id'))).toEqual(['t-3', 't-2', 't-1']);
    expect(rows[0]?.textContent).toContain('Stopped');
    expect(rows[0]?.textContent).toContain('The app restarted');
    expect(rows[0]?.textContent).toContain('Not available');
    expect(rows[1]?.textContent).toContain('Done');
    expect(rows[1]?.textContent).toContain(
      'In 1,200 · Out 340 · Cache write n/a · Cache read 56,000',
    );
  });

  it('never shows an unknown usage as zero', async () => {
    const s = server({
      lead: leadOn({ turns: [turn({ id: 't-1', usage: null })] }),
    });
    renderPage(s);
    const table = await screen.findByRole('table', { name: 'The lead’s turns' });
    expect(within(table).queryByTestId('lead-turn-tokens')).toBeNull();
    expect(table.textContent).toContain('Not available');
    expect(table.textContent).not.toMatch(/\b0\b/);
    expect(screen.getByText(/does not mean zero/)).toBeTruthy();
  });

  it('says the lead has not had a turn yet', async () => {
    renderPage(server({ lead: leadOn() }));
    expect(await screen.findByText('The lead has not had a turn yet.')).toBeTruthy();
  });
});

describe('status and Continue', () => {
  it('shows the state and links the ticket the lead works', async () => {
    const s = server({
      lead: leadOn({
        state: 'running',
        queue: {
          queuedEvents: 2,
          claimedEvents: 1,
          blockedEvents: 0,
          queuedTickets: 0,
          admittedTicketId: 'ticket-9',
        },
      }),
    });
    renderPage(s);
    expect((await screen.findByTestId('lead-state')).textContent).toBe('Working');
    expect(
      within(screen.getByTestId('lead-working-ticket')).getByRole('link').getAttribute('href'),
    ).toBe(`#/p/${PROJECT_ID}/tickets/ticket-9`);
    expect(screen.getByTestId('lead-status').textContent).toContain('2 updates wait for the lead');
    expect(screen.queryByTestId('lead-continue')).toBeNull();
  });

  it('says no ticket yet when the lead works none', async () => {
    renderPage(server({ lead: leadOn() }));
    expect((await screen.findByTestId('lead-working-ticket')).textContent).toBe('No ticket yet');
  });

  it('after a restart waits for Continue and sends it with the owner token', async () => {
    const world: World = { lead: leadOn({ needsContinue: true, state: 'interrupted' }) };
    const s = server(world, {
      [`POST ${LEAD}/continue`]: () => {
        world.lead = leadOn();
        return jsonResponse(200, world.lead);
      },
    });
    renderPage(s);
    const box = await screen.findByTestId('lead-continue');
    expect(box.textContent).toContain('The app restarted while the lead was working');
    fireEvent.click(within(box).getByRole('button', { name: 'Continue' }));
    await waitFor(() => expect(screen.queryByTestId('lead-continue')).toBeNull());
    expect(mutations(s)).toEqual([{ method: 'POST', path: `${LEAD}/continue`, body: {} }]);
    expect(s.csrf).toEqual([CSRF]);
  });

  it('offers Try again for updates that failed three times', async () => {
    const s = server({
      lead: leadOn({
        queue: {
          queuedEvents: 0,
          claimedEvents: 0,
          blockedEvents: 2,
          queuedTickets: 0,
          admittedTicketId: null,
        },
      }),
    });
    renderPage(s);
    const box = await screen.findByTestId('lead-continue');
    expect(box.textContent).toContain('2 updates failed three times and wait for you.');
    expect(within(box).getByRole('button', { name: 'Try again' })).toBeTruthy();
  });

  it('does not offer Continue while the lead is off', async () => {
    const s = server({ lead: lead({ needsContinue: true, notes: [note()] }) });
    renderPage(s);
    const box = await screen.findByTestId('lead-continue');
    expect(within(box).getByRole<HTMLButtonElement>('button', { name: 'Continue' }).disabled).toBe(
      true,
    );
    expect(box.textContent).toContain('The lead is off. Switch it on first.');
  });

  it('says why a refused Continue was refused', async () => {
    const s = server(
      { lead: leadOn({ needsContinue: true }) },
      { [`POST ${LEAD}/continue`]: refusal(409, 'lead_off', 'off') },
    );
    renderPage(s);
    fireEvent.click(await screen.findByRole('button', { name: 'Continue' }));
    expect((await screen.findByTestId('lead-error')).textContent).toContain(
      'The lead is off. Switch it on first.',
    );
  });
});

describe('keeping up with the lead', () => {
  it('reads the lead again while it is on, so a new question appears without a click', async () => {
    const world: World = { lead: leadOn() };
    const s = server(world);
    renderPage(s, POLL_MS);
    await screen.findByText('No open questions.');
    world.lead = leadOn({ openQuestions: [question()] });
    expect(await screen.findByTestId('lead-question')).toBeTruthy();
  });

  it('does not poll a lead that is off', async () => {
    const s = server({ lead: lead() });
    renderPage(s, POLL_MS);
    await screen.findByTestId('lead-opt-in');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, POLL_MS * 6));
    });
    expect(s.calls.filter((c) => c.path === LEAD && c.method === 'GET')).toHaveLength(1);
  });
});

describe('one change at a time', () => {
  it('sends one request when the same change is asked for twice before the page redraws', async () => {
    const world: World = { lead: leadOn({ openQuestions: [question()] }) };
    const answered = gate();
    const s = server(world, {
      [`POST ${LEAD}/questions/q-1/answer`]: async () => {
        await answered.open;
        world.lead = leadOn();
        return jsonResponse(200, world.lead);
      },
    });
    function Probe() {
      const actions = useLeadActions(PROJECT_ID);
      return (
        <button
          onClick={() => {
            const send = (client: ApiClient) =>
              answerProjectLeadQuestion(client, PROJECT_ID, 'q-1', 'Yes.');
            void actions.run('answer:q-1', send);
            void actions.run('answer:q-1', send);
          }}
        >
          twice
        </button>
      );
    }
    renderWithApi(<Probe />, s);
    fireEvent.click(screen.getByRole('button', { name: 'twice' }));
    answered.release();
    await waitFor(() => expect(mutations(s)).toHaveLength(1));
    // Settled: a later change is accepted again.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    fireEvent.click(screen.getByRole('button', { name: 'twice' }));
    await waitFor(() => expect(mutations(s)).toHaveLength(2));
  });
});

/** A request that waits for `release`, like a slow server. */
function gate() {
  let release: () => void = () => {};
  const open = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { open, release: () => release() };
}
