import { expect, test, type Locator, type Page } from '@playwright/test';
import { expectFocusRing } from './focus-ring.js';
import { fixtureProject } from './ticket-fixtures.js';
import {
  WF_CSRF,
  WF_PROJECT_ID,
  agentFilesFixture,
  customGraphDto,
  graphDto,
  workflowInvalidError,
} from './workflow-fixtures.js';

/*
 * WG-D, v0.3.0 D-C: the Workflow page's graph editor in the browser, on the demo server's built UI.
 * The workflow-graph, validate, setup, CSRF token and agent-file routes are answered from synthetic
 * fixtures (page.route), so the canvas, the Add block menu, the links (dragged with the mouse, with
 * the valid targets highlighted and the link chooser by the drop point), the problems and the saves
 * can be checked without managed agents. With ACP_SCREENSHOT_DIR set, it saves light and dark
 * screenshots at 1440 and 1024 pixels wide.
 */

const SHOTS = process.env.ACP_SCREENSHOT_DIR;

// U-V: a test can end while a `route.fetch()` handler is mid-way ("Response has been disposed").
test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});
const BASE = `/api/projects/${WF_PROJECT_ID}`;

type Json = Record<string, unknown>;
interface GraphJson {
  version: number;
  template: string;
  nodes: (Json & { id: string; type: string; label: string })[];
  edges: (Json & { id: string; type: string; from: string; to: string })[];
  legacyV1?: unknown;
}

interface Served {
  puts: { path: string; body: Json }[];
  validates: number;
}

async function serve(page: Page, initial: Json, opts: { refuse?: boolean } = {}): Promise<Served> {
  const served: Served = { puts: [], validates: 0 };
  let current = structuredClone(initial);
  await page.route(/\/api\/projects$/, async (route) => {
    const real = (await (await route.fetch()).json()) as unknown[];
    await route.fulfill({ json: [...real, fixtureProject()] });
  });
  await page.route('**/api/control/token', (route) => route.fulfill({ json: { token: WF_CSRF } }));
  await page.route(`**${BASE}/agents`, (route) => route.fulfill({ json: agentFilesFixture() }));
  await page.route(`**${BASE}/workflow-graph/validate`, async (route) => {
    served.validates += 1;
    await route.fulfill({
      json: {
        ok: false,
        issues: [
          {
            code: 'no-review-route',
            severity: 'error',
            message: '"Helpers" has no review link (from the server).',
            nodeId: 'helpers',
          },
        ],
      },
    });
  });
  await page.route(`**${BASE}/workflow-graph`, async (route) => {
    const req = route.request();
    if (req.method() === 'PUT') {
      expect(req.headers()['x-acp-csrf']).toBe(WF_CSRF);
      const body = req.postDataJSON() as Json;
      served.puts.push({ path: 'workflow-graph', body });
      if (opts.refuse === true) {
        await route.fulfill({ status: 422, json: workflowInvalidError() });
        return;
      }
      current = { ...current, graph: body['graph'], stored: 'v3' };
    }
    await route.fulfill({ json: current });
  });
  await page.route(`**${BASE}/setup`, async (route) => {
    const body = route.request().postDataJSON() as Json;
    served.puts.push({ path: 'setup', body });
    const setup = { ...(current['setup'] as object), ...body };
    current = { ...current, setup };
    await route.fulfill({ json: setup });
  });
  return served;
}

const WIDTHS = [1440] as const;
const SCHEMES = ['light', 'dark'] as const;

async function frame(page: Page, width: number, scheme: 'light' | 'dark'): Promise<void> {
  await page.setViewportSize({ width, height: 1240 });
  await page.emulateMedia({ colorScheme: scheme });
  await page.waitForTimeout(500);
  await page.evaluate(() => window.scrollTo(0, 0));
}

async function reset(page: Page): Promise<void> {
  await page.setViewportSize({ width: 1440, height: 1240 });
  await page.emulateMedia({ colorScheme: 'light' });
  await page.evaluate(() => window.scrollTo(0, 0));
  // The canvas refits to its new width; let it land before the next drag reads handle positions.
  await page.waitForTimeout(500);
}

async function shoot(page: Page, name: string): Promise<void> {
  if (SHOTS === undefined) return;
  for (const width of WIDTHS) {
    for (const scheme of SCHEMES) {
      await frame(page, width, scheme);
      // The viewport, not fullPage: a full-page capture tears at the sticky top bar.
      await page.screenshot({ path: `${SHOTS}/workflow-${name}-${width}-${scheme}.png` });
    }
  }
  await reset(page);
}

/** Screenshots while a link is being dragged from `from`: the blocks it can end on are lit. */
async function shootDragging(page: Page, from: string): Promise<void> {
  if (SHOTS === undefined) return;
  for (const width of WIDTHS) {
    for (const scheme of SCHEMES) {
      await frame(page, width, scheme);
      await showCanvas(page);
      const start = await centre(page.getByTestId(`handle-out-${from}`));
      await page.mouse.move(start.x, start.y);
      await page.mouse.down();
      await page.mouse.move(start.x + 60, start.y + 50, { steps: 6 });
      await expect(page.getByTestId('graph-editor')).toHaveAttribute('data-connecting', from);
      await page.screenshot({ path: `${SHOTS}/workflow-dragging-${width}-${scheme}.png` });
      await page.mouse.up();
    }
  }
  await reset(page);
}

