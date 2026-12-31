import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import {
  CHAT_PROJECT,
  activity,
  board,
  leadDto,
  leadQuestion,
  queueDto,
  serveChat,
  session,
  skillProposal,
  startCard,
  status,
  text,
  workflowProposal,
  ev,
  type ChatServer,
  type ChatServerOptions,
} from './lead-chat-fixtures.js';
import { demoApi, withBoard, withFixtureProject } from './shot-fixtures.js';

/*
 * 0.7.0 P7: pictures of the project lead's chat in every state (empty, loading, streaming, board
 * lines, Start card, workflow proposal, a question for the owner, offline, error, a long thread,
 * the Lead page's Chat tab), in light and dark at desktop and at 390px phone width, for the
 * owner's review. Runs only with ACP_CHAT_SHOTS set to the output folder and its own config;
 * otherwise it skips. Synthetic data only: every route and the stream are fixtures.
 */

const DIR = process.env.ACP_CHAT_SHOTS;
const SIZES = [
  { name: 'desktop', width: 1280, height: 900 },
  { name: 'phone', width: 390, height: 844 },
] as const;
const SCHEMES = ['light', 'dark'] as const;

test.skip(DIR === undefined, 'chat pictures: set ACP_CHAT_SHOTS to an output folder');
test.setTimeout(120_000);

test.beforeAll(() => {
  if (DIR !== undefined) mkdirSync(resolve(DIR), { recursive: true });
});

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

const LEAD = leadDto({ state: 'running' });
const QUEUE = queueDto(2, 3, 4);

async function prepare(page: Page, request: APIRequestContext, options: ChatServerOptions = {}) {
  await withFixtureProject(page);
  await withBoard(page, (await demoApi(request)).id);
  const chat = await serveChat(page, { lead: LEAD, queue: QUEUE, ...options });
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`/#/p/${CHAT_PROJECT}/board`);
  return chat;
}

const panel = (page: Page) => page.getByTestId('chat-panel');
const input = (page: Page) => page.getByRole('textbox', { name: 'Message the project lead' });

async function openPanel(page: Page) {
  await page.getByTestId('chat-button').click();
  await expect(panel(page)).toBeVisible();
}

/** The owner's message starts the chat; the lead then answers through the stream. */
async function say(page: Page, chat: ChatServer, message: string) {
  const before = chat.posts.length;
  await input(page).fill(message);
  await input(page).press('Enter');
  await expect.poll(() => chat.posts.length).toBeGreaterThan(before);
}

async function shoot(page: Page, name: string, before?: () => Promise<void>): Promise<void> {
  for (const size of SIZES) {
    for (const scheme of SCHEMES) {
      await page.setViewportSize({ width: size.width, height: size.height });
      await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
      await page.waitForTimeout(350);
      await before?.();
      await page.screenshot({
        path: resolve(DIR ?? '.', `chat-${name}-${size.name}-${scheme}.png`),
      });
    }
  }
}

/** Scrolls the thread so that `testId`'s first match is at the top of the log. */
const reveal = (page: Page, testId: string) => async () => {
  await page.evaluate((id) => {
    const el = document.querySelector(`[data-testid="${id}"]`);
    const log = document.querySelector('[data-testid="chat-log"]');
    if (el && log) {
      const top = (el as HTMLElement).getBoundingClientRect().top - log.getBoundingClientRect().top;
      log.scrollTop += top - 12;
    }
  }, testId);
};

const bottom = (page: Page) => async () => {
  await page.evaluate(() => {
    const log = document.querySelector('[data-testid="chat-log"]');
    if (log) log.scrollTop = log.scrollHeight;
  });
};

test('empty', async ({ page, request }) => {
  await prepare(page, request);
  await openPanel(page);
  await expect(page.getByTestId('chat-empty')).toBeVisible();
  await shoot(page, 'empty');
});

test('loading', async ({ page, request }) => {
  const chat = await prepare(page, request, { hangLookup: true });
  await openPanel(page);
  await expect(page.getByTestId('chat-loading')).toBeVisible();
  await shoot(page, 'loading');
  chat.release();
});

test('settings', async ({ page, request }) => {
  await prepare(page, request);
  await openPanel(page);
  await page.getByTestId('chat-options-toggle').click();
  await expect(page.getByTestId('chat-settings')).toBeVisible();
  await shoot(page, 'settings');
});

