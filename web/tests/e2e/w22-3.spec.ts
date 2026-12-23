// W22.3: the console. Each test fails on the code before its fix, except
// the guard test (W2), which proves a guard that had no test.
import { test, expect, type Page } from '@playwright/test';
import { installAuditTransport, type AuditFault } from './audit-transport';

const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const POSTGRES = id(101); // orders-replica
async function signIn(page: Page) {
  await page.goto('/login');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('heading', { name: 'Workspace overview' }).waitFor();
}
async function go(page: Page, path: string) {
  await page.evaluate((path) => {
    history.pushState({}, '', path);
    dispatchEvent(new PopStateEvent('popstate'));
  }, path);
}
const fault = (page: Page, value: AuditFault) =>
  page.evaluate((value) => {
    window.__uiAuditFault = value;
  }, value);
const release = (page: Page) =>
  page.evaluate(() => {
    window.__uiAuditFault = undefined;
  });
const editor = (page: Page) =>
  page.getByRole('textbox', { name: 'SQL editor' });
const STARTER =
  'SELECT "id", "name", "email", "created_at"FROM "public"."users"LIMIT 10;';
/** The console of orders-replica with its starter query in the editor. */
async function open(page: Page) {
  await installAuditTransport(page);
  await signIn(page);
  await go(page, `/console?cluster_id=${POSTGRES}`);
  await expect(editor(page)).toHaveText(STARTER, { timeout: 20_000 });
}
const run = (page: Page) =>
  page.getByRole('button', { name: 'Run on production' }).click();
/** The next run fails with this answer of the gateway. */
const failWith = (page: Page, answer: NonNullable<AuditFault['answer']>) =>
  fault(page, { path: `/clusters/${POSTGRES}/query`, kind: 'answer', answer });
const failed = (page: Page) => page.locator('.query-failed');
const SYNTAX = {
  code: 'upstream',
  message: 'syntax error at or near "FORM"',
  status: 502,
  details: { reason: 'database' },
};
async function saveFavorite(page: Page, name: string) {
  await page.getByRole('button', { name: 'Save favorite' }).click();
  await page.getByLabel('Favorite name').fill(name);
  await page
    .getByRole('dialog')
    .getByRole('button', { name: 'Save favorite' })
    .click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
}