const block = (page: Page, id: string) => page.getByTestId(`block-${id}`);
const panel = (page: Page) => page.getByRole('complementary', { name: 'Block settings' });
const issues = (page: Page) => page.getByTestId('issues');
const codesIn = (scope: Locator) =>
  scope.getByTestId('issue').evaluateAll((els) => els.map((e) => e.getAttribute('data-code')));
/** The problems list's codes; it shows while nothing is selected (the header button shows it). */
async function issueCodes(page: Page): Promise<(string | null)[]> {
  if ((await issues(page).count()) === 0) await page.getByTestId('problems-button').click();
  return codesIn(issues(page));
}

/** Adds a block with the Add block menu. */
async function addBlock(page: Page, name: string): Promise<void> {
  await page.getByTestId('add-block').click();
  await page.getByRole('menuitem', { name: new RegExp(`^${name}`) }).click();
}

/** Scrolls the canvas to the middle of the window, clear of the sticky page header. */
async function showCanvas(page: Page): Promise<void> {
  await page
    .getByTestId('graph-editor')
    .evaluate((el) => el.scrollIntoView({ block: 'center', inline: 'nearest' }));
}

/** A point on screen that lies on the link's drawn path (a quarter of the way along it). */
async function pointOnLink(edge: Locator): Promise<{ x: number; y: number }> {
  return edge.locator('path.react-flow__edge-path').evaluate((path) => {
    const svg = path as unknown as SVGGeometryElement;
    const at = svg.getPointAtLength(svg.getTotalLength() / 4);
    const m = svg.getScreenCTM();
    if (m === null) throw new Error('link not on screen');
    return { x: m.a * at.x + m.c * at.y + m.e, y: m.b * at.x + m.d * at.y + m.f };
  });
}

