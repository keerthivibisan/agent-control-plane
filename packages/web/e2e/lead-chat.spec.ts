import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import {
  CHAT_PROJECT,
  activity,
  board,
  leadDto,
  queueDto,
  serveChat,
  session,
  startCard,
  status,
  text,
  workflowProposal,
  type ChatServerOptions,
} from './lead-chat-fixtures.js';
import { demoApi, withBoard, withFixtureProject } from './shot-fixtures.js';
import {
  WF_CSRF,
  agentFilesFixture,
  customGraph,
  graphDto,
  customGraphDto,
} from './workflow-fixtures.js';

/*
 * 0.7.0 P7 (ADR-0047): the project lead's chat in the browser, on the demo server's built UI. The
 * chat's routes and its stream are synthetic (lead-chat-fixtures.ts): the stream is a controllable
 * fake, every route is answered with page.route, and no agent runs. Pictures of every state are in
 * lead-chat-shots.spec.ts.
 */

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

async function setup(page: Page, request: APIRequestContext, options: ChatServerOptions = {}) {
  await withFixtureProject(page);
  await withBoard(page, (await demoApi(request)).id);
  return serveChat(page, options);
}

const open = async (page: Page, hash = 'board') => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`/#/p/${CHAT_PROJECT}/${hash}`);
};

const panel = (page: Page) => page.getByTestId('chat-panel');
const input = (page: Page) => page.getByRole('textbox', { name: 'Message the project lead' });

async function openPanel(page: Page) {
  await page.getByTestId('chat-button').click();
  await expect(panel(page)).toBeVisible();
  await expect(page.getByTestId('chat-empty')).toBeVisible();
}

test('talk to the lead: send, watch it work, read the reply, see what it did on the board', async ({
  page,
  request,
}) => {
  const chat = await setup(page, request, {
    lead: leadDto({ state: 'running' }),
    queue: queueDto(1, 3, 4),
  });
  await open(page);
  await openPanel(page);
  // The lead's state, its slots and its queue are in view before anything is said.
  await expect(page.getByTestId('chat-lead-state')).toHaveText('Lead working');
  await expect(page.getByTestId('chat-lead-slots')).toHaveText('3 of 4 slots');
  await expect(page.getByTestId('chat-lead-queue')).toHaveText('1 queued');

  // Enter sends; Shift+Enter makes a new line.
  await input(page).fill('Add a CSV export ticket');
  await input(page).press('Shift+Enter');
  await input(page).pressSequentially('and put it in Ready');
  await expect(input(page)).toHaveValue('Add a CSV export ticket\nand put it in Ready');
  await input(page).press('Enter');
  await expect(page.getByTestId('chat-owner')).toContainText('and put it in Ready');
  await expect.poll(() => chat.posts.map((p) => p.path)).toEqual(['session', 'messages']);
  expect(chat.posts[1]?.body).toEqual({ text: 'Add a CSV export ticket\nand put it in Ready' });

  // The lead works: a working line with the newest step, then its reply streams in.
  await chat.emit(status({ status: 'working' }));
  await chat.emit(activity('Checked the board'));
  await expect(page.getByTestId('chat-working')).toContainText('Working: Checked the board');
  await chat.emit(board('created', 'WEB-30', 'Created WEB-30: Export tickets as CSV'));
  await chat.emit(board('moved', 'WEB-30', 'Moved WEB-30 to Ready'));
  await chat.emit(text('Done. I made **WEB-30** and put it in Ready. Want me to start it?'));
  await chat.emit(status());
  await expect(page.getByTestId('chat-working')).toHaveCount(0);
  await expect(page.getByTestId('chat-lead-text')).toContainText('I made WEB-30');
  await expect(page.getByTestId('chat-lead-name')).toHaveText('Project lead');
  const lines = page.getByTestId('chat-board-line');
  await expect(lines).toHaveCount(2);
  await expect(lines.first()).toContainText('Created WEB-30');

  // A Start card: nothing starts until the owner presses Start.
  await chat.emit(startCard());
  const card = page.getByTestId('chat-start-card');
  await expect(card).toContainText('WEB-27');
  await expect(card).toContainText('Bug fix');
  await expect(card).toContainText('3 of 4 slots in use');
  expect(chat.posts.some((p) => p.path === 'card-approve')).toBe(false);
  await card.getByRole('button', { name: 'Start WEB-27', exact: true }).click();
  await expect(page.getByTestId('chat-start-state')).toHaveText('Queued for the lead');
  expect(chat.posts.at(-1)?.path).toBe('card-approve');
});

