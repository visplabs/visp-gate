// I6: History filters by kind of run (query, dry run, approved write) on
// the server (`GET /history?kind=`), like its other filters: the choice is
// in the address, it narrows what is loaded, and so what the CSV export
// holds; Clear filters takes it away.
import { test, expect, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';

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
/** The demo history holds plain queries only. As the server would, a read
 * with `kind=` answers rows of that kind: here the first rows of the
 * history, given that kind, so each kind has rows to show. Every History
 * read is recorded in `window.historyReads`. */
const withKinds = (page: Page) =>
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
    if (!path.startsWith('/history')) return original(path, init);
    (window.historyReads ??= []).push(path);
    const url = new URL(path, 'http://x');
    const kinds = url.searchParams.get('kind')?.split(',');
    url.searchParams.delete('kind');
    const value = await original(url.pathname + url.search, init);
    if (!kinds || kinds.includes('query')) return value;
    const counts = { dry_run: 3, approved_write: 2 };
    return {
      ...value,
      items: kinds.flatMap((kind) =>
        value.items.slice(0, counts[kind] ?? 0).map((row) => ({ ...row, id: row.id + kind, kind })),
      ),
      next_cursor: null,
    };
  };
}`,
    });
  });
const reads = (page: Page) =>
  page.evaluate(
    () => (window as unknown as { historyReads?: string[] }).historyReads ?? [],
  );
const rows = (page: Page) =>
  page.locator('.history-table tbody tr:not(.day-heading)');

test.describe('I6 History kind filter', () => {
  test('choosing a kind asks the server, keeps it in the address and narrows the rows', async ({
    page,
  }) => {
    await withKinds(page);
    await signIn(page);
    await go(page, '/history');
    await rows(page).first().waitFor();
    const all = await rows(page).count();
    expect(all).toBeGreaterThan(3);
    expect((await reads(page)).at(-1)).not.toMatch(/kind=/);
    const kind = page.getByRole('combobox', { name: 'Kind of run' });
    await expect(kind).toHaveText(/All kinds/);
    await kind.click();
    await page.getByRole('option', { name: 'Dry runs', exact: true }).click();
    await expect(page).toHaveURL(/[?&]kind=dry_run(&|$)/);
    await expect(rows(page)).toHaveCount(3);
    for (const row of await rows(page).all())
      await expect(row.locator('.history-kind')).toHaveText('Dry run');
    expect((await reads(page)).at(-1)).toMatch(/[?&]kind=dry_run(&|$)/);
    await expect(
      page.getByRole('status').filter({ hasText: 'loaded' }),
    ).toContainText('3 matching of 3 loaded queries');
    // Another kind, then all kinds again.
    await kind.click();
    await page
      .getByRole('option', { name: 'Approved writes', exact: true })
      .click();
    await expect(page).toHaveURL(/[?&]kind=approved_write(&|$)/);
    await expect(rows(page)).toHaveCount(2);
    await kind.click();
    await page.getByRole('option', { name: 'All kinds', exact: true }).click();
    await expect(page).not.toHaveURL(/kind=/);
    // The whole list again (the read without a kind, as first loaded).
    await expect(rows(page)).toHaveCount(all);
    await expect(rows(page).locator('.history-kind')).toHaveCount(0);
  });

  test('an address with a kind opens with it chosen, and Clear filters takes it away', async ({
    page,
  }) => {
    await withKinds(page);
    await signIn(page);
    await go(page, '/history?kind=approved_write');
    await expect(rows(page)).toHaveCount(2);
    await expect(
      page.getByRole('combobox', { name: 'Kind of run' }),
    ).toHaveText(/Approved writes/);
    expect((await reads(page)).at(-1)).toMatch(/[?&]kind=approved_write(&|$)/);
    // Plain queries: the server's own word for them.
    await go(page, '/history?kind=query');
    await expect(
      page.getByRole('combobox', { name: 'Kind of run' }),
    ).toHaveText(/Queries/);
    expect((await reads(page)).at(-1)).toMatch(/[?&]kind=query(&|$)/);
    // A filter that matches nothing offers to clear the filters; the kind
    // goes with them.
    await go(page, '/history?kind=approved_write&status=cancelled');
    await page.getByRole('button', { name: 'Clear filters' }).click();
    await expect(page).not.toHaveURL(/kind=/);
    await expect(
      page.getByRole('combobox', { name: 'Kind of run' }),
    ).toHaveText(/All kinds/);
  });

  test('a kind with no runs is a filter: it says so and Clear filters brings them back', async ({
    page,
  }) => {
    // The plain demo server: its history holds no dry runs.
    await signIn(page);
    await go(page, '/history');
    const first = rows(page).first();
    await first.waitFor();
    const id = await first.getAttribute('data-entry');
    await go(page, '/history?kind=dry_run');
    await expect(
      page.getByRole('heading', { name: 'No queries match these filters' }),
    ).toBeVisible();
    await page.getByRole('button', { name: 'Clear filters' }).click();
    await expect(page).not.toHaveURL(/kind=/);
    await expect(rows(page).first()).toBeVisible();
    // A linked query the kind hides: the note blames the filters, and its
    // Clear filters shows the query.
    await go(page, `/history?kind=dry_run&entry=${id}`);
    await expect(page.locator('.linked-note')).toContainText(
      'hidden by the filters',
    );
    await page
      .locator('.linked-note')
      .getByRole('button', { name: 'Clear filters' })
      .click();
    await expect(page).not.toHaveURL(/kind=/);
    await expect(page.locator(`tr[data-entry="${id}"]`).first()).toBeVisible();
  });

  test('a kind the server does not know is not sent', async ({ page }) => {
    await withKinds(page);
    await signIn(page);
    await go(page, '/history?kind=everything');
    await rows(page).first().waitFor();
    expect((await reads(page)).at(-1)).not.toMatch(/kind=/);
    await expect(
      page.getByRole('combobox', { name: 'Kind of run' }),
    ).toHaveText(/All kinds/);
  });

  test('the CSV export holds the rows of the chosen kind only', async ({
    page,
  }) => {
    await withKinds(page);
    await signIn(page);
    await go(page, '/history?kind=dry_run');
    await expect(rows(page)).toHaveCount(3);
    const download = page.waitForEvent('download');
    await page
      .getByRole('button', { name: 'Export loaded rows as CSV' })
      .click();
    const csv = await readFile(await (await download).path(), 'utf8');
    // The kind column (every cell is quoted): three dry runs and nothing
    // else.
    expect(csv.match(/,"dry_run",/g)).toHaveLength(3);
    expect(csv).not.toMatch(/,"(query|approved_write)",/);
  });
});