async function centre(locator: Locator): Promise<{ x: number; y: number }> {
  const box = await locator.boundingBox();
  if (box === null) throw new Error('handle not on screen');
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

/** Drags a link with the mouse, from a block's out handle to another block's in handle. */
async function drag(page: Page, from: string, to: string): Promise<{ x: number; y: number }> {
  await showCanvas(page);
  const source = await centre(page.getByTestId(`handle-out-${from}`));
  const target = await centre(page.getByTestId(`handle-in-${to}`));
  await page.mouse.move(source.x, source.y);
  await page.mouse.down();
  await page.mouse.move((source.x + target.x) / 2, (source.y + target.y) / 2, { steps: 6 });
  await page.mouse.move(target.x, target.y, { steps: 6 });
  await page.mouse.up();
  return target;
}

async function open(page: Page): Promise<void> {
  await page.setViewportSize({ width: 1440, height: 1240 });
  await page.goto(`/#/p/${WF_PROJECT_ID}/workflow`);
  await expect(page.getByRole('heading', { level: 1, name: /Workflow/ })).toBeVisible();
  await expect(page.getByTestId('graph-editor')).toBeVisible();
}

test('opens the migrated workflow: every block on the canvas, no problems', async ({ page }) => {
  await serve(page, graphDto());
  await open(page);
  await expect(
    page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Workflow' }),
  ).toHaveAttribute('aria-current', 'page');
  // The end of the flow is one Finish block (ADR-0028 §3): your merge; Done is part of it.
  for (const id of ['ticket', 'orchestrate', 'plan-approval', 'helpers', 'review', 'owner-merge']) {
    await expect(block(page, id)).toBeVisible();
  }
  await expect(block(page, 'done')).toHaveCount(0);
  await expect(block(page, 'orchestrate')).toHaveAttribute('data-kind', 'lead');
  // Nothing selected: the problems list sits beside the canvas, with its count on the header.
  await expect(issues(page).getByTestId('issues-none')).toBeVisible();
  await expect(page.getByTestId('problems-button')).toHaveAttribute('data-errors', '0');
  await expect(page.getByTestId('save-workflow')).toBeDisabled();
  // Every block is inside the canvas (fit to the view, nothing cut off).
  const canvas = await page.getByTestId('graph-editor').boundingBox();
  for (const id of ['ticket', 'owner-merge', 'helpers']) {
    const box = await block(page, id).boundingBox();
    expect(box).not.toBeNull();
    if (canvas && box) {
      expect(box.x).toBeGreaterThanOrEqual(canvas.x - 1);
      expect(box.x + box.width).toBeLessThanOrEqual(canvas.x + canvas.width + 1);
      expect(box.y + box.height).toBeLessThanOrEqual(canvas.y + canvas.height + 1);
    }
  }
  // The legend folds away and stays folded on the next visit; How this works says it in three.
  await expect(page.getByTestId('workflow-legend')).toBeVisible();
  await page.getByTestId('how-it-works-button').click();
  await expect(
    page.getByRole('dialog', { name: 'How this works' }).getByRole('listitem'),
  ).toHaveCount(3);
  await page.keyboard.press('Escape');
  await page.getByTestId('legend-toggle').click();
  await expect(page.getByTestId('workflow-legend')).toHaveCount(0);
  await page.reload();
  await expect(page.getByTestId('graph-editor')).toBeVisible();
  await expect(page.getByTestId('workflow-legend')).toHaveCount(0);
  await page.getByTestId('legend-toggle').click();
  await expect(page.getByTestId('workflow-legend')).toBeVisible();
  // Zoom: in, out and Fit.
  const level = page.getByTestId('zoom-level');
  const before = await level.textContent();
  await page.getByRole('button', { name: 'Zoom out' }).click();
  await expect(level).not.toHaveText(before ?? '');
  await page.getByTestId('zoom-fit').click();
  await expect(level).toHaveText(before ?? '');
  await shoot(page, 'default');
});

test('picks each template; restores the earlier setup', async ({ page }) => {
  await serve(page, graphDto());
  await open(page);
  const picker = page.getByRole('dialog', { name: 'Start from a template' });
  const cases: [RegExp, boolean, string[], string[]][] = [
    // [template, planner, blocks that must be there, blocks that must not]
    [/^Lead only/, false, ['orchestrate', 'helpers'], ['review', 'plan']],
    [/^Today’s setup/, true, ['plan', 'review'], []],
    [/^Reviewer ↔ helper loop/, false, ['review'], ['plan']],
  ];
  for (const [name, planner, present, absent] of cases) {
    await page.getByTestId('open-templates').click();
    await picker.getByLabel(name).check();
    const box = picker.getByRole('checkbox', { name: 'Add a planner' });
    if ((await box.isChecked()) !== planner) await box.click();
    await picker.getByRole('button', { name: 'Use this template' }).click();
    // After the first template there is unsaved work: confirm the replacement.
    const replace = picker.getByRole('button', { name: 'Replace' });
    if (await replace.isVisible().catch(() => false)) await replace.click();
    await expect(picker).toHaveCount(0);
    for (const id of present) await expect(block(page, id)).toBeVisible();
    for (const id of absent) await expect(block(page, id)).toHaveCount(0);
    await expect(issues(page).getByTestId('issues-none')).toBeVisible();
  }
  // The loop template: the reviewer reworks the helper directly ("Rework ×2" on the canvas).
  await expect(page.getByText('Rework ×2').first()).toBeVisible();
  await shoot(page, 'template-loop');

  await page.getByTestId('open-templates').click();
  await expect(picker.getByText(/The reviewer sends changes back to the helper/)).toBeVisible();
  await picker.getByRole('button', { name: 'Restore my earlier setup' }).click();
  await picker.getByRole('button', { name: 'Replace' }).click();
  await expect(picker).toHaveCount(0);
  await expect(block(page, 'review')).toBeVisible();
  await expect(page.getByTestId('unsaved')).toHaveCount(0);
});

test('an Agent block from the menu, linked by dragging; a refused drag; fix and save', async ({
  page,
}) => {
  const served = await serve(page, graphDto());
  await open(page);
  // ADR-0037: one Agent block, whose role comes from its arrows (none yet).
  await addBlock(page, 'Agent');
  await expect(block(page, 'agent-1')).toBeVisible();
  await expect(panel(page).getByTestId('node-panel')).toHaveAttribute('data-node', 'agent-1');
  // The block's own problems are at the top of its panel, and its role badge is in error.
  expect(await codesIn(panel(page).getByTestId('panel-issues'))).toEqual(
    expect.arrayContaining(['agent-without-role']),
  );
  await expect(block(page, 'agent-1').getByTestId('block-role')).toHaveAttribute(
    'data-problem',
    'true',
  );
  await expect(page.getByTestId('save-workflow')).toBeDisabled();
  await expect(page.getByTestId('save-blocked')).toHaveText('Fix the problems to save.');
  await panel(page).getByRole('textbox', { name: 'Name' }).fill('Frontend helper');
  await expect(block(page, 'agent-1').getByTestId('block-label')).toHaveText('Frontend helper');

  // The problems list, grouped (problems to fix first), after the header's Problems button.
  await page.getByTestId('problems-button').click();
  await expect(issues(page).getByTestId('issues-errors')).toBeVisible();
  expect(await codesIn(issues(page))).toEqual(expect.arrayContaining(['agent-without-role']));
  await shoot(page, 'problems');

  // An invalid drag: an agent can't link to the Checks block. Refused, in plain words.
  await drag(page, 'agent-1', 'checks');
  await expect(page.getByTestId('link-refused')).toContainText('That link isn’t allowed');
  await expect(page.getByTestId('link-refused')).toContainText('cannot research for "Checks"');
  await shoot(page, 'refused');
  await page.getByRole('button', { name: 'Dismiss' }).click();
  await expect(page.getByTestId('link-refused')).toHaveCount(0);

  // The lead → agent fits one kind (implement): made at once, and the agent is a helper.
  await drag(page, 'orchestrate', 'agent-1');
  await expect(panel(page).getByTestId('edge-panel')).toHaveAttribute('data-type', 'implement');
  await expect(block(page, 'agent-1').getByTestId('block-role')).toHaveAttribute(
    'data-role',
    'helper',
  );
  await expect.poll(() => issueCodes(page)).not.toContain('agent-without-role');

  // helper → change reviewer fits two kinds (review, custom): the owner picks review.
  const dropped = await drag(page, 'agent-1', 'review');
  const choice = page.getByRole('dialog', { name: 'What does this link do?' });
  await expect(choice).toBeVisible();
  // The chooser opens by the drop point, not in the middle of the page.
  const chooserBox = await choice.boundingBox();
  expect(chooserBox).not.toBeNull();
  if (chooserBox) {
    expect(Math.abs(chooserBox.x - dropped.x)).toBeLessThan(340);
    expect(Math.abs(chooserBox.y - dropped.y)).toBeLessThan(80);
  }
  const reviewButton = choice.getByRole('button', { name: /^Sends its change for review/ });
  await expect(reviewButton).toBeFocused();
  await expect(choice.getByRole('button', { name: /^Custom hand-off/ })).toBeVisible();
  await reviewButton.click();
  await expect(choice).toHaveCount(0);
  await expect(panel(page).getByTestId('edge-panel')).toHaveAttribute('data-type', 'review');
  await expect(page.getByTestId('problems-button')).toHaveAttribute('data-errors', '0');
  await shoot(page, 'named-helper');

  // A rework link straight from the reviewer (rework or custom: the owner picks rework), with its
  // rounds set in the link panel.
  await drag(page, 'review', 'agent-1');
  await page
    .getByRole('dialog', { name: 'What does this link do?' })
    .getByRole('button', { name: /^Sends the change back for rework/ })
    .click();
  await expect(panel(page).getByTestId('edge-panel')).toHaveAttribute('data-type', 'rework');
  await panel(page).getByRole('radio', { name: 'No rework' }).check({ force: true });

  await expect(page.getByTestId('save-workflow')).toBeEnabled();
  await page.getByTestId('save-workflow').click();
  await expect(page.getByTestId('saved')).toHaveText('Saved');
  expect(served.puts).toHaveLength(1);
  const graph = served.puts[0]?.body['graph'] as GraphJson;
  // The PUT body is a whole version 3 graph (ADR-0037, AR-4) with the agent wired as drawn. (The
  // browser checked it with core's validator before Save was enabled; workflow-editor.test.tsx
  // re-validates a PUT body with core too.)
  expect(graph.version).toBe(3);
  expect(graph.template).toBe('custom');
  for (const x of [...graph.nodes, ...graph.edges]) expect(x.id).toMatch(/^[a-z][a-z0-9-]{0,39}$/);
  // One Agent block: no role is stored, its arrows make it a helper.
  expect(graph.nodes.find((n) => n.id === 'agent-1')).toMatchObject({
    type: 'agent',
    label: 'Frontend helper',
  });
  const edges = graph.edges.map((e) => `${e.type}:${e.from}>${e.to}`);
  expect(edges).toEqual(
    expect.arrayContaining([
      'implement:orchestrate>agent-1',
      'review:agent-1>review',
      'rework:review>agent-1',
    ]),
  );
  expect(graph.edges.filter((e) => e.type === 'review' && e.from === 'agent-1')).toHaveLength(1);
  expect(graph.edges.find((e) => e.id === 'rework-review-agent-1')).toMatchObject({
    maxRounds: 0,
  });
});

test('dragging a link lights the blocks it can end on; a drop on a block body links it', async ({
  page,
}) => {
  await serve(page, graphDto());
  await open(page);
  await addBlock(page, 'Helper');
  await expect(block(page, 'helper-1')).toBeVisible();
  await page.keyboard.press('Escape');

  // From the lead: the new helper (rework; the preset drew implement) is valid; Checks (already
  // merged through) and Ticket are not.
  await showCanvas(page);
  const start = await centre(page.getByTestId('handle-out-orchestrate'));
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x + 40, start.y + 30, { steps: 5 });
  await expect(page.getByTestId('graph-editor')).toHaveAttribute('data-connecting', 'orchestrate');
  await expect(block(page, 'orchestrate')).toHaveAttribute('data-link-target', 'source');
  await expect(block(page, 'helper-1')).toHaveAttribute('data-link-target', 'valid');
  await expect(block(page, 'checks')).toHaveAttribute('data-link-target', 'invalid');
  await expect(block(page, 'ticket')).toHaveAttribute('data-link-target', 'invalid');
  // The Finish block (your merge, with the ticket merge and Done in it): the lead merges through
  // its Checks block, so not here.
  await expect(block(page, 'owner-merge')).toHaveAttribute('data-link-target', 'invalid');
  // The valid block's in handle grows into a target; an invalid block fades.
  const opacity = await block(page, 'ticket').evaluate((el) => getComputedStyle(el).opacity);
  expect(Number(opacity)).toBeLessThan(0.6);
  // Released over empty canvas: nothing is made and the highlight goes.
  const pane = await page.getByTestId('graph-editor').boundingBox();
  if (pane === null) throw new Error('no canvas');
  await page.mouse.move(pane.x + 8, pane.y + pane.height - 8, { steps: 4 });
  await page.mouse.up();
  await expect(page.getByTestId('graph-editor')).not.toHaveAttribute('data-connecting', /.+/);
  await expect(block(page, 'helper-1')).not.toHaveAttribute('data-link-target', /.+/);
  await expect(page.getByTestId('edge-choice')).toHaveCount(0);

  // A drop anywhere on a valid block (here the change reviewer's body) links it: review or a
  // custom hand-off fit, so the owner picks.
  await showCanvas(page);
  const from = await centre(page.getByTestId('handle-out-helper-1'));
  const body = await centre(block(page, 'review').getByTestId('block-label'));
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(body.x, body.y, { steps: 8 });
  await page.mouse.up();
  await page
    .getByRole('dialog', { name: 'What does this link do?' })
    .getByRole('button', { name: /^Sends its change for review/ })
    .click();
  await expect(panel(page).getByTestId('edge-panel')).toHaveAttribute('data-type', 'review');

  // The chooser closes on Escape without making a link, and focus goes back to the canvas. A
  // custom hand-off is the only kind between two helpers, and it always asks (ADR-0037 §2).
  await drag(page, 'helper-1', 'helpers');
  const choice = page.getByRole('dialog', { name: 'What does this link do?' });
  await expect(choice).toBeVisible();
  await expect(choice.getByRole('button', { name: /^Custom hand-off/ })).toBeVisible();
  await shoot(page, 'chooser');
  await page.keyboard.press('Escape');
  await expect(choice).toHaveCount(0);
  await shootDragging(page, 'orchestrate');
});

