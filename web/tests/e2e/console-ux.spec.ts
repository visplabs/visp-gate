import { test, expect, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

/** What the results say while the editor holds other SQL. */
const EARLIER = 'Results are from an earlier statement.';
const consolePath =
  '/console?cluster_id=00000000-0000-4000-8000-000000000100&sql=SELECT%201';

async function signIn(page: Page) {
  await page.goto('/login');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.locator('.ov-setup').waitFor();
}

async function go(page: Page, path: string) {
  await page.evaluate((path) => {
    history.pushState({}, '', path);
    dispatchEvent(new PopStateEvent('popstate'));
  }, path);
}

async function run(page: Page) {
  await page.getByText('Safe to run', { exact: true }).waitFor();
  await page.keyboard.press('Control+Enter');
}

async function editAfterRun(page: Page) {
  await go(page, consolePath);
  await run(page);
  await page.getByRole('grid', { name: 'Query results' }).waitFor();
  const editor = page.getByRole('textbox', { name: 'SQL editor' });
  await editor.focus();
  await page.keyboard.press('Control+End');
  await page.keyboard.press('Shift+ArrowLeft');
  await page.keyboard.type('2');
  await expect(editor).toHaveText('SELECT 2');
  await expect(page.locator('.results-stale')).toContainText(EARLIER);
  await expect(page.locator('.results')).not.toContainText('Completed');
  await expect(page.locator('.results-source code')).toHaveText('SELECT 1');
}

test('the last submission owns its SQL, time, rows and export across edits and tabs', async ({
  page,
}) => {
  await signIn(page);
  await editAfterRun(page);
  const time = await page
    .locator('.results-source time')
    .getAttribute('datetime');
  expect(time).toBeTruthy();
  await page.getByRole('button', { name: 'View executed SQL' }).click();
  const dialog = page.getByRole('dialog', { name: 'Executed SQL' });
  const submitted = dialog.getByRole('textbox', { name: 'Submitted SQL' });
  const executed = dialog.getByRole('textbox', { name: 'Executed SQL' });
  await expect(submitted).toHaveValue('SELECT 1');
  await expect(executed).toHaveValue(/LIMIT 1001/i);
  await expect(submitted).not.toBeEditable();
  await expect(executed).not.toBeEditable();
  await submitted.focus();
  await page.keyboard.press('Tab');
  await expect(executed).toBeFocused();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Export previous results' }).click();
  const download = page.waitForEvent('download');
  await page.getByRole('menuitem', { name: 'Download CSV' }).click();
  expect((await download).suggestedFilename()).toBe(
    'previous-query-result.csv',
  );
  // The closing menu gives focus back to its button in a timer. Wait for it:
  // on a slow runner it takes focus from the editor, and a typed space then
  // opens the menu again.
  await expect(
    page.getByRole('button', { name: 'Export previous results' }),
  ).toBeFocused();
  await page.getByRole('textbox', { name: 'SQL editor' }).press('Control+z');
  await expect(
    page.getByRole('button', { name: 'Export', exact: true }),
  ).toBeVisible();
  // Another edit makes the results previous again. (Format would change
  // nothing here: it leaves a statement that fits on one line.)
  await page.keyboard.press('Control+End');
  await page.keyboard.type(' AS n');
  await expect(page.locator('.results-stale')).toContainText(EARLIER);
  await page.getByRole('tab', { name: 'Query 1' }).click();
  await expect(page.getByRole('grid')).toHaveCount(0);
  await page.getByRole('tab', { name: 'Query 2' }).click();
  await expect(page.locator('.results-source time')).toHaveAttribute(
    'datetime',
    time!,
  );
  await expect(
    page.getByRole('grid', { name: 'Previous query results' }),
  ).toBeVisible();
});

/** Counts the queries the page sends, in `window.queryAttempts`. */
async function countQueries(page: Page) {
  await page.route('**/src/api/mock.ts*', async (route) => {
    const response = await route.fetch();
    const source = (await response.text()).replace(
      'export function createMockTransport(',
      'function originalTransport(',
    );
    await route.fulfill({
      response,
      body:
        source +
        `
      export function createMockTransport(options) {
        const transport=originalTransport(options);
        return (path,init)=>{
          if (path.endsWith('/query')) window.queryAttempts=(window.queryAttempts ?? 0)+1;
          return transport(path,init);
        };
      }`,
    });
  });
  return () => page.evaluate(() => Reflect.get(window, 'queryAttempts'));
}

test('cancellation is dismissible without replay', async ({ page }) => {
  const attempts = await countQueries(page);
  await signIn(page);
  await go(page, consolePath);
  await run(page);
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  const panel = page.locator('.console-results');
  await expect(panel.getByRole('status')).toContainText(
    'The query was cancelled',
  );
  // A read can be run again, by choice only; nothing says to correct the
  // SQL, and nothing speaks of a write.
  await expect(panel.getByRole('button')).toHaveText(['Run again', 'Dismiss']);
  await expect(panel.getByRole('button', { name: 'Run again' })).toBeEnabled();
  expect(await attempts()).toBe(1);
  await expect(panel).not.toContainText('may have taken effect');
  await panel.getByRole('button', { name: 'Dismiss' }).click();
  await expect(panel).toContainText('No results yet');
  await expect(page.getByRole('textbox', { name: 'SQL editor' })).toHaveText(
    'SELECT 1',
  );
  // Longer than a query takes here: none was sent on its own.
  await page.waitForTimeout(1500);
  expect(await attempts()).toBe(1);
  await expect(panel).toContainText('No results yet');
});

for (const width of [320, 390, 768, 1366, 1440]) {
  for (const theme of ['light', 'dark'] as const) {
    test(`activity and query accessibility at ${width}px ${theme}`, async ({
      page,
    }) => {
      test.setTimeout(120000);
      await page.setViewportSize({ width, height: width < 600 ? 844 : 900 });
      await page.addInitScript(
        (value) => localStorage.setItem('vda.theme', value),
        theme,
      );
      await signIn(page);
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      const audit = async (route: string) => {
        const { violations } = await new AxeBuilder({ page }).analyze();
        expect
          .soft(
            violations.map((v) => [v.id, v.nodes.map((n) => n.target)]),
            route,
          )
          .toEqual([]);
      };
      const setup = page.locator('.ov-setup');
      await expect(setup.locator('li:visible')).toHaveCount(1);
      await audit('setup');
      await setup.getByRole('button', { name: 'Show all 5 steps' }).click();
      await expect(setup.locator('li:visible')).toHaveCount(5);
      for (const route of ['history', 'audit']) {
        await go(page, '/' + route);
        const table = page.locator(
          route === 'history'
            ? '.history-table'
            : '.audit-integrity ~ .table-wrap table',
        );
        const row = table.locator('tbody tr:not(.day-heading)').first();
        await row.waitFor();
        await expect(
          table.getByRole('columnheader', { name: 'Time' }),
        ).toHaveCount(1);
        await audit(route);
        const toggle = row.locator(
          route === 'history' ? '.sql-preview > button' : 'summary',
        );
        await toggle.press('Enter');
        await expect(
          row.getByRole('link', {
            name: route === 'history' ? 'Link to query' : 'Link to event',
          }),
        ).toBeVisible();
        if (width <= 768) {
          expect
            .soft(
              await table.evaluate(
                (t) =>
                  t.parentElement!.scrollWidth - t.parentElement!.clientWidth,
              ),
              route,
            )
            .toBeLessThanOrEqual(1);
          expect
            .soft(
              await row
                .locator('td')
                .evaluateAll((cells) =>
                  cells.every(
                    (c) =>
                      c.getBoundingClientRect().right <= innerWidth &&
                      c.getBoundingClientRect().left >= 0,
                  ),
                ),
              route,
            )
            .toBe(true);
        }
      }
      await go(page, '/approvals');
      const reason = page.locator('.ar-row-reason').first();
      await reason.waitFor();
      await expect(reason).toHaveCSS('white-space', 'normal');
      await audit('approvals');
      await editAfterRun(page);
      await expect(
        page.getByRole('button', { name: 'Export previous results' }),
      ).toBeInViewport();
      await audit('console');
    });
  }
}

for (const scenario of [
  {
    code: 'upstream',
    detail: 'Query cancelled',
    role: 'status',
    title: 'The query was cancelled',
    advice: 'Verify the database state',
  },
  {
    code: 'outcome_unknown',
    detail:
      'The database did not confirm COMMIT. Check the target before retrying.',
    role: 'alert',
    title: 'Write outcome unknown',
    advice: 'Check the target before retrying.',
  },
] as const)
  test(`${scenario.code} with uncertain effects warns and never resubmits`, async ({
    page,
  }) => {
    // Simulate a server that cannot classify every statement. Only the browser
    // fixture sees this change and no query reaches a database.
    await page.route('**/src/api/mock.ts*', async (route) => {
      const response = await route.fetch();
      const source = (await response.text()).replace(
        'export function createMockTransport(',
        'function originalTransport(',
      );
      await route.fulfill({
        response,
        body:
          source +
          `
      export function createMockTransport(options) {
        const transport=originalTransport(options);
        return async (path,init)=>{
          if (path.endsWith('/query')) {
            window.queryAttempts=(window.queryAttempts ?? 0)+1;
            throw new ApiError(${JSON.stringify(scenario.code)},${JSON.stringify(scenario.detail)},502);
          }
          const value=await transport(path,init);
          return path.endsWith('/analyze') ? {...value,statements:[]} : value;
        };
      }`,
      });
    });
    await signIn(page);
    await go(page, consolePath);
    await run(page);
    const panel = page.locator('.console-results');
    await expect(panel.getByRole(scenario.role)).toContainText(scenario.title);
    await expect(panel).toContainText(scenario.advice);
    await expect(panel).not.toContainText('Failed');
    await expect(panel.getByRole('button')).toHaveCount(1);
    await panel.getByRole('button', { name: 'Dismiss' }).click();
    await expect(panel).toContainText('No results yet');
    expect(
      await page.evaluate(() => Reflect.get(window, 'queryAttempts')),
    ).toBe(1);
  });
