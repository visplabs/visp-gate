// I4: phones, Settings, Help (E18 History and Audit rows as cards on a
// phone, E23 one "Settings" heading above the tabs, E10 the guide's pictures
// and the docs from the palette and the user menu). The tests of a change
// fail on the code before it; those that say what stays as it was (the
// desktop table, the titles, the same data) pass before it too, as guards.
import { test, expect, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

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
/** What scrolls sideways on the page, if anything. */
const sideways = (page: Page) =>
  page.evaluate(() => [
    ...(document.documentElement.scrollWidth > innerWidth ? ['page'] : []),
    ...[...document.querySelectorAll('main *')]
      .filter(
        (element) =>
          element.scrollWidth > element.clientWidth + 1 &&
          ['auto', 'scroll'].includes(getComputedStyle(element).overflowX),
      )
      .map((element) => element.className),
  ]);
/** The label a cell shows before its value on a phone. */
const label = (page: Page, selector: string) =>
  page
    .locator(selector)
    .first()
    .evaluate((cell) =>
      getComputedStyle(cell, '::before').content.replace(/^"|"$/g, ''),
    );

const PAGES = [
  {
    name: 'History',
    path: '/history',
    table: '.history-table',
    labels: ['Cluster', 'User', 'Status', 'Rows', 'Duration', 'Time'],
  },
  {
    name: 'Audit',
    path: '/audit',
    table: '.audit-table',
    labels: ['Actor', 'Target', 'IP address', 'Time', 'Sealed', 'Details'],
  },
] as const;

test.describe('I4 E18 History and Audit on a phone', () => {
  for (const { name, path, table, labels } of PAGES) {
    test(`${name}: each row is a card with labels, nothing scrolls sideways`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await signIn(page);
      await go(page, path);
      const rows = page.locator(`${table} tbody tr:not(.day-heading)`);
      await rows.first().waitFor();
      expect(await sideways(page)).toEqual([]);
      // Cards: each row as wide as the content, one under the other.
      const [first, second] = await Promise.all([
        rows.nth(0).boundingBox(),
        rows.nth(1).boundingBox(),
      ]);
      expect(first!.x).toBeGreaterThanOrEqual(0);
      expect(first!.x + first!.width).toBeLessThanOrEqual(390);
      expect(first!.width).toBeGreaterThan(300);
      expect(second!.y).toBeGreaterThanOrEqual(first!.y + first!.height);
      // Every value but the first says what it is: its column's name.
      const heads = await page
        .locator(`${table} thead th`)
        .evaluateAll((all) => all.map((th) => th.textContent ?? ''));
      for (const text of labels) {
        const index = heads.indexOf(text);
        expect(index, text).toBeGreaterThan(0);
        expect(
          await label(
            page,
            `${table} tbody tr:not(.day-heading) td:nth-child(${index + 1})`,
          ),
          text,
        ).toBe(text);
      }
      // The row's main fact comes first, above every other value shown (a
      // value said above the SQL keeps its cell, out of sight, for screen
      // readers: 1 px).
      const cells = rows.first().locator('td');
      const main = (await cells.first().boundingBox())!;
      for (let i = 1; i < (await cells.count()); i++) {
        const box = await cells.nth(i).boundingBox();
        if (box && box.width > 2)
          expect(box.y, `cell ${i + 1}`).toBeGreaterThan(main.y);
      }
      const axe = await new AxeBuilder({ page })
        .include(table)
        .withTags(['wcag2a', 'wcag2aa'])
        .analyze();
      expect(axe.violations.map((violation) => violation.id)).toEqual([]);
    });

    test(`${name}: a screen reader still reads a table with its headers`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await signIn(page);
      await go(page, path);
      const grid = page.locator(table);
      await grid.locator('tbody tr:not(.day-heading)').first().waitFor();
      await expect(grid).toHaveAccessibleName(/./);
      const tree = await grid.ariaSnapshot();
      expect(tree).toMatch(/^- table/);
      for (const text of labels)
        expect(tree).toContain(`columnheader "${text}"`);
      expect(tree).toMatch(/- row /);
      expect(tree).toMatch(/- cell /);
    });

    test(`${name}: on a wide screen the table is as it was`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await signIn(page);
      await go(page, path);
      const row = page.locator(`${table} tbody tr:not(.day-heading)`).first();
      await row.waitFor();
      expect(await row.evaluate((r) => getComputedStyle(r).display)).toBe(
        'table-row',
      );
      await expect(page.locator(`${table} thead`)).toBeVisible();
    });
  }

  test('History: a card opens, and its links work, inside the screen', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await signIn(page);
    await go(page, '/history');
    const row = page
      .locator('.history-table tbody tr:not(.day-heading)')
      .first();
    await row.locator('button[aria-expanded]').click();
    const actions = row.locator('.history-expanded-actions a');
    await expect(actions.last()).toBeVisible();
    for (const link of await actions.all()) {
      const box = (await link.boundingBox())!;
      expect(box.x + box.width).toBeLessThanOrEqual(390);
    }
    const cluster = row.locator('td a[href^="/clusters/"]');
    await expect(cluster).toBeInViewport();
    const consoleLink = row.getByRole('link', {
      name: 'Open query in console',
    });
    await consoleLink.scrollIntoViewIfNeeded();
    await expect(consoleLink).toBeInViewport();
    expect(await sideways(page)).toEqual([]);
  });

  test('Audit: a card’s JSON details open inside the screen', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await signIn(page);
    await go(page, '/audit');
    const row = page.locator('.audit-table tbody tr:not(.day-heading)').first();
    await row.locator('summary', { hasText: 'JSON details' }).click();
    const json = row.locator('.json-preview');
    await expect(json).toBeVisible();
    const box = (await json.boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(390);
    await expect(
      row.getByRole('link', { name: 'Link to event' }),
    ).toBeVisible();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
  });
});