test('the block panel: modes on editing blocks only, missing files flagged, keyboard', async ({
  page,
}) => {
  await serve(page, customGraphDto());
  await open(page);
  // The Add block menu: a full kind stays listed, disabled, with the reason in plain sight. The
  // hand-built graph has one tester; a second fills the limit of two.
  await addBlock(page, 'Tester');
  await page.getByTestId('add-block').click();
  const tester = page.getByRole('menuitem', { name: /^Tester/ });
  await expect(tester).toHaveAttribute('aria-disabled', 'true');
  await expect(tester).toContainText('the most it can have');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('add-block')).toBeFocused();
  await expectFocusRing(page, /Add block/);

  await block(page, 'orchestrate').click();
  await expect(panel(page).getByTestId('no-mode')).toBeVisible();
  await expect(panel(page).getByTestId('mode-field')).toHaveCount(0);
  await block(page, 'helper-1').click();
  await expect(panel(page).getByTestId('mode-field')).toBeVisible();
  await expect(panel(page).getByTestId('skill-missing')).toContainText('release-notes');
  await expect(panel(page).getByTestId('agent-missing')).toBeVisible();
  // On the block: a skills count and the agent file, both flagged, instead of every chip.
  await expect(block(page, 'helper-1').getByTestId('block-skills')).toHaveAttribute(
    'data-missing',
    '1',
  );
  await expect(block(page, 'helper-1').getByTestId('block-agent-chip')).toHaveAttribute(
    'data-agent',
    'missing',
  );
  // The warning marker's tooltip says what is wrong.
  await block(page, 'helper-1').getByTestId('block-problems').hover();
  await expect(page.getByRole('tooltip')).toContainText('warning');
  await panel(page)
    .getByLabel(/^Full auto/)
    .check();
  await expect(panel(page).getByTestId('full-auto-warning')).toBeVisible();
  await expect(block(page, 'helper-1').getByTestId('block-mode')).toHaveText('Mode: Full auto');
  await shoot(page, 'node-panel');

  // Keyboard: a focused block nudges with the arrows; Escape clears the selection.
  await page.locator('.react-flow__node[data-id="helpers"]').click();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByTestId('unsaved')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(panel(page)).toHaveCount(0);
  await expect(issues(page)).toBeVisible();

  // Delete removes the selected block (the final chain joins around the tester): no new problem.
  // (The Tester added from the menu above still has no review arrow: its own problem stays.)
  const errorsBefore = await page.getByTestId('problems-button').getAttribute('data-errors');
  await block(page, 'unit-tests').click();
  await page.keyboard.press('Delete');
  await expect(block(page, 'unit-tests')).toHaveCount(0);
  await expect(page.getByTestId('problems-button')).toHaveAttribute(
    'data-errors',
    errorsBefore ?? '0',
  );
  // …but never the lead or a step every workflow has.
  await block(page, 'orchestrate').click();
  await page.keyboard.press('Delete');
  await expect(block(page, 'orchestrate')).toBeVisible();
  await expect(panel(page).getByTestId('block-fixed')).toBeVisible();
});

