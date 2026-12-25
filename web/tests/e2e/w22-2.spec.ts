// W22.2: Approvals, Audit and the date range. Each test fails on the code
// before its fix.
import { test, expect, type Page } from '@playwright/test';
import { installAuditTransport } from './audit-transport';

const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const STAGING = id(102); // checkout-staging, PostgreSQL
const EMPTY = id(109); // analytics-dev: no requests
const MEMBER_PENDING = id(800); // the member's request on MySQL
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
const api = <T = unknown>(page: Page, path: string, init?: RequestInit) =>
  page.evaluate(
    async ({ path, init }) => {
      const modulePath = '/src/api/client.ts';
      const client = await import(modulePath);
      return client.request(path, init);
    },
    { path, init },
  ) as Promise<T>;
/** Asks for `n` writes on checkout-staging, newer than every seeded one. */
const ask = (page: Page, n: number) =>
  page.evaluate(
    async ({ cluster, n }) => {
      const modulePath = '/src/api/client.ts';
      const { request } = await import(modulePath);
      for (let i = 0; i < n; i++)
        await request('/approvals', {
          method: 'POST',
          body: JSON.stringify({
            cluster_id: cluster,
            sql: `UPDATE users SET name = 'n${i}' WHERE id = ${1000 + i}`,
            reason: `Bulk fix ${i}`,
          }),
        });
    },
    { cluster: STAGING, n },
  );
const tab = (page: Page, name: string) =>
  page.getByRole('tab', { name: new RegExp(`^${name}`) });