test('a proposal needs Approve; after it the Workflow page shows the change', async ({
  page,
  request,
}) => {
  const chat = await setup(page, request);
  await open(page);
  await openPanel(page);
  await input(page).fill('Make the tester required');
  await input(page).press('Enter');
  await chat.emit(status({ status: 'working' }));
  await chat.emit(workflowProposal());

  const card = page.getByTestId('chat-workflow-card');
  await expect(card).toContainText('Default');
  await expect(page.getByTestId('chat-workflow-diff')).toContainText('Security reviewer (review)');
  await expect(page.getByTestId('chat-workflow-diff')).toContainText('Review rounds');
  await expect(page.getByTestId('chat-workflow-before')).toContainText('The tester runs the tests');
  await expect(page.getByTestId('chat-workflow-after')).toContainText('security reviewer');
  await expect(page.getByTestId('chat-workflow-weakens')).toHaveCount(0);
  // Nothing is saved before Approve.
  expect(chat.posts.some((p) => p.path === 'proposal-apply')).toBe(false);

  // The workflow routes: before the change the tester is "Tester"; after Approve the page shows it.
  let approved = false;
  const base = `**/api/projects/${CHAT_PROJECT}`;
  const graph = (label: string) => {
    const g = customGraph() as { nodes: { id: string; label: string }[] };
    return {
      ...customGraphDto(),
      graph: {
        ...g,
        nodes: g.nodes.map((n) => (n.id === 'unit-tests' ? { ...n, label } : n)),
      },
    };
  };
  await page.route(`${base}/agents`, (route) => route.fulfill({ json: agentFilesFixture() }));
  await page.route(`${base}/workflow-graph`, (route) =>
    route.fulfill({
      json: graphDto({
        ...graph(approved ? 'Tester (required)' : 'Tester'),
        updatedAt: '2026-12-31T09:00:00.000Z',
      }),
    }),
  );
  await page.route('**/api/control/token', (route) => route.fulfill({ json: { token: WF_CSRF } }));

  await card.getByRole('button', { name: 'Approve the change to Default' }).click();
  await expect(page.getByTestId('chat-workflow-state')).toHaveText('Saved');
  expect(chat.posts.at(-1)).toEqual({ path: 'proposal-apply', body: {} });
  approved = true;

  await page.getByTestId('chat-workflow-applied').getByRole('link').click();
  await expect(page.getByTestId('graph-editor')).toBeVisible();
  await expect(page.getByTestId('block-unit-tests')).toContainText('Tester (required)');
});

test('a change that weakens the safety floor needs a second confirmation', async ({
  page,
  request,
}) => {
  const chat = await setup(page, request);
  await open(page);
  await openPanel(page);
  await input(page).fill('Drop the checks');
  await input(page).press('Enter');
  await chat.emit(workflowProposal({}, true));
  await expect(page.getByTestId('chat-workflow-weakens')).toContainText('Weakens the safety floor');
  await page.getByRole('button', { name: 'Approve the change to Default' }).click();
  // The first click only asks again.
  await expect(page.getByTestId('chat-workflow-confirm')).toBeVisible();
  expect(chat.posts.some((p) => p.path === 'proposal-apply')).toBe(false);
  await page.getByRole('button', { name: 'Save it anyway' }).click();
  await expect(page.getByTestId('chat-workflow-state')).toHaveText('Saved');
  expect(chat.posts.at(-1)).toEqual({ path: 'proposal-apply', body: { confirmWeakening: true } });
});