test('a click on a problem selects its link; the selected link is highlighted', async ({
  page,
}) => {
  await serve(page, graphDto());
  await open(page);
  await addBlock(page, 'Tester');
  await page.getByTestId('problems-button').click();
  await issues(page)
    .getByText(/"Tester" has no review link/)
    .click();
  await expect(panel(page).getByTestId('node-panel')).toHaveAttribute('data-node', 'unit-tests');
  await expect(block(page, 'unit-tests')).toHaveAttribute('data-selected', 'true');
  // A link: selected from the canvas, drawn in the accent; the others fade. (The problem's click
  // zoomed in on the tester: Fit shows the whole workflow again.)
  await page.getByTestId('zoom-fit').click();
  await block(page, 'orchestrate').click();
  await panel(page)
    .getByTestId('node-links')
    .getByText(/Merges through/)
    .waitFor();
  const merge = page.locator('.react-flow__edge.link-merge');
  // ADR-0040: links bend around the stage columns, so the middle of a link's box is empty canvas.
  // Click a point on the link itself.
  const onLink = await pointOnLink(merge);
  await page.mouse.click(onLink.x, onLink.y);
  await expect(panel(page).getByTestId('edge-panel')).toHaveAttribute('data-type', 'merge');
  await expect(merge.locator('path.react-flow__edge-path')).toHaveCSS(
    'stroke',
    /rgb\(9, 105, 218\)/,
  );
});

test('a refused save shows the server’s issues', async ({ page }) => {
  const served = await serve(page, graphDto(), { refuse: true });
  await open(page);
  await block(page, 'helpers').click();
  await panel(page).getByRole('textbox', { name: 'Name' }).fill('Workers');
  await page.getByTestId('save-workflow').click();
  await expect(page.getByTestId('server-issues')).toContainText('(from the server)');
  await expect(page.getByTestId('save-refusal')).toContainText('The workflow wasn’t saved.');
  expect(served.validates).toBe(1);
  await shoot(page, 'refused-save');
});

test('project defaults: helper limits and the approval mode save through …/setup', async ({
  page,
}) => {
  const served = await serve(page, graphDto());
  await open(page);
  const defaults = page.getByTestId('project-defaults');
  await defaults.scrollIntoViewIfNeeded();
  await defaults.getByRole('radio', { name: '2 helpers' }).check({ force: true });
  await defaults.getByLabel(/^Manual/).check();
  await defaults.getByRole('button', { name: 'Save project defaults' }).click();
  await expect(defaults.getByTestId('defaults-saved')).toBeVisible();
  expect(served.puts.map((p) => p.path)).toEqual(['setup']);
  expect(served.puts[0]?.body).toMatchObject({
    maxConcurrentHelpers: 2,
    approvals: { mode: 'manual' },
  });
});