test.describe('W22.2 Approvals', () => {
  test('tab counts are those of the chosen cluster, exact', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    await signIn(page);
    await ask(page, 55);
    await go(page, `/approvals?tab=pending&cluster_id=${EMPTY}`);
    await expect(page.locator('.ar-count')).toHaveText('0 requests');
    for (const name of ['Approved', 'Done', 'All'])
      await expect(tab(page, name)).toHaveText(`${name} 0`);
  });

  test('tab counts follow a decision made elsewhere', async ({ page }) => {
    await signIn(page);
    await go(page, '/approvals?tab=pending');
    await expect(page.locator('.ar-row').first()).toBeVisible();
    const approved = async () =>
      Number(
        /(\d+)/.exec((await tab(page, 'Approved').textContent()) ?? '')?.[1],
      );
    await expect.poll(approved).toBeGreaterThan(0);
    const before = await approved();
    // Another reviewer approves the member's request.
    await api(page, `/approvals/${MEMBER_PENDING}/approve`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
    await expect.poll(approved, { timeout: 12_000 }).toBe(before + 1);
  });

  test('the counts move at once after deciding an old request', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await signIn(page);
    await ask(page, 55);
    await go(page, '/approvals?tab=pending');
    await expect(page.locator('.ar-row')).toHaveCount(50);
    await page.getByRole('button', { name: 'Load more' }).click();
    await expect(page.locator(`#row-${MEMBER_PENDING}`)).toBeAttached();
    const done = async () =>
      Number(/(\d+)/.exec((await tab(page, 'Done').textContent()) ?? '')?.[1]);
    const decided = await done();
    const pending = async () =>
      Number(
        /(\d+)/.exec((await tab(page, 'Pending').textContent()) ?? '')?.[1],
      );
    const before = await pending();
    // The admin rejects it here.
    await page.locator(`#row-${MEMBER_PENDING}`).click();
    await page.getByLabel('Review note').fill('Not needed.');
    await page.getByRole('button', { name: 'Reject', exact: true }).click();
    await expect(page.locator(`#row-${MEMBER_PENDING}`)).toHaveCount(0, {
      timeout: 12_000,
    });
    await expect.poll(pending, { timeout: 12_000 }).toBe(before - 1);
    // Done is not read to its end: it counts what was read, now with this.
    await expect.poll(done, { timeout: 12_000 }).toBe(decided + 1);
  });

  test('the last Load more keeps the focus in the list', async ({ page }) => {
    test.setTimeout(120_000);
    await signIn(page);
    await ask(page, 55);
    await go(page, '/approvals?tab=pending');
    await expect(page.locator('.ar-row')).toHaveCount(50);
    const more = page.locator('.ar-more');
    await more.focus();
    await page.keyboard.press('Enter');
    await expect(more).toHaveCount(0);
    await page.waitForTimeout(300);
    expect(
      await page.evaluate(() => document.activeElement?.tagName ?? ''),
    ).not.toBe('BODY');
  });

  test('two quick closes of a stacked request stay on Approvals', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await signIn(page);
    await go(page, '/approvals?tab=all');
    await page.locator('.ar-row').first().click();
    const detail = page.getByRole('region', { name: 'Query approval' });
    await expect(detail.locator('.ar-title')).toBeFocused();
    await page.evaluate(() => {
      for (let i = 0; i < 2; i++)
        window.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
        );
    });
    await page.waitForTimeout(500);
    await expect(page).toHaveURL(/\/approvals\?/);
    await expect(page.locator('.ar-list-pane')).toBeVisible();
  });

  test('one match is "1 request"', async ({ page }) => {
    await signIn(page);
    await ask(page, 4);
    await go(page, '/approvals?tab=all&q=Bulk fix 3');
    await expect(page.locator('.ar-count')).toHaveText(
      '1 request matching “Bulk fix 3”',
    );
  });

  test('a search that matches only in other views offers Clear filters', async ({
    page,
  }) => {
    await signIn(page);
    await go(page, '/approvals?tab=pending&q=Repair an incorrect display name');
    await expect(
      page.getByRole('heading', { name: /^No requests in Pending match/ }),
    ).toBeVisible();
    const clear = page.getByRole('button', { name: 'Clear filters' });
    await expect(clear).toBeVisible();
    await clear.click();
    await expect(page).not.toHaveURL(/q=/);
  });

  test('fast typing in the search keeps every key', async ({ page }) => {
    await signIn(page);
    await go(page, '/approvals?tab=all');
    await expect(page.locator('.ar-row').first()).toBeVisible();
    const field = page.getByLabel('Search approvals');
    await field.pressSequentially('update users set name', { delay: 0 });
    await expect(field).toHaveValue('update users set name');
    await expect(page).toHaveURL(/q=update\+users\+set\+name/);
    // A change of the address from elsewhere still reaches the field.
    await go(page, '/approvals?tab=all&q=maya');
    await expect(field).toHaveValue('maya');
  });

  test('a search starting with "all" keeps every key, typed slowly or fast', async ({
    page,
  }) => {
    await signIn(page);
    await go(page, '/approvals?tab=all');
    await expect(page.locator('.ar-row').first()).toBeVisible();
    const field = page.getByLabel('Search approvals');
    await field.pressSequentially('allow', { delay: 150 });
    await expect(field).toHaveValue('allow');
    await expect(page).toHaveURL(/[?&]q=allow(&|$)/);
    await field.fill('');
    await field.pressSequentially('allow', { delay: 0 });
    await expect(field).toHaveValue('allow');
    await expect(page).toHaveURL(/[?&]q=allow(&|$)/);
  });

  test('the search "all", typed or pasted, is a search', async ({ page }) => {
    await signIn(page);
    await go(page, '/approvals?tab=all');
    await expect(page.locator('.ar-row').first()).toBeVisible();
    const field = page.getByLabel('Search approvals');
    await field.pressSequentially('all', { delay: 50 });
    await expect(field).toHaveValue('all');
    await expect(page).toHaveURL(/[?&]q=all(&|$)/);
    await expect(page.locator('.ar-count')).toContainText('“all”');
    // Pasted at once: the field, the address and the list agree.
    await field.fill('');
    await expect(page).not.toHaveURL(/[?&]q=/);
    await field.fill('all');
    await expect(field).toHaveValue('all');
    await expect(page).toHaveURL(/[?&]q=all(&|$)/);
    await expect(page.locator('.ar-count')).toContainText('“all”');
  });

  test('a search typed then cleared leaves no filter', async ({ page }) => {
    await signIn(page);
    await go(page, '/approvals?tab=all');
    await expect(page.locator('.ar-row').first()).toBeVisible();
    const field = page.getByLabel('Search approvals');
    await field.pressSequentially('maya', { delay: 50 });
    await expect(page).toHaveURL(/[?&]q=maya(&|$)/);
    await expect(page.locator('.ar-count')).toContainText('“maya”');
    for (let i = 0; i < 4; i++) await page.keyboard.press('Backspace');
    await expect(field).toHaveValue('');
    await expect(page).not.toHaveURL(/[?&]q=/);
    await expect(page.locator('.ar-count')).not.toContainText('“');
  });

  test('a search finds requests past the first 50 and can be cleared', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await signIn(page);
    // 55 newer requests: the newest 50 hold none of the seeded ones.
    await ask(page, 55);
    await go(page, '/approvals?tab=all&q=Repair an incorrect display name');
    await expect(page.locator('.ar-count')).toHaveText(
      /^[1-9]\d* requests? matching “Repair an incorrect display name”$/,
    );
    await expect(page.locator('.ar-row').first()).toBeVisible();
    await page.getByRole('button', { name: 'Clear filters' }).click();
    await expect(page).not.toHaveURL(/[?&]q=/);
    await expect(page.getByLabel('Search approvals')).toHaveValue('');
    await expect(page.locator('.ar-row')).toHaveCount(50);
  });

  test('a request that does not load names the tab so', async ({ page }) => {
    await signIn(page);
    await go(page, `/approvals?tab=all&id=${id(899999)}`);
    await expect.poll(() => page.title()).not.toBe('Approvals — visp gate');
    await expect.poll(() => page.title()).toMatch(/^Request not loaded/);
  });
});