test('a reload finds the chat; a dropped stream shows a banner and a failed send is sent again', async ({
  page,
  request,
}) => {
  const chat = await setup(page, request, { existing: session() });
  await open(page);
  await page.getByTestId('chat-button').click();
  await expect(panel(page)).toBeVisible();
  // The chat that outlived the reload is found, so its composer is ready and no new session starts.
  await expect(input(page)).toBeVisible();

  await chat.drop();
  await expect(page.getByTestId('chat-offline')).toContainText('The chat lost its connection');
  await chat.up();
  await expect(page.getByTestId('chat-offline')).toHaveCount(0);

  chat.failNextMessage(409, 'assistant_ended', 'The project lead chat has ended');
  await input(page).fill('Are you there?');
  await input(page).press('Enter');
  const failed = page.getByTestId('chat-owner-failed');
  await expect(failed).toContainText('The message was not sent');
  await expect(failed).toContainText('The project lead chat has ended');
  await failed.getByRole('button', { name: 'Send again' }).click();
  await expect(page.getByTestId('chat-owner-failed')).toHaveCount(0);
  await expect(page.getByTestId('chat-owner')).toHaveCount(1);
  expect(chat.posts.filter((p) => p.path === 'messages')).toHaveLength(2);
});

test('keyboard: Escape closes the panel and gives focus back to the button', async ({
  page,
  request,
}) => {
  await setup(page, request);
  await open(page);
  await openPanel(page);
  await expect(input(page)).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(panel(page)).toHaveCount(0);
  await expect(page.getByTestId('chat-button')).toBeFocused();
  // The reply area is a live region, so a screen reader hears the lead's words arrive.
  await page.keyboard.press('Enter');
  await expect(page.getByRole('log', { name: 'Conversation' })).toHaveAttribute(
    'aria-live',
    'polite',
  );
});

test('the Lead page’s Chat tab is the same conversation, and the panel steps aside', async ({
  page,
  request,
}) => {
  const chat = await setup(page, request, { lead: leadDto(), queue: queueDto(0, 1, 4) });
  await open(page);
  await openPanel(page);
  await input(page).fill('Hello');
  await input(page).press('Enter');
  await chat.emit(text('Hello. Two tickets are in review.'));
  await page.getByTestId('chat-button').click();

  await page.goto(`/#/p/${CHAT_PROJECT}/lead`);
  await page.getByTestId('lead-tab-chat').click();
  await expect(page).toHaveURL(/lead\?tab=chat$/);
  const tab = page.getByTestId('chat-page');
  await expect(tab).toBeVisible();
  await expect(page.getByTestId('chat-button')).toHaveCount(0);
  await expect(tab.getByTestId('chat-owner')).toContainText('Hello');
  await expect(tab.getByTestId('chat-lead-text')).toContainText('Two tickets are in review');
  // One stream, shared by both surfaces.
  expect(await page.evaluate(() => window.__chat.count())).toBe(1);

  await page.getByTestId('lead-tab-overview').click();
  await expect(page.getByTestId('chat-button')).toBeVisible();
});

test('a close at phone width gives focus back to the button once it is on screen', async ({
  page,
  request,
}) => {
  await setup(page, request);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/#/p/${CHAT_PROJECT}/board`);
  await page.getByTestId('chat-button').click();
  await expect(panel(page)).toBeVisible();
  // The round button is hidden behind the sheet; the sheet's own close is the way out.
  await expect(page.getByTestId('chat-button')).toBeHidden();
  await panel(page).getByRole('button', { name: 'Close the chat' }).click();
  await expect(panel(page)).toHaveCount(0);
  await expect(page.getByTestId('chat-button')).toBeFocused();
});