// ---------------------------------------------------------------- v0.3.1 P-C: smooth linking

/** The middle of a block's body (its name). */
const bodyOf = (page: Page, id: string) => centre(block(page, id).getByTestId('block-label'));

/**
 * A point `gap` pixels outside a block, over the empty canvas (no block under it): to the left,
 * right, above or below, whichever is clear.
 */
async function besideBlock(page: Page, id: string, gap: number): Promise<{ x: number; y: number }> {
  const box = await block(page, id).boundingBox();
  if (box === null) throw new Error('block not on screen');
  const midX = box.x + box.width / 2;
  const midY = box.y + box.height / 2;
  const spots = [
    { x: box.x - gap, y: midY },
    { x: box.x + box.width + gap, y: midY },
    { x: midX, y: box.y - gap },
    { x: midX, y: box.y + box.height + gap },
  ];
  for (const p of spots) {
    const clear = await page.evaluate(
      ([x, y]) => {
        const el = document.elementFromPoint(x ?? 0, y ?? 0);
        return (
          el !== null &&
          el.closest('.react-flow__pane') !== null &&
          el.closest('.react-flow__node, .react-flow__edge') === null
        );
      },
      [p.x, p.y],
    );
    if (clear) return p;
  }
  throw new Error(`no clear canvas beside ${id}`);
}

/** A block's place on the canvas, in the flow's own coordinates (its transform). */
async function flowPosition(page: Page, id: string): Promise<{ x: number; y: number }> {
  const t = await page
    .locator(`.react-flow__node[data-id="${id}"]`)
    .evaluate((el) => (el as HTMLElement).style.transform);
  const m = /translate\(([-\d.]+)px,\s*([-\d.]+)px\)/.exec(t);
  if (m === null) throw new Error(`no position for ${id}`);
  return { x: Number(m[1]), y: Number(m[2]) };
}

/** Screenshots (1440, both themes) while a link dragged from the lead is snapped onto `to`. */
async function shootSnapped(page: Page, from: string, to: string): Promise<void> {
  if (SHOTS === undefined) return;
  for (const scheme of SCHEMES) {
    await frame(page, 1440, scheme);
    await showCanvas(page);
    await block(page, from).hover();
    const start = await centre(page.getByTestId(`connector-bottom-${from}`));
    const near = await besideBlock(page, to, 36);
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await page.mouse.move(near.x, near.y, { steps: 10 });
    await expect(page.getByTestId('link-line')).toHaveAttribute('data-snapped', 'true');
    await page.screenshot({ path: `${SHOTS}/workflow-snapped-1440-${scheme}.png` });
    await page.mouse.up();
    // The drop made the link or asked which kind; put it back for the next theme.
    if ((await page.getByTestId('edge-choice').count()) > 0) await page.keyboard.press('Escape');
    else await page.keyboard.press('ControlOrMeta+z');
  }
  await reset(page);
}

test('P-C: a link from any side connector, dropped on a block body or snapped near one', async ({
  page,
}) => {
  await serve(page, graphDto());
  await open(page);
  await addBlock(page, 'Helper');
  await expect(block(page, 'helper-1')).toBeVisible();
  await page.keyboard.press('Escape');

  // Hovering a block shows a connector on each side: 12px+ dots in 24px+ targets at 100% zoom. Fit
  // now zooms far out for the left-to-right run map (ADR-0040), so the size is read in canvas
  // pixels: what is on screen divided by the zoom.
  await showCanvas(page);
  await block(page, 'helper-1').hover();
  const zoom =
    Number.parseInt((await page.getByTestId('zoom-level').textContent()) ?? '0', 10) / 100;
  expect(zoom).toBeGreaterThan(0);
  for (const side of ['left', 'top', 'bottom']) {
    const box = await page.getByTestId(`connector-${side}-helper-1`).boundingBox();
    expect((box?.width ?? 0) / zoom).toBeGreaterThanOrEqual(24);
  }
  // From the bottom connector, dropped anywhere on the change reviewer: review or custom fit.
  const start = await centre(page.getByTestId('connector-bottom-helper-1'));
  const body = await bodyOf(page, 'review');
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(body.x, body.y, { steps: 10 });
  await expect(page.getByTestId('link-line')).toHaveAttribute('data-snapped', 'true');
  await expect(block(page, 'review')).toHaveAttribute('data-snapped', 'true');
  await page.mouse.up();
  await page
    .getByRole('dialog', { name: 'What does this link do?' })
    .getByRole('button', { name: /^Sends its change for review/ })
    .click();
  await expect(panel(page).getByTestId('edge-panel')).toHaveAttribute('data-type', 'review');
  await expect(page.getByTestId('edge-choice')).toHaveCount(0);

  // From the lead's top connector, released on empty canvas near the helper: it snaps onto it
  // (only rework fits: the preset drew implement, so it is made at once).
  await showCanvas(page);
  await block(page, 'orchestrate').hover();
  const lead = await centre(page.getByTestId('connector-top-orchestrate'));
  const near = await besideBlock(page, 'helper-1', 36);
  await page.mouse.move(lead.x, lead.y);
  await page.mouse.down();
  await page.mouse.move(near.x, near.y, { steps: 10 });
  await expect(page.getByTestId('link-line')).toHaveAttribute('data-snapped', 'true');
  await expect(block(page, 'helper-1')).toHaveAttribute('data-snapped', 'true');
  // Invalid blocks fade while the link is dragged.
  await expect(block(page, 'ticket')).toHaveAttribute('data-link-target', 'invalid');
  await page.mouse.up();
  await expect(panel(page).getByTestId('edge-panel')).toHaveAttribute('data-type', 'rework');

  // A drag from the edge strip of a block works too (rework or custom: the owner picks rework).
  await showCanvas(page);
  await page.keyboard.press('Escape');
  const strip = await centre(page.getByTestId('strip-left-review'));
  const helper = await bodyOf(page, 'helper-1');
  await page.mouse.move(strip.x, strip.y);
  await page.mouse.down();
  await page.mouse.move(helper.x, helper.y, { steps: 10 });
  await page.mouse.up();
  await page
    .getByRole('dialog', { name: 'What does this link do?' })
    .getByRole('button', { name: /^Sends the change back for rework/ })
    .click();
  await expect(panel(page).getByTestId('edge-panel')).toHaveAttribute('data-type', 'rework');
  await page.keyboard.press('ControlOrMeta+z');
  await page.keyboard.press('ControlOrMeta+z');
  await shootSnapped(page, 'orchestrate', 'helper-1');
});

