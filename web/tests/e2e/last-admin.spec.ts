// The organization never loses its last active administrator. Two
// administrators who disable or demote each other at the same moment: the
// server lets one through and refuses the other with 409. The Users page
// says that reason where the person acted, and nothing changes.
import { test, expect, type Page } from '@playwright/test';

const REASON = 'The last administrator cannot be removed.';

async function signIn(page: Page) {
  await page.goto('/login');
  await page.getByLabel('Email').fill('admin@visp.dev');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('heading', { name: 'Workspace overview' }).waitFor();
}
/** The demo server refuses every change to a user, as the server does to
 * the one that loses the race. */
const refuseUserChanges = (page: Page) =>
  page.route('**/src/api/mock.ts*', async (route) => {
    const response = await route.fetch();
    const text = (await response.text()).replace(
      'export function createMockTransport(',
      'function createOriginalMockTransport(',
    );
    await route.fulfill({
      response,
      body: `${text}
export function createMockTransport(options) {
  const original = createOriginalMockTransport(options);
  return async (path, init) => {
    if (/^\\/users\\/[^/?]+/.test(path) && ['PATCH', 'DELETE'].includes(init?.method))
      throw new ApiError('conflict', ${JSON.stringify(REASON)}, 409);
    return original(path, init);
  };
}`,
    });
  });

test.describe('the last administrator', () => {
  test('a refused disable says why; the confirmation stays and the person stays active', async ({
    page,
  }) => {
    await refuseUserChanges(page);
    await signIn(page);
    await page.getByRole('link', { name: 'Users', exact: true }).click();
    const row = page.getByRole('row').filter({ hasText: 'Jordan Lee' });
    await page.getByRole('button', { name: 'Actions for Jordan Lee' }).click();
    await page.getByRole('menuitem', { name: 'Disable', exact: true }).click();
    const dialog = page.getByRole('alertdialog').or(page.getByRole('dialog'));
    await dialog
      .getByRole('button', { name: 'Disable user', exact: true })
      .click();
    await expect(page.getByText(REASON)).toBeVisible();
    await expect(dialog).toHaveAccessibleName('Disable this user?');
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(row).toContainText('Active');
  });

  test('a refused save says why in the form', async ({ page }) => {
    await refuseUserChanges(page);
    await signIn(page);
    await page.getByRole('link', { name: 'Users', exact: true }).click();
    await page.getByRole('button', { name: 'Actions for Jordan Lee' }).click();
    await page.getByRole('menuitem', { name: 'Edit', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('switch', { name: 'Disabled' }).click();
    await dialog.getByRole('button', { name: 'Save user' }).click();
    await expect(dialog.getByText(REASON)).toBeVisible();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(
      page.getByRole('row').filter({ hasText: 'Jordan Lee' }),
    ).toContainText('Active');
  });
});
