import { expect, test } from '@playwright/test';

// Mobile layout smoke test + screenshots for visual review
// (written to test-results/screens/).
test('mobile layout fits the screen', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'RSVP' })).toBeVisible();
  await page.screenshot({ path: 'test-results/screens/mobile-search.png', fullPage: true });

  await page.getByLabel('Enter your first and last name').fill('Sanjay Mehta');
  await page.getByRole('button', { name: 'Find my invitation' }).click();
  await expect(page.getByRole('heading', { name: 'Welcome, The Mehta Family' })).toBeVisible();

  // No horizontal scrolling on a phone.
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(0);
  // Toggle buttons are comfortably tappable.
  const box = await page.locator('.nd-event').first().getByText('Attending', { exact: true }).first().boundingBox();
  expect(box!.height).toBeGreaterThanOrEqual(44);
  await page.screenshot({ path: 'test-results/screens/mobile-form.png', fullPage: true });
});
