// The date range of History and Audit is of days in the person's time zone,
// and the server reads `from` and `to` as UTC days. So the console asks for a
// day more on each side and leaves out what is not in the chosen days: at
// both edges, in the count, in the export and across pages.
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
/** History and Audit hold a row at each of `times` (newest first), named
 * after its place (row_0, row_1, …), and answer as the server does: whole
 * UTC days, then pages, here of `size` rows. Every read is recorded in
 * `window.listReads`. */
const withRows = (page: Page, times: string[], size: number) =>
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
    const list = /^\\/(history|audit)\\?/.exec(path)?.[1];
    if (!list) return original(path, init);
    (window.listReads ??= []).push(path);
    const query = new URL(path, 'http://x').searchParams;
    const from = query.get('from'), to = query.get('to');
    const [model] = (await original('/' + list + '?limit=1')).items;
    const rows = ${JSON.stringify(times)}
      .map((created_at, n) => ({
        ...model, id: 'row-' + n, created_at,
        ...(list === 'history'
          ? { sql: 'SELECT ' + n + ' AS row_' + n, status: 'ok' }
          : { action: 'edge.row_' + n }),
      }))
      .filter(({ created_at }) => {
        const day = created_at.slice(0, 10);
        return (!from || day >= from) && (!to || day <= to);
      });
    const start = Number(query.get('cursor') ?? 0), end = start + ${size};
    return {
      items: rows.slice(start, end),
      next_cursor: end < rows.length ? String(end) : null,
    };
  };
}`,
    });
  });
const reads = (page: Page) =>
  page.evaluate(() => (Reflect.get(window, 'listReads') as string[]) ?? []);
const rows = (page: Page) => page.locator('tbody tr:not(.day-heading)');
const count = (page: Page) => page.locator('.loaded-note');

const LISTS = [
  { path: 'history', loaded: 'loaded queries', more: 'Load more queries' },
  { path: 'audit', loaded: 'loaded events', more: 'Load more events' },
] as const;
const DAY = '2026-12-05';
// The first and the last second of 5 December there, in UTC.
const ZONES = [
  ['Asia/Kolkata', '2026-12-04T18:30:00.000Z', '2026-12-05T18:29:59.000Z'],
  ['America/New_York', '2026-12-05T05:00:00.000Z', '2026-12-06T04:59:59.000Z'],
] as const;
const beside = (time: string, seconds: number) =>
  new Date(Date.parse(time) + seconds * 1000).toISOString();

for (const [zone, first, last] of ZONES)
  test.describe(`days in ${zone}`, () => {
    test.use({ timezoneId: zone });
    for (const list of LISTS) {
      test(`${list.path}: a day holds its first and last second, and no other day's`, async ({
        page,
      }) => {
        // Row 0 is a second after the day, row 3 a second before it.
        await withRows(
          page,
          [beside(last, 1), last, first, beside(first, -1)],
          50,
        );
        await signIn(page);
        await go(page, `/${list.path}?from=${DAY}&to=${DAY}`);
        await expect(rows(page)).toHaveCount(2);
        await expect(rows(page).nth(0)).toContainText('row_1');
        await expect(rows(page).nth(1)).toContainText('row_2');
        // One heading: both are of the same day.
        await expect(page.locator('.day-heading')).toHaveCount(1);
        await expect(count(page)).toContainText(
          `2 matching of 4 ${list.loaded}.`,
        );
        expect((await reads(page)).at(-1)).toContain(
          'from=2026-12-04&to=2026-12-06',
        );
        const download = page.waitForEvent('download');
        await page
          .getByRole('button', { name: 'Export loaded rows as CSV' })
          .click();
        const csv = await readFile(await (await download).path(), 'utf8');
        expect(csv.match(/row_\d/g)).toEqual(
          expect.arrayContaining(['row_1', 'row_2']),
        );
        expect(csv).not.toMatch(/row_[03]/);
      });

      test(`${list.path}: a page with nothing of the day says there is more to load`, async ({
        page,
      }) => {
        // The first page is all after the day, the last one goes past it.
        await withRows(
          page,
          [
            beside(last, 3),
            beside(last, 2),
            last,
            first,
            beside(first, -1),
            beside(first, -2),
            beside(first, -3),
          ],
          2,
        );
        await signIn(page);
        await go(page, `/${list.path}?from=${DAY}&to=${DAY}`);
        await expect(
          page.getByRole('heading', { name: /^No matches in the loaded/ }),
        ).toBeVisible();
        await expect(page.getByText(/match these filters/)).toHaveCount(0);
        await expect(count(page)).toContainText(
          `0 matching of 2 ${list.loaded}.`,
        );
        const more = page.getByRole('button', { name: list.more });
        await more.click();
        await expect(rows(page)).toHaveCount(2);
        await expect(count(page)).toContainText(
          `2 matching of 4 ${list.loaded}.`,
        );
        // Its last row is of the day, so an older page can hold more of it.
        await more.click();
        await expect(count(page)).toContainText(
          `2 matching of 6 ${list.loaded}.`,
        );
        await expect(rows(page)).toHaveCount(2);
        // Now the rows are past the day: older ones are not offered, though
        // the server has one.
        await expect(more).toHaveCount(0);
      });

      test(`${list.path}: only when all is read are there no matches`, async ({
        page,
      }) => {
        await withRows(page, [beside(last, 1), beside(first, -1)], 1);
        await signIn(page);
        await go(page, `/${list.path}?from=${DAY}&to=${DAY}`);
        await expect(
          page.getByRole('heading', { name: /^No matches in the loaded/ }),
        ).toBeVisible();
        await page.getByRole('button', { name: list.more }).click();
        await expect(
          page.getByRole('heading', { name: /match these filters$/ }),
        ).toBeVisible();
        await expect(page.getByRole('button', { name: list.more })).toHaveCount(
          0,
        );
        await page.getByRole('button', { name: 'Clear filters' }).click();
        await expect(rows(page).first()).toBeVisible();
      });
    }
  });