test('streaming', async ({ page, request }) => {
  const chat = await prepare(page, request);
  await openPanel(page);
  await say(page, chat, 'Where are we on the search work?');
  await chat.emit(status({ status: 'working' }));
  await chat.emit(activity('Checked the board'));
  await chat.emit(activity('Read src/search/index.ts'));
  await chat.emit(
    text(
      'Saved searches (WEB-21) is in progress: the helper has the API done and is on the UI. Rate limiting (WEB-24) is waiting on your plan approval.',
    ),
  );
  await chat.emit(activity('Looked at the review queue'));
  await expect(page.getByTestId('chat-working')).toBeVisible();
  await shoot(page, 'streaming');
});

test('tool cards', async ({ page, request }) => {
  const chat = await prepare(page, request);
  await openPanel(page);
  await say(page, chat, 'Add a CSV export ticket and a docs chore, put the CSV one in Ready');
  await chat.emit(status({ status: 'working' }));
  await chat.emit(activity('Checked the board'));
  await chat.emit(activity('Checked the workflow'));
  await chat.emit(board('created', 'WEB-30', 'Created WEB-30: Export tickets as CSV'));
  await chat.emit(board('created', 'WEB-31', 'Created WEB-31: Document the search API'));
  await chat.emit(board('moved', 'WEB-30', 'Moved WEB-30 to Ready'));
  await chat.emit(board('updated', 'WEB-31', 'Updated the description of WEB-31'));
  await chat.emit(board('commented', 'WEB-27', 'Commented on WEB-27'));
  await chat.emit(board('notes-changed', null, 'Noted: exports must quote every field'));
  await chat.emit(
    text('Made both. **WEB-30** is in Ready, **WEB-31** waits in the backlog until you say.'),
  );
  await chat.emit(status());
  await expect(page.getByTestId('chat-board-line')).toHaveCount(6);
  await shoot(page, 'tool-cards', bottom(page));
});

test('start card', async ({ page, request }) => {
  const chat = await prepare(page, request);
  await openPanel(page);
  await say(page, chat, 'Start the next ticket');
  await chat.emit(status({ status: 'working' }));
  await chat.emit(activity('Checked the Ready column'));
  await chat.emit(
    text('The retry fix is the most urgent thing in Ready. Here is a Start card for it.'),
  );
  await chat.emit(startCard());
  await chat.emit(status());
  await expect(page.getByTestId('chat-start-card')).toBeVisible();
  await shoot(page, 'start-card', bottom(page));
  await page.getByRole('button', { name: 'Start WEB-27', exact: true }).click();
  await expect(page.getByTestId('chat-start-state')).toHaveText('Queued for the lead');
  await shoot(page, 'start-card-queued', bottom(page));
});

test('workflow proposal', async ({ page, request }) => {
  const chat = await prepare(page, request);
  await openPanel(page);
  await say(page, chat, 'Add a security review for changes that touch sign-in');
  await chat.emit(status({ status: 'working' }));
  await chat.emit(activity('Read the Default playbook'));
  await chat.emit(text('Here is the change I would make to the Default playbook.'));
  await chat.emit(workflowProposal());
  await chat.emit(status());
  await expect(page.getByTestId('chat-workflow-card')).toBeVisible();
  await shoot(page, 'proposal-workflow', reveal(page, 'chat-workflow-card'));
  await shoot(page, 'proposal-workflow-end', bottom(page));
});

test('workflow proposal that weakens the floor', async ({ page, request }) => {
  const chat = await prepare(page, request);
  await openPanel(page);
  await say(page, chat, 'The checks are slow. Drop them and make the tester optional.');
  await chat.emit(
    workflowProposal(
      { summary: 'Removes the Checks block and makes the tester optional, as you asked.' },
      true,
    ),
  );
  await expect(page.getByTestId('chat-workflow-card')).toBeVisible();
  await shoot(page, 'proposal-weakening', reveal(page, 'chat-workflow-card'));
  await page.getByRole('button', { name: 'Approve the change to Default' }).click();
  await expect(page.getByTestId('chat-workflow-confirm')).toBeVisible();
  await shoot(page, 'proposal-weakening-confirm', bottom(page));
});

