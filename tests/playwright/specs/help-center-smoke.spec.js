import { expect } from '@playwright/test';
import { SELECTORS } from '../helpers/index.js';
import { localTest as smoke } from '../helpers/local-environment.js';

const icon = '#wp-admin-bar-help-center .ab-item svg';

async function open(page) {
  await page.locator(icon).click();
  await expect(page.locator(SELECTORS.helpCenterModal)).toBeVisible();
}

if (process.env.PLUGIN_ID === 'bluehost') {
  smoke.describe('Help Center smoke', { tag: '@env-local' }, () => {
    smoke.use({ serviceWorkers: 'block' });

    smoke('shows the Help Center icon in the admin bar', async ({ dashboard: { page } }) => {
      await expect(page.locator(icon)).toBeVisible();
    });

    smoke('opens the Help Center panel from the admin bar', async ({ dashboard: { page } }) => {
      await open(page);
    });

    smoke('shows the Help Center footer and CTA with a non-empty link', async ({ dashboard: { page } }) => {
      await open(page);
      await expect(page.locator(SELECTORS.footer)).toBeVisible();
      await expect(page.locator(SELECTORS.ctaContainer)).toBeVisible();
      const link = page.locator(SELECTORS.ctaButton);
      await expect(link).toBeVisible();
      await expect(link).toHaveAttribute('href', /\S/);
    });

    smoke('closes the Help Center panel with its close button', async ({ dashboard: { page } }) => {
      await open(page);
      await page.locator(SELECTORS.closeButton).click();
      await expect(page.locator(SELECTORS.helpCenterModal)).toBeHidden();
    });
  });
}
