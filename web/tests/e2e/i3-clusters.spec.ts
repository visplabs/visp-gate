// I3: Clusters (E13 the filters behind one button when there are few
// clusters, E16 Add cluster: no provider chosen for you, the TLS default
// explained, a warning before saving without a passed test). The tests of a
// change fail on the code before it; those that say what stays as it was
// (more clusters, a filter in the address) pass before it too, as guards.
import { test, expect, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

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
/** The demo server answers, then `change` (JavaScript with `path` and
 * `value`) rewrites its answer. */
const answerWith = (page: Page, change: string) =>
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
    let value = await original(path, init);
    ${change}
    return value;
  };
}`,
    });
  });
/** Five clusters, as a small workspace has. */
const FEW = `
  if (path === '/clusters' && (!init || !init.method || init.method === 'GET'))
    value = { ...value, items: value.items.slice(0, 5) };
`;
/** `n` clusters, or `window.clusterCount` once the page sets it. */
const COUNT = (n: number) => `
  if (path === '/clusters' && (!init || !init.method || init.method === 'GET'))
    value = { ...value, items: value.items.slice(0, window.clusterCount ?? ${n}) };
`;
/** The cluster list answers after 1.5 s. */
const SLOW = `
  if (path === '/clusters' && (!init || !init.method || init.method === 'GET'))
    await new Promise((resolve) => setTimeout(resolve, 1500));
`;
/** Counts the clusters created. */
const COUNT_POSTS = `
  if (path === '/clusters' && init && init.method === 'POST')
    window.posts = (window.posts ?? 0) + 1;