test('workflow proposal stale and saved', async ({ page, request }) => {
  const chat = await prepare(page, request);
  await openPanel(page);
  await say(page, chat, 'Make the tester required');
  await chat.emit(workflowProposal({ state: 'stale' }));
  await shoot(page, 'proposal-stale', reveal(page, 'chat-workflow-card'));
  await chat.emit(workflowProposal({ id: 'wf-2', state: 'applied' }));
  await shoot(page, 'proposal-saved', bottom(page));
});

test('skill proposal and Auto mode', async ({ page, request }) => {
  const chat = await prepare(page, request);
  await openPanel(page);
  await say(page, chat, 'Draft a skill for exporting tables as CSV');
  await chat.emit(text('Here is a skill for it. Apply it to add it to the project.'));
  await chat.emit(skillProposal());
  await chat.emit(
    skillProposal({
      id: 'pr-2',
      slug: 'api-reviewer',
      kind: 'agent',
      path: '.claude/agents/api-reviewer.md',
      state: 'written',
      replace: true,
    }),
  );
  await shoot(page, 'proposal-skill', bottom(page));
});

test('a question for the owner', async ({ page, request }) => {
  const chat = await prepare(page, request, {
    lead: leadDto({
      state: 'running',
      openQuestions: [leadQuestion('Should the CSV export include archived tickets?')],
    }),
  });
  await openPanel(page);
  await say(page, chat, 'Make a ticket for the CSV export');
  await chat.emit(status({ status: 'working' }));
  await chat.emit(board('created', 'WEB-30', 'Created WEB-30: Export tickets as CSV'));
  await chat.emit(board('asked', 'WEB-30', 'Should the CSV export include archived tickets?'));
  await chat.emit(text('I made the ticket and asked you one thing before it goes to Ready.'));
  await chat.emit(status());
  await expect(page.locator('[data-kind="asked"]')).toBeVisible();
  await shoot(page, 'ask-owner', bottom(page));
});

test('offline', async ({ page, request }) => {
  const chat = await prepare(page, request);
  await openPanel(page);
  await say(page, chat, 'What is running?');
  await chat.emit(text('Two runs are going: WEB-21 and WEB-24.'));
  await chat.emit(status());
  await chat.drop();
  await expect(page.getByTestId('chat-offline')).toBeVisible();
  await shoot(page, 'offline', bottom(page));
});

test('errors', async ({ page, request }) => {
  const chat = await prepare(page, request);
  await openPanel(page);
  chat.failNextMessage(409, 'provider_unavailable', 'Codex is not logged in');
  await page.getByTestId('chat-options-toggle').click();
  await page.getByLabel('Provider').selectOption('codex');
  await page.getByTestId('chat-options-toggle').click();
  await say(page, chat, 'What is running?');
  await expect(page.getByTestId('chat-owner-failed')).toBeVisible();
  await shoot(page, 'error', bottom(page));
});

test('ended', async ({ page, request }) => {
  const chat = await prepare(page, request);
  await openPanel(page);
  await say(page, chat, 'Review the backlog');
  await chat.emit(text('Three tickets there look ready to move.'));
  await chat.emit(
    ev({
      type: 'ended',
      reason: 'idle',
      message: 'The chat ended after 30 minutes without a message.',
    }),
  );
  await expect(page.getByTestId('chat-ended')).toBeVisible();
  await shoot(page, 'ended', bottom(page));
});

test('a long thread', async ({ page, request }) => {
  const chat = await prepare(page, request);
  await openPanel(page);
  await say(page, chat, 'Give me a rundown of the week');
  for (let n = 1; n <= 7; n++) {
    await chat.emit(activity(`Looked at day ${n}`));
    await chat.emit(
      text(
        `**Day ${n}.** Two tickets moved and one review finished. The slowest step was the tester on WEB-2${n}, which waited for a slot while three other runs held them.`,
      ),
    );
    if (n % 2 === 0) await chat.emit(board('moved', `WEB-2${n}`, `Moved WEB-2${n} to Ready`));
  }
  await chat.emit(startCard({ id: 'card-9' }));
  await shoot(page, 'long-thread', bottom(page));
  // Scrolled up: new things show a jump button instead of pulling the owner down.
  await page.evaluate(() => {
    const log = document.querySelector('[data-testid="chat-log"]');
    if (log) log.scrollTop = 0;
  });
  await page.waitForTimeout(300);
  await chat.emit(text('One more thing: the retry fix is ready to start.'));
  await expect(page.getByTestId('chat-jump')).toBeVisible();
  await shoot(page, 'long-thread-jump', async () => {
    await page.evaluate(() => {
      const log = document.querySelector('[data-testid="chat-log"]');
      if (log) log.scrollTop = 0;
    });
  });
});

