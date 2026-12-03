// Defects found by the 0.2.3 console sweep; each test fails without its fix.
import { test, expect, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { installAuditTransport, type AuditFault } from './audit-transport';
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

const PRODUCTION = '00000000-0000-4000-8000-000000000100'; // MySQL
const POSTGRES = '00000000-0000-4000-8000-000000000101'; // orders-replica
async function signIn(page: Page, email?: string) {
  await page.goto('/login');
  if (email) await page.getByLabel('Email', { exact: true }).fill(email);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('heading', { name: 'Workspace overview' }).waitFor();
}
async function go(page: Page, path: string) {
  await page.evaluate((path) => {
    history.pushState({}, '', path);
    dispatchEvent(new PopStateEvent('popstate'));
  }, path);
}
/** Calls the (mock) API as the signed-in person. */
const api = <T = unknown>(page: Page, path: string, init?: RequestInit) =>
  page.evaluate(
    async ({ path, init }) => {
      const modulePath = '/src/api/client.ts';
      const client = await import(modulePath);
      return client.request(path, init);
    },
    { path, init },
  ) as Promise<T>;
const put = (body: unknown): RequestInit => ({
  method: 'PUT',
  body: JSON.stringify(body),
});
const editor = (page: Page) =>
  page.getByRole('textbox', { name: 'SQL editor' });

/** Makes the mock answer `path` with a fault until `release`. */
const fault = (page: Page, value: AuditFault) =>
  page.evaluate((value) => {
    window.__uiAuditFault = value;
  }, value);
const release = (page: Page) =>
  page.evaluate(() => {
    window.__uiAuditFault = undefined;
  });
const placeholder = (page: Page) => page.locator('.cm-placeholder');
/** The SQL in the editor, without the drawn placeholder. */
const sqlOf = (page: Page) =>
  editor(page).evaluate((element) => {
    const copy = element.cloneNode(true) as Element;
    copy.querySelectorAll('.cm-placeholder').forEach((hint) => hint.remove());
    return copy.textContent;
  });
const expectEmpty = (page: Page) => expect.poll(() => sqlOf(page)).toBe('');
/** The schema panel has drawn its tables, so the console has the schema. */
const schemaShown = (page: Page) =>
  expect(page.locator('.schema-table').first()).toBeVisible();
const blockEverything = async (page: Page, cluster = PRODUCTION) => {
  const policy = await api<Record<string, unknown>>(
    page,
    `/clusters/${cluster}/policy`,
  );
  await api(
    page,
    `/clusters/${cluster}/policy`,
    put({ ...policy, blocked_tables: ['*'] }),
  );
};
const MYSQL_STARTER =
  'SELECT `id`, `name`, `email`, `created_at`FROM `commerce`.`users`LIMIT 10;';
const POSTGRES_STARTER =
  'SELECT "id", "name", "email", "created_at"FROM "public"."users"LIMIT 10;';

test.describe('D03: the console starts with a query that can run', () => {
  test("MySQL: a new tab reads the database's first table", async ({
    page,
  }) => {
    await signIn(page);
    await go(page, `/console?cluster_id=${PRODUCTION}`);
    await expect(editor(page)).toHaveText(MYSQL_STARTER);
    await expect(editor(page)).not.toContainText('ORDER BY created_at');
  });
  test('PostgreSQL: the starter reads public and runs', async ({ page }) => {
    await signIn(page);
    await go(page, `/console?cluster_id=${POSTGRES}`);
    await expect(editor(page)).toHaveText(POSTGRES_STARTER);
    const run = page.getByRole('button', { name: 'Run on production' });
    await expect(run).toBeEnabled();
    await run.click();
    await expect(page.getByRole('grid')).toBeVisible();
  });
  test('it skips a table the policy blocks', async ({ page }) => {
    await signIn(page);
    const policy = await api<Record<string, unknown>>(
      page,
      `/clusters/${PRODUCTION}/policy`,
    );
    await api(
      page,
      `/clusters/${PRODUCTION}/policy`,
      put({ ...policy, blocked_tables: ['users'] }),
    );
    await go(page, `/console?cluster_id=${PRODUCTION}`);
    await expect(editor(page)).toContainText('FROM `commerce`.`orders`');
  });
  test('when the policy blocks every table, the hint says so', async ({
    page,
  }) => {
    await signIn(page);
    await blockEverything(page);
    await go(page, `/console?cluster_id=${PRODUCTION}`);
    await schemaShown(page);
    await expect(placeholder(page)).toContainText(
      'The policy blocks every table in this database.',
    );
    await expect(placeholder(page)).not.toContainText('pick a table');
    await expectEmpty(page);
  });
  test('while the schema loads the editor is empty, and a typed draft stays', async ({
    page,
  }) => {
    await installAuditTransport(page);
    await signIn(page);
    await fault(page, { path: `/clusters/${POSTGRES}/schema`, kind: 'hold' });
    await go(page, `/console?cluster_id=${POSTGRES}`);
    await expect(
      page.getByRole('button', { name: 'Run on production' }),
    ).toBeVisible();
    await expectEmpty(page);
    await expect(placeholder(page)).toContainText('Write a query here');
    await editor(page).fill('SELECT 1 AS mine');
    await release(page);
    await schemaShown(page);
    await expect(editor(page)).toHaveText('SELECT 1 AS mine');
  });
  test('when the schema cannot be read, the editor is empty with the hint', async ({
    page,
  }) => {
    await installAuditTransport(page);
    await signIn(page);
    await fault(page, { path: `/clusters/${POSTGRES}/schema`, kind: 'error' });
    await go(page, `/console?cluster_id=${POSTGRES}`);
    await expect(
      page.getByRole('complementary', { name: 'Schema panel' }),
    ).toContainText('Database connection refused');
    await expectEmpty(page);
    await expect(placeholder(page)).toContainText('Write a query here');
  });
  test('when the policy cannot be read, no starter is offered', async ({
    page,
  }) => {
    await installAuditTransport(page);
    await signIn(page);
    await fault(page, {
      path: `/clusters/${PRODUCTION}/policy`,
      kind: 'error',
    });
    await go(page, `/console?cluster_id=${PRODUCTION}`);
    await schemaShown(page);
    // Both reads of the policy (one retry) have failed by now.
    await page.waitForTimeout(1500);
    await expectEmpty(page);
    await expect(placeholder(page)).toContainText('Write a query here');
  });
  test('a starter never lands in an editor the person is in', async ({
    page,
  }) => {
    await installAuditTransport(page);
    await signIn(page);
    await fault(page, { path: `/clusters/${POSTGRES}/schema`, kind: 'hold' });
    await go(page, `/console?cluster_id=${POSTGRES}`);
    await editor(page).click();
    await release(page);
    await schemaShown(page);
    await page.keyboard.type('-- typed after');
    await expect(editor(page)).toHaveText('-- typed after');
  });
  test('a tab made while loading gets the starter after a remount', async ({
    page,
  }) => {
    await installAuditTransport(page);
    await signIn(page);
    await fault(page, { path: `/clusters/${POSTGRES}/schema`, kind: 'hold' });
    await go(page, `/console?cluster_id=${POSTGRES}`);
    await expect(placeholder(page)).toBeVisible();
    await page.waitForTimeout(700); // the drafts are saved
    await go(page, '/overview');
    await release(page);
    await go(page, `/console?cluster_id=${POSTGRES}`);
    await expect(editor(page)).toHaveText(POSTGRES_STARTER);
  });
  test('an emptied tab stays empty and drafts survive per cluster', async ({
    page,
  }) => {
    await signIn(page);
    await go(page, `/console?cluster_id=${PRODUCTION}`);
    await expect(editor(page)).toHaveText(MYSQL_STARTER);
    await editor(page).click();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.press('Backspace');
    await expectEmpty(page);
    await page.getByRole('button', { name: 'New query tab' }).click();
    await editor(page).fill('SELECT 42 AS mine');
    await go(page, `/console?cluster_id=${POSTGRES}`);
    await expect(editor(page)).toHaveText(POSTGRES_STARTER);
    await go(page, `/console?cluster_id=${PRODUCTION}`);
    await expect(editor(page)).toHaveText('SELECT 42 AS mine');
    await page.getByRole('tab', { name: 'Query 1' }).click();
    await schemaShown(page);
    await expectEmpty(page);
    await expect(placeholder(page)).toBeVisible();
  });
  test('undo right after the starter does not empty the editor', async ({
    page,
  }) => {
    await installAuditTransport(page);
    await signIn(page);
    await fault(page, { path: `/clusters/${POSTGRES}/schema`, kind: 'hold' });
    await go(page, `/console?cluster_id=${POSTGRES}`);
    await expect(placeholder(page)).toBeVisible();
    await release(page);
    await expect(editor(page)).toHaveText(POSTGRES_STARTER);
    await editor(page).click();
    await page.keyboard.press('ControlOrMeta+z');
    await expect(editor(page)).toHaveText(POSTGRES_STARTER);
    // A new tab starts with the starter too; undo there never brings back
    // the text of the tab before it.
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type('SELECT 1');
    await page.getByRole('button', { name: 'New query tab' }).click();
    await expect(editor(page)).toHaveText(POSTGRES_STARTER);
    await editor(page).click();
    await page.keyboard.press('ControlOrMeta+z');
    await page.keyboard.press('ControlOrMeta+z');
    await expect(editor(page)).toHaveText(POSTGRES_STARTER);
    await page.getByRole('tab', { name: /^Query 1/ }).click();
    await expect(editor(page)).toHaveText('SELECT 1');
  });
  for (const scheme of ['light', 'dark'] as const)
    test(`the hint wraps at 390 px and is legible (${scheme})`, async ({
      page,
    }) => {
      await page.addInitScript((theme) => {
        localStorage.setItem('vda.theme', theme);
      }, scheme);
      await page.setViewportSize({ width: 390, height: 844 });
      await signIn(page);
      await blockEverything(page);
      await go(page, `/console?cluster_id=${PRODUCTION}`);
      await expect(placeholder(page)).toContainText('every table');
      await expect(page.locator('html')).toHaveAttribute('data-theme', scheme);
      const scroller = page.locator('.console-editor .cm-scroller');
      const size = await scroller.evaluate((element) => ({
        scroll: element.scrollWidth,
        client: element.clientWidth,
      }));
      expect(size.scroll).toBeLessThanOrEqual(size.client);
      const box = await placeholder(page).boundingBox();
      const frame = await scroller.boundingBox();
      expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(
        (frame?.x ?? 0) + (frame?.width ?? 0),
      );
      // Over the active line, the darker of the editor's two backgrounds.
      const ratio = await page.evaluate(() => {
        const hint = document.querySelector('.cm-placeholder')!;
        const line = hint.closest('.cm-line')!;
        const rgb = (value: string) =>
          (value.match(/[\d.]+/g) ?? []).slice(0, 3).map(Number);
        const luminance = (value: string) => {
          const [r, g, b] = rgb(value).map((c) => {
            const s = c / 255;
            return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
          });
          return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
        };
        const fore = luminance(getComputedStyle(hint).color);
        const back = luminance(getComputedStyle(line).backgroundColor);
        const [light, dark] = fore > back ? [fore, back] : [back, fore];
        return {
          ratio: (light + 0.05) / (dark + 0.05),
          line: line.classList.contains('cm-activeLine'),
          background: getComputedStyle(line).backgroundColor,
        };
      });
      expect(ratio.line).toBe(true);
      expect(ratio.background).not.toBe('rgba(0, 0, 0, 0)');
      expect(ratio.ratio).toBeGreaterThanOrEqual(4.5);
      const axe = await new AxeBuilder({ page })
        .include('.console-editor')
        .withTags(['wcag2aa'])
        .analyze();
      expect(axe.violations).toEqual([]);
    });
});