test.describe('I4 E23 Settings has one heading above its tabs', () => {
  const TABS = [
    ['general', 'General', 'Workspace settings', 'Settings — visp gate'],
    ['notices', 'Notices', 'Notices', 'Notices · Settings — visp gate'],
    [
      'discovery',
      'Cloud discovery',
      'Cloud discovery',
      'Cloud discovery · Settings — visp gate',
    ],
    [
      'preferences',
      'Profile',
      'Your settings',
      'Profile · Settings — visp gate',
    ],
  ] as const;
  for (const [tab, tabName, heading, title] of TABS)
    test(`${tabName}: one h1 "Settings", the tab starts at h2`, async ({
      page,
    }) => {
      await signIn(page);
      await go(page, `/settings?tab=${tab}`);
      const panel = page.getByRole('tabpanel');
      await expect(
        panel.getByRole('heading', { level: 2, name: heading, exact: true }),
      ).toBeVisible();
      await expect(page.locator('h1')).toHaveCount(1);
      const h1 = page.getByRole('heading', { level: 1 });
      await expect(h1).toHaveText('Settings');
      await expect(panel.locator('h1')).toHaveCount(0);
      // Above the tabs.
      const [top, tabs] = await Promise.all([
        h1.boundingBox(),
        page.getByRole('tablist').boundingBox(),
      ]);
      expect(top!.y + top!.height).toBeLessThanOrEqual(tabs!.y);
      await expect(page).toHaveTitle(title);
      // No heading level is skipped inside the tab, once it has loaded.
      await expect(panel.locator('[aria-busy="true"]')).toHaveCount(0);
      const levels = await panel
        .locator('h1, h2, h3, h4')
        .evaluateAll((all) => all.map((h) => Number(h.tagName[1])));
      expect(levels[0]).toBe(2);
      for (let i = 1; i < levels.length; i++)
        expect(levels[i]! - levels[i - 1]!).toBeLessThanOrEqual(1);
    });

  test('a member sees the same heading over Profile', async ({ page }) => {
    await signIn(page, 'member@visp.dev');
    await go(page, '/settings');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(
      'Settings',
    );
    await expect(
      page.getByRole('tabpanel').getByRole('heading', {
        level: 2,
        name: 'Your settings',
      }),
    ).toBeVisible();
    await expect(page.locator('h1')).toHaveCount(1);
  });
});