test('floating button with a decision waiting', async ({ page, request }) => {
  const chat = await prepare(page, request);
  await openPanel(page);
  await say(page, chat, 'Start the next ticket');
  await chat.emit(startCard());
  await page.getByTestId('chat-button').click();
  await expect(page.getByTestId('chat-badge')).toBeVisible();
  await shoot(page, 'button-badge');
});

test('the Lead page’s Chat tab', async ({ page, request }) => {
  const chat = await prepare(page, request);
  await page.goto(`/#/p/${CHAT_PROJECT}/lead?tab=chat`);
  await expect(page.getByTestId('chat-page')).toBeVisible();
  await expect(page.getByTestId('chat-empty')).toBeVisible();
  await shoot(page, 'page-empty');
  await say(page, chat, 'What is running?');
  await chat.emit(status({ status: 'working' }));
  await chat.emit(activity('Checked the board'));
  await chat.emit(text('**WEB-21** and **WEB-24** are running. WEB-19 needs your decision.'));
  await chat.emit(board('moved', 'WEB-28', 'Moved WEB-28 to Ready'));
  await chat.emit(startCard());
  await chat.emit(status());
  await shoot(page, 'page-thread', bottom(page));
  await page.getByTestId('lead-tab-overview').click();
  await expect(page.getByTestId('lead-opt-in')).toBeVisible();
  await shoot(page, 'page-overview');
  void session;
});

test('the lead is off and the queue is not served yet', async ({ page, request }) => {
  await prepare(page, request, { lead: leadDto({ enabled: false }), queue: undefined });
  await openPanel(page);
  await expect(page.getByTestId('chat-lead-state')).toHaveText('Lead off');
  await shoot(page, 'lead-off');
});

test('new starts on hold', async ({ page, request }) => {
  await prepare(page, request, { queue: queueDto(3, 4, 4, 'memory') });
  await openPanel(page);
  await expect(page.getByTestId('chat-lead-hold')).toBeVisible();
  await shoot(page, 'hold');
});

test('files for the next message', async ({ page, request }) => {
  const chat = await prepare(page, request);
  await openPanel(page);
  await page.getByTestId('attachment-input').setInputFiles([
    { name: 'checkout-error.png', mimeType: 'image/png', buffer: Buffer.alloc(48_000, 1) },
    {
      name: 'notes.md',
      mimeType: 'text/markdown',
      buffer: Buffer.from('# Notes\nFix the retry.\n'),
    },
    { name: 'page.html', mimeType: 'text/html', buffer: Buffer.from('<p>no</p>') },
  ]);
  await expect(page.getByTestId('upload')).toHaveCount(3);
  await input(page).fill('Here is the failing checkout and my notes.');
  await shoot(page, 'attachments-staged');
  await input(page).press('Enter');
  await chat.emit(text('Thanks. I read both and will start with the retry in WEB-27.'));
  await expect(page.getByTestId('chat-owner-files')).toBeVisible();
  await shoot(page, 'attachments-sent', bottom(page));
});

test('the slots explanation, opened', async ({ page, request }) => {
  await prepare(page, request);
  await openPanel(page);
  await page.getByTestId('chat-lead-slots').click();
  await expect(page.getByTestId('chat-lead-slots-why')).toBeVisible();
  await shoot(page, 'slots-explained');
});

test('a Start card while new starts are on hold', async ({ page, request }) => {
  const chat = await prepare(page, request, { queue: queueDto(3, 4, 4, 'memory') });
  await openPanel(page);
  await say(page, chat, 'Start the next ticket');
  await chat.emit(startCard());
  await expect(page.getByTestId('chat-start-hold')).toBeVisible();
  await shoot(page, 'start-card-hold', bottom(page));
});

test('the chat could not be looked up', async ({ page, request }) => {
  await prepare(page, request, { lookupFails: true });
  await openPanel(page);
  await expect(page.getByTestId('chat-lookup-failed')).toBeVisible();
  await shoot(page, 'lookup-failed');
});
