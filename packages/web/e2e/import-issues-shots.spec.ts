import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { demoApi, withBoard, withFixtureProject } from './shot-fixtures.js';
import { PROJECT_ID } from './ticket-fixtures.js';

/*
 * 0.7.0 P9: pictures of "Import from GitHub" (list, picked, link, result and the not-ready state),
 * in light and dark at 1440 and at phone width, for the owner's review. Runs only with
 * ACP_ISSUE_SHOTS set to the output folder (git-ignored `.acp-data/...`) and its own config;
 * otherwise it skips. Synthetic data only: every route is answered from fixtures.
 */

const DIR = process.env.ACP_ISSUE_SHOTS;
const CSRF = 'csrf-token-0123456789abcdef0123456789abcdef';
const SIZES = [
  { name: '1440', width: 1440, height: 900 },
  { name: 'phone', width: 390, height: 844 },
] as const;
const SCHEMES = ['light', 'dark'] as const;
const ID = PROJECT_ID;

test.skip(DIR === undefined, 'issue pictures: set ACP_ISSUE_SHOTS to an output folder');

test.beforeAll(() => {
  if (DIR !== undefined) mkdirSync(resolve(DIR), { recursive: true });
});

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

const issue = (
  number: number,
  title: string,
  labels: string[],
  ticketKey: string | null = null,
) => ({
  number,
  title,
  labels,
  url: `https://github.com/acme/web-app/issues/${number}`,
  ticketKey,
});

const LIST = {
  repo: 'acme/web-app',
  label: null,
  problem: null,
  issues: [
    issue(142, 'Login redirect loops when the session cookie expires', ['bug', 'auth', 'acp']),
    issue(139, 'Add CSV export to the reports page', ['feature', 'reports', 'acp']),
    issue(131, 'Dark mode flashes white on first paint', ['bug', 'ui', 'acp', 'regression', 'p2']),
    issue(127, 'Document the environment variables', ['docs', 'acp'], 'WEB-15'),
    issue(120, 'Search should ignore accents and case', ['feature', 'acp']),
  ],
};

async function serve(page: Page, request: APIRequestContext, list: unknown = LIST): Promise<void> {
  await withFixtureProject(page);
  await withBoard(page, (await demoApi(request)).id);
  await page.route('**/api/control/token', (route) => route.fulfill({ json: { token: CSRF } }));
  await page.route(/\/api\/projects\/[^/]+\/issues(\?.*)?$/, (route) =>
    route.fulfill({ json: list }),
  );
  await page.route(/\/api\/projects\/[^/]+\/issues\/import$/, (route) =>
    route.fulfill({
      json: {
        results: [
          { number: 142, outcome: 'created', ticketKey: 'WEB-20' },
          { number: 139, outcome: 'created', ticketKey: 'WEB-21' },
          { number: 120, outcome: 'refused', problem: 'The issue is closed.' },
        ],
      },
    }),
  );
}

async function shoot(page: Page, name: string, reveal?: () => Promise<void>): Promise<void> {
  for (const size of SIZES) {
    for (const scheme of SCHEMES) {
      await page.setViewportSize({ width: size.width, height: size.height });
      await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
      await page.waitForTimeout(400);
      await reveal?.();
      await page.screenshot({
        path: resolve(DIR ?? '.', `issues-${name}-${size.name}-${scheme}.png`),
      });
    }
  }
}

async function openDialog(page: Page): Promise<void> {
  await page.goto(`/#/p/${ID}/board`);
  const button = page.getByRole('button', { name: 'Import from GitHub' });
  await expect(button).toBeEnabled();
  await button.click();
  await expect(page.getByTestId('import-issues')).toBeVisible();
}

test('list with a pick', async ({ page, request }) => {
  await serve(page, request);
  await openDialog(page);
  await expect(page.getByTestId('issue-142')).toBeVisible();
  await page.getByLabel('Issue #142: Login redirect loops when the session cookie expires').check();
  await page.getByLabel('Issue #139: Add CSV export to the reports page').check();
  await shoot(page, 'picked');
});

test('link a ticket', async ({ page, request }) => {
  await serve(page, request);
  await openDialog(page);
  await page.getByRole('button', { name: 'Link a ticket to issue #120' }).click();
  await expect(page.getByTestId('link-120')).toBeVisible();
  await shoot(page, 'link', () => page.getByTestId('link-120').scrollIntoViewIfNeeded());
});

test('result', async ({ page, request }) => {
  await serve(page, request);
  await openDialog(page);
  await page.getByLabel('Issue #142: Login redirect loops when the session cookie expires').check();
  await page.getByRole('button', { name: /^Import 1 issue/ }).click();
  await expect(page.getByTestId('import-result')).toBeVisible();
  await shoot(page, 'result');
});

test('gh not ready', async ({ page, request }) => {
  await serve(page, request, {
    repo: null,
    label: null,
    issues: [],
    problem: 'Log in to GitHub in a terminal with gh auth login, then try again',
  });
  await openDialog(page);
  await expect(page.getByTestId('issues-problem')).toBeVisible();
  await shoot(page, 'problem');
});

test('empty', async ({ page, request }) => {
  await serve(page, request, { repo: 'acme/web-app', label: null, issues: [], problem: null });
  await openDialog(page);
  await expect(page.getByTestId('issues-empty')).toBeVisible();
  await shoot(page, 'empty');
});
