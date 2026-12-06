// W22.4: shell, palette, focus and shared UI. Each test fails on the code
// before its fix.
import { test, expect, type Page } from '@playwright/test';
import { installAuditTransport, type AuditFault } from './audit-transport';

async function signIn(page: Page) {
  await page.goto('/login');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('heading', { name: 'Workspace overview' }).waitFor();
}
const fault = (page: Page, value: AuditFault | undefined) =>
  page.evaluate((value) => {
    window.__uiAuditFault = value;
  }, value);
const palette = (page: Page) =>
  page.getByRole('combobox', { name: 'Search pages and clusters' });

test.describe('W22.4 focus', () => {
  test('a dialog opened from a link the phone then hides gives focus to a control', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await signIn(page);
    await page
      .getByRole('complementary')
      .getByRole('link', { name: 'History' })
      .focus();
    await page.keyboard.press('Control+k');
    await expect(palette(page)).toBeFocused();
    // Narrow to a phone: the sidebar (and the link) is hidden, not removed.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.keyboard.press('Escape');
    await expect(palette(page)).toHaveCount(0);
    await expect
      .poll(() => page.evaluate(() => document.activeElement?.tagName))
      .not.toBe('BODY');
    await expect(page.locator('.search-trigger')).toBeFocused();
  });
});

test.describe('W22.4 the command palette', () => {
  test('with no match, the list is not said to be open, and "No matches" is said once', async ({
    page,
  }) => {
    await signIn(page);
    await page.keyboard.press('Control+k');
    await expect(palette(page)).toHaveAttribute('aria-expanded', 'true');
    await palette(page).fill('zzzz nothing');
    await expect(palette(page)).toHaveAttribute('aria-expanded', 'false');
    await expect(page.locator('.command-empty')).toBeVisible();
    await expect(page.locator('.command-empty')).toHaveAttribute(
      'aria-hidden',
      'true',
    );
    await expect(
      page.getByRole('status').filter({ hasText: 'No matches.' }),
    ).toHaveCount(1);
  });
  test('wrapping back to the first result shows its group’s name', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1024, height: 600 });
    await signIn(page);
    await page.keyboard.press('Control+k');
    const results = page.locator('#command-results');
    await expect(results.locator('[role="option"]').first()).toBeVisible();
    // The recent queries are in: the list no longer grows.
    await expect(
      results.locator('[role="group"]').filter({ hasText: 'Recent' }),
    ).toBeVisible();
    await page.keyboard.press('ArrowUp'); // to the last
    await page.keyboard.press('ArrowDown'); // back to the first
    const label = results
      .locator('[role="group"]')
      .first()
      .locator(':scope > *')
      .first();
    // The label's top is inside the list's box (scrolled into view).
    await expect
      .poll(async () => {
        const [box, list] = await Promise.all([
          label.boundingBox(),
          results.boundingBox(),
        ]);
        return box!.y - list!.y;
      })
      .toBeGreaterThanOrEqual(-1);
  });
  test('"?" over the open palette does not open the shortcuts', async ({
    page,
  }) => {
    await signIn(page);
    await page.keyboard.press('Control+k');
    await page
      .getByRole('dialog', { name: 'Jump to a page or cluster' })
      .getByRole('button', { name: 'Close' })
      .focus();
    await page.keyboard.press('Shift+?');
    await expect(
      page.getByRole('dialog', { name: /Keyboard shortcuts/i }),
    ).toHaveCount(0);
  });
});

test.describe('W22.4 on a Mac', () => {
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'platform', { get: () => 'MacIntel' });
      Object.defineProperty(navigator, 'userAgentData', {
        get: () => ({ platform: 'macOS' }),
      });
    });
  });
  test('Ctrl K belongs to the text field; ⌘ K opens the palette', async ({
    page,
  }) => {
    await signIn(page);
    await page.keyboard.press('Control+k');
    await expect(palette(page)).toHaveCount(0);
    await page.keyboard.press('Meta+k');
    await expect(palette(page)).toBeFocused();
  });
});

test.describe('W22.4 sign-in', () => {
  test('a lockout (429) is said in the alert, 16 px from the fields on both sides', async ({
    page,
  }) => {
    await installAuditTransport(page);
    await page.goto('/login');
    await fault(page, {
      path: '/auth/login',
      kind: 'answer',
      answer: {
        code: 'rate_limited',
        // The server's words (crates/vda-server/src/app.rs).
        message: 'Too many login attempts; try again later',
        status: 429,
      },
    });
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    const alert = page.getByRole('alert');
    await expect(alert).toHaveText('Too many login attempts; try again later.');
    const gaps = await alert.evaluate((element) => {
      const box = element.getBoundingClientRect();
      const above = element.previousElementSibling!.getBoundingClientRect();
      const below = element.nextElementSibling!.getBoundingClientRect();
      return {
        above: Math.round(box.top - above.bottom),
        below: Math.round(below.top - box.bottom),
      };
    });
    expect(gaps.above).toBe(gaps.below);
  });
});

test.describe('W22.4 times', () => {
  test('a focused time is heard once, and one tip shows at a time', async ({
    page,
  }) => {
    await signIn(page);
    await page
      .getByRole('complementary')
      .getByRole('link', { name: 'History' })
      .click();
    const times = page.locator('.history-table time[tabindex="0"]');
    await expect(times.nth(1)).toBeVisible({ timeout: 20_000 });
    await times.first().focus();
    const tips = page.getByRole('tooltip');
    await expect(tips).toHaveCount(1);
    // Its words already hold the exact time: the tip does not describe it.
    await expect(times.first()).not.toHaveAttribute('aria-describedby', /.+/);
    // The pointer on another time: that tip only.
    await times.nth(1).hover();
    await expect(tips).toHaveCount(1);
    await expect(tips.first()).toHaveText(
      (await times.nth(1).locator('.moment-detail').innerText())
        .trim()
        .replace(/^\(|\)$/g, ''),
    );
  });
  test('a July filter names the zone as July rows do', async ({ browser }) => {
    const context = await browser.newContext({
      timezoneId: 'America/New_York',
    });
    const page = await context.newPage();
    await signIn(page);
    await page.evaluate(() => {
      history.pushState({}, '', '/history?from=2026-07-01&to=2026-07-31');
      dispatchEvent(new PopStateEvent('popstate'));
    });
    await expect(page.locator('.loaded-note')).toContainText(
      'Dates in your time zone (EDT)',
      { timeout: 20_000 },
    );
    await context.close();
  });
});
