import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
const cluster = '00000000-0000-4000-8000-000000000100';
test.beforeEach(async ({ page }) => {
  await page.goto('/login');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('heading', { name: 'Workspace overview' }).waitFor();
});
async function go(page: import('@playwright/test').Page, path: string) {
  await page.evaluate((path) => {
    history.pushState({}, '', path);
    dispatchEvent(new PopStateEvent('popstate'));
  }, path);
}
test('policy converts fractional seconds to milliseconds and resets a customized row', async ({
  page,
}) => {
  await go(page, `/clusters/${cluster}?tab=policy`);
  const timeout = page.getByLabel('Statement timeout', { exact: true });
  await timeout.fill('15.125');
  await page
    .getByRole('button', { name: 'Review changes', exact: true })
    .click();
  await page.getByRole('button', { name: 'Save policy', exact: true }).click();
  await expect(
    page.getByText('Safety policy saved', { exact: true }),
  ).toBeVisible();
  const saved = await page.evaluate(async (path) => {
    const modulePath = '/src/api/client.ts';
    const api = await import(modulePath);
    return api.request(path);
  }, `/clusters/${cluster}/policy`);
  expect(saved.statement_timeout_ms).toBe(15125);
  await expect(timeout).toHaveValue('15.125');
  const rows = page.getByLabel('Maximum result rows', { exact: true });
  await rows.fill('250');
  await page
    .getByRole('button', {
      name: 'Reset to default: Maximum result rows',
      exact: true,
    })
    .click();
  await expect(rows).toHaveValue('1000');
  await expect(page.locator('.save-bar')).toHaveCount(0);
  const writes = page.getByRole('switch', {
    name: 'Allow writes',
    exact: true,
  });
  await writes.focus();
  await page.keyboard.press('Space');
  await expect(writes).toBeChecked();
  await expect(page.locator('.save-bar')).toBeVisible();
});
test('desktop approval inbox becomes a phone view and retains the review note', async ({
  page,
}) => {
  await go(page, '/approvals');
  await page
    .getByRole('button', { name: /^Review / })
    .first()
    .click();
  await expect(
    page.getByRole('region', { name: 'Query approval' }),
  ).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.getByLabel('Review note').fill('Verified target rows');
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(
    page.getByRole('region', { name: 'Query approval' }),
  ).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(
    page.getByRole('button', { name: 'All requests' }),
  ).toBeVisible();
  await expect(page.getByLabel('Review note')).toHaveValue(
    'Verified target rows',
  );
  const action = await page
    .getByRole('button', { name: 'Approve', exact: true })
    .boundingBox();
  expect(action!.y + action!.height).toBeLessThanOrEqual(844);
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
});
test('date presets update both URL boundaries atomically', async ({ page }) => {
  await go(page, '/history');
  await page.getByRole('button', { name: 'Date range', exact: true }).click();
  await page.getByRole('button', { name: 'Last 7 days', exact: true }).click();
  const params = new URL(page.url()).searchParams;
  expect(params.get('from')).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  expect(params.get('to')).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  expect(Date.parse(params.get('to')!) - Date.parse(params.get('from')!)).toBe(
    6 * 86400000,
  );
  // The rows show local time (the default), so the dates are local too.
  await expect(
    page.getByText(
      /Dates in your time zone \((GMT[+-]\d{1,2}(:\d{2})?|[A-Z]{3,5})\) ·/,
    ),
  ).toBeVisible();
});
test('segmented preferences respond to arrow keys and persist in this browser', async ({
  page,
}) => {
  await go(page, '/settings?tab=preferences');
  const density = page.getByRole('group', { name: 'Density', exact: true });
  await density
    .getByRole('button', { name: 'Comfortable', exact: true })
    .focus();
  await page.keyboard.press('ArrowRight');
  await expect(
    density.getByRole('button', { name: 'Compact', exact: true }),
  ).toHaveAttribute('aria-pressed', 'true');
  // Mock sessions live in memory, so a reload signs out; the preference must
  // survive in this browser's storage regardless.
  await page.reload();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.waitForURL((url) => url.pathname !== '/login');
  await go(page, '/settings?tab=preferences');
  await expect(
    page
      .getByRole('group', { name: 'Density', exact: true })
      .getByRole('button', { name: 'Compact', exact: true }),
  ).toHaveAttribute('aria-pressed', 'true');
});

for (const width of [1440, 390]) {
  test(`expanded history row lines up its two actions at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await go(page, '/history');
    await page.locator('.history-table button[aria-expanded]').first().click();
    const link = await page
      .getByRole('link', { name: 'Link to query', exact: true })
      .boundingBox();
    const open = await page
      .getByRole('link', { name: 'Open in console', exact: true })
      .boundingBox();
    expect(Math.abs(link!.y - open!.y)).toBeLessThanOrEqual(1);
    expect(Math.abs(link!.height - open!.height)).toBeLessThanOrEqual(1);
    expect(open!.x - (link!.x + link!.width)).toBeGreaterThanOrEqual(4);
    expect(
      await page.evaluate(
        () =>
          document.documentElement.scrollWidth <=
          document.documentElement.clientWidth,
      ),
    ).toBe(true);
    if (width === 1440) {
      // The expanded SQL uses the width of its cell, not a narrower cap.
      const { block, cell } = await page
        .locator('.history-expanded')
        .evaluate((element) => {
          const td = element.closest('td')!;
          const style = getComputedStyle(td);
          return {
            block: element.getBoundingClientRect().width,
            cell:
              td.clientWidth -
              parseFloat(style.paddingLeft) -
              parseFloat(style.paddingRight),
          };
        });
      expect(Math.abs(block - cell)).toBeLessThanOrEqual(2);
    }
  });
}

test('a long unbroken error in an expanded history row stays in its cell', async ({
  page,
}) => {
  await go(page, '/history');
  await page
    .locator('.history-table tr')
    .filter({ hasText: 'DELETE FROM users' })
    .first()
    .locator('button[aria-expanded]')
    .click();
  const error = page.locator('.history-expanded .history-error');
  await expect(error).toHaveText('Writes without WHERE are blocked');
  const scrollArea = page.locator('.table-wrap');
  const before = await scrollArea.evaluate((wrap) => wrap.scrollWidth);
  // An error message can carry a long token with no break opportunity,
  // such as a path or an identifier.
  await error.evaluate((p) => {
    p.textContent = `ERROR:${'x'.repeat(400)}`;
  });
  // The text wraps inside the paragraph instead of running across the
  // other columns and widening the table's scroll area.
  expect(await error.evaluate((p) => p.scrollWidth - p.clientWidth)).toBe(0);
  expect(await scrollArea.evaluate((wrap) => wrap.scrollWidth)).toBe(before);
});