`;
/** Reads the cluster list again, as when the window gets the focus back
 * after a while: the remembered answer is out of date by then. */
async function readAgain(page: Page) {
  await page.clock.fastForward('00:20');
  await page.evaluate(() => {
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('visibilitychange'));
  });
}
const filtersButton = (page: Page) =>
  page.getByRole('button', { name: /^Filters/ });
const search = (page: Page) => page.getByLabel('Search clusters');

test.describe('I3 E13 few clusters: the filters behind one button', () => {
  test('five clusters: one Filters button; opening shows all six, focus and count right', async ({
    page,
  }) => {
    await answerWith(page, FEW);
    await signIn(page);
    await go(page, '/clusters');
    await expect(page.locator('h1 .heading-count')).toHaveText('5');
    const button = filtersButton(page);
    await expect(button).toBeVisible();
    await expect(button).toHaveAttribute('aria-expanded', 'false');
    await expect(search(page)).toBeHidden();
    for (const name of [
      'Filter project',
      'Environments',
      'Engines',
      'Clouds',
      'Health states',
    ])
      await expect(page.getByRole('combobox', { name })).toBeHidden();
    // Sort and view are not filters: they stay.
    await expect(
      page.getByRole('combobox', { name: 'Sort clusters' }),
    ).toBeVisible();

    await button.focus();
    await page.keyboard.press('Enter');
    await expect(button).toHaveAttribute('aria-expanded', 'true');
    await expect(button).toBeFocused();
    await expect(search(page)).toBeVisible();
    // The next stop after the button is the first filter.
    await page.keyboard.press('Tab');
    await expect(search(page)).toBeFocused();

    await page.getByRole('combobox', { name: 'Environments' }).click();
    await page.getByRole('option', { name: 'Staging', exact: true }).click();
    await expect(page).toHaveURL(/environment=staging/);
    await expect(button).toHaveAccessibleName('Filters, 1 active');
    const filtered = await page.locator('h1 .heading-count').textContent();
    expect(filtered).toMatch(/ of 5$/);

    // Closing never loses a filter: it stays applied and counted.
    await button.click();
    await expect(button).toHaveAttribute('aria-expanded', 'false');
    await expect(page).toHaveURL(/environment=staging/);
    await expect(page.locator('h1 .heading-count')).toHaveText(filtered!);
    await expect(button).toHaveAccessibleName('Filters, 1 active');
    await expect(button).toContainText('1');
    const scan = await new AxeBuilder({ page }).include('main').analyze();
    expect(scan.violations.map((v) => v.id)).toEqual([]);
  });

  test('a filter in the address shows the filters as today', async ({
    page,
  }) => {
    await answerWith(page, FEW);
    await signIn(page);
    await go(page, '/clusters?environment=production');
    await expect(
      page.getByRole('combobox', { name: 'Environments' }),
    ).toBeVisible();
    await expect(search(page)).toBeVisible();
    await expect(filtersButton(page)).toHaveCount(0);
  });

  test('exactly eight clusters: the Filters button', async ({ page }) => {
    await answerWith(page, COUNT(8));
    await signIn(page);
    await go(page, '/clusters');
    await expect(page.locator('h1 .heading-count')).toHaveText('8');
    await expect(filtersButton(page)).toBeVisible();
    await expect(search(page)).toBeHidden();
    // No filter on: no count on the button.
    await expect(filtersButton(page)).toHaveAccessibleName('Filters');
    await expect(filtersButton(page).locator('.filters-count')).toHaveCount(0);
  });

  test('exactly nine clusters: the filters show as today', async ({ page }) => {
    await answerWith(page, COUNT(9));
    await signIn(page);
    await go(page, '/clusters');
    await expect(page.locator('h1 .heading-count')).toHaveText('9');
    await expect(search(page)).toBeVisible();
    await expect(filtersButton(page)).toHaveCount(0);
  });

  test('while ten clusters load, the Filters button never shows', async ({
    page,
  }) => {
    await answerWith(page, SLOW);
    await signIn(page);
    await page.evaluate(() => {
      const seen = window as unknown as { buttonSeen: boolean };
      seen.buttonSeen = false;
      new MutationObserver(() => {
        if (document.querySelector('.filters-toggle')) seen.buttonSeen = true;
      }).observe(document.body, { childList: true, subtree: true });
    });
    await go(page, '/clusters');
    await expect(page.locator('h1 .heading-count')).toHaveText('10');
    await expect(search(page)).toBeVisible();
    expect(
      await page.evaluate(
        () => (window as unknown as { buttonSeen: boolean }).buttonSeen,
      ),
    ).toBe(false);
  });

  test('nine becoming eight while typing keeps the bar, the text and the focus', async ({
    page,
  }) => {
    await page.clock.install();
    await answerWith(page, COUNT(9));
    await signIn(page);
    await go(page, '/clusters');
    await expect(page.locator('h1 .heading-count')).toHaveText('9');
    await search(page).click();
    await page.keyboard.type('c');
    await page.evaluate(() => {
      (window as unknown as { clusterCount: number }).clusterCount = 8;
    });
    await readAgain(page);
    await expect(page.locator('h1 .heading-count')).toHaveText(/ of 8$/);
    await page.keyboard.type('o');
    await expect(search(page)).toBeFocused();
    await expect(search(page)).toHaveValue('co');
    await expect(filtersButton(page)).toHaveCount(0);
  });

  test('eight becoming nine while typing keeps the button, the text and the focus', async ({
    page,
  }) => {
    await page.clock.install();
    await answerWith(page, COUNT(8));
    await signIn(page);
    await go(page, '/clusters');
    await expect(page.locator('h1 .heading-count')).toHaveText('8');
    await filtersButton(page).click();
    await search(page).click();
    await page.keyboard.type('c');
    await page.evaluate(() => {
      (window as unknown as { clusterCount: number }).clusterCount = 9;
    });
    await readAgain(page);
    await expect(page.locator('h1 .heading-count')).toHaveText(/ of 9$/);
    await page.keyboard.type('o');
    await expect(search(page)).toBeFocused();
    await expect(search(page)).toHaveValue('co');
    await expect(filtersButton(page)).toHaveAttribute('aria-expanded', 'true');
  });

  test('more than eight clusters: the filters show as today', async ({
    page,
  }) => {
    await signIn(page);
    await go(page, '/clusters');
    await expect(page.locator('h1 .heading-count')).toHaveText('10');
    await expect(search(page)).toBeVisible();
    await expect(filtersButton(page)).toHaveCount(0);
  });

  test('on a phone the Filters button and the open filters fit', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await answerWith(page, FEW);
    await signIn(page);
    await go(page, '/clusters');
    await filtersButton(page).click();
    await expect(search(page)).toBeVisible();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
  });
});

async function basics(page: Page, name: string) {
  await go(page, '/clusters?add=true');
  const dialog = page.getByRole('dialog', { name: 'Add a cluster' });
  await dialog.getByRole('combobox', { name: 'Project', exact: true }).click();
  await page.getByRole('option', { name: 'Commerce', exact: true }).click();
  await dialog.getByLabel('Cluster name', { exact: true }).fill(name);
  return dialog;
}
async function chooseProvider(page: Page) {
  await page
    .getByRole('dialog')
    .getByRole('combobox', { name: 'Provider', exact: true })
    .click();
  await page.getByRole('option', { name: 'aws', exact: true }).click();
}
async function connection(page: Page, host: string) {
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Host', { exact: true }).fill(host);
  await dialog.getByLabel('Database', { exact: true }).fill('shop');
  await dialog.getByLabel('Username', { exact: true }).fill('vda_gateway');
  await dialog.getByLabel('Password', { exact: true }).fill('secret-value');
}

test.describe('I3 E16 Add cluster', () => {
  test('no provider is chosen for you; Continue asks for one', async ({
    page,
  }) => {
    await signIn(page);
    const dialog = await basics(page, 'i3-provider');
    const provider = dialog.getByRole('combobox', {
      name: 'Provider',
      exact: true,
    });
    await expect(provider).toHaveText(/Choose/);
    await dialog.getByRole('button', { name: 'Continue' }).click();
    await expect(
      dialog.getByText('Choose where the database runs.'),
    ).toBeVisible();
    await expect(provider).toBeFocused();
    await expect(dialog.getByLabel('Host', { exact: true })).toHaveCount(0);
    await chooseProvider(page);
    await expect(
      dialog.getByText('Choose where the database runs.'),
    ).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Continue' }).click();
    await expect(dialog.getByLabel('Host', { exact: true })).toBeVisible();
  });

  test('the TLS default says what it does and when to change it', async ({
    page,
  }) => {
    await signIn(page);
    const dialog = await basics(page, 'i3-tls');
    await chooseProvider(page);
    await dialog.getByRole('button', { name: 'Continue' }).click();
    const tls = dialog.getByRole('combobox', { name: 'TLS mode', exact: true });
    await expect(tls).toHaveText(/verify full/);
    const hint = dialog.locator(
      '#' + (await tls.getAttribute('aria-describedby')),
    );
    await expect(hint).toContainText('certificate');
    await expect(hint).toContainText('disable');
  });

  test('saving without a test asks first, and Cancel keeps the form', async ({
    page,
  }) => {
    await signIn(page);
    const dialog = await basics(page, 'i3-untested');
    await chooseProvider(page);
    await dialog.getByRole('button', { name: 'Continue' }).click();
    await connection(page, 'shop.internal.example');
    await dialog.getByRole('button', { name: 'Continue' }).click();
    await dialog.getByRole('button', { name: 'Create cluster' }).click();
    const confirm = page.getByRole('dialog', {
      name: 'Save without a passed connection test?',
    });
    await expect(confirm).toContainText('The connection was not tested.');
    await confirm.getByRole('button', { name: 'Cancel' }).click();
    await expect(confirm).toHaveCount(0);
    await expect(
      page.getByRole('dialog', { name: 'Add a cluster' }),
    ).toBeVisible();
    await dialog.getByRole('button', { name: 'Create cluster' }).click();
    await page
      .getByRole('dialog', { name: 'Save without a passed connection test?' })
      .getByRole('button', { name: 'Save anyway' })
      .click();
    await expect(
      page.getByRole('row', { name: 'Open i3-untested', exact: true }),
    ).toBeVisible();
  });

  test('saving after a failed test names the failure', async ({ page }) => {
    await signIn(page);
    const dialog = await basics(page, 'i3-failed');
    await chooseProvider(page);
    await dialog.getByRole('button', { name: 'Continue' }).click();
    await connection(page, 'demo-postgres');
    await dialog.getByRole('button', { name: 'Test connection' }).click();
    await expect(dialog.getByRole('alert')).toContainText(
      'Target database unavailable',
    );
    await dialog.getByRole('button', { name: 'Continue' }).click();
    await dialog.getByRole('button', { name: 'Create cluster' }).click();
    const confirm = page.getByRole('dialog', {
      name: 'Save without a passed connection test?',
    });
    await expect(confirm).toContainText(
      'The connection test failed: Target database unavailable',
    );
  });

  test('a passed test is kept after Back: no question', async ({ page }) => {
    await signIn(page);
    const dialog = await basics(page, 'i3-back-pass');
    await chooseProvider(page);
    await dialog.getByRole('button', { name: 'Continue' }).click();
    await connection(page, 'shop.internal.example');
    await dialog.getByRole('button', { name: 'Test connection' }).click();
    await expect(dialog.getByText('18 ms')).toBeVisible();
    await dialog.getByRole('button', { name: 'Continue' }).click();
    await dialog.getByRole('button', { name: 'Back' }).click();
    await dialog.getByRole('button', { name: 'Continue' }).click();
    await dialog.getByRole('button', { name: 'Create cluster' }).click();
    await expect(
      page.getByRole('row', { name: 'Open i3-back-pass', exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole('dialog', {
        name: 'Save without a passed connection test?',
      }),
    ).toHaveCount(0);
  });

  test('a failed test is named after Back', async ({ page }) => {
    await signIn(page);
    const dialog = await basics(page, 'i3-back-fail');
    await chooseProvider(page);
    await dialog.getByRole('button', { name: 'Continue' }).click();
    await connection(page, 'demo-postgres');
    await dialog.getByRole('button', { name: 'Test connection' }).click();
    await expect(dialog.getByRole('alert')).toContainText(
      'Target database unavailable',
    );
    await dialog.getByRole('button', { name: 'Continue' }).click();
    await dialog.getByRole('button', { name: 'Back' }).click();
    await dialog.getByRole('button', { name: 'Continue' }).click();
    await dialog.getByRole('button', { name: 'Create cluster' }).click();
    await expect(
      page.getByRole('dialog', {
        name: 'Save without a passed connection test?',
      }),
    ).toContainText('The connection test failed: Target database unavailable');
  });

  test('a field changed after a pass asks again; Cancel gives the focus back', async ({
    page,
  }) => {
    await signIn(page);
    const dialog = await basics(page, 'i3-changed');
    await chooseProvider(page);
    await dialog.getByRole('button', { name: 'Continue' }).click();
    await connection(page, 'shop.internal.example');
    await dialog.getByRole('button', { name: 'Test connection' }).click();
    await expect(dialog.getByText('18 ms')).toBeVisible();
    await dialog.getByLabel('Database', { exact: true }).fill('shop_eu');
    await dialog.getByRole('button', { name: 'Continue' }).click();
    const create = dialog.getByRole('button', { name: 'Create cluster' });
    const box = (await create.boundingBox())!;
    await page.mouse.move(0, 0);
    const before = await page.screenshot({ clip: box });
    await create.click();
    const confirm = page.getByRole('dialog', {
      name: 'Save without a passed connection test?',
    });
    await expect(confirm).toContainText('The connection was not tested.');
    // The question dims the wizard under it, as a confirmation dims the
    // page: the wizard's filled button is no longer shown as it was.
    await page.mouse.move(0, 0);
    await page.waitForTimeout(300);
    const under = await page.screenshot({ clip: box });
    expect(under.equals(before)).toBe(false);
    await confirm.getByRole('button', { name: 'Cancel' }).click();
    await expect(confirm).toHaveCount(0);
    await expect(create).toBeFocused();
  });

  test('"Choose where the database runs." is gone after Cancel and reopening', async ({
    page,
  }) => {
    await signIn(page);
    const dialog = await basics(page, 'i3-reopen');
    await dialog.getByRole('button', { name: 'Continue' }).click();
    await expect(
      dialog.getByText('Choose where the database runs.'),
    ).toBeVisible();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toHaveCount(0);
    await go(page, '/clusters?add=true');
    await expect(
      page.getByRole('dialog', { name: 'Add a cluster' }),
    ).toBeVisible();
    await expect(page.getByText('Choose where the database runs.')).toHaveCount(
      0,
    );
  });

  test('"Choose where the database runs." is gone after browser Back and reopening', async ({
    page,
  }) => {
    await signIn(page);
    // From the cluster list, so that Back goes to the list, which stays.
    await go(page, '/clusters');
    await page.getByRole('heading', { level: 1, name: /^Clusters/ }).waitFor();
    const dialog = await basics(page, 'i3-back-reopen');
    await dialog.getByRole('button', { name: 'Continue' }).click();
    await expect(
      dialog.getByText('Choose where the database runs.'),
    ).toBeVisible();
    await page.goBack();
    await expect(dialog).toHaveCount(0);
    await expect(page).toHaveURL(/\/clusters$/);
    await go(page, '/clusters?add=true');
    await expect(
      page.getByRole('dialog', { name: 'Add a cluster' }),
    ).toBeVisible();
    await expect(page.getByText('Choose where the database runs.')).toHaveCount(
      0,
    );
  });

  test('Create cluster pressed twice creates one cluster', async ({ page }) => {
    await answerWith(page, COUNT_POSTS);
    await signIn(page);
    const dialog = await basics(page, 'i3-twice');
    await chooseProvider(page);
    await dialog.getByRole('button', { name: 'Continue' }).click();
    await connection(page, 'shop.internal.example');
    await dialog.getByRole('button', { name: 'Test connection' }).click();
    await expect(dialog.getByText('18 ms')).toBeVisible();
    await dialog.getByRole('button', { name: 'Continue' }).click();
    await dialog.getByRole('button', { name: 'Create cluster' }).dblclick();
    await expect(
      page.getByRole('row', { name: 'Open i3-twice', exact: true }),
    ).toHaveCount(1);
    await page.waitForTimeout(500);
    expect(
      await page.evaluate(() => (window as unknown as { posts: number }).posts),
    ).toBe(1);
    await expect(
      page.getByRole('row', { name: 'Open i3-twice', exact: true }),
    ).toHaveCount(1);
  });

  test('saving after a passed test is unchanged: no question', async ({
    page,
  }) => {
    await signIn(page);
    const dialog = await basics(page, 'i3-passed');
    await chooseProvider(page);
    await dialog.getByRole('button', { name: 'Continue' }).click();
    await connection(page, 'shop.internal.example');
    await dialog.getByRole('button', { name: 'Test connection' }).click();
    await expect(dialog.getByText('18 ms')).toBeVisible();
    await dialog.getByRole('button', { name: 'Continue' }).click();
    await dialog.getByRole('button', { name: 'Create cluster' }).click();
    await expect(
      page.getByRole('row', { name: 'Open i3-passed', exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole('dialog', {
        name: 'Save without a passed connection test?',
      }),
    ).toHaveCount(0);
  });
});

// I3 fix round 2. The session dialog is mounted at the shell, outside every
// other dialog: it must still be the top layer, whatever is open under it.
/** The session dialog is drawn over every point of itself (its corners,
 * its title, its password field and its button). */
async function sessionOnTop(page: Page) {
  const session = page.getByRole('dialog', { name: 'Your session expired' });
  await expect(session).toBeVisible();
  const password = session.getByLabel('Password', { exact: true });
  const points: [number, number][] = [];
  const box = (await session.boundingBox())!;
  points.push(
    [box.x + 12, box.y + 12],
    [box.x + box.width - 12, box.y + 12],
    [box.x + 12, box.y + box.height - 12],
    [box.x + box.width - 12, box.y + box.height - 12],
  );
  for (const part of [
    password,
    session.getByRole('heading', { name: 'Your session expired' }),
    session.getByRole('button', { name: 'Resume session' }),
  ]) {
    const b = (await part.boundingBox())!;
    points.push([b.x + b.width / 2, b.y + b.height / 2]);
  }
  // What is drawn on top, not only what takes the click: the layers under
  // the top one ignore the pointer, so for a moment every element takes it.
  const owners = await page.evaluate((points) => {
    const style = document.createElement('style');
    style.textContent = '* { pointer-events: auto !important; }';
    document.head.append(style);
    const found = points.map(
      ([x, y]) =>
        document
          .elementFromPoint(x, y)
          ?.closest('[role="dialog"]')
          ?.getAttribute('aria-labelledby') ?? null,
    );
    style.remove();
    return found;
  }, points);
  const id = await session.getAttribute('aria-labelledby');
  expect(owners).toEqual(points.map(() => id));
  return { session, password };
}
async function expire(page: Page) {
  await page.evaluate(() => dispatchEvent(new Event('vda:session-expired')));
}

test.describe('I3 the session dialog is the top layer', () => {
  test('the session expires while the save question is open', async ({
    page,
  }) => {
    await signIn(page);
    const dialog = await basics(page, 'i3-session');
    await chooseProvider(page);
    await dialog.getByRole('button', { name: 'Continue' }).click();
    await connection(page, 'shop.internal.example');
    await dialog.getByRole('button', { name: 'Continue' }).click();
    await dialog.getByRole('button', { name: 'Create cluster' }).click();
    const confirm = page.getByRole('dialog', {
      name: 'Save without a passed connection test?',
    });
    await expect(confirm).toBeVisible();
    await expire(page);
    const { session, password } = await sessionOnTop(page);
    // A click on the field types there; it does not close the dialog.
    await password.click();
    await page.keyboard.type('demo-password');
    await expect(session).toBeVisible();
    await expect(password).toHaveValue('demo-password');
    await session.getByRole('button', { name: 'Resume session' }).click();
    await expect(session).toHaveCount(0);
    // Back where the person was: the question, then the wizard.
    await expect(confirm).toBeVisible();
    await confirm.getByRole('button', { name: 'Cancel' }).click();
    await expect(
      dialog.getByRole('button', { name: 'Create cluster' }),
    ).toBeFocused();
  });

  test('over a plain dialog', async ({ page }) => {
    await signIn(page);
    await page.keyboard.press('Control+k');
    const palette = page.getByRole('dialog', {
      name: 'Jump to a page or cluster',
    });
    await expect(palette).toBeVisible();
    await expire(page);
    const { password } = await sessionOnTop(page);
    await password.click();
    await expect(password).toBeFocused();
  });

  test('over a drawer', async ({ page }) => {
    await signIn(page);
    await go(page, '/settings?tab=discovery');
    await page
      .getByRole('button', { name: 'History', exact: true })
      .first()
      .click();
    await expect(
      page.getByRole('dialog', { name: /^Scan history/ }),
    ).toBeVisible();
    await expire(page);
    const { password } = await sessionOnTop(page);
    await password.click();
    await expect(password).toBeFocused();
  });
});

test.describe('I3 a passed test describes the endpoint that was tested', () => {
  async function passedThen(
    page: Page,
    name: string,
    change: (dialog: ReturnType<Page['getByRole']>) => Promise<void>,
  ) {
    await signIn(page);
    const dialog = await basics(page, name);
    await chooseProvider(page);
    await dialog.getByRole('button', { name: 'Continue' }).click();
    await connection(page, 'shop.internal.example');
    await dialog.getByRole('button', { name: 'Test connection' }).click();
    await expect(dialog.getByText('18 ms')).toBeVisible();
    await change(dialog);
    await dialog.getByRole('button', { name: 'Continue' }).click();
    await dialog.getByRole('button', { name: 'Create cluster' }).click();
    await expect(
      page.getByRole('dialog', {
        name: 'Save without a passed connection test?',
      }),
    ).toContainText('The connection was not tested.');
  }
  test('another host asks again', async ({ page }) => {
    await passedThen(page, 'i3-host', (dialog) =>
      dialog.getByLabel('Host', { exact: true }).fill('other.internal.example'),
    );
  });
  test('another password asks again', async ({ page }) => {
    await passedThen(page, 'i3-password', (dialog) =>
      dialog.getByLabel('Password', { exact: true }).fill('another-secret'),
    );
  });
  test('a pass does not outlive closing the wizard', async ({ page }) => {
    await signIn(page);
    const dialog = await basics(page, 'i3-closed');
    await chooseProvider(page);
    await dialog.getByRole('button', { name: 'Continue' }).click();
    await connection(page, 'shop.internal.example');
    await dialog.getByRole('button', { name: 'Test connection' }).click();
    await expect(dialog.getByText('18 ms')).toBeVisible();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toHaveCount(0);
    // Reopened, the wizard keeps what was typed, on the same step.
    await go(page, '/clusters?add=true');
    await expect(dialog).toBeVisible();
    await dialog
      .getByLabel('Host', { exact: true })
      .fill('other.internal.example');
    await dialog.getByRole('button', { name: 'Continue' }).click();
    await dialog.getByRole('button', { name: 'Create cluster' }).click();
    await expect(
      page.getByRole('dialog', {
        name: 'Save without a passed connection test?',
      }),
    ).toContainText('The connection was not tested.');
  });
});