test.describe('W22.2 Clusters', () => {
  test('fast typing in the clusters search keeps every key', async ({
    page,
  }) => {
    await signIn(page);
    await go(page, '/clusters');
    const field = page.getByLabel('Search clusters');
    await expect(field).toBeVisible();
    await field.pressSequentially('commerce-primary', { delay: 0 });
    await expect(field).toHaveValue('commerce-primary');
    await expect(page).toHaveURL(/q=commerce-primary/);
  });

  test('the clusters search keeps a name starting with "all"', async ({
    page,
  }) => {
    await signIn(page);
    await go(page, '/clusters');
    const field = page.getByLabel('Search clusters');
    await expect(field).toBeVisible();
    await field.pressSequentially('alloy-prod', { delay: 150 });
    await expect(field).toHaveValue('alloy-prod');
    await expect(page).toHaveURL(/[?&]q=alloy-prod(&|$)/);
    await field.fill('');
    await field.pressSequentially('alloy-prod', { delay: 0 });
    await expect(field).toHaveValue('alloy-prod');
    await expect(page).toHaveURL(/[?&]q=alloy-prod(&|$)/);
  });

  test('the clusters search "all", typed or pasted, is a search', async ({
    page,
  }) => {
    await signIn(page);
    await go(page, '/clusters');
    const field = page.getByLabel('Search clusters');
    await expect(field).toBeVisible();
    const none = page.getByRole('heading', {
      name: 'No clusters match these filters',
    });
    await field.pressSequentially('all', { delay: 50 });
    await expect(field).toHaveValue('all');
    await expect(page).toHaveURL(/[?&]q=all(&|$)/);
    await expect(none).toBeVisible();
    await field.fill('');
    await expect(page).not.toHaveURL(/[?&]q=/);
    await expect(none).toHaveCount(0);
    // Pasted at once: the field, the address and the list agree.
    await field.fill('all');
    await expect(field).toHaveValue('all');
    await expect(page).toHaveURL(/[?&]q=all(&|$)/);
    await expect(none).toBeVisible();
  });

  test('"all" for the project in the address is no filter', async ({
    page,
  }) => {
    await signIn(page);
    await go(page, '/clusters');
    const rows = page.getByRole('row', { name: /^Open / });
    await expect(rows.first()).toBeVisible();
    const every = await rows.count();
    const none = page.getByRole('heading', {
      name: 'No clusters match these filters',
    });
    // A project that matches nothing first, so the change is seen.
    await go(page, `/clusters?project_id=${'0'.repeat(8)}`);
    await expect(none).toBeVisible();
    await go(page, '/clusters?project_id=all');
    await expect(none).toHaveCount(0);
    await expect(rows).toHaveCount(every);
  });
});