test.describe('I4 E10 Help pictures and the way to the docs', () => {
  for (const theme of ['light', 'dark'])
    test(`the demo guide shows its pictures (${theme})`, async ({ page }) => {
      await page.addInitScript(
        (theme) => localStorage.setItem('vda.theme', theme),
        theme,
      );
      await signIn(page);
      await page.goto('/help/demo');
      const pictures = page.locator('.markdown img');
      await expect(pictures).toHaveCount(2);
      for (const picture of await pictures.all()) {
        await picture.scrollIntoViewIfNeeded();
        await expect(picture).toHaveAttribute('alt', /\S.{19,}/);
        // Loaded, not broken, and as wide as the column at most.
        await expect
          .poll(() =>
            picture.evaluate(
              (img: HTMLImageElement) => img.complete && img.naturalWidth > 0,
            ),
          )
          .toBe(true);
        const fit = await picture.evaluate((img) => ({
          img: img.getBoundingClientRect().width,
          column: img.closest('.markdown')!.getBoundingClientRect().width,
        }));
        expect(fit.img).toBeLessThanOrEqual(fit.column);
        expect(fit.img).toBeGreaterThan(200);
      }
      const axe = await new AxeBuilder({ page })
        .include('.markdown')
        .withTags(['wcag2a', 'wcag2aa'])
        .analyze();
      expect(axe.violations.map((violation) => violation.id)).toEqual([]);
    });

  test('no published document points at a picture that is missing', async ({
    page,
  }) => {
    await signIn(page);
    for (const name of [
      'api',
      'architecture',
      'demo',
      'deployment',
      'development',
      'discovery',
      'security-model',
      'threat-model',
    ]) {
      await page.goto(`/help/${name}`);
      await page.locator('.markdown h1').waitFor();
      const broken = await page.locator('.markdown img').evaluateAll((all) =>
        Promise.all(
          (all as HTMLImageElement[]).map(async (img) => {
            img.loading = 'eager';
            await img.decode().catch(() => undefined);
            return img.naturalWidth > 0 ? null : img.getAttribute('src');
          }),
        ),
      );
      expect(broken.filter(Boolean), name).toEqual([]);
    }
  });

  test('a picture on a phone fits the screen', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await signIn(page);
    await page.goto('/help/demo');
    const picture = page.locator('.markdown img').first();
    await picture.scrollIntoViewIfNeeded();
    const box = (await picture.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(390);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
  });

  test('the command palette opens a document', async ({ page }) => {
    await signIn(page);
    await page.keyboard.press('Control+k');
    await page
      .getByRole('combobox', { name: 'Search pages and clusters' })
      .fill('threat');
    await page
      .getByRole('listbox', { name: 'Commands' })
      .getByRole('option', { name: 'Threat model' })
      .click();
    await expect(page).toHaveURL(/\/help\/threat-model$/);
    await expect(
      page.getByRole('heading', { level: 1, name: 'Threat model' }),
    ).toBeVisible();
  });

  test('the user menu opens the documentation, which lists every document', async ({
    page,
  }) => {
    await signIn(page);
    await page.getByRole('button', { name: 'User menu' }).click();
    await page.getByRole('menuitem', { name: 'Documentation' }).click();
    await expect(page).toHaveURL(/\/help$/);
    await expect(
      page.getByRole('heading', { level: 1, name: 'Documentation' }),
    ).toBeVisible();
    const list = page.getByRole('main').getByRole('link');
    await expect(list).toHaveCount(8);
    await list.filter({ hasText: 'Demo' }).first().click();
    await expect(page).toHaveURL(/\/help\/demo$/);
    await expect(
      page.getByRole('heading', { level: 1, name: 'Demo' }),
    ).toBeVisible();
  });
});

// I4 review r1: what the first version of the cards got wrong, and the
// guards its mutations showed were missing.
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
/** Each body row of the table as a screen reader gets it: its cells' names,
 * from the accessibility tree. */
async function readRows(page: Page, table: string) {
  const tree = await page.locator(table).ariaSnapshot();
  const rows: string[][] = [];
  const heads: string[] = [];
  let current: string[] | null = null;
  for (const line of tree.split('\n')) {
    if (/^\s*- row\b/.test(line)) {
      current = [];
      rows.push(current);
      continue;
    }
    const head = /^\s*- columnheader "(.*)"/.exec(line);
    if (head && rows.length === 1) heads.push(head[1]!);
    const cell = /^\s*- cell(?: "(.*?)")?:?/.exec(line);
    if (cell && current) current.push(cell[1] ?? '');
  }
  return { heads, rows: rows.filter((row) => row.length) };
}

