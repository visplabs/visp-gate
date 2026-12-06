// E24: an administrator can delete an account that never signed in (an
// invitation made by mistake). An account that has signed in can only be
// disabled, as before. The server decides (DELETE /users/:id?permanent=true);
// the console offers the action only where it can succeed and names the
// person in the confirmation.
import { test, expect, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

async function signIn(page: Page) {
  await page.goto('/login');
  await page.getByLabel('Email').fill('admin@visp.dev');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('heading', { name: 'Workspace overview' }).waitFor();
}
/** Creates "Riley Park" (riley@visp.dev), who has never signed in. In the
 * same page: the demo server forgets everything on a reload. */
async function invite(page: Page) {
  await page.getByRole('link', { name: 'Users', exact: true }).click();
  await page.getByRole('button', { name: 'Create user' }).click();
  await page.getByLabel('Name', { exact: true }).fill('Riley Park');
  await page.getByLabel('Email', { exact: true }).fill('riley@visp.dev');
  await page
    .getByLabel('Initial password', { exact: true })
    .fill('strong-demo-password');
  await page
    .getByRole('dialog')
    .getByRole('button', { name: 'Create user' })
    .click();
  const row = page.getByRole('row').filter({ hasText: 'riley@visp.dev' });
  await expect(row).toBeVisible();
  await expect(row).toContainText('Never');
  return row;
}
/** The demo server answers, then `change` (JavaScript with `path`, `init`
 * and `value`) may replace its answer or throw. */
const answerWith = (page: Page, change: string) =>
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
    ${change}
    return original(path, init);
  };
}`,
    });
  });
const menu = (page: Page, name: string) =>
  page.getByRole('button', { name: `Actions for ${name}` });

test.describe('I5 delete a user who never signed in', () => {
  test('the confirmation names the person; the account and its row go, the audit names them', async ({
    page,
  }) => {
    // Every DELETE the page sends to the demo server, by path.
    await answerWith(
      page,
      `if (init?.method === 'DELETE') (globalThis.deletes ??= []).push(path);`,
    );
    await signIn(page);
    const row = await invite(page);
    await menu(page, 'Riley Park').click();
    await page
      .getByRole('menuitem', { name: 'Delete user', exact: true })
      .click();
    const dialog = page.getByRole('alertdialog').or(page.getByRole('dialog'));
    await expect(dialog).toHaveAccessibleName('Delete Riley Park?');
    await expect(dialog).toContainText('riley@visp.dev');
    await expect(dialog).toContainText('cannot be undone');
    const axe = await new AxeBuilder({ page })
      .include('[role="alertdialog"], [role="dialog"]')
      .withTags(['wcag2a', 'wcag2aa'])
      .analyze();
    expect(axe.violations.map((violation) => violation.id)).toEqual([]);
    // A destructive confirmation starts on Cancel.
    await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await dialog
      .getByRole('button', { name: 'Delete user', exact: true })
      .click();
    await expect(page.getByText('User deleted', { exact: true })).toBeVisible();
    await expect(row).toHaveCount(0);
    // One request, with the flag that deletes (not a plain disable).
    const deletes = await page.evaluate(
      () => (globalThis as { deletes?: string[] }).deletes,
    );
    expect(deletes).toHaveLength(1);
    expect(deletes?.[0]).toMatch(/^\/users\/[0-9a-f-]{36}\?permanent=true$/);
    // Its menu is gone: the focus goes to the search field, not the page.
    await expect(
      page.getByRole('textbox', { name: 'Search users' }),
    ).toBeFocused();
    await page.getByRole('link', { name: 'Audit log', exact: true }).click();
    const event = page.getByRole('row').filter({ hasText: 'user · delete' });
    await expect(event).toHaveCount(1);
    await expect(event).toContainText('riley@visp.dev');
  });

  test('an older event that recorded no email still names the deleted person', async ({
    page,
  }) => {
    // The server wrote user.create with empty details before: the demo
    // server answers in that older shape.
    await answerWith(
      page,
      `if (path.startsWith('/audit')) {
        const answer = await original(path, init);
        return {
          ...answer,
          items: answer.items.map((event) =>
            event.action === 'user.create' ? { ...event, details: {} } : event,
          ),
        };
      }`,
    );
    await signIn(page);
    await invite(page);
    await menu(page, 'Riley Park').click();
    await page
      .getByRole('menuitem', { name: 'Delete user', exact: true })
      .click();
    await page
      .getByRole('button', { name: 'Delete user', exact: true })
      .click();
    await expect(page.getByText('User deleted', { exact: true })).toBeVisible();
    await page.getByRole('link', { name: 'Audit log', exact: true }).click();
    const deleted = page.getByRole('row').filter({ hasText: 'user · delete' });
    await expect(deleted).toContainText('riley@visp.dev');
    const created = page
      .getByRole('row')
      .filter({ hasText: 'user · create' })
      .filter({ hasText: 'riley@visp.dev' });
    await expect(created).toHaveCount(1);
    // Named, not linked: the account is gone.
    await expect(
      created.getByRole('link', { name: 'riley@visp.dev' }),
    ).toHaveCount(0);
  });

  test('cancelling keeps the account; focus goes back to its menu', async ({
    page,
  }) => {
    await signIn(page);
    const row = await invite(page);
    await menu(page, 'Riley Park').focus();
    await page.keyboard.press('Enter');
    await page
      .getByRole('menuitem', { name: 'Delete user', exact: true })
      .waitFor();
    await page.keyboard.press('End');
    await expect(
      page.getByRole('menuitem', { name: 'Delete user', exact: true }),
    ).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.getByText('Delete Riley Park?')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByText('Delete Riley Park?')).toHaveCount(0);
    await expect(row).toBeVisible();
    await expect(menu(page, 'Riley Park')).toBeFocused();
  });

  test('a person who has signed in can be disabled, not deleted; your own account neither', async ({
    page,
  }) => {
    await signIn(page);
    await page.getByRole('link', { name: 'Users', exact: true }).click();
    await menu(page, 'Jordan Lee').click();
    await expect(
      page.getByRole('menuitem', { name: 'Disable', exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole('menuitem', { name: 'Delete user' }),
    ).toHaveCount(0);
    await page.keyboard.press('Escape');
    await menu(page, 'Alex Morgan').click();
    await expect(page.getByRole('menuitem')).toHaveText(['Edit']);
  });

  test('the server refuses: the account stays and the reason is said', async ({
    page,
  }) => {
    await answerWith(
      page,
      `if (init?.method === 'DELETE' && path.includes('permanent=true'))
        throw new ApiError('conflict', 'This person has signed in, so the account can only be disabled.', 409);`,
    );
    await signIn(page);
    const row = await invite(page);
    await menu(page, 'Riley Park').click();
    await page
      .getByRole('menuitem', { name: 'Delete user', exact: true })
      .click();
    await page
      .getByRole('button', { name: 'Delete user', exact: true })
      .click();
    await expect(
      page.getByText(
        'This person has signed in, so the account can only be disabled.',
      ),
    ).toBeVisible();
    // The confirmation stays open, so the person can cancel.
    const dialog = page.getByRole('alertdialog').or(page.getByRole('dialog'));
    await expect(dialog).toHaveAccessibleName('Delete Riley Park?');
    await expect(
      dialog.getByRole('button', { name: 'Delete user', exact: true }),
    ).toBeEnabled();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(row).toBeVisible();
  });

  test('while the list is read again after a delete, the confirmation stays busy', async ({
    page,
  }) => {
    // After the delete, every read of the demo server takes 1.5 s.
    await answerWith(
      page,
      `if (init?.method === 'DELETE') (globalThis.deletes ??= []).push(path);
      else if (globalThis.deletes) await new Promise((done) => setTimeout(done, 1500));`,
    );
    await signIn(page);
    const row = await invite(page);
    await menu(page, 'Riley Park').click();
    await page
      .getByRole('menuitem', { name: 'Delete user', exact: true })
      .click();
    const dialog = page.getByRole('alertdialog').or(page.getByRole('dialog'));
    await dialog
      .getByRole('button', { name: 'Delete user', exact: true })
      .click();
    await expect(page.getByText('User deleted', { exact: true })).toBeVisible();
    // Deleted, the list not yet read again: the dialog is open and busy.
    await expect(dialog).toHaveAccessibleName('Delete Riley Park?');
    const busy = dialog.getByRole('button', { name: 'Deleting…' });
    await expect(busy).toBeDisabled();
    await busy.click({ force: true });
    await expect(dialog).toHaveCount(0);
    await expect(row).toHaveCount(0);
    await expect(
      page.getByRole('textbox', { name: 'Search users' }),
    ).toBeFocused();
    const deletes = await page.evaluate(
      () => (globalThis as { deletes?: string[] }).deletes,
    );
    expect(deletes).toHaveLength(1);
    // The next confirmation starts ready, not busy.
    await invite(page);
    await menu(page, 'Riley Park').click();
    await page
      .getByRole('menuitem', { name: 'Delete user', exact: true })
      .click();
    await expect(
      dialog.getByRole('button', { name: 'Delete user', exact: true }),
    ).toBeEnabled();
  });
});
