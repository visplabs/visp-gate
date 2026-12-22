import { test, expect, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';

async function go(page: Page, path: string) {
  await page.evaluate((path) => {
    history.pushState({}, '', path);
    dispatchEvent(new PopStateEvent('popstate'));
  }, path);
}

async function signIn(page: Page) {
  await page.goto('/login');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('heading', { name: 'Workspace overview' }).waitFor();
}

async function createRequests(page: Page, n: number) {
  return page.evaluate(async (n) => {
    const path = '/src/api/client.ts';
    const client = await import(path);
    const clusters = await client.request('/clusters');
    const cluster = clusters.items.find(
      (c: { name: string }) => c.name === 'checkout-staging',
    );
    return Promise.all(
      Array.from({ length: n }, (_, i) =>
        client.request(
          '/approvals',
          client.json('POST', {
            cluster_id: cluster.id,
            sql: "UPDATE users SET name = 'x' WHERE id = 1",
            reason: 'Batch request ' + i,
          }),
        ),
      ),
    );
  }, n);
}

test('search, live totals and load more cover requests beyond row 50', async ({
  page,
}) => {
  await signIn(page);
  await createRequests(page, 51);
  await go(page, '/approvals?q=Batch');
  const list = page.getByRole('list', { name: 'Approval inbox' });
  await expect(list.getByRole('button')).toHaveCount(50);
  await expect(page.locator('.ar-count')).toContainText('50 of 51');
  // The name is built from the parts of the row it points at.
  const names = await list.getByRole('button').evaluateAll((nodes) =>
    nodes.map((node) =>
      node
        .getAttribute('aria-labelledby')!
        .split(' ')
        .map((id) => {
          const part = document.getElementById(id)!;
          return part === node
            ? node.getAttribute('aria-label')
            : part.textContent;
        })
        .join(' '),
    ),
  );
  expect(names.every((name) => name.startsWith('Review Batch request'))).toBe(
    true,
  );
  expect(new Set(names).size).toBe(50);
  const more = page.getByRole('button', { name: 'Load more', exact: true });
  await more.click();
  await expect(list.getByRole('button')).toHaveCount(51);
  await expect(more).toHaveCount(0);
  const search = page.getByRole('searchbox', { name: 'Search approvals' });
  await search.fill('Batch request 0');
  await expect(list.getByRole('button')).toHaveCount(1);
  await createRequests(page, 1);
  await expect(page.locator('.ar-count')).toContainText('2 requests', {
    timeout: 9000,
  });
  await search.fill('unmatched-needle');
  await expect(page.getByText('No requests match these filters')).toBeVisible();
  await page.getByRole('button', { name: 'Clear filters' }).click();
  await expect(page.locator('.ar-count')).toContainText('50 of 59');
});

test('a dry run is left out of activity and stays distinct in history and CSV', async ({
  page,
}) => {
  await signIn(page);
  const [approval] = await createRequests(page, 1);
  const activity = page.getByRole('region', { name: 'Recent activity' });
  // A query that ran after the dry run: once it shows, so would the dry run.
  await page.evaluate(async (cluster) => {
    const path = '/src/api/client.ts';
    const client = await import(path);
    await client.request(
      `/clusters/${cluster}/query`,
      client.json('POST', {
        sql: 'SELECT count(*) FROM invoices',
        query_id: crypto.randomUUID(),
      }),
    );
  }, approval.cluster_id);
  await expect(activity).toContainText('invoices', { timeout: 9000 });
  await expect(activity).not.toContainText(approval.id);
  await expect(activity).not.toContainText('UPDATE');
  await go(page, '/history');
  const row = page
    .locator('.history-table tbody tr')
    .filter({ hasText: "UPDATE users SET name = 'x' WHERE id = 1" })
    .first();
  await expect(row).toContainText('Dry run');
  await row.locator('button[aria-expanded]').click();
  await expect(
    row.getByRole('link', { name: 'Open the approval' }),
  ).toHaveAttribute('href', `/approvals?id=${approval.id}`);
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export loaded rows as CSV' }).click();
  const csv = await readFile(await (await download).path(), 'utf8');
  expect(csv).toContain('execution_kind');
  expect(csv).toContain('approval_id');
  expect(csv.split('\n').find((line) => line.includes(approval.id))).toContain(
    'preview',
  );
});

test('unknown health and empty filters have accurate recovery links', async ({
  page,
}) => {
  await page.route('**/src/api/mock.ts*', async (route) => {
    const response = await route.fetch();
    const original = (await response.text()).replace(
      'export function createMockTransport(',
      'function originalTransport(',
    );
    await route.fulfill({
      response,
      body:
        original +
        `
    export function createMockTransport(options) {
      const api=originalTransport(options);
      return async (path,init)=>{
        const data=await api(path,init);
        return path==='/overview'?{...data,healthy:0,unknown:data.clusters_total,down:0,degraded:0,unhealthy_clusters:[]}:data;
      };
    }`,
    });
  });
  await signIn(page);
  const urgent = page.getByRole('navigation', { name: 'Needs attention' });
  // The reviews have their own section on the page (Needs you), so this
  // line does not repeat them.
  await expect(urgent.getByRole('link')).toHaveCount(1);
  await expect(page.getByRole('region', { name: 'Needs you' })).toBeVisible();
  const setup = page.getByRole('region', { name: 'Workspace setup' });
  await expect(setup).toBeVisible();
  expect((await urgent.boundingBox())!.y).toBeLessThan(
    (await setup.boundingBox())!.y,
  );
  await urgent.getByRole('link', { name: /Health/ }).click();
  await expect(page.getByText(/Health unknown for/)).toBeInViewport();
  await expect(page.getByText(/answer the gate/)).toHaveCount(0);
  for (const [path, noun] of [
    ['audit', 'audit events'],
    ['history', 'queries'],
  ]) {
    await go(page, '/' + path + '?from=2099-01-01');
    await expect(
      page.getByText(`No ${noun} match these filters`),
    ).toBeVisible();
    await expect(page.getByRole('button', { name: /Load more/ })).toHaveCount(
      0,
    );
    await page.getByRole('button', { name: 'Clear filters' }).click();
    await expect(page.locator('tbody').first()).toBeVisible();
  }
});