test.describe('W22.2 Discovery', () => {
  test('the search "all" is sent as a search', async ({ page }) => {
    await signIn(page);
    await go(page, '/clusters?tab=discovered');
    const field = page.getByLabel('Search discovered databases');
    await expect(field).toBeVisible();
    await expect(
      page.getByRole('heading', { name: /^No discovered databases/ }),
    ).toHaveCount(0);
    await field.fill('all');
    await expect(
      page.getByRole('heading', {
        name: 'No discovered databases match these filters',
      }),
    ).toBeVisible();
  });
});

test.describe('W22.2 Audit', () => {
  test('a filter note says nothing about all events while loading', async ({
    page,
  }) => {
    await installAuditTransport(page);
    await signIn(page);
    await page.evaluate(() => {
      window.__uiAuditFault = { path: '/audit', kind: 'hold' };
    });
    await go(page, '/audit?action_start=approval');
    const note = page.locator('.loaded-note');
    await expect(note).toContainText('Loading events');
    await expect(note).not.toContainText('all events');
    await page.evaluate(() => {
      window.__uiAuditFault = undefined;
    });
  });

  test('a leading space typed in the action filter does not stay', async ({
    page,
  }) => {
    await signIn(page);
    await go(page, '/audit');
    const field = page.getByLabel('Filter audit action');
    await field.fill(' approval');
    await expect(page).toHaveURL(/action_start=approval/);
    await field.blur();
    await expect(field).toHaveValue('approval');
  });
});

test.describe('W22.2 the date range', () => {
  const custom = async (page: Page) => {
    await signIn(page);
    await go(page, '/history');
    await page.getByRole('button', { name: 'Date range' }).click();
    await page
      .locator('.date-range-presets')
      .getByRole('button', { name: 'Custom' })
      .click();
    return {
      from: page.getByLabel('From date'),
      through: page.getByLabel('Through date'),
    };
  };

  test('a five-digit year is not applied as a range', async ({ page }) => {
    const { from } = await custom(page);
    await from.click();
    await page.keyboard.type('01012020');
    await expect(page).toHaveURL(/from=2020-01-01/);
    // One more digit in the year: the field keeps four digits of year.
    await page.keyboard.type('1');
    await page.waitForTimeout(300);
    expect(await from.inputValue()).not.toMatch(/^\d{5}/);
    await expect(page).not.toHaveURL(/from=20201/);
    // A five-digit year that comes without typing (autofill, a script)
    // is not a day either.
    await from.evaluate((input: HTMLInputElement) => {
      const set = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set;
      set?.call(input, '20201-01-01');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await expect(from).toHaveValue('20201-01-01');
    await page.waitForTimeout(300);
    await expect(page).not.toHaveURL(/from=20201/);
    await expect(
      page.getByText('The address asks for a date range that is not a date'),
    ).toHaveCount(0);
  });

  test('a date typed in one field leaves the other half-typed one alone', async ({
    page,
  }) => {
    const { from, through } = await custom(page);
    await through.click();
    await page.keyboard.type('12');
    await from.click();
    await page.keyboard.type('01012026');
    expect(
      await through.evaluate(
        (input: HTMLInputElement) => input.validity.badInput,
      ),
    ).toBe(true);
    await expect(page.locator('#date-range-unfinished')).toContainText(
      'The Through date is not a whole date',
    );
  });

  test('the custom range fits in the window at 1024×768', async ({ page }) => {
    await page.setViewportSize({ width: 1024, height: 768 });
    await installAuditTransport(page);
    await signIn(page);
    await go(page, '/audit');
    await page.getByRole('button', { name: 'Date range' }).click();
    await page
      .locator('.date-range-presets')
      .getByRole('button', { name: 'Custom' })
      .click();
    const box = await page.locator('.date-range-popover').boundingBox();
    expect(box!.y + box!.height).toBeLessThanOrEqual(768);
  });
});
