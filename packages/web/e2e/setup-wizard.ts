import { expect, type Locator } from '@playwright/test';

/**
 * The project setup wizard (ADR-0046 §13): Folder, Where it runs, Checks, Team, Approvals, Files,
 * Workflows, Lead. These helpers walk it by step number, so a spec names the step it wants.
 */
export const WIZARD_STEPS = 8;

/** Step numbers, to keep a spec readable. */
export const STEP = {
  source: 1,
  runs: 2,
  harness: 3,
  team: 4,
  approvals: 5,
  files: 6,
  workflows: 7,
  lead: 8,
} as const;

/** Press Next (which saves a saving step) and wait for the step number. */
export async function nextTo(wizard: Locator, step: number): Promise<void> {
  await wizard.getByRole('button', { name: 'Next' }).click();
  await expect(wizard).toContainText(`Step ${step} of ${WIZARD_STEPS}`);
}

/** Press "Skip this step" (nothing is sent) and wait for the step number. */
export async function skipTo(wizard: Locator, step: number): Promise<void> {
  await wizard.getByRole('button', { name: 'Skip this step' }).click();
  await expect(wizard).toContainText(`Step ${step} of ${WIZARD_STEPS}`);
}

/** From any step before Team, go forward to Team (steps 2 and 3 have nothing to save). */
export async function toTeam(wizard: Locator): Promise<void> {
  await expect(wizard).toContainText(`Step ${STEP.runs} of ${WIZARD_STEPS}`);
  await nextTo(wizard, STEP.harness);
  await nextTo(wizard, STEP.team);
}

/**
 * From Approvals on: Next to Files, skip Workflows and Lead (so the project keeps today's
 * defaults and no playbook is made), and finish.
 */
export async function finishKeepingDefaults(wizard: Locator): Promise<void> {
  await nextTo(wizard, STEP.files);
  await skipTo(wizard, STEP.workflows);
  await skipTo(wizard, STEP.lead);
  await wizard.getByRole('button', { name: 'Skip this step' }).click();
}
