// W22.1 review r1: an approved write the lowered row limit stopped reads
// "Not run" everywhere, and Overview's recent activity skips dry runs.
// Each test fails on 4235d48.
import { test, expect, type Page } from '@playwright/test';

const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
/** support-assistant's pending request on checkout-staging (PostgreSQL),
 * which has a preview. */
const REQUEST = id(810);
async function signIn(page: Page) {
  await page.goto('/login');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('heading', { name: 'Workspace overview' }).waitFor();
}
/** `path` is the page itself: `/` only leads to `/overview`, and the page is
 * drawn afresh when the address changes, which forgets a click made before. */
async function go(page: Page, path: string) {
  await page.evaluate((path) => {
    history.pushState({}, '', path);
    dispatchEvent(new PopStateEvent('popstate'));
  }, path);
}
/** A call to the demo server, as the signed-in person. */
const api = (
  page: Page,
  path: string,
  init?: { method: string; body: string },
) =>
  page.evaluate(
    async ({ path, init }) => {
      // The module the app loaded (after a hot update its address has a
      // version), so the call uses the app's own session.
      const modulePath =
        performance
          .getEntriesByType('resource')
          .map((entry) => entry.name)
          .filter((name) => name.includes('/src/api/client.ts'))
          .pop() ?? '/src/api/client.ts';
      const client = (await import(/* @vite-ignore */ modulePath)) as {
        request: (path: string, init?: RequestInit) => Promise<unknown>;
      };
      try {
        return { ok: await client.request(path, init) };
      } catch (error) {
        const e = error as { code?: string; status?: number };
        return { error: { code: e.code, status: e.status } };
      }
    },
    { path, init },
  );
const post = { method: 'POST', body: '{}' };
/** Preview, approve, lower the row limit to 1, run: the gateway stops it. */
async function stopByLowerLimit(page: Page) {
  const previewed = (await api(page, `/approvals/${REQUEST}/preview`, post))
    .ok as { cluster_id: string };
  await api(page, `/approvals/${REQUEST}/approve`, post);
  const policy = (await api(page, `/clusters/${previewed.cluster_id}/policy`))
    .ok as Record<string, unknown>;
  await api(page, `/clusters/${previewed.cluster_id}/policy`, {
    method: 'PUT',
    body: JSON.stringify({ ...policy, max_affected_rows: 1 }),
  });
  const run = await api(page, `/approvals/${REQUEST}/execute`, post);
  expect(run.error).toEqual({ code: 'approved_above_limit', status: 409 });
}
const everyone = (page: Page) =>
  page
    .getByRole('group', { name: 'Recent query scope' })
    .getByRole('button', { name: 'Everyone' })
    .click();
const activity = (page: Page) => page.locator('.ov-activity-list');

test.describe('W22.1-r1', () => {
  test('a write the lowered row limit stopped reads Not run', async ({
    page,
  }) => {
    await signIn(page);
    await stopByLowerLimit(page);
    // Approvals says why, in its callout.
    await go(page, `/approvals?id=${REQUEST}`);
    await expect(
      page
        .getByRole('alert')
        .filter({ hasText: 'The row limit was lowered after the approval.' }),
    ).toBeVisible({ timeout: 20_000 });
    // History: Not run, never Held, never "Run by".
    await go(page, '/history?kind=approved_write');
    const row = page
      .locator('.history-table tbody tr[data-entry]')
      .filter({ hasText: 'Approved write' })
      .first();
    await expect(row).toContainText('Not run', { timeout: 20_000 });
    await expect(row).not.toContainText('Held');
    await row.locator('td.sql-preview > button').click();
    const expanded = page.locator('.history-expanded');
    await expect(expanded).toContainText('Tried by');
    await expect(expanded).not.toContainText('Run by');
    // Overview, everyone's activity: Not run, never Held.
    await go(page, '/overview');
    await everyone(page);
    const first = activity(page).locator('li').first();
    await expect(first).toContainText('Not run', { timeout: 20_000 });
    await expect(first).not.toContainText('Held');
    // Who tried it ("You for support-assistant (your agent)" is long) stays
    // in its column: it is cut, never drawn over the cluster's name.
    for (const width of [1440, 1024]) {
      await page.setViewportSize({ width, height: 900 });
      const [who, cluster] = await Promise.all([
        first.locator('.ov-activity-who').evaluate((element) => {
          const box = element.getBoundingClientRect();
          // The right edge of what is drawn: the box, or its children
          // when they spill out of it.
          const right = Math.max(
            ...[...element.querySelectorAll('*')].map((child) =>
              getComputedStyle(element).overflow === 'hidden'
                ? Math.min(child.getBoundingClientRect().right, box.right)
                : child.getBoundingClientRect().right,
            ),
          );
          return right;
        }),
        first
          .locator('.ov-cluster')
          .evaluate((element) => element.getBoundingClientRect().left),
      ]);
      expect(who, `at ${width}`).toBeLessThanOrEqual(cluster);
    }
  });

  test('Overview’s recent activity skips dry runs', async ({ page }) => {
    await signIn(page);
    // A preview leaves a dry run in history, as the admin's.
    await api(page, `/approvals/${REQUEST}/preview`, post);
    await go(page, '/overview');
    await everyone(page);
    await expect(activity(page).locator('li').first()).toBeVisible({
      timeout: 20_000,
    });
    // No entry the list links to is a dry run: the history's dry runs,
    // the preview's among them, are not among the activity's links.
    const dry = (
      (await api(page, '/history?kind=dry_run&limit=200')).ok as {
        items: { id: string }[];
      }
    ).items.map((entry) => entry.id);
    expect(dry.length).toBeGreaterThan(0);
    const linked = await activity(page)
      .locator('a[href*="entry="]')
      .evaluateAll((links) =>
        links.map((link) =>
          new URL((link as HTMLAnchorElement).href).searchParams.get('entry'),
        ),
      );
    expect(linked.length).toBeGreaterThan(0);
    expect(linked.filter((entry) => dry.includes(entry!))).toEqual([]);
    await expect(activity(page).locator('li').first()).not.toContainText(
      'UPDATE · users',
    );
  });
});