test('the thread stays pinned to the end while things arrive, and the pill only shows after scrolling up', async ({
  page,
  request,
}) => {
  const chat = await setup(page, request);
  await open(page);
  await openPanel(page);
  await input(page).fill('Give me a rundown');
  await input(page).press('Enter');
  const log = page.getByTestId('chat-log');
  const atEnd = () =>
    log.evaluate((el) => Math.abs(el.scrollHeight - el.scrollTop - el.clientHeight) < 4);
  // Tall things in quick succession: a card, then an activity line, then text.
  for (let n = 1; n <= 6; n++) {
    await chat.emit(text(`Day ${n}. ${'A long sentence about the day. '.repeat(6)}`));
    await chat.emit(workflowProposal({ id: `wf-${n}` }));
    await chat.emit(activity(`Looked at day ${n}`));
  }
  await expect.poll(atEnd).toBe(true);
  await expect(page.getByTestId('chat-jump')).toHaveCount(0);
  // Scrolled up: a new line brings the pill, not a jump.
  await log.evaluate((el) => {
    el.scrollTop = 0;
  });
  // The scroll event reaches the thread on the next frame.
  await page.evaluate(
    () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
  );
  await chat.emit(text('One more thing.'));
  await expect(page.getByTestId('chat-jump')).toBeVisible();
  expect(await atEnd()).toBe(false);
  await page.getByTestId('chat-jump').click();
  await expect.poll(atEnd).toBe(true);
  await expect(page.getByTestId('chat-jump')).toHaveCount(0);
});

test('after Start the card keeps the keyboard, and the second confirmation takes focus', async ({
  page,
  request,
}) => {
  const chat = await setup(page, request);
  await open(page);
  await openPanel(page);
  await input(page).fill('Start the next ticket');
  await input(page).press('Enter');
  await chat.emit(startCard());
  const start = page.getByRole('button', { name: 'Start WEB-27', exact: true });
  await start.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('chat-start-state')).toHaveText('Queued for the lead');
  await expect(page.getByTestId('chat-start-card')).toBeFocused();

  await chat.emit(workflowProposal({}, true));
  await page.getByRole('button', { name: 'Approve the change to Default' }).click();
  await expect(page.getByTestId('chat-workflow-confirm')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('chat-workflow-confirm')).toHaveCount(0);
  // Esc stopped at the confirmation: the panel is still open, and Approve has focus again.
  await expect(panel(page)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Approve the change to Default' })).toBeFocused();
});

test('attach a file: it goes to the chat, then goes with the message', async ({
  page,
  request,
}) => {
  const chat = await setup(page, request);
  await open(page);
  await openPanel(page);
  await page.getByTestId('attachment-input').setInputFiles({
    name: 'notes.md',
    mimeType: 'text/markdown',
    buffer: Buffer.from('# Notes\nFix the retry.\n'),
  });
  await expect(page.getByTestId('upload')).toHaveAttribute('data-status', 'done');
  expect(chat.posts.map((p) => p.path)).toEqual(['session', 'attachment']);
  await input(page).fill('Please read these');
  await input(page).press('Enter');
  await expect(page.getByTestId('chat-owner-files')).toContainText('notes.md');
  await expect
    .poll(() => chat.posts.map((p) => p.path))
    .toEqual(['session', 'attachment', 'messages']);
  expect(chat.posts.at(-1)?.body).toEqual({ text: 'Please read these', attachmentIds: ['file-1'] });
  await expect(page.getByTestId('upload')).toHaveCount(0);
});

test('a chat that cannot be looked up says so, and Try again finds it', async ({
  page,
  request,
}) => {
  const chat = await setup(page, request, { lookupFails: true });
  await open(page);
  await page.getByTestId('chat-button').click();
  const banner = page.getByTestId('chat-lookup-failed');
  await expect(banner).toBeVisible();
  chat.heal();
  await banner.getByRole('button', { name: 'Try again' }).click();
  await expect(banner).toHaveCount(0);
  await expect(page.getByTestId('chat-empty')).toBeVisible();
});

test('the draft survives closing the panel with Esc', async ({ page, request }) => {
  await setup(page, request);
  await open(page);
  await openPanel(page);
  await input(page).fill('half written');
  await page.keyboard.press('Escape');
  await expect(panel(page)).toHaveCount(0);
  await page.getByTestId('chat-button').click();
  await expect(input(page)).toHaveValue('half written');
});