test('P-C: click-to-connect, the keyboard, and "Link to…" on the block menu', async ({ page }) => {
  await serve(page, graphDto());
  await open(page);
  await addBlock(page, 'Agent');
  await page.keyboard.press('Escape');
  await showCanvas(page);

  // A click on a connector starts a link; the valid blocks light up; Escape cancels.
  await page.getByTestId('handle-out-agent-1').click();
  await expect(page.getByTestId('click-link-hint')).toContainText('Linking from Agent 1');
  await expect(page.getByTestId('graph-editor')).toHaveAttribute('data-link-mode', 'click');
  await expect(block(page, 'review')).toHaveAttribute('data-link-target', 'valid');
  await expect(block(page, 'checks')).toHaveAttribute('data-link-target', 'invalid');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('click-link-hint')).toHaveCount(0);
  await expect(block(page, 'review')).not.toHaveAttribute('data-link-target', /.+/);

  // Click the connector, then the block: research or custom fit; the owner picks custom.
  await page.getByTestId('handle-out-agent-1').click();
  await block(page, 'review').click();
  await expect(page.getByTestId('click-link-hint')).toHaveCount(0);
  const choice = page.getByRole('dialog', { name: 'What does this link do?' });
  await expect(choice.getByRole('button', { name: /^Researches for/ })).toBeFocused();
  await choice.getByRole('button', { name: /^Custom hand-off/ }).click();
  await expect(panel(page).getByTestId('edge-panel')).toHaveAttribute('data-type', 'custom');

  // The keyboard: Enter on the lead's connector, then Enter on the agent; one kind fits.
  await page.getByTestId('handle-out-orchestrate').focus();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('click-link-hint')).toBeVisible();
  await page.locator('.react-flow__node[data-id="agent-1"]').focus();
  await page.keyboard.press('Enter');
  await expect(panel(page).getByTestId('edge-panel')).toHaveAttribute('data-type', 'implement');

  // Right-click a block: "Link Lead to…" lists only what core allows, with the kind.
  await block(page, 'orchestrate').click({ button: 'right' });
  const menu = page.getByTestId('block-menu');
  await expect(menu).toBeVisible();
  await expect(menu.getByRole('menuitem')).toHaveCount(1);
  // The block's name, then the kind in short.
  await expect(menu.getByTestId('link-to-agent-1-rework')).toHaveText(/^Agent 1\s*Rework$/);
  await shoot(page, 'link-menu');
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(page.locator('.react-flow__node[data-id="orchestrate"]')).toBeFocused();
  // Shift+F10 on the focused block opens the same menu; Enter picks the focused item.
  await page.keyboard.press('Shift+F10');
  await expect(menu).toBeVisible();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(panel(page).getByTestId('edge-panel')).toHaveAttribute('data-type', 'rework');
  await expect(panel(page).getByTestId('edge-panel')).toHaveAttribute('data-edge', /agent-1/);

  // The block panel's "Link to…" has nothing left to offer from the lead.
  await block(page, 'orchestrate').click();
  await expect(panel(page).getByTestId('link-to')).toHaveCount(0);
});

