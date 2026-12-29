import { expect } from '@playwright/test';
import { answer, history, query, tooltipAnswer, tooltipId, tooltipTitle } from '../fixtures/responses.js';
import { SELECTORS, searchInHelpCenter } from '../helpers/index.js';
import { localTest as test } from '../helpers/local-environment.js';

async function open(page) {
  await page.locator('#wp-admin-bar-help-center .ab-item svg').click();
  await expect(page.locator(SELECTORS.helpCenterModal)).toBeVisible();
}

async function search(page) {
  await open(page);
  await searchInHelpCenter(page, query);
  await expect(page.locator(SELECTORS.questionBlock)).toContainText(`"${query}"`);
  const result = page.locator(SELECTORS.helpCenterModal).locator(SELECTORS.resultBlock).filter({ hasText: answer });
  await expect(result).toBeVisible();
  await expect(result).toContainText(answer);
}

if (process.env.PLUGIN_ID === 'bluehost') {
  test.describe('Help Center local', { tag: '@env-local' }, () => {
    test.use({ serviceWorkers: 'block' });

    test.describe('search', () => {
      test.use({ scenario: 'search' });
      test('shows a search question and answer and saves its history', async ({ dashboard }) => {
        await search(dashboard.page);
        await dashboard.audit.waitFor('save', 1);
        expect(dashboard.history()).toEqual(history());
      });
    });

    test.describe('dislike', () => {
      test.use({ scenario: 'dislike' });
      test('shows the dislike screen and saves negative feedback in history', async ({ dashboard }) => {
        const { page, audit } = dashboard;
        await search(page);
        await audit.waitFor('save', 1);
        expect(dashboard.history()).toEqual(history());
        await page.locator(SELECTORS.feedbackButtonNo).click();
        await expect(page.locator(SELECTORS.dislikeFeedback)).toBeVisible();
        await audit.waitFor('save', 2);
        expect(dashboard.history()).toEqual(history(false));
        await audit.waitFor('feedback', 1);
      });
    });

    test.describe('tooltip', () => {
      test.use({ scenario: 'tooltip' });
      test('shows article information from the existing hidden tooltip trigger', async ({ dashboard }) => {
        const { page, audit } = dashboard;
        await open(page);
        const tooltip = page.locator(SELECTORS.tooltip);
        await expect(tooltip).toHaveCount(1);
        await expect(tooltip).toHaveCSS('display', 'none');
        await expect(tooltip).toHaveAttribute('data-post-id', tooltipId);
        await tooltip.dispatchEvent('click', { bubbles: true });
        await expect(page.locator(SELECTORS.questionBlock)).toContainText(tooltipTitle);
        await expect(page.locator(SELECTORS.resultBlock)).toContainText(tooltipAnswer);
        await audit.waitFor('tooltip', 1);
        expect(dashboard.history()).toEqual([]);
      });
    });
  });
}