test.describe('I4 fix round 1: cards on a phone', () => {
  for (const { name, path, table, labels } of PAGES)
    test(`${name}: every cell is read under its own column header, in every row`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await signIn(page);
      await go(page, path);
      await page
        .locator(`${table} tbody tr:not(.day-heading)`)
        .first()
        .waitFor();
      const { heads, rows } = await readRows(page, table);
      expect(heads.length).toBeGreaterThan(5);
      expect(rows.length).toBeGreaterThan(5);
      for (const [index, row] of rows.entries()) {
        expect(row, `row ${index + 1}`).toHaveLength(heads.length);
        // A labelled value is named with its label first: it must sit in
        // the column of that header.
        for (const text of labels) {
          const at = heads.indexOf(text);
          if (row[at])
            expect(row[at], `row ${index + 1}`).toMatch(
              new RegExp(`^${text}\\b`),
            );
        }
      }
    });

  for (const { name, path, table, labels } of PAGES)
    test(`${name}: every column's value shows in the card`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await signIn(page);
      await go(page, path);
      const rows = page.locator(`${table} tbody tr:not(.day-heading)`);
      await rows.first().waitFor();
      const heads = await page
        .locator(`${table} thead th`)
        .evaluateAll((all) => all.map((th) => th.textContent ?? ''));
      const shown = (box: { width: number; height: number } | null) =>
        !!box && box.width > 2 && box.height > 2;
      for (let r = 0; r < Math.min(await rows.count(), 12); r++) {
        const row = rows.nth(r);
        for (const text of labels) {
          const cell = row.locator(`td:nth-child(${heads.indexOf(text) + 1})`);
          // Status and User may be said above the SQL instead (the lead).
          const lead =
            text === 'Status'
              ? row.locator('.history-phone-status')
              : text === 'User'
                ? row.locator('.history-phone-who')
                : null;
          const inLead =
            lead && (await lead.count()) ? await lead.boundingBox() : null;
          expect(
            shown(await cell.boundingBox()) || shown(inLead),
            `row ${r + 1}: ${text}`,
          ).toBe(true);
        }
      }
    });

  for (const { name, path, table } of PAGES)
    test(`${name}: cards up to 900 px, the table from 901`, async ({
      page,
    }) => {
      await signIn(page);
      await go(page, path);
      const row = page.locator(`${table} tbody tr:not(.day-heading)`).first();
      await row.waitFor();
      for (const [width, display] of [
        [600, 'grid'],
        [601, 'grid'],
        [900, 'grid'],
        [901, 'table-row'],
        [1024, 'table-row'],
      ] as const) {
        await page.setViewportSize({ width, height: 900 });
        expect(
          await row.evaluate((r) => getComputedStyle(r).display),
          `${width}px`,
        ).toBe(display);
      }
    });

  for (const width of [390, 360])
    for (const length of [37, 72])
      test(`History at ${width} px: a ${length}-character cluster name stays in its cell`, async ({
        page,
      }) => {
        const long = 'orders-' + 'x'.repeat(length - 'orders-'.length);
        expect(long).toHaveLength(length);
        await answerWith(
          page,
          `if (path.startsWith('/history') && value?.items)
            value = { ...value, items: value.items.map((e) => ({ ...e, cluster_name: ${JSON.stringify(long)} })) };`,
        );
        await page.setViewportSize({ width, height: 844 });
        await signIn(page);
        await go(page, '/history');
        const rows = page.locator('.history-table tbody tr:not(.day-heading)');
        await rows.first().waitFor();
        const link = rows.first().locator('td a[href^="/clusters/"]');
        await expect(link).toHaveText(long);
        const cell = (await link.locator('xpath=..').boundingBox())!;
        // Every line of the name is inside its cell.
        const lines = await link.evaluate((a) =>
          [...a.getClientRects()].map((r) => ({ x: r.x, right: r.right })),
        );
        for (const line of lines) {
          expect(line.x).toBeGreaterThanOrEqual(cell.x - 0.5);
          expect(line.right).toBeLessThanOrEqual(cell.x + cell.width + 0.5);
        }
        expect(await sideways(page)).toEqual([]);
      });

  test('History on a phone: the linked query is one evenly tinted card', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await signIn(page);
    await go(page, '/history');
    const first = page
      .locator('.history-table tbody tr:not(.day-heading)')
      .first();
    const id = await first.getAttribute('data-entry');
    await go(page, `/history?entry=${id}`);
    const card = page.locator(`.history-table tr[data-entry="${id}"]`);
    await expect(card).toHaveAttribute('data-linked', 'true');
    const tint = await page.evaluate(() => {
      const probe = document.createElement('div');
      probe.style.background = 'var(--action-soft)';
      document.body.append(probe);
      const color = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return color;
    });
    expect(
      await card.evaluate((tr) => getComputedStyle(tr).backgroundColor),
    ).toBe(tint);
    // No cell paints its own patch over the card.
    const cells = await card
      .locator('td')
      .evaluateAll((all) =>
        all.map((td) => getComputedStyle(td).backgroundColor),
      );
    for (const color of cells) expect(color).toBe('rgba(0, 0, 0, 0)');
  });

  test('every published document is in the command palette', async ({
    page,
  }) => {
    await signIn(page);
    const titles = [
      'Demo',
      'Architecture',
      'Security model',
      'Threat model',
      'Deployment and operations',
      'AWS discovery',
      'HTTP API contract (v1)',
      'Development',
    ];
    await page.keyboard.press('Control+k');
    const search = page.getByRole('combobox', {
      name: 'Search pages and clusters',
    });
    for (const title of titles) {
      await search.fill(title);
      await expect(
        page
          .getByRole('listbox', { name: 'Commands' })
          .getByRole('option', { name: title, exact: true }),
        title,
      ).toHaveCount(1);
    }
  });
});
