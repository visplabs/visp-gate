// W22: the non-blocking items that earlier reviews left over. Each test
// fails on the code before its fix.
import { test, expect, type Page } from '@playwright/test';
import { installAuditTransport, type AuditFault } from './audit-transport';

const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const PRODUCTION = id(100); // MySQL
const POSTGRES = id(101); // orders-replica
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
const consoleReady = (page: Page) =>
  expect(editor(page)).toBeVisible({ timeout: 20_000 });
const runAll = (page: Page, sqls: string[]) =>
  page.evaluate(
    async ({ cluster, sqls }) => {
      const modulePath = '/src/api/client.ts';
      const { request } = await import(modulePath);
      await Promise.all(
        sqls.map((sql) =>
          request(`/clusters/${cluster}/query`, {
            method: 'POST',
            body: JSON.stringify({ sql, query_id: crypto.randomUUID() }),
          }).catch(() => undefined),
        ),
      );
    },
    { cluster: PRODUCTION, sqls },
  );
const sixtyRuns = (page: Page) =>
  runAll(
    page,
    Array.from({ length: 60 }, (_, n) => `SELECT ${n + 1} AS n`),
  );
const historyToggles = (page: Page) =>
  page.locator('.history-table tbody button[aria-expanded]');
const mainScroll = (page: Page) =>
  page.evaluate(() => document.querySelector('main')!.scrollTop);
const focusedTag = (page: Page) =>
  page.evaluate(() => document.activeElement?.tagName ?? '');