test('P-C: dragging a link end moves it; an invalid drop snaps back', async ({ page }) => {
  await serve(page, graphDto());
  await open(page);
  await addBlock(page, 'Helper');
  await page.keyboard.press('Escape');
  await showCanvas(page);
  const rework = page.locator('.react-flow__edge[data-id="rework-orchestrate-helpers"]');
  // Selected (Enter on the focused link), the link is drawn above the blocks with its grips.
  const selectLink = async () => {
    await rework.focus();
    await page.keyboard.press('Enter');
  };
  await selectLink();
  await expect(panel(page).getByTestId('edge-panel')).toHaveAttribute(
    'data-edge',
    'rework-orchestrate-helpers',
  );
  const grip = async () => centre(rework.locator('.react-flow__edgeupdater-target'));

  // An invalid end (a rework to the Ticket): refused in plain words, the link stays.
  let from = await grip();
  const ticket = await bodyOf(page, 'ticket');
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(ticket.x, ticket.y, { steps: 10 });
  await expect(block(page, 'ticket')).toHaveAttribute('data-link-target', 'invalid');
  await expect(block(page, 'helper-1')).toHaveAttribute('data-link-target', 'valid');
  await page.mouse.up();
  await expect(page.getByTestId('link-refused')).toBeVisible();
  await expect(rework).toHaveCount(1);
  await page.getByRole('button', { name: 'Dismiss' }).click();

  // Released over empty canvas: it snaps back.
  await selectLink();
  from = await grip();
  const pane = await page.getByTestId('graph-editor').boundingBox();
  if (pane === null) throw new Error('no canvas');
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(pane.x + 8, pane.y + pane.height - 8, { steps: 8 });
  await page.mouse.up();
  await expect(rework).toHaveCount(1);
  await expect(page.getByTestId('unsaved')).toBeVisible(); // the helper added earlier

  // Onto the named helper: the rework link moves there, with its rounds.
  await selectLink();
  from = await grip();
  const helper = await bodyOf(page, 'helper-1');
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(helper.x, helper.y, { steps: 10 });
  await page.mouse.up();
  await expect(rework).toHaveCount(0);
  const edge = panel(page).getByTestId('edge-panel');
  await expect(edge).toHaveAttribute('data-type', 'rework');
  await expect(edge).toHaveAttribute('data-edge', /helper-1/);
  await expect(page.getByText('Rework ×2').first()).toBeVisible();
  // One undo puts it back.
  await page.keyboard.press('ControlOrMeta+z');
  await expect(rework).toHaveCount(1);
});

test('P-C: undo and redo with the keys and the toolbar; Tidy layout', async ({ page }) => {
  await serve(page, graphDto());
  await open(page);
  await expect(page.getByTestId('undo')).toBeDisabled();
  await expect(page.getByTestId('tidy-layout')).toBeDisabled();
  await addBlock(page, 'Helper');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('unsaved')).toBeVisible();

  // A link dragged (review to the lead: the one kind that fits), then undone and redone.
  await drag(page, 'helper-1', 'orchestrate');
  await expect(panel(page).getByTestId('edge-panel')).toHaveAttribute('data-type', 'review');
  await page.keyboard.press('ControlOrMeta+z');
  await expect(panel(page)).toHaveCount(0);
  await expect(
    page.getByRole('group', { name: /^Sends its change for review: from Helper 1/ }),
  ).toHaveCount(0);
  await page.keyboard.press('ControlOrMeta+Shift+z');
  await expect(
    page.getByRole('group', { name: /^Sends its change for review: from Helper 1/ }),
  ).toHaveCount(1);
  // The toolbar's buttons do the same; undoing back to the saved graph clears "Unsaved".
  await page.getByTestId('undo').click();
  await page.getByTestId('undo').click();
  await expect(block(page, 'helper-1')).toHaveCount(0);
  await expect(page.getByTestId('unsaved')).toHaveCount(0);
  await expect(page.getByTestId('undo')).toBeDisabled();
  await page.getByTestId('redo').click();
  await expect(block(page, 'helper-1')).toBeVisible();

  // Tidy layout: a block dragged away glides back to the automatic layout; one undo step.
  await showCanvas(page);
  const home = await flowPosition(page, 'review');
  const at = await bodyOf(page, 'review');
  await page.mouse.move(at.x, at.y);
  await page.mouse.down();
  await page.mouse.move(at.x + 160, at.y + 120, { steps: 8 });
  await page.mouse.up();
  const moved = await flowPosition(page, 'review');
  expect(Math.abs(moved.x - home.x) + Math.abs(moved.y - home.y)).toBeGreaterThan(100);
  await expect(page.getByTestId('tidy-layout')).toBeEnabled();
  await shoot(page, 'untidy');
  await page.getByTestId('tidy-layout').click();
  await expect(page.getByTestId('tidy-layout')).toBeDisabled();
  await expect.poll(() => flowPosition(page, 'review')).toEqual(home);
  await shoot(page, 'tidy');
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(() => flowPosition(page, 'review')).toEqual(moved);

  // With reduced motion the blocks jump straight to their places (no glide).
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.getByTestId('tidy-layout').click();
  expect(await flowPosition(page, 'review')).toEqual(home);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
});

test('FR-6: the Author block, a When arrow and the flow in words', async ({ page }) => {
  await serve(page, graphDto());
  await open(page);
  // ADR-0038 §4: the Author block is a routing block in the Add block menu, once.
  await addBlock(page, 'Author');
  await expect(block(page, 'author')).toBeVisible();
  await expect(panel(page).getByTestId('node-panel')).toHaveAttribute('data-kind', 'author');
  await page.keyboard.press('Escape');
  await page.getByTestId('add-block').click();
  await expect(page.getByTestId('palette-author')).toHaveAttribute('aria-disabled', 'true');
  await page.keyboard.press('Escape');

  // From the change reviewer to the Author block, only When fits: it is made at once.
  await drag(page, 'review', 'author');
  const edge = panel(page).getByTestId('edge-panel');
  await expect(edge).toHaveAttribute('data-type', 'when');
  await expect(edge.getByTestId('when-event-review-rework')).toBeChecked();
  await expect(edge.getByTestId('when-receives')).toHaveAttribute('data-receiver', 'author');

  // The lead's playbook (ADR-0040, which replaced "Flow in words") lists the route as a step; the
  // lead decides the other failures by default.
  const playbook = page.getByTestId('playbook');
  await expect(playbook.locator('[data-testid="playbook-step"][data-routing="when"]')).toHaveCount(
    1,
  );
  await expect(
    playbook.locator('[data-testid="playbook-step"][data-routing="default"]').first(),
  ).toBeVisible();
});