test.describe('W22.3 the console', () => {
  test('a stale failure offers no Request approval for other SQL', async ({
    page,
  }) => {
    await open(page);
    await failWith(page, {
      code: 'approval_required',
      message: 'This statement needs an approval.',
      status: 403,
    });
    await run(page);
    await expect(
      failed(page).getByRole('button', { name: 'Request approval' }),
    ).toBeVisible();
    await editor(page).click();
    await page.keyboard.press('End');
    await page.keyboard.type(' -- edited');
    await expect(failed(page)).toContainText('before your edit');
    await expect(
      failed(page).getByRole('button', { name: 'Request approval' }),
    ).toHaveCount(0);
    // Nor does it ask for one in words.
    await expect(failed(page)).not.toContainText('Ask for approval');
  });

  test('an emptied editor is not told to run the new SQL', async ({ page }) => {
    await open(page);
    await failWith(page, SYNTAX);
    await run(page);
    await expect(failed(page)).toBeVisible();
    await editor(page).click();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.press('Backspace');
    await expect(failed(page)).not.toContainText('Run the new SQL');
    await expect(failed(page)).toContainText('since cleared');
  });

  test('a short message is not a keyboard stop', async ({ page }) => {
    await open(page);
    await failWith(page, SYNTAX);
    await run(page);
    const detail = failed(page).locator('.query-failed-detail');
    await expect(detail).toBeVisible();
    await expect(detail).not.toHaveAttribute('tabindex');
  });

  test('a restored favorite starts without the last failure', async ({
    page,
  }) => {
    await open(page);
    await saveFavorite(page, 'Users');
    await failWith(page, SYNTAX);
    await run(page);
    await expect(failed(page)).toBeVisible();
    await release(page);
    await page.getByRole('button', { name: /^Favorites/ }).click();
    await page.getByRole('button', { name: 'Restore into tab' }).click();
    await expect(failed(page)).toHaveCount(0);
  });

  test('a new tab made from the editor is empty, with the starter known', async ({
    page,
  }) => {
    await open(page);
    await editor(page).click();
    await page.keyboard.press('Control+Alt+t');
    await expect(page.getByRole('tab', { name: 'Query 2' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    // The placeholder is drawn only while the editor is empty.
    const placeholder = page.locator('.cm-placeholder');
    await expect(placeholder).toBeVisible();
    // Nothing lands in it later either.
    await page.waitForTimeout(500);
    await expect(placeholder).toBeVisible();
  });

  test('a new tab made from the editor is the person’s', async ({ page }) => {
    await installAuditTransport(page);
    await signIn(page);
    await fault(page, { path: `/clusters/${POSTGRES}/schema`, kind: 'hold' });
    await go(page, `/console?cluster_id=${POSTGRES}`);
    await expect(editor(page)).toBeVisible({ timeout: 20_000 });
    await editor(page).click();
    await page.keyboard.press('Control+Alt+t');
    await expect(page.getByRole('tab', { name: 'Query 2' })).toBeVisible();
    await release(page);
    await expect(page.locator('.schema-table').first()).toBeVisible();
    await page.keyboard.type('-- mine');
    await expect(editor(page)).toHaveText('-- mine');
  });

  test('each tab keeps its own undo', async ({ page }) => {
    await open(page);
    await editor(page).click();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type('SELECT 1');
    await page.getByRole('button', { name: 'New query tab' }).click();
    await editor(page).click();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type('SELECT 2');
    await page.getByRole('tab', { name: 'Query 1' }).click();
    await expect(editor(page)).toHaveText('SELECT 1');
    await editor(page).click();
    // Undo in this tab gives back this tab's text before the typing.
    await page.keyboard.press('ControlOrMeta+z');
    await expect(editor(page)).toHaveText(STARTER);
    // The other tab still holds its own text, and its own undo.
    await page.getByRole('tab', { name: 'Query 2' }).click();
    await expect(editor(page)).toHaveText('SELECT 2');
    await editor(page).click();
    await page.keyboard.press('ControlOrMeta+z');
    await expect(editor(page)).toHaveText(STARTER);
    // Nothing of the other tab is left to undo here.
    await page.keyboard.press('ControlOrMeta+z');
    await page.waitForTimeout(200);
    await expect(editor(page)).toHaveText(STARTER);
  });

  test('without a schema the editor does not ask to pick a table', async ({
    page,
  }) => {
    await installAuditTransport(page);
    await signIn(page);
    await fault(page, { path: `/clusters/${POSTGRES}/schema`, kind: 'error' });
    await go(page, `/console?cluster_id=${POSTGRES}`);
    await expect(
      page.getByRole('complementary', { name: 'Schema panel' }),
    ).toContainText('Database connection refused', { timeout: 20_000 });
    const hint = page.locator('.cm-placeholder');
    await expect(hint).toContainText('Write a query here');
    await expect(hint).not.toContainText('pick a table');
  });

  test('a link to an unknown cluster says so', async ({ page }) => {
    await signIn(page);
    await go(page, `/console?cluster_id=${id(99999)}`);
    await expect(
      page.getByRole('heading', { name: 'This cluster is not in your list' }),
    ).toBeVisible({ timeout: 20_000 });
  });

  test('Remove on a favorite asks first', async ({ page }) => {
    await open(page);
    await saveFavorite(page, 'Keep me');
    await page.getByRole('button', { name: /^Favorites/ }).click();
    await page.getByRole('button', { name: 'Remove', exact: true }).click();
    const confirm = page.getByRole('dialog', { name: 'Remove this favorite?' });
    await expect(confirm).toBeVisible();
    await expect(confirm.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await confirm.getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByText('Keep me')).toBeVisible();
  });

  test('a confirmed Remove removes it, and the focus stays in the drawer', async ({
    page,
  }) => {
    await open(page);
    await saveFavorite(page, 'First');
    await saveFavorite(page, 'Second');
    await page.getByRole('button', { name: /^Favorites/ }).click();
    const drawer = page.getByRole('region', { name: 'Local favorites' });
    await drawer
      .getByRole('button', { name: 'Remove', exact: true })
      .first()
      .click();
    await page
      .getByRole('dialog', { name: 'Remove this favorite?' })
      .getByRole('button', { name: 'Remove favorite' })
      .click();
    await expect(drawer.getByText('First', { exact: true })).toHaveCount(0);
    await expect(drawer.getByText('Second', { exact: true })).toBeVisible();
    await expect(
      page.getByText('“First” was removed from this browser'),
    ).toBeVisible();
    // On the next favorite's row.
    await expect(
      drawer.getByRole('button', { name: 'Restore into tab' }),
    ).toBeFocused();
    // The last one: on the drawer's search.
    await drawer.getByRole('button', { name: 'Remove', exact: true }).click();
    await page
      .getByRole('dialog', { name: 'Remove this favorite?' })
      .getByRole('button', { name: 'Remove favorite' })
      .click();
    await expect(drawer.getByText('Second', { exact: true })).toHaveCount(0);
    await expect(drawer.getByLabel('Search query library')).toBeFocused();
    await expect(drawer.getByText('Nothing here yet')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(
      page.getByRole('button', { name: /^Favorites \(0\)/ }),
    ).toHaveCount(1);
  });

  test('a search with no favorite offers Clear search', async ({ page }) => {
    await open(page);
    await saveFavorite(page, 'Users');
    await page.getByRole('button', { name: /^Favorites/ }).click();
    await page.getByLabel('Search query library').fill('nothing like this');
    await page.getByRole('button', { name: 'Clear search' }).click();
    await expect(
      page
        .getByRole('region', { name: 'Local favorites' })
        .getByText('Users', { exact: true }),
    ).toBeVisible();
  });

  test('the running query’s Cancel is neutral, not a risk', async ({
    page,
  }) => {
    await open(page);
    await fault(page, { path: `/clusters/${POSTGRES}/query`, kind: 'hold' });
    await run(page);
    const cancel = page
      .locator('.preflight-row')
      .getByRole('button', { name: 'Cancel' });
    await expect(cancel).toBeVisible();
    await expect(cancel).not.toHaveClass(/danger/);
    await release(page);
  });

  test('the history drawer says when, as History does', async ({ page }) => {
    await open(page);
    await run(page);
    await expect(
      page.getByRole('grid', { name: 'Query results' }),
    ).toBeVisible();
    await page.getByRole('button', { name: 'History', exact: true }).click();
    const drawer = page.getByRole('region', { name: 'Inline query history' });
    await expect(drawer.locator('time').first()).toHaveText(
      /Just now|ago|Today/,
    );
  });

  test('W2: Query top 100 before the policy lands keeps its SQL', async ({
    page,
  }) => {
    await installAuditTransport(page);
    await signIn(page);
    await fault(page, { path: `/clusters/${POSTGRES}/policy`, kind: 'hold' });
    await go(page, `/console?cluster_id=${POSTGRES}`);
    await expect(page.locator('.schema-table').first()).toBeVisible({
      timeout: 20_000,
    });
    // Not from the editor: the tab is not engaged by focus.
    await page
      .locator('.schema-table > summary')
      .filter({ hasText: 'users' })
      .hover();
    await page
      .getByRole('button', { name: 'Query users top 100', exact: true })
      .click();
    const top = 'SELECT * FROM "public"."users" LIMIT 100;';
    await expect(editor(page)).toHaveText(top);
    await release(page);
    // The policy has landed when the run button can run.
    await expect(
      page.getByRole('button', { name: 'Run on production' }),
    ).toBeEnabled();
    await page.waitForTimeout(300);
    await expect(editor(page)).toHaveText(top);
  });
});