test.describe('W22.1 History and the server', () => {
  test('a lock timeout in the console says another session holds the rows', async ({
    page,
  }) => {
    await installAuditTransport(page);
    await signIn(page);
    await go(page, `/console?cluster_id=${POSTGRES}`);
    await consoleReady(page);
    await expect(editor(page)).toContainText('LIMIT 10;', { timeout: 15_000 });
    await fault(page, {
      path: `/clusters/${POSTGRES}/query`,
      kind: 'answer',
      answer: {
        code: 'upstream',
        message: 'canceling statement due to lock timeout',
        status: 502,
        details: { reason: 'lock_timeout' },
      },
    });
    await page.getByRole('button', { name: 'Run on production' }).click();
    const failed = page.locator('.query-failed');
    await expect(failed).toContainText('Another session holds these rows');
    await expect(failed).toContainText('Nothing changed');
    await expect(
      failed.getByRole('button', { name: 'Run again' }),
    ).toBeVisible();
  });

  test('an approved write is in History as one, with who ran it', async ({
    page,
  }) => {
    await signIn(page);
    // The seeded request that the reviewer approved for the admin.
    await api(page, `/approvals/${id(801)}/execute`, { method: 'POST' });
    await go(page, '/history');
    const row = page.locator('.history-table tbody tr[data-entry]').first();
    await expect(row).toContainText('Approved write');
    await row.locator('button[aria-expanded]').click();
    const opened = page.locator('.history-expanded');
    await expect(opened).toContainText('Run by');
    await expect(
      opened.getByRole('link', { name: 'Open the approval' }),
    ).toHaveAttribute('href', `/approvals?id=${id(801)}`);
    // The server filter for runs that are not dry runs is honoured.
    const kinds = await api<{ items: { kind: string }[] }>(
      page,
      '/history?kind=dry_run&limit=200',
    );
    expect(kinds.items.every((item) => item.kind === 'dry_run')).toBe(true);
  });

  test('a Ctrl-click on "Link to query" does not stop a later arrival', async ({
    page,
    context,
  }) => {
    await signIn(page);
    await go(page, '/history');
    const first = historyToggles(page).first();
    await first.click();
    const rowId = await first
      .locator('xpath=ancestor::tr')
      .getAttribute('data-entry');
    const popup = context.waitForEvent('page');
    await page
      .getByRole('link', { name: 'Link to query' })
      .click({ modifiers: ['Control'] });
    await (await popup).close();
    await first.click();
    await expect(first).toHaveAttribute('aria-expanded', 'false');
    await page.evaluate(() => (document.activeElement as HTMLElement)?.blur());
    // Arriving at that query by its link opens it and focuses it.
    await go(page, `/history?entry=${rowId}`);
    await expect(first).toHaveAttribute('aria-expanded', 'true');
    await expect(first).toBeFocused();
  });

  test('Load more from the keyboard keeps the focus off the page', async ({
    page,
  }) => {
    await signIn(page);
    await sixtyRuns(page);
    await go(page, '/history');
    await expect(historyToggles(page)).toHaveCount(50);
    const more = page.getByRole('button', { name: 'Load more queries' });
    await more.focus();
    const tags: string[] = [];
    const watch = setInterval(() => {
      void focusedTag(page).then((tag) => tags.push(tag));
    }, 20);
    await page.keyboard.press('Enter');
    await expect(historyToggles(page)).not.toHaveCount(50);
    await page.waitForTimeout(200);
    clearInterval(watch);
    expect(tags).not.toContain('BODY');
    expect(await focusedTag(page)).not.toBe('BODY');
  });

  test('a failed Try again leaves the screen alone when a later read works', async ({
    page,
  }) => {
    await installAuditTransport(page);
    await page.clock.install();
    await page.setViewportSize({ width: 1440, height: 900 });
    await signIn(page);
    await sixtyRuns(page);
    await go(page, '/history');
    await expect(historyToggles(page)).toHaveCount(50);
    const readAgain = async () => {
      await page.clock.fastForward(20_000);
      await page.evaluate(() =>
        window.dispatchEvent(new Event('visibilitychange')),
      );
    };
    await fault(page, { path: '/history', kind: 'error' });
    await readAgain();
    const again = page.getByRole('button', { name: 'Try again' });
    await expect(async () => {
      await page.clock.fastForward(2000);
      await expect(again).toBeVisible({ timeout: 500 });
    }).toPass();
    // Try again fails too.
    await again.click();
    await expect(async () => {
      await page.clock.fastForward(2000);
      await expect(again).toBeEnabled({ timeout: 500 });
    }).toPass();
    // The person reads on, far down the rows.
    await page.evaluate(() => {
      const main = document.querySelector('main')!;
      main.scrollTop = main.scrollHeight;
    });
    const before = await mainScroll(page);
    expect(before).toBeGreaterThan(1000);
    await release(page);
    await readAgain();
    await expect(again).toHaveCount(0);
    await page.waitForTimeout(300);
    await expect(
      page.getByRole('status').filter({ hasText: 'loaded queries' }),
    ).not.toBeFocused();
    // The list loses only the error panel above it; the screen does not
    // jump to the top.
    expect(before - (await mainScroll(page))).toBeLessThan(300);
  });

  test('a long agent name stays within the Who column', async ({ page }) => {
    // The agent's owner. The agents' names are read again once they are
    // older than the cache allows.
    await page.clock.install();
    await signIn(page, 'member@visp.dev');
    await api(page, `/agents/${id(900)}`, {
      method: 'PATCH',
      body: JSON.stringify({
        name: 'averylongagentnamethatgoesonandonandonwithoutanyplacetobreakitatall',
      }),
    });
    await page.clock.fastForward(20_000);
    await go(page, '/history');
    const who = page
      .locator('.history-table td:nth-child(3) .history-who:has(.actor-badge)')
      .first();
    await expect(who).toContainText('averylongagentname');
    const width = await who.evaluate(
      (element) => element.getBoundingClientRect().width,
    );
    expect(width).toBeLessThanOrEqual(240);
  });

  test('at 390 an admin sees who ran a person’s row', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await signIn(page);
    await go(page, '/history');
    // A row of another person, not an agent's.
    const row = page
      .locator('.history-table tbody tr[data-entry]')
      .filter({ hasNotText: 'Agent' })
      .filter({ has: page.locator('td:nth-child(3)', { hasText: '@' }) })
      .first();
    await expect(row.locator('.history-phone-who')).toBeVisible();
    await expect(row.locator('.history-phone-who')).toContainText('@visp.dev');
  });
});
