// Defects found by the 0.2.3 console sweep; each test fails without its fix.
import { test, expect, type Page } from '@playwright/test';
const alertOf = (page: Page) => page.getByRole('alert');

test('D01: a wrong password shows and announces why sign-in failed', async ({
  page,
}) => {
  await page.goto('/login');
  await page.getByLabel('Password', { exact: true }).fill('not-the-password');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  const alert = alertOf(page);
  await expect(alert).toBeVisible();
  await expect(alert).toContainText('Invalid credentials');
  const box = await alert.boundingBox();
  expect(box?.height ?? 0).toBeGreaterThan(10);
});
