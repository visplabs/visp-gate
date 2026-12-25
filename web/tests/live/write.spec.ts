import { expect, test, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';

async function signIn(page: Page, email: string, password: string) {
  await page.goto('/login');
  await page.getByLabel('Email', { exact: true }).fill(email);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(
    page.getByRole('heading', { name: 'Workspace overview' }),
  ).toBeVisible();
}

test('preview rolls back, a second person approves, and the executed write reaches History and CSV', async ({
  page,
  browser,
}) => {
  const sql = "UPDATE products SET name = 'Live test' WHERE id = 1";
  const product = () =>
    execFileSync(
      'psql',
      ['-XAt', '-d', 'shop', '-c', 'SELECT name FROM products WHERE id=1'],
      { encoding: 'utf8' },
    ).trim();
  await signIn(page, 'admin@example.com', 'local-admin-password');
  await page.getByRole('link', { name: 'Clusters', exact: true }).click();
  await page
    .getByRole('link')
    .filter({ hasText: 'shop-production' })
    .first()
    .click();
  await page.getByRole('textbox', { name: 'SQL editor' }).fill(sql);
  await expect(page.getByText('Needs approval')).toBeVisible();
  await page
    .getByRole('button', { name: 'Request approval…', exact: true })
    .click();
  await page.getByLabel('Reason', { exact: true }).fill('Correct product name');
  await page
    .getByRole('button', { name: 'Request approval', exact: true })
    .click();
  await expect(
    page.getByText('Approval requested', { exact: true }),
  ).toBeVisible();

  const reviewer = await browser.newPage();
  await signIn(reviewer, 'reviewer@example.com', 'local-reviewer-password');
  await reviewer.goto('/approvals');
  await reviewer
    .getByRole('button', { name: /^Review / })
    .filter({ hasText: 'Correct product name' })
    .click();
  await expect(
    reviewer.getByRole('cell', { name: 'Changed from Product 1 to Live test' }),
  ).toBeVisible();
  expect(product()).toBe('Product 1');
  await reviewer.getByLabel('Review note').fill('Verified product 1');
  await reviewer.getByRole('button', { name: 'Approve', exact: true }).click();
  await reviewer.getByRole('button', { name: 'Run approved write' }).click();
  await reviewer
    .getByRole('button', { name: 'Run write', exact: true })
    .click();
  await expect(reviewer.getByText('1 row affected.')).toBeVisible();
  expect(product()).toBe('Live test');
  await reviewer.close();

  await page.goto('/history');
  const attempts = page.getByRole('row').filter({ hasText: sql });
  await expect(attempts.filter({ hasText: 'Dry run' })).toHaveCount(1);
  const executed = attempts.filter({ hasText: 'Approved write' });
  await expect(executed).toContainText('Completed');
  await executed.getByRole('button').filter({ hasText: sql }).click();
  const href = await executed
    .getByRole('link', { name: 'Link to query' })
    .getAttribute('href');
  const id = new URL(href!, page.url()).searchParams.get('entry');
  expect(id).toBeTruthy();
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export loaded rows as CSV' }).click();
  const csv = await download;
  expect(csv.suggestedFilename()).toBe('query-history.csv');
  // Every cell is quoted, and a dry run's task has a comma in it.
  const [columns, ...rows] = (await readFile(await csv.path(), 'utf8'))
    .split(/\r?\n/)
    .map((line) =>
      [...line.matchAll(/"((?:[^"]|"")*)"/g)].map((cell) =>
        cell[1]!.replaceAll('""', '"'),
      ),
    );
  const at = (name: string) => columns!.indexOf(name);
  const writes = rows.filter(
    (row) =>
      row[at('id')] === id &&
      row[at('sql')] === sql &&
      row[at('status')] === 'Completed',
  );
  expect(writes).toHaveLength(1);
  expect(writes[0]![at('execution_kind')]).toBe('execution');
  const requestId = writes[0]![at('approval_id')];
  expect(requestId).toBeTruthy();
  expect(
    rows.filter(
      (row) =>
        row[at('approval_id')] === requestId &&
        row[at('execution_kind')] === 'preview' &&
        row[at('sql')] === sql,
    ),
  ).toHaveLength(1);
});
