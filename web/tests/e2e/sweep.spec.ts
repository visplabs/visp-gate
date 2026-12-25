// Defects found by the 0.2.3 console sweep; each test fails without its fix.
import { test, expect, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { installAuditTransport, type AuditFault } from './audit-transport';
const alertOf = (page: Page) => page.getByRole('alert');

test('D01: a wrong password shows and announces why sign-in failed', async ({
  page,
}) => {
  await page.goto('/login');
  await page.getByLabel('Password', { exact: true }).fill('not-the-password');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  const alert = alertOf(page);
  await expect(alert).toBeVisible();
  await expect(alert).toContainText('Invalid credentials');
  const box = await alert.boundingBox();
  expect(box?.height ?? 0).toBeGreaterThan(10);
});

const PRODUCTION = '00000000-0000-4000-8000-000000000100'; // MySQL
const POSTGRES = '00000000-0000-4000-8000-000000000101'; // orders-replica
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
/** Calls the (mock) API as the signed-in person. */
const api = <T = unknown>(page: Page, path: string, init?: RequestInit) =>
  page.evaluate(
    async ({ path, init }) => {
      const modulePath = '/src/api/client.ts';
      const client = await import(modulePath);
      return client.request(path, init);
    },
    { path, init },
  ) as Promise<T>;
const put = (body: unknown): RequestInit => ({
  method: 'PUT',
  body: JSON.stringify(body),
});
const editor = (page: Page) =>
  page.getByRole('textbox', { name: 'SQL editor' });

/** Makes the mock answer `path` with a fault until `release`. */
const fault = (page: Page, value: AuditFault) =>
  page.evaluate((value) => {
    window.__uiAuditFault = value;
  }, value);
const release = (page: Page) =>
  page.evaluate(() => {
    window.__uiAuditFault = undefined;
  });
const placeholder = (page: Page) => page.locator('.cm-placeholder');
/** The console route is loaded lazily and may show "Loading workspace" for a
 * while under load: wait for its editor before anything else. */
const consoleReady = (page: Page) =>
  expect(editor(page)).toBeVisible({ timeout: 20_000 });
/** The SQL in the editor, without the drawn placeholder. */
const sqlOf = (page: Page) =>
  editor(page).evaluate((element) => {
    const copy = element.cloneNode(true) as Element;
    copy.querySelectorAll('.cm-placeholder').forEach((hint) => hint.remove());
    return copy.textContent;
  });
const expectEmpty = (page: Page) => expect.poll(() => sqlOf(page)).toBe('');
/** The schema panel has drawn its tables, so the console has the schema. */
const schemaShown = (page: Page) =>
  expect(page.locator('.schema-table').first()).toBeVisible();
const blockEverything = async (page: Page, cluster = PRODUCTION) => {
  const policy = await api<Record<string, unknown>>(
    page,
    `/clusters/${cluster}/policy`,
  );
  await api(
    page,
    `/clusters/${cluster}/policy`,
    put({ ...policy, blocked_tables: ['*'] }),
  );
};
const MYSQL_STARTER =
  'SELECT `id`, `name`, `email`, `created_at`FROM `commerce`.`users`LIMIT 10;';
const POSTGRES_STARTER =
  'SELECT "id", "name", "email", "created_at"FROM "public"."users"LIMIT 10;';

test.describe('D03: the console starts with a query that can run', () => {
  test("MySQL: a new tab reads the database's first table", async ({
    page,
  }) => {
    await signIn(page);
    await go(page, `/console?cluster_id=${PRODUCTION}`);
    await consoleReady(page);
    await expect(editor(page)).toHaveText(MYSQL_STARTER);
    await expect(editor(page)).not.toContainText('ORDER BY created_at');
  });
  test('PostgreSQL: the starter reads public and runs', async ({ page }) => {
    await signIn(page);
    await go(page, `/console?cluster_id=${POSTGRES}`);
    await consoleReady(page);
    await expect(editor(page)).toHaveText(POSTGRES_STARTER);
    const run = page.getByRole('button', { name: 'Run on production' });
    await expect(run).toBeEnabled();
    await run.click();
    await expect(page.getByRole('grid')).toBeVisible();
  });
  test('it skips a table the policy blocks', async ({ page }) => {
    await signIn(page);
    const policy = await api<Record<string, unknown>>(
      page,
      `/clusters/${PRODUCTION}/policy`,
    );
    await api(
      page,
      `/clusters/${PRODUCTION}/policy`,
      put({ ...policy, blocked_tables: ['users'] }),
    );
    await go(page, `/console?cluster_id=${PRODUCTION}`);
    await consoleReady(page);
    await expect(editor(page)).toContainText('FROM `commerce`.`orders`');
  });
  test('when the policy blocks every table, the hint says so', async ({
    page,
  }) => {
    await signIn(page);
    await blockEverything(page);
    await go(page, `/console?cluster_id=${PRODUCTION}`);
    await consoleReady(page);
    await schemaShown(page);
    await expect(placeholder(page)).toContainText(
      'The policy blocks every table in this database.',
    );
    await expect(placeholder(page)).not.toContainText('pick a table');
    await expectEmpty(page);
  });
  test('while the schema loads the editor is empty, and a typed draft stays', async ({
    page,
  }) => {
    await installAuditTransport(page);
    await signIn(page);
    await fault(page, { path: `/clusters/${POSTGRES}/schema`, kind: 'hold' });
    await go(page, `/console?cluster_id=${POSTGRES}`);
    await consoleReady(page);
    await expect(
      page.getByRole('button', { name: 'Run on production' }),
    ).toBeVisible();
    await expectEmpty(page);
    await expect(placeholder(page)).toContainText('Write a query here');
    await editor(page).fill('SELECT 1 AS mine');
    await release(page);
    await schemaShown(page);
    await expect(editor(page)).toHaveText('SELECT 1 AS mine');
  });
  test('when the schema cannot be read, the editor is empty with the hint', async ({
    page,
  }) => {
    await installAuditTransport(page);
    await signIn(page);
    await fault(page, { path: `/clusters/${POSTGRES}/schema`, kind: 'error' });
    await go(page, `/console?cluster_id=${POSTGRES}`);
    await consoleReady(page);
    await expect(
      page.getByRole('complementary', { name: 'Schema panel' }),
    ).toContainText('Database connection refused');
    await expectEmpty(page);
    await expect(placeholder(page)).toContainText('Write a query here');
  });
  test('when the policy cannot be read, no starter is offered', async ({
    page,
  }) => {
    await installAuditTransport(page);
    await signIn(page);
    await fault(page, {
      path: `/clusters/${PRODUCTION}/policy`,
      kind: 'error',
    });
    await go(page, `/console?cluster_id=${PRODUCTION}`);
    await consoleReady(page);
    await schemaShown(page);
    // The editor says so once both reads of the policy (one retry) have
    // failed: only then could a starter have come.
    await expect(placeholder(page)).toContainText(
      'The policy could not be read',
      { timeout: 15_000 },
    );
    await expectEmpty(page);
    await expect(placeholder(page)).toContainText('Write a query here');
  });
  test('a starter never lands in an editor the person is in', async ({
    page,
  }) => {
    await installAuditTransport(page);
    await signIn(page);
    await fault(page, { path: `/clusters/${POSTGRES}/schema`, kind: 'hold' });
    await go(page, `/console?cluster_id=${POSTGRES}`);
    await consoleReady(page);
    await editor(page).click();
    await release(page);
    await schemaShown(page);
    await page.keyboard.type('-- typed after');
    await expect(editor(page)).toHaveText('-- typed after');
  });
  test('a tab made while loading gets the starter after a remount', async ({
    page,
  }) => {
    await installAuditTransport(page);
    await signIn(page);
    await fault(page, { path: `/clusters/${POSTGRES}/schema`, kind: 'hold' });
    await go(page, `/console?cluster_id=${POSTGRES}`);
    await consoleReady(page);
    await expect(placeholder(page)).toBeVisible();
    await go(page, '/overview');
    await release(page);
    await go(page, `/console?cluster_id=${POSTGRES}`);
    await consoleReady(page);
    await expect(editor(page)).toHaveText(POSTGRES_STARTER);
  });
  test('an emptied tab stays empty and drafts survive per cluster', async ({
    page,
  }) => {
    await signIn(page);
    await go(page, `/console?cluster_id=${PRODUCTION}`);
    await consoleReady(page);
    await expect(editor(page)).toHaveText(MYSQL_STARTER);
    await editor(page).click();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.press('Backspace');
    await expectEmpty(page);
    await page.getByRole('button', { name: 'New query tab' }).click();
    await editor(page).fill('SELECT 42 AS mine');
    await go(page, `/console?cluster_id=${POSTGRES}`);
    await consoleReady(page);
    await expect(editor(page)).toHaveText(POSTGRES_STARTER);
    await go(page, `/console?cluster_id=${PRODUCTION}`);
    await consoleReady(page);
    await expect(editor(page)).toHaveText('SELECT 42 AS mine');
    await page.getByRole('tab', { name: 'Query 1' }).click();
    await schemaShown(page);
    await expectEmpty(page);
    await expect(placeholder(page)).toBeVisible();
  });
  test('undo right after the starter does not empty the editor', async ({
    page,
  }) => {
    await installAuditTransport(page);
    await signIn(page);
    await fault(page, { path: `/clusters/${POSTGRES}/schema`, kind: 'hold' });
    await go(page, `/console?cluster_id=${POSTGRES}`);
    await consoleReady(page);
    await expect(placeholder(page)).toBeVisible();
    await release(page);
    await expect(editor(page)).toHaveText(POSTGRES_STARTER);
    await editor(page).click();
    await page.keyboard.press('ControlOrMeta+z');
    await expect(editor(page)).toHaveText(POSTGRES_STARTER);
    // A new tab starts with the starter too; undo there never brings back
    // the text of the tab before it.
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type('SELECT 1');
    await page.getByRole('button', { name: 'New query tab' }).click();
    await expect(editor(page)).toHaveText(POSTGRES_STARTER);
    await editor(page).click();
    await page.keyboard.press('ControlOrMeta+z');
    await page.keyboard.press('ControlOrMeta+z');
    await expect(editor(page)).toHaveText(POSTGRES_STARTER);
    await page.getByRole('tab', { name: /^Query 1/ }).click();
    await expect(editor(page)).toHaveText('SELECT 1');
  });
  for (const scheme of ['light', 'dark'] as const)
    test(`the hint wraps at 390 px and is legible (${scheme})`, async ({
      page,
    }) => {
      await page.addInitScript((theme) => {
        localStorage.setItem('vda.theme', theme);
      }, scheme);
      await page.setViewportSize({ width: 390, height: 844 });
      await signIn(page);
      await blockEverything(page);
      await go(page, `/console?cluster_id=${PRODUCTION}`);
      await consoleReady(page);
      await expect(placeholder(page)).toContainText('every table');
      await expect(page.locator('html')).toHaveAttribute('data-theme', scheme);
      const scroller = page.locator('.console-editor .cm-scroller');
      const size = await scroller.evaluate((element) => ({
        scroll: element.scrollWidth,
        client: element.clientWidth,
      }));
      expect(size.scroll).toBeLessThanOrEqual(size.client);
      const box = await placeholder(page).boundingBox();
      const frame = await scroller.boundingBox();
      expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(
        (frame?.x ?? 0) + (frame?.width ?? 0),
      );
      // Over the active line, the darker of the editor's two backgrounds.
      const ratio = await page.evaluate(() => {
        const hint = document.querySelector('.cm-placeholder')!;
        const line = hint.closest('.cm-line')!;
        const rgb = (value: string) =>
          (value.match(/[\d.]+/g) ?? []).slice(0, 3).map(Number);
        const luminance = (value: string) => {
          const [r, g, b] = rgb(value).map((c) => {
            const s = c / 255;
            return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
          });
          return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
        };
        const fore = luminance(getComputedStyle(hint).color);
        const back = luminance(getComputedStyle(line).backgroundColor);
        const [light, dark] = fore > back ? [fore, back] : [back, fore];
        return {
          ratio: (light + 0.05) / (dark + 0.05),
          line: line.classList.contains('cm-activeLine'),
          background: getComputedStyle(line).backgroundColor,
        };
      });
      expect(ratio.line).toBe(true);
      expect(ratio.background).not.toBe('rgba(0, 0, 0, 0)');
      expect(ratio.ratio).toBeGreaterThanOrEqual(4.5);
      const axe = await new AxeBuilder({ page })
        .include('.console-editor')
        .withTags(['wcag2aa'])
        .analyze();
      expect(axe.violations).toEqual([]);
    });
});

const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const DOWN = id(104);
const failure = (page: Page) => page.locator('.query-failed');
const results = (page: Page) => page.locator('.console-results');
const OLD_HIDDEN =
  'Query failed (details hidden because the query touches masked data)';
const NEW_HIDDEN =
  "Query failed. The database's message is hidden because it could contain values from masked columns. Errors about names and syntax are shown, so this one is most likely about values: check type conversions, comparisons and constraints.";
/** Opens the console on orders-replica with the next run answered by `answer`. */
async function runAnswered(
  page: Page,
  answer: AuditFault['answer'] | 'offline',
) {
  await installAuditTransport(page);
  await signIn(page);
  await go(page, `/console?cluster_id=${POSTGRES}`);
  await consoleReady(page);
  await expect(editor(page)).toHaveText(POSTGRES_STARTER, { timeout: 15_000 });
  const path = `/clusters/${POSTGRES}/query`;
  await fault(
    page,
    answer === 'offline'
      ? { path, kind: 'offline' }
      : { path, kind: 'answer', answer },
  );
  await page.getByRole('button', { name: 'Run on production' }).click();
  // Announced where the results go, in every version of the console.
  await expect(results(page).getByRole('alert')).toBeVisible();
}

test.describe('D02: a failed query says what failed and offers what can help', () => {
  test('an unreachable database: Failed, why, and Run again keeps focus', async ({
    page,
  }) => {
    await signIn(page);
    await go(page, `/console?cluster_id=${DOWN}`);
    await consoleReady(page);
    await expect(editor(page)).toContainText('LIMIT 10;');
    await page.getByRole('button', { name: /^Run/ }).first().click();
    // The symptoms first: once the failure is announced, there is one state,
    // with no "No results yet" and no generic Try again under it.
    await expect(page.getByRole('alert').first()).toBeVisible();
    await expect(page.getByText('No results yet')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Try again' })).toHaveCount(
      0,
    );
    await expect(failure(page).locator('[data-ending="error"]')).toHaveText(
      'Failed',
    );
    await expect(failure(page)).toContainText(
      'The database could not be reached',
    );
    await expect(
      failure(page).getByRole('link', { name: 'Check health' }),
    ).toBeVisible();
    await failure(page).getByRole('button', { name: 'Run again' }).click();
    // The button goes away while the query runs; focus stays in the results
    // area and is there when the answer comes back.
    await expect(page.locator('.console-results')).toBeFocused();
    await expect(failure(page)).toBeVisible();
    expect(
      await page.evaluate(
        () => !!document.activeElement?.closest('.console-results'),
      ),
    ).toBe(true);
  });

  for (const [wording, text] of [
    ['0.2.4 and before', OLD_HIDDEN],
    ['upcoming', NEW_HIDDEN],
  ] as const)
    test(`a hidden database message (${wording}) points at values, not names`, async ({
      page,
    }) => {
      await runAnswered(page, { code: 'upstream', message: text, status: 502 });
      // The symptom first: nothing sends the person to names or the schema.
      await expect(results(page)).not.toContainText(/column names|Schema/);
      await expect(
        results(page).getByRole('button', { name: /schema/i }),
      ).toHaveCount(0);
      await expect(failure(page)).toContainText(
        'The database refused the query',
      );
      await expect(failure(page)).toContainText(
        'hidden to protect masked values',
      );
      await expect(failure(page)).toContainText(
        'type conversions, comparisons and constraints',
      );
      // The server's sentence is said once, in the console's own words.
      await expect(failure(page)).not.toContainText(
        'Errors about names and syntax are shown',
      );
      await expect(failure(page).getByRole('button')).toHaveText([
        'Edit query',
      ]);
      await failure(page).getByRole('button', { name: 'Edit query' }).click();
      await expect(editor(page)).toBeFocused();
    });

  test("a database's own message is shown, and Find in schema finds", async ({
    page,
  }) => {
    await runAnswered(page, {
      code: 'upstream',
      message: 'column "created_at" does not exist',
      status: 502,
    });
    await expect(failure(page).locator('[data-ending="error"]')).toBeVisible();
    await expect(failure(page).locator('.query-failed-detail')).toHaveText(
      'column "created_at" does not exist',
    );
    await expect(failure(page).getByRole('button')).toHaveText([
      'Edit query',
      'Find in schema',
    ]);
    // At 1440 the schema panel is already open: the action goes to its search.
    await expect(
      page.getByRole('complementary', { name: 'Schema panel' }),
    ).toBeVisible();
    await failure(page).getByRole('button', { name: 'Find in schema' }).click();
    await expect(
      page.getByRole('textbox', { name: 'Search schema' }),
    ).toBeFocused();
  });

  test('on a phone, Find in schema opens the schema drawer at its search', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await runAnswered(page, {
      code: 'upstream',
      message: 'relation "user" does not exist',
      status: 502,
    });
    await expect(
      page.getByRole('textbox', { name: 'Search schema' }),
    ).toHaveCount(0);
    await failure(page).getByRole('button', { name: 'Find in schema' }).click();
    await expect(
      page.getByRole('textbox', { name: 'Search schema' }),
    ).toBeFocused();
  });

  test('a statement timeout asks for a faster query first', async ({
    page,
  }) => {
    await runAnswered(page, {
      code: 'upstream',
      message: 'Query timed out',
      status: 502,
    });
    await expect(failure(page)).toContainText(
      'The query ran longer than the policy allows',
    );
    await expect(failure(page).getByRole('button')).toHaveText([
      'Edit query',
      'Run again',
    ]);
  });

  for (const [kind, message] of [
    [
      'a three-line PostgreSQL error',
      'insert or update on table "order_items" violates foreign key constraint "order_items_order_id_fkey"\nDETAIL: Key (order_id)=(9f1c2d4e-5b6a-4c3d-8e9f-0a1b2c3d4e5f) is not present in table "orders".\nHINT: Check the parent rows first; the constraint is checked at the end of the statement.',
    ],
    ['an unbroken 400-character message', `ERROR:${'x'.repeat(394)}`],
  ] as const)
    test(`on a phone, ${kind} keeps the hint and every action in view`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await runAnswered(page, { code: 'upstream', message, status: 502 });
      const box = await results(page).boundingBox();
      const inView = async (
        name: string,
        locator: ReturnType<Page['locator']>,
      ) => {
        const rect = await locator.boundingBox();
        expect(rect, name).not.toBeNull();
        // Inside the results box, which clips, and inside the viewport.
        expect(rect!.y, name).toBeGreaterThanOrEqual(box!.y);
        expect(rect!.y + rect!.height, name).toBeLessThanOrEqual(
          Math.min(box!.y + box!.height, 844) + 0.5,
        );
      };
      await inView('title', failure(page).locator('.query-failed-head'));
      await inView('hint', failure(page).locator('.query-error-hint'));
      await inView(
        'last action',
        failure(page).locator('.query-failed-actions > *').last(),
      );
      expect(
        await page.evaluate(
          () =>
            document.documentElement.scrollWidth <=
            document.documentElement.clientWidth,
        ),
      ).toBe(true);
      const axe = await new AxeBuilder({ page })
        .include('.console-results')
        .withTags(['wcag2aa'])
        .analyze();
      expect(axe.violations).toEqual([]);
      // The message itself stays whole: its box scrolls.
      const detail = failure(page).locator('.query-failed-detail');
      expect(
        await detail.evaluate(
          (element) => element.scrollWidth <= element.clientWidth,
        ),
      ).toBe(true);
    });

  test('after an edit, Run again does not offer to run the old SQL', async ({
    page,
  }) => {
    await runAnswered(page, {
      code: 'upstream',
      message: 'Query timed out',
      status: 502,
    });
    await expect(
      failure(page).getByRole('button', { name: 'Run again' }),
    ).toBeEnabled();
    await editor(page).click();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type('DROP TABLE users');
    await expect(
      page.locator('.preflight-row').getByText('Blocked', { exact: true }),
    ).toBeVisible();
    // The panel no longer offers to run "it" again: that SQL is gone.
    await expect(
      results(page).getByRole('button', { name: 'Run again' }),
    ).toHaveCount(0);
    await expect(failure(page)).toContainText('before your edit');
  });

  test('a refusal from the gate when it runs updates the pre-flight bar', async ({
    page,
  }) => {
    await signIn(page);
    await go(page, `/console?cluster_id=${PRODUCTION}`);
    await consoleReady(page);
    await expect(editor(page)).toHaveText(MYSQL_STARTER, { timeout: 15_000 });
    const bar = page.locator('.preflight-row');
    await expect(bar.getByText('Safe to run')).toBeVisible();
    // The policy changes after the check: the gate refuses the run.
    await blockEverything(page);
    await page.getByRole('button', { name: 'Run on production' }).click();
    await expect(
      failure(page).locator('[data-verdict="blocked"]'),
    ).toBeVisible();
    // The bar checks again by itself and agrees with the gate.
    await expect(bar.getByText('Safe to run')).toHaveCount(0);
    await expect(bar.getByText('Blocked', { exact: true })).toBeVisible();
  });

  test('no answer at all: the outcome is unknown and History tells', async ({
    page,
  }) => {
    await runAnswered(page, 'offline');
    await expect(failure(page).locator('[data-ending="unknown"]')).toHaveText(
      'Outcome unknown',
    );
    await expect(failure(page)).toContainText(
      'not known whether the query ran',
    );
    await expect(failure(page)).not.toContainText('Failed to fetch');
    await expect(failure(page)).not.toContainText('Nothing ran');
    await expect(
      failure(page).getByRole('link', { name: 'Open History' }),
    ).toHaveAttribute('href', `/history?cluster_id=${POSTGRES}`);
  });

  test('a cancelled query reads Cancelled, not Failed', async ({ page }) => {
    await signIn(page);
    await go(page, `/console?cluster_id=${POSTGRES}`);
    await consoleReady(page);
    await expect(editor(page)).toHaveText(POSTGRES_STARTER);
    await page.getByRole('button', { name: 'Run on production' }).click();
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(failure(page)).toHaveAttribute('data-failure', 'cancelled');
    await expect(failure(page).locator('[data-ending="cancelled"]')).toHaveText(
      'Cancelled',
    );
    await expect(failure(page).getByRole('button')).toHaveText([
      'Run again',
      'Dismiss',
    ]);
  });
});

/** Text colour and background of an element, and their contrast. */
const paint = (page: Page, selector: string) =>
  page
    .locator(selector)
    .first()
    .evaluate((element) => {
      const rgb = (value: string) =>
        (value.match(/[\d.]+/g) ?? []).slice(0, 3).map(Number);
      const luminance = (value: string) => {
        const [r, g, b] = rgb(value).map((c) => {
          const s = c / 255;
          return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
        });
        return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
      };
      const style = getComputedStyle(element);
      const [fore, back] = [
        luminance(style.color),
        luminance(style.backgroundColor),
      ];
      const [light, dark] = fore > back ? [fore, back] : [back, fore];
      const channels = rgb(style.color);
      return {
        color: style.color,
        background: style.backgroundColor,
        contrast: (light + 0.05) / (dark + 0.05),
        // How far the colour is from grey: slate is close to 0.
        chroma: Math.max(...channels) - Math.min(...channels),
        height: element.getBoundingClientRect().height,
      };
    });

for (const scheme of ['dark', 'light'] as const)
  for (const width of [1440, 390])
    test(`D02: History shows a failed run as Failed first (${scheme}, ${width})`, async ({
      page,
    }) => {
      await page.addInitScript((theme) => {
        localStorage.setItem('vda.theme', theme);
      }, scheme);
      await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
      await signIn(page);
      // A cancelled run and a failed one, as the gateway records them.
      await page.evaluate(async (cluster) => {
        const modulePath = '/src/api/client.ts';
        const { request } = await import(modulePath);
        const run = (query_id: string) =>
          request(`/clusters/${cluster}/query`, {
            method: 'POST',
            body: JSON.stringify({ sql: 'SELECT 1', query_id }),
          }).catch((error: unknown) => error);
        const cancelled = crypto.randomUUID();
        const pending = run(cancelled);
        await request(`/queries/${cancelled}/cancel`, {
          method: 'POST',
          body: '{}',
        });
        await pending;
        await run(crypto.randomUUID());
      }, DOWN);
      await go(page, '/history');
      await expect(page.locator('html')).toHaveAttribute('data-theme', scheme);
      const failedRow = page
        .locator('.history-table tbody tr:not(.day-heading)')
        .first();
      await expect(failedRow).toContainText('SELECT 1');
      if (width === 1440) {
        // The Status cell: Failed, no verdict, and in colour.
        const status = failedRow.locator('td > [data-ending="error"]');
        await expect(status).toHaveText('Failed');
        await expect(failedRow.locator('td > .verdict-chip')).toHaveCount(0);
        const failed = await paint(page, 'td > [data-ending="error"]');
        const cancelled = await paint(page, 'td > [data-ending="cancelled"]');
        const unknown = await paint(page, 'td > [data-ending="unknown"]');
        const allowed = await paint(
          page,
          'td > .verdict-chip[data-verdict="allowed"]',
        );
        // At least as visible as Allowed: as tall, and in colour as strong.
        expect(failed.height).toBeGreaterThanOrEqual(allowed.height);
        expect(failed.chroma).toBeGreaterThan(60);
        expect(failed.chroma).toBeGreaterThanOrEqual(allowed.chroma * 0.6);
        // Told apart from Cancelled (slate) and Outcome unknown (amber).
        expect(cancelled.chroma).toBeLessThan(30);
        expect(unknown.chroma).toBeGreaterThan(60);
        expect(failed.color).not.toBe(unknown.color);
        expect(failed.background).not.toBe(cancelled.background);
        for (const badge of [failed, cancelled, unknown])
          expect(badge.contrast).toBeGreaterThanOrEqual(4.5);
      } else {
        // On a phone the Status column is off to the side; the row says
        // Failed before its SQL, on screen.
        const phone = failedRow.locator(
          '.history-phone-status [data-ending="error"]',
        );
        await expect(phone).toBeVisible();
        const box = await phone.boundingBox();
        expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(width);
      }
      await failedRow.locator('button[aria-expanded]').click();
      const outcome = failedRow.locator('.history-outcome');
      await expect(outcome.locator('[data-ending="error"]')).toHaveText(
        'Failed',
      );
      await expect(outcome.locator('.history-error')).toHaveText(
        'Target database unavailable',
      );
      const [first, sql] = await Promise.all([
        outcome.boundingBox(),
        failedRow.locator('.history-expanded pre').boundingBox(),
      ]);
      expect(first!.y).toBeLessThan(sql!.y);
      expect(first!.x + first!.width).toBeLessThanOrEqual(width);
      expect(
        await page.evaluate(
          () =>
            document.documentElement.scrollWidth <=
            document.documentElement.clientWidth,
        ),
      ).toBe(true);
      const axe = await new AxeBuilder({ page })
        .include('.history-table')
        .withTags(['wcag2aa'])
        .analyze();
      expect(axe.violations).toEqual([]);
    });

const EXECUTED = id(817);
const MYSQL_PENDING = id(800);

test('D05: finished requests have their own view with a count', async ({
  page,
}) => {
  await signIn(page);
  await go(page, '/approvals');
  const done = page.getByRole('tab', { name: /^Done \d+/ });
  await expect(done).toBeVisible();
  await done.click();
  await expect(page).toHaveURL(/tab=done/);
  const rows = page.locator('.ar-row');
  await expect(rows.first()).toBeVisible();
  // Ran, failed, withdrawn and expired requests are here; none still open.
  for (const words of ['Ran', 'Withdrawn', 'Expired', 'Failed'])
    await expect(
      page.locator('.ar-row [data-variant="status"]', { hasText: words }),
    ).not.toHaveCount(0);
  await expect(page.locator('.ar-row .verdict-chip')).toHaveCount(0);
  await expect(
    page.locator('.ar-row', { hasText: 'Approved — not run yet' }),
  ).toHaveCount(0);
  const count = Number((await done.textContent())?.match(/\d+/)?.[0]);
  await expect(page.locator('.ar-count')).toHaveText(
    `${count} ${count === 1 ? 'request' : 'requests'}`,
  );
  await expect(page.locator(`#row-${EXECUTED}`)).toBeVisible();
});

test('D17: approval search reads the SQL, the reason, the names, the email and the cluster', async ({
  page,
}) => {
  await signIn(page);
  await go(page, '/approvals?tab=all');
  const search = page.getByLabel('Search approvals');
  const count = page.locator('.ar-count');
  // The SQL as it is shown, in any case.
  await search.fill("STATUS = 'paused'");
  await expect(count).toHaveText(
    /^[1-9]\d* requests? matching “STATUS = 'paused'”$/,
  );
  await expect(page.locator('.ar-row').first()).toBeVisible();
  // The agent that asked.
  await search.fill('support-assistant');
  await expect(count).toHaveText(/^[1-9]\d* requests? matching/);
  for (const row of await page.locator('.ar-row').all())
    await expect(row).toContainText('support-assistant');
  // The requester's email finds the same requests as the name.
  await search.fill('Jordan Lee');
  await expect(count).toHaveText(/^[1-9]\d* requests? matching “Jordan Lee”$/);
  const asked = (await count.textContent())!.replace(/ matching.*/, '');
  await search.fill('Member@VISP.dev');
  await expect(count).toHaveText(`${asked} matching “Member@VISP.dev”`);
  // And the cluster's name, in any case.
  await search.fill('COMMERCE-primary');
  await expect(count).toHaveText('4 requests matching “COMMERCE-primary”');
  await expect(page.locator('.ar-row-cluster')).toHaveText(
    Array(4).fill('commerce-primary'),
  );
});

test('D20: the note Reject asks for is an error, and it goes when the reviewer moves on', async ({
  page,
}) => {
  await signIn(page);
  await go(page, `/approvals?tab=all&id=${MYSQL_PENDING}`);
  const view = page.getByRole('region', { name: 'Query approval' });
  await view.getByRole('button', { name: 'Reject', exact: true }).click();
  // Said as an error: an alert with these words, and the field points at it.
  await expect(view.getByRole('alert')).toHaveText(
    'Write why you reject it, then press Reject again.',
  );
  await expect(view.getByLabel('Review note')).toHaveAttribute(
    'aria-invalid',
    'true',
  );
  // Moving on to another action clears it: its words are gone, not only
  // its style.
  await view.getByRole('button', { name: 'Approve and run' }).click();
  await expect(view.getByText(/Write why you reject it/)).toHaveCount(0);
});

const AGENT_REQUEST = id(810);
const ASKED_FOR = 'Write why you reject it';
test('D20: the reject note request goes on Preview and on typing, and does not come back', async ({
  page,
}) => {
  await signIn(page);
  await go(page, `/approvals?tab=all&id=${AGENT_REQUEST}`);
  const view = page.getByRole('region', { name: 'Query approval' });
  await view.getByRole('button', { name: 'Reject', exact: true }).click();
  await expect(view.getByText(ASKED_FOR)).toBeVisible();
  await view.getByRole('button', { name: 'Preview', exact: true }).click();
  await expect(view.getByText(ASKED_FOR)).toHaveCount(0);
  await page.keyboard.press('Escape');
  await view.getByRole('button', { name: 'Reject', exact: true }).click();
  await expect(view.getByText(ASKED_FOR)).toBeVisible();
  const note = view.getByLabel('Review note');
  await note.fill('Not this one');
  await expect(view.getByText(ASKED_FOR)).toHaveCount(0);
  // Emptied again, it waits for the next Reject before it asks again.
  await note.fill('');
  await expect(view.getByText(ASKED_FOR)).toHaveCount(0);
});

/** The background of the decision header, and the verdict tints it must not use. */
const headerPaint = (page: Page) =>
  page.locator('.ar-header').evaluate((header) => {
    const probe = document.createElement('span');
    header.append(probe);
    const tint = (name: string) => {
      probe.style.backgroundColor = `var(${name})`;
      return getComputedStyle(probe).backgroundColor;
    };
    const result = {
      background: getComputedStyle(header).backgroundColor,
      blocked: tint('--verdict-blocked-bg'),
      allowed: tint('--verdict-allowed-bg'),
    };
    probe.remove();
    return result;
  });
test('D19: a rejected or finished request is not painted as Blocked or Allowed', async ({
  page,
}) => {
  await signIn(page);
  await go(page, `/approvals?tab=all&id=${MYSQL_PENDING}`);
  const view = page.getByRole('region', { name: 'Query approval' });
  await view.getByLabel('Review note').fill('Not verified');
  await view.getByRole('button', { name: 'Reject', exact: true }).click();
  await expect(view.locator('.ar-title')).toHaveText(/^Rejected/);
  let paint = await headerPaint(page);
  expect(paint.background).not.toBe(paint.blocked);
  await expect(view.locator('.ar-decision')).not.toHaveAttribute(
    'data-verdict',
    'blocked',
  );
  // It is found among the finished requests, with its own word.
  await go(page, '/approvals?tab=done');
  await expect(
    page.locator(`#row-${MYSQL_PENDING} [data-variant="status"]`),
  ).toHaveText('Rejected');
  await go(page, `/approvals?tab=all&id=${EXECUTED}`);
  await expect(view.locator('.ar-title')).toHaveText('Done: it ran');
  paint = await headerPaint(page);
  expect(paint.background).not.toBe(paint.allowed);
});

test('D19: in an agent’s session, a write that ran is not edged in the Allowed green', async ({
  page,
}) => {
  await signIn(page);
  const agent = id(900);
  const sessions = await api<{ items: { id: string }[] }>(
    page,
    `/agents/${agent}/sessions`,
  );
  // The session that ended yesterday: its last step is a write the gate held.
  await go(page, `/agents/${agent}/sessions/${sessions.items.at(-1)!.id}`);
  const held = page
    .getByRole('listitem')
    .filter({ hasText: 'Close the stale orders' });
  await expect(held).toBeVisible();
  const paint = await held.evaluate((step) => {
    // What the page sets on a held write once its request has run. The
    // demo's requests are made up, so none of them has.
    step.setAttribute('data-ran', 'true');
    const probe = document.createElement('span');
    step.append(probe);
    const tint = (name: string) => {
      probe.style.color = `var(${name})`;
      return getComputedStyle(probe).color;
    };
    const result = {
      edge: getComputedStyle(step.querySelector('.trail-body')!)
        .borderLeftColor,
      allowed: tint('--verdict-allowed-fg'),
      quiet: tint('--label-secondary'),
    };
    probe.remove();
    return result;
  });
  // The edge repeats the request's own word (Ran after approval, a slate
  // badge), not the guard's verdict.
  expect(paint.edge).not.toBe(paint.allowed);
  expect(paint.edge).toBe(paint.quiet);
});

test('D17: a search with no match here says where it matches', async ({
  page,
}) => {
  await signIn(page);
  await go(page, '/approvals');
  const search = page.getByLabel('Search approvals');
  // Only a finished request has these words; the view is Pending.
  await search.fill('Cancel subscription 5');
  await expect(
    page.getByRole('heading', {
      name: 'No requests in Pending match “Cancel subscription 5”',
    }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Show it in All' }).click();
  await expect(page.locator(`#row-${EXECUTED}`)).toBeVisible();
  await expect(search).toHaveValue('Cancel subscription 5');
  // The button went with the empty state: the focus is on the list's pane.
  await expect(page.locator('.ar-list-pane')).toBeFocused();
});

test('D05: a link to a finished request opens the view that holds it', async ({
  page,
}) => {
  await signIn(page);
  // The Permalink names the request only.
  await go(page, `/approvals?id=${EXECUTED}`);
  await expect(page.getByRole('tab', { name: /^Done/ })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await expect(page.locator(`#row-${EXECUTED}`)).toHaveAttribute(
    'aria-pressed',
    'true',
  );
});

test('D05: a running write is listed under Approved', async ({ page }) => {
  await signIn(page);
  await go(page, '/approvals?tab=approved');
  await expect(
    page.locator('.ar-row [data-variant="status"]', { hasText: 'Running' }),
  ).not.toHaveCount(0);
});

test('D20: opening another request leaves the note request behind', async ({
  page,
}) => {
  await signIn(page);
  await go(page, `/approvals?tab=all&id=${MYSQL_PENDING}`);
  const view = page.getByRole('region', { name: 'Query approval' });
  await view.getByRole('button', { name: 'Reject', exact: true }).click();
  await expect(view.getByRole('alert')).toContainText(ASKED_FOR);
  await page.locator(`#row-${AGENT_REQUEST}`).click();
  await expect(view.locator('.ar-reason')).toContainText('Anonymize');
  await expect(view.getByText(ASKED_FOR)).toHaveCount(0);
  // And it is not waiting on the first request either.
  await page.locator(`#row-${MYSQL_PENDING}`).click();
  await expect(view.locator('.ar-reason')).toContainText('Correct a customer');
  await expect(view.getByText(ASKED_FOR)).toHaveCount(0);
});

const viewTab = (page: Page, name: string) =>
  page.getByRole('tab', { name: new RegExp(`^${name} `) });
const otherViews = (page: Page) => page.getByText(/match(es)? in other views/);
const showInAll = (page: Page) =>
  page.getByRole('button', { name: /^Show (it|them) in All$/ });
test('D17: with a cluster chosen, the matches in other views are that cluster’s', async ({
  page,
}) => {
  await signIn(page);
  await go(page, `/approvals?tab=pending&cluster_id=${PRODUCTION}`);
  await expect(viewTab(page, 'All')).toHaveText(/\d/);
  const search = page.getByLabel('Search approvals');
  // The one request with these words is on another cluster.
  await search.fill('Cancel subscription 5');
  await expect(page.locator('.ar-count')).toHaveText(
    '0 requests matching “Cancel subscription 5”',
  );
  await expect(otherViews(page)).toHaveCount(0);
  await expect(showInAll(page)).toHaveCount(0);
  // Three of this cluster's requests that no longer wait have these words.
  await search.fill('Repair an incorrect display name');
  await expect(otherViews(page)).toHaveText('3 requests match in other views.');
  await showInAll(page).click();
  await expect(page.locator('.ar-count')).toHaveText(
    '3 requests matching “Repair an incorrect display name”',
  );
  await expect(page.locator('.ar-row')).toHaveCount(3);
});

test('D05: with a cluster chosen, the counts are that cluster’s', async ({
  page,
}) => {
  await signIn(page);
  await go(page, `/approvals?cluster_id=${PRODUCTION}`);
  await expect(page.locator('.ar-row')).toHaveCount(1);
  await expect(viewTab(page, 'Pending')).toHaveText('Pending 1');
  await expect(viewTab(page, 'Approved')).toHaveText('Approved 2');
  await expect(viewTab(page, 'Done')).toHaveText('Done 1');
  await expect(viewTab(page, 'All')).toHaveText('All 4');
});

test('D17: spaces alone are not a search', async ({ page }) => {
  await signIn(page);
  await go(page, '/approvals?tab=all');
  const count = page.locator('.ar-count');
  await expect(count).toHaveText(/^\d+ requests$/);
  const all = await count.textContent();
  const search = page.getByLabel('Search approvals');
  await search.fill('   ');
  // The field shows what the address holds: the list has been drawn again.
  await expect(search).toHaveValue('   ');
  await expect(count).toHaveText(all!);
  // Spaces around the words are not part of them.
  await search.fill(' Cancel subscription 5 ');
  await expect(count).toHaveText('1 request matching “Cancel subscription 5”');
});

/** Sixty newer requests, all waiting: every seeded one is past the first page. */
const sixtyNewer = (page: Page) =>
  page.evaluate(async (cluster) => {
    const modulePath = '/src/api/client.ts';
    const { request } = await import(modulePath);
    for (let n = 0; n < 60; n++)
      await request('/approvals', {
        method: 'POST',
        body: JSON.stringify({
          cluster_id: cluster,
          sql: `UPDATE users SET name = 'n${n}' WHERE id = ${n + 1}`,
          reason: `Bulk fix ${n}`,
        }),
      });
  }, id(105));
const loadMore = (page: Page) =>
  page.getByRole('button', { name: 'Load more', exact: true });

test('D17: beyond the first 50, a search finds every match', async ({
  page,
}) => {
  await signIn(page);
  await sixtyNewer(page);
  // The finished requests are older than the fifty newest: the server
  // searches them all, so they are found without loading more.
  await go(page, '/approvals?tab=done&q=UPDATE');
  await expect(page.locator(`#row-${EXECUTED}`)).toBeVisible();
  const listed = await page.locator('.ar-row').count();
  await expect(page.locator('.ar-count')).toHaveText(
    `${listed} requests matching “UPDATE”`,
  );
  await expect(viewTab(page, 'Done')).toHaveText(`Done ${listed}`);
  await expect(loadMore(page)).toHaveCount(0);
  // A search with no match here counts every match of the other views,
  // loaded or not.
  await page.getByLabel('Search approvals').fill('Bulk fix');
  await expect(
    page.getByRole('heading', { name: 'No requests in Done match “Bulk fix”' }),
  ).toBeVisible();
  await expect(otherViews(page)).toHaveText(
    '60 requests match in other views.',
  );
  await showInAll(page).click();
  await expect(page.locator('.ar-count')).toHaveText(
    '50 of 60 requests matching “Bulk fix”',
  );
  await expect(page.locator('.ar-list-pane')).toBeFocused();
});

test('D05: beyond the first 50, Approved reads its own requests', async ({
  page,
}) => {
  await signIn(page);
  await sixtyNewer(page);
  await go(page, '/approvals?tab=approved');
  // Both are older than the fifty newest requests of every view.
  await expect(page.locator(`#row-${id(801)}`)).toBeVisible();
  await expect(page.locator(`#row-${id(802)}`)).toBeVisible();
  await expect(page.locator('.ar-count')).toHaveText('2 requests');
  // Every count is exact, whatever was read.
  await expect(viewTab(page, 'Approved')).toHaveText('Approved 2');
  await expect(viewTab(page, 'All')).toHaveText('All 75');
});

test('D05: beyond the first 50, a view says how much of it is loaded', async ({
  page,
}) => {
  await signIn(page);
  await sixtyNewer(page);
  await go(page, '/approvals');
  await expect(page.locator('.ar-count')).toHaveText('50 of 67 requests');
  await expect(viewTab(page, 'Pending')).toHaveText('Pending 67');
  await expect(page.locator('.ar-row')).toHaveCount(50);
  await loadMore(page).click();
  await expect(page.locator('.ar-count')).toHaveText('67 requests');
  await expect(page.locator('.ar-row')).toHaveCount(67);
  await expect(viewTab(page, 'Pending')).toHaveText('Pending 67');
  await expect(viewTab(page, 'All')).toHaveText('All 75');
  // The button went with the last page: the focus is on the list's pane.
  await expect(loadMore(page)).toHaveCount(0);
  await expect(page.locator('.ar-list-pane')).toBeFocused();
});

test('D05: beyond the first 50, the counts stay when another view opens', async ({
  page,
}) => {
  await signIn(page);
  await sixtyNewer(page);
  await go(page, '/approvals?tab=done');
  await expect(viewTab(page, 'Done')).toHaveText('Done 6');
  // Every text the tabs show from here on.
  await page.evaluate(() => {
    const seen = new Set<string>();
    Object.assign(window, { seenCounts: seen });
    const tabs = document.querySelector('.ar-tabs [role="tablist"]')!;
    const read = () => {
      for (const tab of tabs.querySelectorAll('[role="tab"]'))
        seen.add(tab.textContent!);
    };
    read();
    new MutationObserver(read).observe(tabs, {
      subtree: true,
      childList: true,
      characterData: true,
    });
  });
  await viewTab(page, 'Mine').click();
  await expect(page.locator('.ar-count')).toHaveText(/^50 of \d+ requests$/);
  // No count went away or changed while the view was read.
  expect(
    await page.evaluate(
      () => [...(Reflect.get(window, 'seenCounts') as Set<string>)].length,
    ),
  ).toBe(5);
});

test('D05: beyond the first 50, Done lists its own and the counts follow', async ({
  page,
}) => {
  await signIn(page);
  await sixtyNewer(page);
  await go(page, '/approvals?tab=done');
  const done = page.getByRole('tab', { name: /^Done/ });
  await expect(page.locator(`#row-${EXECUTED}`)).toBeVisible();
  const listed = await page.locator('.ar-row').count();
  // The tab counts what the list shows.
  await expect(done).toHaveText(`Done ${listed}`);
  await expect(page.locator('.ar-count')).toHaveText(`${listed} requests`);
  // On a phone the two rows of views each fill the width.
  await page.setViewportSize({ width: 390, height: 844 });
  await go(page, '/approvals');
  const tabs = await page.locator('.ar-tabs [role="tab"]').evaluateAll((all) =>
    all.map((tab) => {
      const box = tab.getBoundingClientRect();
      const list = tab.parentElement!.getBoundingClientRect();
      return { top: Math.round(box.top), gap: list.right - box.right };
    }),
  );
  const rows = new Map<number, number>();
  for (const { top, gap } of tabs)
    rows.set(top, Math.min(rows.get(top) ?? Infinity, gap));
  for (const gap of rows.values()) expect(gap).toBeLessThan(12);
});

/** Runs `sqls` on the production cluster, at once, as the signed-in person. */
const runAll = (page: Page, sqls: string[]) =>
  page.evaluate(
    async ({ cluster, sqls }) => {
      const modulePath = '/src/api/client.ts';
      const { request } = await import(modulePath);
      await Promise.all(
        sqls.map((sql) =>
          request(`/clusters/${cluster}/query`, {
            method: 'POST',
            body: JSON.stringify({ sql, query_id: crypto.randomUUID() }),
          }).catch(() => undefined),
        ),
      );
    },
    { cluster: PRODUCTION, sqls },
  );
/** The History id of the newest run of `sql`. */
const historyIdOf = async (page: Page, sql: string) =>
  (
    await api<{ items: { id: string; sql: string }[] }>(
      page,
      '/history?limit=50',
    )
  ).items.find((row) => row.sql === sql)!.id;
const longSelect = (lines: number) =>
  `SELECT id,\n${Array.from({ length: lines - 3 }, (_, n) => `  name AS c${n},`).join('\n')}\n  email\nFROM users`;
/** The box of the open row (the linked one, as one row is open at a time),
 * and the bottom of the top bar. */
const linkedBox = (page: Page) =>
  page.evaluate(() => {
    const row = document
      .querySelector('.history-table button[aria-expanded="true"]')!
      .closest('tr')!
      .getBoundingClientRect();
    const bar = document.querySelector('.topbar')!.getBoundingClientRect();
    return { top: row.top, bottom: row.bottom, bar: bar.bottom };
  });
const linkedToggle = (page: Page) =>
  page.locator('.history-table button[aria-expanded="true"]');
/** The note about a linked query that is not on screen. */
const linkedNote = (page: Page) =>
  page.getByRole('status').filter({ hasText: 'The linked query' });
const historyToggles = (page: Page) =>
  page.locator('.history-table tbody button[aria-expanded]');
const SIZES = [
  [1440, 900],
  [1024, 768],
  [390, 844],
] as const;
const sixtyRuns = (page: Page) =>
  runAll(
    page,
    Array.from({ length: 60 }, (_, n) => `SELECT ${n + 1} AS n`),
  );
const mainScroll = (page: Page) =>
  page.evaluate(() => document.querySelector('main')!.scrollTop);

test('D06: a linked query is all in view and focused at each width', async ({
  page,
}) => {
  await signIn(page);
  // Tall, but short enough to fit under the top bar at every width.
  const tall = longSelect(16);
  await runAll(page, [tall]);
  // Newer runs push it down the list.
  await runAll(
    page,
    Array.from({ length: 20 }, (_, n) => `SELECT ${n + 1} AS n`),
  );
  const entry = await historyIdOf(page, tall);
  for (const [width, height] of [
    [1440, 900],
    [1024, 768],
    [390, 844],
  ] as const) {
    await page.setViewportSize({ width, height });
    // Leave History for good, so the next visit is a fresh arrival.
    await go(page, '/overview');
    await page.getByRole('heading', { name: 'Workspace overview' }).waitFor();
    await go(page, `/history?entry=${entry}`);
    await expect(linkedToggle(page)).toBeFocused();
    const box = await linkedBox(page);
    expect(box.bottom - box.top, `${width}`).toBeLessThan(height - box.bar);
    // The whole row, its two actions included, is on screen.
    expect(box.top, `${width}`).toBeGreaterThanOrEqual(box.bar);
    expect(box.bottom, `${width}`).toBeLessThanOrEqual(height);
  }
});

test('D06: a linked query taller than the screen starts just under the top bar', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page);
  const tall = longSelect(80);
  await runAll(page, [tall]);
  await runAll(
    page,
    Array.from({ length: 20 }, (_, n) => `SELECT ${n + 1} AS n`),
  );
  const entry = await historyIdOf(page, tall);
  await go(page, `/history?entry=${entry}`);
  await expect(linkedToggle(page)).toBeFocused();
  const box = await linkedBox(page);
  expect(box.bottom - box.top).toBeGreaterThan(844);
  expect(box.top).toBeGreaterThanOrEqual(box.bar);
  expect(box.top).toBeLessThan(box.bar + 40);
});

test('D06: Link to query on this page keeps the screen and the focus', async ({
  page,
}) => {
  await signIn(page);
  for (const [width, height] of SIZES) {
    await page.setViewportSize({ width, height });
    await go(page, '/overview');
    await page.getByRole('heading', { name: 'Workspace overview' }).waitFor();
    await go(page, `/history?entry=${id(435)}`);
    await expect(linkedToggle(page)).toBeFocused();
    // Another row, opened by hand, and its own link: the row above it.
    const rows = page.locator('.history-table tbody tr:not(.day-heading)');
    const at = await rows.evaluateAll((all) =>
      all.findIndex((row) => row.querySelector('button[aria-expanded="true"]')),
    );
    const other = rows.nth(at - 1);
    await other.locator('button[aria-expanded]').click();
    const link = other.getByRole('link', { name: 'Link to query' });
    await link.scrollIntoViewIfNeeded();
    const before = await mainScroll(page);
    await link.click();
    await expect(page).not.toHaveURL(new RegExp(`entry=${id(435)}`));
    await page.waitForTimeout(300);
    expect(
      Math.abs((await mainScroll(page)) - before),
      `${width}`,
    ).toBeLessThanOrEqual(1);
    await expect(link, `${width}`).toBeFocused();
  }
});

test('D06: a linked query that is not on screen says where it is', async ({
  page,
}) => {
  await signIn(page);
  const note = linkedNote(page);
  for (const [width, height] of SIZES) {
    await page.setViewportSize({ width, height });
    await go(page, '/overview');
    await go(page, `/history?entry=${id(499)}`);
    // Every query is loaded and no filter is set: neither is to blame.
    await expect(note, `${width}`).toHaveText(
      'The linked query is not in this list. It may be older than the history kept, or belong to someone you cannot see.',
    );
    await go(page, '/overview');
    await go(page, `/history?entry=${id(400)}&from=2099-01-01`);
    await expect(note, `${width}`).toHaveText(
      'The linked query is not in this list. It may be hidden by the date range, older than the history kept, or belong to someone you cannot see.',
    );
    // The note's own way out keeps the link: the row opens, marked, in
    // view and focused.
    await page.getByRole('button', { name: 'Clear the dates' }).click();
    await expect(page).toHaveURL(new RegExp(`entry=${id(400)}$`));
    await expect(linkedToggle(page), `${width}`).toBeFocused();
    await expect(linkedToggle(page)).toBeInViewport({ ratio: 1 });
    await expect(page.locator('tr[data-linked]')).toHaveCount(1);
    await expect(note).toHaveCount(0);
  }
});

test('D06: a linked query the filters hide is not said to be older', async ({
  page,
}) => {
  await signIn(page);
  await sixtyRuns(page);
  const note = linkedNote(page);
  // A blocked query, opened with a filter that leaves it out: Load more
  // can never reach it.
  await go(page, `/history?entry=${id(435)}&status=ok`);
  await expect(note).toHaveText(
    'The linked query is not among the loaded rows. It may be older (load more to look for it) or hidden by the filters.',
  );
  const clear = page.getByRole('button', { name: 'Clear filters' });
  await clear.click();
  // The filter goes and the link stays. No filter is left to blame, and
  // the focus is on what is true now.
  await expect(page).toHaveURL(new RegExp(`/history\\?entry=${id(435)}$`));
  await expect(note).toHaveText(
    'The linked query is not among the loaded rows. It may be older: load more to look for it.',
  );
  await expect(clear).toHaveCount(0);
  await expect(note).toBeFocused();
  await page.getByRole('button', { name: 'Load more queries' }).click();
  await expect(linkedToggle(page)).toBeFocused();
  await expect(page.locator('tr[data-linked]')).toHaveCount(1);
  await expect(note).toHaveCount(0);
  // Back undoes the clearing in one step.
  await page.goBack();
  await expect(page).toHaveURL(/status=ok/);
});

test('D06: a linked query that does not exist is not said to be older', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page);
  await sixtyRuns(page);
  const note = linkedNote(page);
  await go(page, `/history?entry=${id(499)}`);
  await expect(note).toHaveText(
    'The linked query is not among the loaded rows. It may be older: load more to look for it.',
  );
  await page.getByRole('button', { name: 'Load more queries' }).click();
  await expect(note).toHaveText(
    'The linked query is not in this list. It may be older than the history kept, or belong to someone you cannot see.',
  );
});

test('D06: after a link to a later page, the list follows the address', async ({
  page,
}) => {
  await signIn(page);
  await sixtyRuns(page);
  const first = await api<{ items: { sql: string }[]; next_cursor: string }>(
    page,
    '/history?limit=50',
  );
  const newest = first.items[0]!.sql;
  // A link copied from a row past the first fifty names its page.
  await go(
    page,
    `/history?entry=${id(435)}&cursor=${encodeURIComponent(first.next_cursor)}`,
  );
  await expect(linkedToggle(page)).toBeFocused();
  await expect(historyToggles(page).first()).not.toContainText(newest);
  // History in the sidebar: the newest queries, as its address says.
  await page.getByRole('link', { name: 'History', exact: true }).click();
  await expect(page).toHaveURL(/\/history$/);
  await expect(historyToggles(page).first()).toContainText(newest);
  await expect(historyToggles(page)).toHaveCount(50);
  // Back: the linked page and its row again. Forward: the newest again.
  await page.goBack();
  await expect(page).toHaveURL(/cursor=/);
  await expect(linkedToggle(page)).toBeFocused();
  await expect(historyToggles(page).first()).not.toContainText(newest);
  await page.goForward();
  await expect(page).toHaveURL(/\/history$/);
  await expect(historyToggles(page).first()).toContainText(newest);
  // The same link followed from History itself loads its page too.
  await go(
    page,
    `/history?entry=${id(435)}&cursor=${encodeURIComponent(first.next_cursor)}`,
  );
  await expect(linkedToggle(page)).toBeFocused();
  await expect(linkedNote(page)).toHaveCount(0);
});

test('D06: a link that waited for its row is over once the address drops it', async ({
  page,
}) => {
  await signIn(page);
  await sixtyRuns(page);
  await go(page, `/history?entry=${id(435)}`);
  await expect(linkedNote(page)).toBeVisible();
  // A change of the dates takes the link out of the address.
  await page.getByRole('button', { name: 'Date range' }).click();
  await page.getByRole('button', { name: 'Last 30 days' }).click();
  await expect(page).not.toHaveURL(/entry=/);
  await expect(linkedNote(page)).toHaveCount(0);
  const more = page.getByRole('button', { name: 'Load more queries' });
  await more.scrollIntoViewIfNeeded();
  const before = await mainScroll(page);
  await more.click();
  await expect(historyToggles(page)).not.toHaveCount(50);
  // The row came with the others: not opened, and the screen stays.
  await expect(linkedToggle(page)).toHaveCount(0);
  expect(Math.abs((await mainScroll(page)) - before)).toBeLessThanOrEqual(1);
});

test('D06: a linked query that comes with Load more opens, whatever was opened meanwhile', async ({
  page,
}) => {
  await signIn(page);
  await sixtyRuns(page);
  await go(page, `/history?entry=${id(435)}`);
  await expect(linkedNote(page)).toBeVisible();
  // Another row is opened by hand while the linked one is not loaded.
  await historyToggles(page).first().click();
  await page.getByRole('button', { name: 'Load more queries' }).click();
  const focused = page.locator('.history-table button:focus');
  await expect(focused).toHaveAttribute('aria-expanded', 'true');
  await expect(focused).toContainText('DELETE');
  const box = await linkedBox(page);
  expect(box.top).toBeGreaterThanOrEqual(box.bar);
  expect(box.bottom).toBeLessThanOrEqual(1000);
});

test('D06: later reads of the list leave the screen and the focus alone', async ({
  page,
}) => {
  // Time can be moved on, so that History reads the queries again.
  await installAuditTransport(page);
  await page.clock.install();
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page);
  await runAll(
    page,
    Array.from({ length: 10 }, (_, n) => `SELECT ${n + 1} AS n`),
  );
  await go(page, `/history?entry=${id(435)}`);
  await expect(linkedToggle(page)).toBeFocused();
  expect(await mainScroll(page)).toBeGreaterThan(0);
  // The person moves on: to the top, with the focus on Export.
  const exportRows = page.getByRole('button', {
    name: 'Export loaded rows as CSV',
  });
  await exportRows.focus();
  await page.evaluate(() => {
    document.querySelector('main')!.scrollTop = 0;
  });
  const readAgain = async () => {
    await page.clock.fastForward(20_000);
    await page.evaluate(() =>
      window.dispatchEvent(new Event('visibilitychange')),
    );
  };
  // A read in the background brings a new row.
  await runAll(page, ['SELECT 4242 AS background']);
  await readAgain();
  await expect(historyToggles(page).first()).toContainText('4242');
  await expect(exportRows).toBeFocused();
  expect(await mainScroll(page)).toBe(0);
  // One that fails keeps the rows, with the error above them.
  await fault(page, { path: '/history', kind: 'error' });
  await readAgain();
  const again = page.getByRole('button', { name: 'Try again' });
  await expect(async () => {
    await page.clock.fastForward(2000);
    await expect(again).toBeVisible({ timeout: 500 });
  }).toPass();
  await expect(historyToggles(page).first()).toContainText('4242');
  await expect(exportRows).toBeFocused();
  expect(await mainScroll(page)).toBe(0);
  // Try again works: its button goes, and the focus moves to the line
  // that says what is loaded, not to the page. The linked row stays open
  // where it is.
  await release(page);
  await again.click();
  await expect(again).toHaveCount(0);
  await expect(
    page.getByRole('status').filter({ hasText: 'loaded queries' }),
  ).toBeFocused();
  expect(await mainScroll(page)).toBe(0);
  await expect(linkedToggle(page)).toContainText('DELETE');
  // A change of filter is not an arrival either.
  await page.getByRole('button', { name: 'Date range' }).click();
  await page.getByRole('button', { name: 'Last 30 days' }).click();
  await expect(page).toHaveURL(/from=/);
  await page.waitForTimeout(300);
  expect(await mainScroll(page)).toBe(0);
  await expect(page.locator('.history-table button:focus')).toHaveCount(0);
});

for (const [width, height] of [
  [1440, 900],
  [390, 844],
] as const)
  test(`D06: Try again after a failed Load more stays at the new rows (${width})`, async ({
    page,
  }) => {
    await installAuditTransport(page);
    await page.setViewportSize({ width, height });
    await signIn(page);
    await sixtyRuns(page);
    await go(page, '/history');
    await expect(historyToggles(page)).toHaveCount(50);
    // Only the next page fails.
    await fault(page, { path: '/history?limit=50&cursor=', kind: 'error' });
    await page.getByRole('button', { name: 'Load more queries' }).click();
    const again = page.getByRole('button', { name: 'Try again' });
    await expect(again).toBeVisible({ timeout: 10_000 });
    await release(page);
    await again.scrollIntoViewIfNeeded();
    const before = await mainScroll(page);
    expect(before).toBeGreaterThan(0);
    await again.click();
    await expect(again).toHaveCount(0);
    await expect(historyToggles(page)).not.toHaveCount(50);
    await page.waitForTimeout(300);
    // The screen stays where the rows arrive, and the focus is on the
    // first of them, not on the count at the top of the page.
    expect(Math.abs((await mainScroll(page)) - before)).toBeLessThanOrEqual(1);
    const first = historyToggles(page).nth(50);
    await expect(first).toBeFocused();
    await expect(first).toBeInViewport();
  });

test('D06: a linked query on a later page opens once Load more brings it', async ({
  page,
}) => {
  await signIn(page);
  // Sixty newer runs push the linked one past the first page.
  await runAll(
    page,
    Array.from({ length: 60 }, (_, n) => `SELECT ${n + 1} AS n`),
  );
  await go(page, `/history?entry=${id(435)}`);
  await expect(linkedNote(page)).toHaveText(
    'The linked query is not among the loaded rows. It may be older: load more to look for it.',
  );
  await page.getByRole('button', { name: 'Load more queries' }).click();
  await expect(linkedToggle(page)).toBeFocused();
  // The whole row, its two actions included, is on screen.
  const box = await linkedBox(page);
  expect(box.top).toBeGreaterThanOrEqual(box.bar);
  expect(box.bottom).toBeLessThanOrEqual(1000);
  await expect(linkedToggle(page)).toBeInViewport({ ratio: 1 });
});

test('D07: History shows the agent and its task, and exports them', async ({
  page,
}) => {
  await signIn(page);
  await go(page, '/history');
  const byAgent = page
    .locator('.history-table tbody tr')
    .filter({ has: page.locator('.actor-badge[data-actor="agent"]') });
  await expect(byAgent.first()).toContainText('support-assistant');
  await expect(byAgent.first()).toContainText('for member@visp.dev');
  await expect(page.locator('.history-task').first()).toBeVisible();
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export loaded rows as CSV' }).click();
  const file = await (await download).path();
  const { readFile } = await import('node:fs/promises');
  const csv = await readFile(file, 'utf8');
  expect(csv.split('\r\n')[0]).toBe(
    '"id","cluster","user","agent_id","agent_name","task","sql","verdict","status","error","rows","duration_ms","created_at","kind","executed_by_email","approval_id","execution_kind"',
  );
  expect(csv).toContain(`"${id(900)}","support-assistant"`);
  expect(csv).toContain('"Completed"');
});

test('D07: a long task is cut to its cell and read whole in the expanded row', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page);
  const task = `Reconcile the refunds of ${'every open ticket in the queue, '.repeat(9)}then report`;
  await page.evaluate(
    async ({ cluster, task }) => {
      const modulePath = '/src/api/client.ts';
      const { request } = await import(modulePath);
      await request(`/clusters/${cluster}/query`, {
        method: 'POST',
        body: JSON.stringify({ sql: 'SELECT 7 AS n', task }),
      });
    },
    { cluster: PRODUCTION, task },
  );
  // A list not read before, so it holds the new run.
  await go(page, '/history?status=ok');
  const row = page
    .locator('.history-table tbody tr')
    .filter({ hasText: 'Reconcile the refunds' });
  const line = await row
    .locator('.history-task')
    .evaluate((task) => task.getBoundingClientRect().width);
  // Cut to the width of the SQL line: it does not widen its cell, and the
  // table still fits the page.
  expect(line).toBeLessThanOrEqual(290);
  const wrap = await page.locator('.table-wrap').evaluate((element) => ({
    scroll: element.scrollWidth,
    client: element.clientWidth,
  }));
  expect(wrap.scroll).toBeLessThanOrEqual(wrap.client);
  await expect(row.locator('.history-task')).toHaveAttribute('title', task);
  await row.locator('button[aria-expanded]').click();
  await expect(row.locator('.history-task-full')).toHaveText(`Task: ${task}`);
  await expect(row.locator('.history-ran-by')).toContainText('You');
});

test('D07: at 1024 the agent badge stays inside the Who column', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await signIn(page);
  await go(page, '/history');
  const badge = page
    .locator(
      '.history-table tbody td:nth-child(3) .actor-badge[data-actor="agent"]',
    )
    .first();
  await expect(badge).toBeVisible();
  const fit = await badge.evaluate((element) => ({
    badge: element.getBoundingClientRect().right,
    cell: element.closest('td')!.getBoundingClientRect().right,
  }));
  expect(fit.badge).toBeLessThanOrEqual(fit.cell);
});

test('D07: on a phone an agent’s row says which agent, after its SQL', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page);
  await go(page, '/history');
  await page.locator('.history-table').waitFor();
  const row = page
    .locator('.history-table tbody tr')
    .filter({ has: page.locator('.history-task') })
    .first();
  const badge = row.locator(
    '.history-phone-who .actor-badge[data-actor="agent"]',
  );
  await expect(badge).toBeVisible();
  const box = (await badge.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(390);
  await expect(row.locator('.history-phone-who')).toContainText(
    'for member@visp.dev',
  );
  // The agent's line comes after the SQL, not before it.
  const sql = (await row.locator('.sql-summary').boundingBox())!;
  expect(box.y).toBeGreaterThanOrEqual(sql.y + sql.height - 1);
  // Expanded, the row says who ran it and why.
  await row.locator('button[aria-expanded]').click();
  await expect(row.locator('.history-ran-by')).toContainText(
    'support-assistant',
  );
});

const DEMO_AGENT = id(900);

test('D27: a paused agent’s token is not shown as Active', async ({ page }) => {
  await signIn(page, 'member@visp.dev');
  await go(page, `/agents?agent=${DEMO_AGENT}`);
  const tokens = page.getByRole('table', { name: 'Tokens' });
  const state = tokens.locator('.agent-token-state').first();
  await expect(state).toHaveText('Active');
  await page.getByRole('button', { name: 'Pause agent' }).click();
  await expect(state).toHaveText(/^Paused/);
  // The reason is on screen, not only in a tooltip.
  await expect(
    state.getByText('Refused until the agent is resumed.'),
  ).toBeVisible();
  // The list does not count the paused agent's token as active.
  await go(page, '/agents');
  const row = page.getByRole('row').filter({ hasText: 'support-assistant' });
  await expect(row.getByRole('cell').filter({ hasText: /paused$/ })).toHaveText(
    '1 paused',
  );
  await expect(row).not.toContainText('1 active');
  await go(page, `/agents?agent=${DEMO_AGENT}`);
  await page.getByRole('button', { name: 'Resume agent' }).click();
  await expect(state).toHaveText('Active');
});

test('D08: the revoke dialog names the agent; Escape keeps the token', async ({
  page,
}) => {
  await signIn(page, 'member@visp.dev');
  await go(page, `/agents?agent=${DEMO_AGENT}`);
  const tokens = page.getByRole('table', { name: 'Tokens' });
  const revoke = tokens.getByRole('button', { name: /^Revoke token ending/ });
  await revoke.first().click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('heading')).toContainText('support-assistant');
  await expect(dialog).toContainText(
    'The client that uses it loses access to support-assistant at once.',
  );
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(tokens).toContainText('Active');
  await expect(revoke.first()).toBeFocused();
});

test('D08: a revoke that fails keeps the token and lets you try again', async ({
  page,
}) => {
  await installAuditTransport(page);
  await signIn(page, 'member@visp.dev');
  await go(page, `/agents?agent=${DEMO_AGENT}`);
  const tokens = page.getByRole('table', { name: 'Tokens' });
  const revoke = tokens.getByRole('button', { name: /^Revoke token ending/ });
  await fault(page, { path: `/agents/${DEMO_AGENT}/tokens/`, kind: 'error' });
  await revoke.first().click();
  await page
    .getByRole('dialog')
    .getByRole('button', { name: 'Revoke token', exact: true })
    .click();
  await expect(page.locator('.toast')).toContainText('Database connection');
  await expect(tokens).toContainText('Active');
  await release(page);
  await revoke.first().click();
  await page
    .getByRole('dialog')
    .getByRole('button', { name: 'Revoke token', exact: true })
    .click();
  await expect(tokens).toContainText('Revoked');
});

test('D08: during a slow revoke the focus stays on the Revoke button', async ({
  page,
}) => {
  await installAuditTransport(page);
  await signIn(page, 'member@visp.dev');
  await go(page, `/agents?agent=${DEMO_AGENT}`);
  const tokens = page.getByRole('table', { name: 'Tokens' });
  const revoke = tokens.getByRole('button', { name: /^Revoke token ending/ });
  await fault(page, { path: `/agents/${DEMO_AGENT}/tokens/`, kind: 'hold' });
  await revoke.first().click();
  await page
    .getByRole('dialog')
    .getByRole('button', { name: 'Revoke token', exact: true })
    .click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(revoke.first()).toBeFocused();
  await release(page);
  await expect(tokens).toContainText('Revoked');
});

test('D09: audit actions match by the start of their name', async ({
  page,
}) => {
  await signIn(page);
  await go(page, '/audit');
  // A second kind of event: checking the chain writes audit.verify.
  await page.getByRole('button', { name: 'Verify now', exact: true }).click();
  await expect(page.locator('.audit-verify [role=status]')).toContainText(
    'intact',
  );
  await go(page, '/audit');
  const note = page.locator('.loaded-note');
  await expect(note).toContainText('50 matching of 50 loaded events');
  const filter = page.getByLabel('Filter audit action');
  await filter.fill('aud');
  await expect(note).toContainText('1 matching of 50 loaded events');
  const rows = page.locator('tbody > tr:not(.day-heading)');
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText('Positions 1 to 120');
  await expect(note).toContainText(
    'Actions that start with “aud”, among the loaded events only',
  );
  // Case does not matter for typed text.
  await filter.fill('QUERY');
  await expect(note).toContainText('49 matching of 50 loaded events');
});

test('D09: the action list is the app’s own, grouped, and works by keyboard', async ({
  page,
}) => {
  await installAuditTransport(page);
  await signIn(page);
  await go(page, '/audit');
  const filter = page.getByRole('combobox', { name: 'Filter audit action' });
  await filter.fill('approval.execut');
  const list = page.getByRole('listbox', { name: 'Audit actions' });
  await expect(list).toBeVisible();
  await expect(list.getByRole('option')).toHaveText([
    'approval.execute',
    'approval.executed',
  ]);
  await expect(list.getByRole('group', { name: 'approval' })).toBeVisible();
  const axe = await new AxeBuilder({ page })
    .include('.action-filter')
    .withTags(['wcag2a', 'wcag2aa'])
    .analyze();
  expect(axe.violations.map((violation) => violation.id)).toEqual([]);
  // Typing matches the start of the name, and the page says so.
  await expect(page.locator('.loaded-note')).toContainText(
    'Actions that start with “approval.execut”',
  );
  await filter.fill('audit.v');
  await page.keyboard.press('ArrowDown');
  await expect(
    list.getByRole('option', { name: 'audit.verify' }),
  ).toHaveAttribute('aria-selected', 'true');
  // Choosing a name filters the whole log by it, on the server.
  // The server is asked for that action (the answer is held to see it).
  await fault(page, { path: '/audit?action=audit.verify', kind: 'hold' });
  await page.keyboard.press('Enter');
  await expect(page.locator('.loaded-note')).toContainText('Loading events');
  await release(page);
  await expect(list).toBeHidden();
  await expect(filter).toHaveValue('audit.verify');
  await expect(page.locator('.loaded-note')).toContainText(
    'Only “audit.verify” events, from the whole log.',
  );
  // Escape closes the list first.
  await filter.fill('agent');
  await expect(list).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(list).toBeHidden();
  await expect(filter).toBeFocused();
});

test('D09: a typed filter loads more events only when asked', async ({
  page,
}) => {
  await signIn(page);
  await go(page, '/audit');
  const note = page.locator('.loaded-note');
  const more = page.getByRole('button', { name: 'Load more events' });
  // Without a filter, reaching the end of the list loads the next page.
  await more.scrollIntoViewIfNeeded();
  await expect(note).toContainText('100 matching of 100 loaded events');
  await page.getByLabel('Filter audit action').fill('agent');
  await expect(note).toContainText(/· 0 matching of 100 loaded events/);
  await expect(note).toContainText('load more to look further');
  await page.keyboard.press('Escape');
  // The end of the list is in view, and nothing more is loaded by itself.
  await more.scrollIntoViewIfNeeded();
  await page.waitForTimeout(800);
  await expect(note).toContainText(/· 0 matching of 100 loaded events/);
  await more.click();
  await expect(more).toHaveCount(0);
  await expect(note).toContainText(
    'Actions that start with “agent”, among all events.',
  );
});

test('D09: an action in the address is read without its spaces', async ({
  page,
}) => {
  await signIn(page);
  await go(page, '/audit?action=%20query.execute%20');
  await expect(page.getByLabel('Filter audit action')).toHaveValue(
    'query.execute',
  );
  await expect(page.locator('.loaded-note')).toContainText(
    'Only “query.execute” events',
  );
});

test('D09: every typed character stays, at the speed people type', async ({
  page,
}) => {
  await signIn(page);
  await go(page, '/audit');
  const note = page.locator('.loaded-note');
  await expect(note).toContainText('50 matching of 50 loaded events');
  const filter = page.getByLabel('Filter audit action');
  // One key about every 310 ms: each lands just after the field's text was
  // put in the address (which waits 300 ms).
  await filter.pressSequentially('query.exec', { delay: 310 });
  await expect(filter).toHaveValue('query.exec');
  await expect(note).toContainText('Actions that start with “query.exec”');
  // A space before a pause is kept: "POST /api…" is typed in two goes.
  await filter.press('ControlOrMeta+a');
  await filter.press('Backspace');
  await filter.pressSequentially('POST ', { delay: 40 });
  await expect(note).toContainText('Actions that start with “POST”');
  await page.waitForTimeout(400);
  await expect(filter).toHaveValue('POST ');
  await filter.pressSequentially('/api', { delay: 40 });
  await expect(filter).toHaveValue('POST /api');
  await expect(note).toContainText('Actions that start with “POST /api”');
  // A change of the address that the field did not make still shows in it.
  await go(page, '/audit?action_start=agent');
  await expect(filter).toHaveValue('agent');
  await page.goBack();
  await expect(filter).toHaveValue('POST /api');
});

test('D09: Tab from the open list goes to the next control', async ({
  page,
}) => {
  await signIn(page);
  await go(page, '/audit');
  await expect(page.locator('.loaded-note')).toContainText(
    '50 matching of 50 loaded events',
  );
  const filter = page.getByRole('combobox', { name: 'Filter audit action' });
  const list = page.getByRole('listbox', { name: 'Audit actions' });
  // Every name is offered, so the list scrolls.
  await filter.focus();
  await expect(list).toBeVisible();
  expect(
    await list.evaluate(
      (element) => element.scrollHeight > element.clientHeight,
    ),
  ).toBe(true);
  await page.keyboard.press('Tab');
  await expect(
    page.getByRole('combobox', { name: 'Audit actor' }),
  ).toBeFocused();
  await expect(list).toBeHidden();
  // And back: the field takes the focus and offers its list again.
  await page.keyboard.press('Shift+Tab');
  await expect(filter).toBeFocused();
  await expect(list).toBeVisible();
});

test('D09: the action list opens again on a click, picks with the mouse, and Enter ignores case', async ({
  page,
}) => {
  await signIn(page);
  await go(page, '/audit');
  const filter = page.getByRole('combobox', { name: 'Filter audit action' });
  const list = page.getByRole('listbox', { name: 'Audit actions' });
  await filter.fill('audit.v');
  await list.getByRole('option', { name: 'audit.verify' }).click();
  await expect(filter).toHaveValue('audit.verify');
  await expect(page).toHaveURL(/[?&]action=audit\.verify/);
  await expect(list).toBeHidden();
  await expect(filter).toBeFocused();
  // The field kept the focus, so only a click can ask for the list again.
  await filter.click();
  await expect(list).toBeVisible();
  // A whole name typed in another case is that name.
  await filter.fill('QUERY.EXECUTE');
  await page.keyboard.press('Enter');
  await expect(filter).toHaveValue('query.execute');
  await expect(page).toHaveURL(/[?&]action=query\.execute/);
});

test('D09: "all events" is said only when all events were read', async ({
  page,
}) => {
  await signIn(page);
  const note = page.locator('.loaded-note');
  // A list that starts at a linked page holds no newer event.
  type Events = { next_cursor: string };
  const first = await api<Events>(page, '/audit?limit=50');
  const second = await api<Events>(
    page,
    `/audit?limit=50&cursor=${encodeURIComponent(first.next_cursor)}`,
  );
  const cursor = encodeURIComponent(second.next_cursor);
  await go(page, `/audit?action_start=query&cursor=${cursor}`);
  await expect(note).toContainText(/\d+ matching of \d+ loaded event/);
  await expect(
    page.getByRole('button', { name: 'Load more events' }),
  ).toHaveCount(0);
  await expect(note).not.toContainText('among all events');
  await expect(note).toContainText(
    'Actions that start with “query”, among the loaded events only: this list starts at a linked page, so newer events are not in it.',
  );
  await go(page, `/audit?action=query.execute&cursor=${cursor}`);
  await expect(note).toContainText(
    'Only “query.execute” events, from the linked page on.',
  );
  // With an actor chosen, "all" names whose events.
  await go(
    page,
    '/audit?action_start=query&actor_id=00000000-0000-4000-8000-000000000002',
  );
  await expect(note).toContainText('40 matching of 40 loaded events');
  await expect(note).toContainText(
    'Actions that start with “query”, among all events by Sam Chen.',
  );
});

test('V14: "JSON details" stays on one line at 1024', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await signIn(page);
  await go(page, '/audit');
  const summary = page.locator('td details > summary').first();
  await expect(summary).toBeVisible();
  expect((await summary.boundingBox())!.height).toBeLessThan(24);
});

test('D25: the policy review names each setting with its unit', async ({
  page,
}) => {
  await signIn(page);
  await go(page, `/clusters/${PRODUCTION}?tab=policy`);
  await page.getByLabel('Maximum result rows', { exact: true }).fill('49');
  const bar = page.locator('.save-bar');
  await expect(bar).toContainText('1 unsaved change');
  await expect(bar).not.toContainText('1 unsaved changes');
  await bar.getByRole('button', { name: 'Review changes' }).click();
  const dialog = page.getByRole('dialog', { name: 'Save policy changes?' });
  await expect(dialog).toContainText('This change takes effect');
  await expect(dialog.locator('.policy-diff')).toContainText(
    'Maximum result rows',
  );
  await expect(dialog.locator('.policy-diff')).toContainText('49 rows');
  await expect(dialog.locator('.policy-diff')).not.toContainText('max rows');
});

test('D25: one second and one row are singular in the policy review', async ({
  page,
}) => {
  await signIn(page);
  await go(page, `/clusters/${PRODUCTION}?tab=policy`);
  await page.getByLabel('Lock timeout', { exact: true }).fill('1');
  await page.getByLabel('Statement timeout', { exact: true }).fill('1');
  await page.getByLabel('Maximum result rows', { exact: true }).fill('1');
  await page
    .locator('.save-bar')
    .getByRole('button', { name: 'Review changes' })
    .click();
  const diff = page.getByRole('dialog').locator('.policy-diff');
  await expect(diff).toContainText('1 second');
  await expect(diff).not.toContainText('1 seconds');
  await expect(diff).toContainText('1 row');
  await expect(diff).not.toContainText('1 rows');
});

test('D25: one database and one grant are said in the singular', async ({
  page,
}) => {
  // Time can be moved on, so that pages read again what changed below.
  await page.clock.install();
  await signIn(page);
  const { items } = await api<{
    items: { id: string; health: { status: string } }[];
  }>(page, '/clusters');
  const keep = items.find((cluster) => cluster.health.status === 'healthy')!;
  for (const cluster of items)
    if (cluster.id !== keep.id)
      await api(page, `/clusters/${cluster.id}`, { method: 'DELETE' });
  const grants = await api<{ items: { id: string }[] }>(page, '/grants');
  for (const grant of grants.items.slice(1))
    await api(page, `/grants/${grant.id}`, { method: 'DELETE' });
  await page.clock.fastForward(20_000);
  await go(page, '/users');
  await go(page, '/overview');
  await expect(page.locator('.ov-calm')).toHaveText(
    'Your database answers the gate.',
  );
  await go(page, '/access');
  await expect(page.locator('.section-toolbar')).toContainText(
    /^1 grant · Project grants/,
  );
});

test('D25: one query an hour is said in the singular', async ({ page }) => {
  await signIn(page, 'member@visp.dev');
  await api(page, `/agents/${DEMO_AGENT}`, {
    method: 'PATCH',
    body: JSON.stringify({ hourly_query_budget: 1 }),
  });
  await go(page, `/agents?agent=${DEMO_AGENT}`);
  const budget = page
    .locator('.agent-guardrail')
    .filter({ hasText: 'Hourly budget' });
  await expect(budget.locator('.agent-guardrail-state')).toHaveText(
    '1 query / hour',
  );
});

test('D25: one loaded query is said in the singular', async ({ page }) => {
  await signIn(page);
  // One query whose outcome nobody knows is in the demo history.
  await go(page, '/history?status=unknown');
  const note = page.locator('.loaded-note');
  await expect(note).toContainText('1 matching of 1 loaded');
  await expect(note).not.toContainText('1 loaded queries');
  await expect(note).toContainText('1 matching of 1 loaded query.');
  await go(page, '/history');
  await expect(note).toContainText('36 matching of 36 loaded queries.');
});

test('D25: one loaded audit event is said in the singular', async ({
  page,
}) => {
  await signIn(page);
  // Checking the chain writes the log's one audit.verify event.
  await go(page, '/audit');
  await page.getByRole('button', { name: 'Verify now', exact: true }).click();
  await expect(page.locator('.audit-verify [role=status]')).toContainText(
    'intact',
  );
  await go(page, '/audit?action=audit.verify');
  const note = page.locator('.loaded-note');
  await expect(note).toContainText('1 matching of 1 loaded');
  await expect(note).not.toContainText('1 loaded events');
  await expect(note).toContainText('1 matching of 1 loaded event. Export');
});

test('D28: the avatar shows capitals for a name written in small letters', async ({
  page,
}) => {
  await signIn(page);
  await api(page, '/users', {
    method: 'POST',
    body: JSON.stringify({
      email: 'maya@visp.dev',
      name: 'maya de silva',
      org_role: 'member',
      password: 'a-demo-password',
    }),
  });
  const avatar = page.getByRole('button', { name: 'User menu' });
  await expect(avatar).toHaveText('AM');
  await avatar.click();
  await page.getByRole('menuitem', { name: 'Log out' }).click();
  await page.getByLabel('Email', { exact: true }).fill('maya@visp.dev');
  await page.getByLabel('Password', { exact: true }).fill('a-demo-password');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  // The first letters of the first and the last word.
  await expect(avatar).toHaveText('MS');
});

test('D25: "or withdraw it" is said only to the person who can', async ({
  page,
}) => {
  // Alex asked, Sam approved: both may run it, only Alex may withdraw it.
  const MYSQL_APPROVED = id(801);
  await signIn(page, 'reviewer@visp.dev');
  await go(page, `/approvals?tab=approved&id=${MYSQL_APPROVED}`);
  const detail = page.getByRole('region', { name: 'Query approval' });
  await expect(detail.locator('.ar-next')).toHaveText(
    'Run it before it expires.',
  );
  await expect(
    detail.getByRole('button', { name: 'Run approved write' }),
  ).toBeVisible();
  await expect(
    detail.getByRole('button', { name: 'Withdraw request' }),
  ).toHaveCount(0);
  await page.getByRole('button', { name: 'User menu' }).click();
  await page.getByRole('menuitem', { name: 'Log out' }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('heading', { name: 'Workspace overview' }).waitFor();
  await go(page, `/approvals?tab=approved&id=${MYSQL_APPROVED}`);
  await expect(detail.locator('.ar-next')).toHaveText(
    'Run it before it expires, or withdraw it.',
  );
  await expect(
    detail.getByRole('button', { name: 'Withdraw request' }),
  ).toBeVisible();
});

test('D25: the connect wizard and Add cluster describe their own fields', async ({
  page,
}) => {
  await signIn(page);
  await go(page, '/agents');
  await page.getByRole('button', { name: 'Connect an agent' }).first().click();
  await expect(page.getByRole('main')).toContainText(
    'After that it stops working; you can make a new one.',
  );
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByRole('main')).toContainText(
    '“Create token” makes the agent and its token.',
  );
  await go(page, '/clusters');
  await page.getByRole('button', { name: 'Add cluster' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('combobox', { name: 'Project', exact: true }).click();
  await page.getByRole('option', { name: 'Commerce', exact: true }).click();
  await dialog.getByLabel('Cluster name', { exact: true }).fill('one-more');
  // No provider is assumed: choose one.
  await dialog.getByRole('combobox', { name: 'Provider', exact: true }).click();
  await page.getByRole('option', { name: 'aws', exact: true }).click();
  await dialog.getByRole('button', { name: 'Continue' }).click();
  await expect(
    dialog.getByLabel('Password', { exact: true }),
  ).toHaveAccessibleDescription(
    /Write-only\. Stored encrypted by the gateway\./,
  );
});

test('D25: a new token’s lifetime reads as in the connect wizard', async ({
  page,
}) => {
  await signIn(page, 'member@visp.dev');
  await go(page, `/agents?agent=${DEMO_AGENT}`);
  await page.getByRole('button', { name: 'Create token' }).click();
  const dialog = page.getByRole('dialog');
  await expect(
    dialog.getByRole('combobox', { name: 'Token lasts' }),
  ).toBeVisible();
  await expect(dialog).toContainText(
    'After that it stops working; you can make a new one.',
  );
});

test('D18: a taken email is said at the email field', async ({ page }) => {
  await signIn(page);
  await go(page, '/users');
  await page.getByRole('button', { name: 'Create user' }).click();
  const dialog = page.getByRole('dialog');
  const name = dialog.getByLabel('Name', { exact: true });
  await name.fill('Second Admin');
  const email = dialog.getByLabel('Email', { exact: true });
  await email.fill('Admin@visp.dev');
  await dialog
    .getByLabel('Initial password', { exact: true })
    .fill('strong-demo-password');
  await dialog.getByRole('button', { name: 'Create user' }).click();
  await expect(email).toHaveAttribute('aria-invalid', 'true');
  // The field the error is about has the focus, and nothing typed is lost.
  await expect(email).toBeFocused();
  await expect(email).toHaveAccessibleDescription(
    /A user with this email already exists/,
  );
  await expect(page.locator('.toast')).toHaveCount(0);
  await expect(name).toHaveValue('Second Admin');
  await expect(email).toHaveValue('Admin@visp.dev');
  // It looks wrong too, not only to a screen reader.
  const border = (locator: typeof email) =>
    locator.evaluate((element) => getComputedStyle(element).borderColor);
  expect(await border(email)).not.toBe(await border(name));
  // Pressing Enter in the name field moves focus there as well.
  await name.focus();
  await page.keyboard.press('Enter');
  await expect(email).toBeFocused();
  // An edit anywhere clears the error.
  await name.fill('Second Admin 2');
  await expect(email).not.toHaveAttribute('aria-invalid', 'true');
  await expect(dialog.locator('.form-error')).toHaveCount(0);
});

test('D18: another error in the user form is said in it and clears on edit', async ({
  page,
}) => {
  await installAuditTransport(page);
  await signIn(page);
  await go(page, '/users');
  await page.getByRole('button', { name: 'Create user' }).click();
  const dialog = page.getByRole('dialog');
  const name = dialog.getByLabel('Name', { exact: true });
  await name.fill('Third Person');
  await dialog.getByLabel('Email', { exact: true }).fill('third@visp.dev');
  await dialog
    .getByLabel('Initial password', { exact: true })
    .fill('strong-demo-password');
  await fault(page, { path: '/users', kind: 'error' });
  await dialog.getByRole('button', { name: 'Create user' }).click();
  await expect(dialog.locator('.form-error')).toContainText(
    'Database connection refused',
  );
  await release(page);
  await name.fill('Third Person!');
  await expect(dialog.locator('.form-error')).toHaveCount(0);
  // The role is not a field of the form; choosing one clears the error too.
  await fault(page, { path: '/users', kind: 'error' });
  await dialog.getByRole('button', { name: 'Create user' }).click();
  await expect(dialog.locator('.form-error')).toBeVisible();
  await release(page);
  await dialog.getByRole('combobox', { name: 'Organization role' }).click();
  await page.getByRole('option', { name: 'Administrator' }).click();
  await expect(dialog.locator('.form-error')).toHaveCount(0);
  // In Edit user, the Disabled switch is not a field of the form either;
  // turning it clears the error.
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await page
    .getByRole('button', { name: /^Actions for / })
    .last()
    .click();
  await page.getByRole('menuitem', { name: 'Edit', exact: true }).click();
  await expect(
    dialog.getByRole('heading', { name: 'Edit user', exact: true }),
  ).toBeVisible();
  await fault(page, { path: '/users', kind: 'error' });
  await dialog.getByRole('button', { name: 'Save user', exact: true }).click();
  await expect(dialog.locator('.form-error')).toContainText(
    'Database connection refused',
  );
  await release(page);
  await dialog.getByRole('switch', { name: 'Disabled' }).click();
  await expect(dialog.locator('.form-error')).toHaveCount(0);
});

test('D10: unsaved policy changes ask before the page is left', async ({
  page,
}) => {
  await signIn(page);
  await go(page, `/clusters/${PRODUCTION}?tab=policy`);
  const rows = page.getByLabel('Maximum result rows', { exact: true });
  await rows.fill('250');
  await page
    .getByRole('navigation')
    .getByRole('link', { name: 'History', exact: true })
    .click();
  const dialog = page.getByRole('dialog', {
    name: 'Leave without saving your policy changes?',
  });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page).toHaveURL(/tab=policy/);
  await expect(rows).toHaveValue('250');
  // Another tab of the same cluster would lose them too.
  await page.getByRole('tab', { name: 'Schema', exact: true }).click();
  await expect(dialog).toBeVisible();
  await dialog
    .getByRole('button', { name: 'Leave without saving', exact: true })
    .click();
  await expect(page).toHaveURL(/tab=schema/);
});

test('D10: staying after a tab change keeps the page and does not ask again', async ({
  page,
}) => {
  await signIn(page);
  await go(page, `/clusters/${PRODUCTION}?tab=policy`);
  await page.getByLabel('Maximum result rows', { exact: true }).fill('250');
  const dialog = page.getByRole('dialog', {
    name: 'Leave without saving your policy changes?',
  });
  const policyTab = page.getByRole('tab', { name: 'Policy', exact: true });
  // With the mouse.
  await page.getByRole('tab', { name: 'Schema', exact: true }).click();
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.waitForTimeout(500);
  await expect(dialog).toBeHidden();
  await expect(page).toHaveURL(/tab=policy/);
  await expect(policyTab).toHaveAttribute('aria-selected', 'true');
  // With the keyboard: arrows move between tabs, Enter opens one.
  await policyTab.focus();
  await page.keyboard.press('ArrowRight');
  await expect(
    page.getByRole('tab', { name: 'Agent login', exact: true }),
  ).toBeFocused();
  await expect(dialog).toBeHidden();
  await page.keyboard.press('Enter');
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await page.waitForTimeout(500);
  await expect(dialog).toBeHidden();
  await expect(page).toHaveURL(/tab=policy/);
  await expect(
    page.getByLabel('Maximum result rows', { exact: true }),
  ).toHaveValue('250');
});

test('D10: Back and closing the browser tab ask too', async ({ page }) => {
  await signIn(page);
  // Entries the console made itself, as clicks make them.
  await page
    .getByRole('navigation')
    .getByRole('link', { name: 'Clusters', exact: true })
    .click();
  await page.locator(`main a[href^="/clusters/${PRODUCTION}"]`).first().click();
  await page.getByRole('tab', { name: 'Schema', exact: true }).click();
  await page.getByRole('tab', { name: 'Policy', exact: true }).click();
  const rows = page.getByLabel('Maximum result rows', { exact: true });
  await rows.fill('250');
  const dialog = page.getByRole('dialog', {
    name: 'Leave without saving your policy changes?',
  });
  await page.goBack();
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page).toHaveURL(/tab=policy/);
  await expect(rows).toHaveValue('250');
  // The browser's own prompt guards closing the tab.
  const asked = new Promise<string>((resolve) =>
    page.once('dialog', (prompt) => {
      resolve(prompt.type());
      void prompt.dismiss();
    }),
  );
  await page.close({ runBeforeUnload: true });
  expect(await asked).toBe('beforeunload');
  await expect(rows).toHaveValue('250');
  await page.goBack();
  await dialog
    .getByRole('button', { name: 'Leave without saving', exact: true })
    .click();
  await expect(page).toHaveURL(/tab=schema/);
});

test('D10: logging out with unsaved changes asks first', async ({ page }) => {
  await signIn(page);
  await go(page, `/clusters/${PRODUCTION}?tab=policy`);
  const rows = page.getByLabel('Maximum result rows', { exact: true });
  await rows.fill('250');
  const logOut = async () => {
    await page.getByRole('button', { name: 'User menu' }).click();
    await page.getByRole('menuitem', { name: 'Log out' }).click();
  };
  await logOut();
  const dialog = page.getByRole('dialog', {
    name: 'Log out without saving your policy changes?',
  });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page).toHaveURL(/tab=policy/);
  await expect(rows).toHaveValue('250');
  await logOut();
  await dialog
    .getByRole('button', { name: 'Log out without saving', exact: true })
    .click();
  await expect(page).toHaveURL(/\/login/);
  await expect(
    page.getByRole('button', { name: 'Sign in', exact: true }),
  ).toBeVisible();
});

test('D10: a click right after saving is not held', async ({ page }) => {
  await signIn(page);
  await go(page, `/clusters/${PRODUCTION}?tab=policy`);
  await page.getByLabel('Maximum result rows', { exact: true }).fill('250');
  await page
    .locator('.save-bar')
    .getByRole('button', { name: 'Review changes' })
    .click();
  const review = page.getByRole('dialog', { name: 'Save policy changes?' });
  await review
    .getByRole('button', { name: 'Save policy', exact: true })
    .click();
  await expect(review).toBeHidden();
  await page
    .getByRole('navigation')
    .getByRole('link', { name: 'History', exact: true })
    .click();
  await expect(page).toHaveURL(/\/history$/);
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('D10: one tab click is one step back; the skip link moves focus only', async ({
  page,
}) => {
  const warnings: string[] = [];
  page.on('console', (message) => warnings.push(message.text()));
  await signIn(page);
  await go(page, `/clusters/${PRODUCTION}?tab=policy`);
  const before = await page.evaluate(() => history.length);
  await page.getByRole('tab', { name: 'Schema', exact: true }).click();
  await expect(page).toHaveURL(/tab=schema/);
  // The address changes before the tab does, and a click on the tab that is
  // still chosen does nothing.
  await expect(
    page.getByRole('tab', { name: 'Schema', exact: true, selected: true }),
  ).toBeVisible();
  expect(await page.evaluate(() => history.length)).toBe(before + 1);
  await page.getByRole('tab', { name: 'Policy', exact: true }).click();
  await page.getByLabel('Maximum result rows', { exact: true }).fill('250');
  await page.locator('.skip-link').focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('#main-content')).toBeFocused();
  await expect(page).toHaveURL(/tab=policy$/);
  expect(warnings.filter((text) => /blocker/i.test(text))).toEqual([]);
});

test('D10: the workspace network rules and a cluster connection ask too', async ({
  page,
}) => {
  await signIn(page);
  await go(page, '/settings?tab=general');
  await page
    .getByRole('switch', { name: 'Trust proxy headers', exact: true })
    .click();
  await page
    .getByRole('navigation')
    .getByRole('link', { name: 'Overview', exact: true })
    .click();
  await expect(
    page.getByRole('dialog', {
      name: 'Leave without saving your network changes?',
    }),
  ).toBeVisible();
  await page
    .getByRole('button', { name: 'Leave without saving', exact: true })
    .click();
  await go(page, `/clusters/${PRODUCTION}?tab=settings`);
  await page.getByLabel('Cluster name', { exact: true }).fill('renamed');
  await page.getByRole('tab', { name: 'Health', exact: true }).click();
  await expect(
    page.getByRole('dialog', {
      name: 'Leave without saving your connection changes?',
    }),
  ).toBeVisible();
});

test('D10: unsaved notice changes ask before the page is left', async ({
  page,
}) => {
  await signIn(page);
  await go(page, '/settings?tab=notices');
  await page.getByRole('switch', { name: 'Send notices', exact: true }).click();
  await page
    .getByRole('navigation')
    .getByRole('link', { name: 'Overview', exact: true })
    .click();
  const dialog = page.getByRole('dialog', {
    name: 'Leave without saving your notice changes?',
  });
  await expect(dialog).toBeVisible();
  await dialog
    .getByRole('button', { name: 'Leave without saving', exact: true })
    .click();
  await expect(page).toHaveURL(/\/overview$/);
});

test('D26 and V10: a policy value that cannot be saved says why, above a bar nothing shows under', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page);
  await go(page, `/clusters/${PRODUCTION}?tab=policy`);
  const rows = page.getByLabel('Maximum result rows', { exact: true });
  await rows.fill('0');
  await expect(rows).toHaveAttribute('aria-invalid', 'true');
  await expect(page.locator('#policy-max_rows-error')).toHaveText(
    'Enter a whole number from 1 to 100,000.',
  );
  const bar = page.locator('.save-bar');
  await expect(bar).toContainText('Fix the marked values first');
  // The button stays a tab stop and says why it will not review yet.
  const review = bar.getByRole('button', { name: 'Review changes' });
  await expect(review).toBeEnabled();
  await expect(review).toHaveAccessibleDescription(
    /Fix the marked values first/,
  );
  // The bar reaches the bottom of the window: nothing scrolls by below it.
  const box = (await bar.boundingBox())!;
  expect(box.y + box.height).toBeGreaterThanOrEqual(899);
  // The summary does not describe a value that cannot be saved.
  await expect(page.locator('.policy-summary')).toContainText(
    'Reads return at most 1,000 rows.',
  );
  // The message is a block of its own, not a paragraph inside a span.
  expect(
    await page
      .locator('#policy-max_rows-error')
      .evaluate((element) => element.parentElement?.tagName),
  ).toBe('DIV');
  // A time with more than three decimals says what is wrong with it.
  await page.getByLabel('Statement timeout', { exact: true }).fill('0.1005');
  await expect(
    page.locator('#policy-statement_timeout_ms-error'),
  ).toContainText('at most three decimals');
});

for (const [width, height] of [
  [1440, 900],
  [390, 844],
] as const)
  test(`D26: Review changes leads to the first value to fix (${width})`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    await signIn(page);
    await go(page, `/clusters/${PRODUCTION}?tab=policy`);
    const rows = page.getByLabel('Maximum result rows', { exact: true });
    const affected = page.getByLabel('Maximum affected rows', { exact: true });
    // Two values that cannot be saved; the second is further down the page.
    await affected.fill('0');
    await rows.fill('0');
    await affected.scrollIntoViewIfNeeded();
    const bar = page.locator('.save-bar');
    const review = bar.getByRole('button', { name: 'Review changes' });
    await expect(bar).toContainText('Fix the marked values first');
    // The button says where, instead of only refusing.
    await expect(review).toBeEnabled();
    await review.click();
    await expect(rows).toBeFocused();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    // The field is in view, clear of the top bar and of the save bar.
    const field = (await rows.boundingBox())!;
    const top = (await page.locator('.topbar').boundingBox())!;
    const save = (await bar.boundingBox())!;
    expect(field.y).toBeGreaterThanOrEqual(top.y + top.height);
    expect(field.y + field.height).toBeLessThanOrEqual(save.y);
    // Tab from Discard changes reaches the button; it does not leave the page.
    await bar.getByRole('button', { name: 'Discard changes' }).focus();
    await page.keyboard.press('Tab');
    await expect(review).toBeFocused();
    // With the first one fixed, it leads to the next.
    await rows.fill('500');
    await review.click();
    await expect(affected).toBeFocused();
    // A list of patterns is a value too: its field is marked and described.
    await affected.fill('10');
    const masked = page.getByLabel('Add Masked columns', { exact: true });
    await masked.fill('x'.repeat(300));
    await masked.press('Enter');
    await review.focus();
    await review.click();
    await expect(masked).toBeFocused();
    await expect(masked).toHaveAttribute('aria-invalid', 'true');
    await expect(masked).toHaveAccessibleDescription(
      /Keep each pattern to 256 bytes or fewer\./,
    );
    // The long pattern wraps in its field: its Remove button is on screen.
    const remove = page.getByRole('button', {
      name: `Remove ${'x'.repeat(300)}`,
    });
    const end = (await remove.boundingBox())!;
    expect(end.x + end.width).toBeLessThanOrEqual(width);
    // Nothing left to fix: the review opens.
    await remove.click();
    await review.click();
    await expect(
      page.getByRole('dialog', { name: 'Save policy changes?' }),
    ).toBeVisible();
  });

for (const [width, height, theme] of [
  [1024, 768, 'Light'],
  [390, 844, 'Dark'],
] as const)
  test(`V10: nothing shows under the policy save bar at ${width}, ${theme}, scrolled`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    await signIn(page);
    // The theme, chosen from the user menu.
    await page.getByRole('button', { name: 'User menu' }).click();
    await page.getByRole('menuitem', { name: theme, exact: false }).click();
    await expect(page.locator('html')).toHaveAttribute(
      'data-theme',
      theme.toLowerCase(),
    );
    await go(page, `/clusters/${PRODUCTION}?tab=policy`);
    await page.getByLabel('Maximum result rows', { exact: true }).fill('250');
    const bar = page.locator('.save-bar');
    for (const where of ['middle', 'end'] as const) {
      await page.locator('#main-content').evaluate((main, where) => {
        main.scrollTop =
          where === 'end' ? main.scrollHeight : main.scrollHeight / 2;
      }, where);
      await expect(bar).toBeVisible();
      const box = (await bar.boundingBox())!;
      expect(box.y + box.height).toBeGreaterThanOrEqual(height - 1);
    }
  });

test('D26: a click on the words over a list leads to its box and removes nothing', async ({
  page,
}) => {
  await signIn(page);
  await go(page, `/clusters/${PRODUCTION}?tab=policy`);
  const masked = page.getByRole('group', {
    name: 'Masked columns',
    exact: true,
  });
  const remove = masked.getByRole('button', { name: /^Remove / });
  await expect(remove).toHaveCount(3);
  await page.getByText('Masked columns', { exact: true }).click();
  await expect(
    masked.getByRole('textbox', { name: 'Add Masked columns' }),
  ).toBeFocused();
  await expect(remove).toHaveCount(3);
  await expect(page.locator('.save-bar')).toHaveCount(0);
});

test('D26: a list of patterns the server would refuse says why', async ({
  page,
}) => {
  await signIn(page);
  await go(page, `/clusters/${PRODUCTION}?tab=policy`);
  const masked = page.getByLabel('Add Masked columns', { exact: true });
  await masked.fill('x'.repeat(300));
  await masked.press('Enter');
  await expect(page.locator('.policy-patterns').first()).toContainText(
    'Keep each pattern to 256 bytes or fewer.',
  );
  // Nothing is reviewed while a value is wrong.
  await page
    .locator('.save-bar')
    .getByRole('button', { name: 'Review changes' })
    .click();
  await expect(masked).toBeFocused();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.getByRole('button', { name: `Remove ${'x'.repeat(300)}` }).click();
  // An address range that is none says so too, at its field.
  const ranges = page.getByLabel('Add Allowed CIDRs', { exact: true });
  await ranges.fill('10.0.0.300');
  await ranges.press('Enter');
  await expect(ranges).toHaveAttribute('aria-invalid', 'true');
  await expect(ranges).toHaveAccessibleDescription(
    /Use address ranges in CIDR form, such as 10\.0\.0\.0\/8/,
  );
});

/** The ids of the signed-in person and of a project, by name. */
const me = async (page: Page) =>
  (await api<{ user: { id: string } }>(page, '/auth/me')).user.id;
const projectId = async (page: Page, name: string) =>
  (
    await api<{ items: { id: string; name: string }[] }>(page, '/projects')
  ).items.find((project) => project.name === name)!.id;
const sidebarClusters = (page: Page) =>
  page
    .getByRole('navigation')
    .getByRole('link', { name: 'Clusters', exact: true });
const chooseProject = async (page: Page, name: RegExp) => {
  await page.getByRole('button', { name: /^Project: / }).click();
  await page.getByRole('menuitemradio', { name }).click();
};

/** A new tab of the same browser: it starts at the bare address, with no
 * project in it, and signs in (mock sessions live in each page's memory). */
const newTab = async (page: Page, email?: string) => {
  const tab = await page.context().newPage();
  await signIn(tab, email);
  return tab;
};

test('D11: a stale or unknown remembered project is no choice', async ({
  page,
}) => {
  await signIn(page);
  const user = await me(page);
  const platform = await projectId(page, 'Platform');
  await go(page, '/clusters');
  await chooseProject(page, /Platform/);
  // The choice is in the browser: a new tab's list opens on it.
  const kept = await newTab(page);
  await sidebarClusters(kept).click();
  await expect(kept).toHaveURL(new RegExp(`project_id=${platform}`));
  await kept.close();
  // The project is gone (or is one this person cannot see).
  const stale = '00000000-0000-4000-8000-00000000dead';
  await page.evaluate(
    ({ user, stale }) => {
      localStorage.setItem('vda.project', stale);
      localStorage.setItem(`vda.project.${user}`, stale);
    },
    { user, stale },
  );
  const tab = await newTab(page);
  await expect(sidebarClusters(tab)).toHaveAttribute('href', '/clusters');
  await go(tab, `/clusters/${PRODUCTION}?tab=health`);
  await tab.getByRole('link', { name: 'All clusters' }).click();
  await expect(tab).not.toHaveURL(/project_id=/);
  await expect(tab).toHaveURL(/\/clusters$/);
  // It is not written back either.
  await sidebarClusters(tab).click();
  await expect(tab).not.toHaveURL(/project_id=/);
});

test('D11: the chosen project is kept for a new tab, for its person only', async ({
  page,
}) => {
  await signIn(page);
  const platform = await projectId(page, 'Platform');
  await go(page, '/clusters');
  await chooseProject(page, /Platform/);
  await expect(page).toHaveURL(new RegExp(`project_id=${platform}`));
  // Nothing in a new tab's address names the project: the browser kept it.
  const tab = await newTab(page);
  await expect(tab).not.toHaveURL(/project_id=/);
  await sidebarClusters(tab).click();
  await expect(tab).toHaveURL(new RegExp(`project_id=${platform}`));
  // Another person in this browser, who can see Platform too, does not
  // get it.
  await api(tab, '/users', {
    method: 'POST',
    body: JSON.stringify({
      name: 'Second Admin',
      email: 'second@visp.dev',
      org_role: 'admin',
      password: 'second-demo-password',
    }),
  });
  await tab.getByRole('button', { name: 'User menu' }).click();
  await tab.getByRole('menuitem', { name: 'Log out' }).click();
  await tab.getByLabel('Email', { exact: true }).fill('second@visp.dev');
  await tab
    .getByLabel('Password', { exact: true })
    .fill('second-demo-password');
  await tab.getByRole('button', { name: 'Sign in', exact: true }).click();
  await tab.getByRole('heading', { name: 'Workspace overview' }).waitFor();
  await sidebarClusters(tab).click();
  await expect(tab).not.toHaveURL(/project_id=/);
});

test('D11: a choice in one tab reaches the others without moving them', async ({
  page,
}) => {
  await signIn(page);
  const platform = await projectId(page, 'Platform');
  const commerce = await projectId(page, 'Commerce');
  // The second tab shows Commerce from a link, which is no choice.
  const other = await newTab(page);
  await go(other, `/clusters?project_id=${commerce}`);
  const header = other.getByRole('button', { name: 'Project: Commerce' });
  const filter = other.getByRole('combobox', { name: 'Filter project' });
  await expect(header).toBeVisible();
  await expect(filter).toHaveText('Commerce');
  await expect(sidebarClusters(other)).toHaveAttribute('href', '/clusters');
  // The first tab chooses Platform.
  await go(page, '/clusters');
  await chooseProject(page, /Platform/);
  await expect(page).toHaveURL(new RegExp(`project_id=${platform}`));
  // The second tab's way to the list follows, untouched and unfocused…
  await expect(sidebarClusters(other)).toHaveAttribute(
    'href',
    `/clusters?project_id=${platform}`,
  );
  // …and what it shows stays: its address, its header and its filter.
  await expect(other).toHaveURL(new RegExp(`project_id=${commerce}$`));
  await expect(header).toBeVisible();
  await expect(filter).toHaveText('Commerce');
  // A third tab opens the list on the last choice.
  const third = await newTab(page);
  await sidebarClusters(third).click();
  await expect(third).toHaveURL(new RegExp(`project_id=${platform}`));
});

test('D11: All databases, Clear filters and a deleted cluster treat the choice as said', async ({
  page,
}) => {
  await signIn(page);
  const platform = await projectId(page, 'Platform');
  const kept = new RegExp(`/clusters\\?project_id=${platform}$`);
  await go(page, '/clusters');
  await chooseProject(page, /Platform/);
  // Overview's "All databases" is every project's, whatever is kept…
  await go(page, '/overview');
  await page.getByRole('link', { name: 'All databases' }).click();
  await expect(page).toHaveURL(/\/clusters$/);
  // …and it is no choice: the kept project is still where the list opens.
  await sidebarClusters(page).click();
  await expect(page).toHaveURL(kept);
  // After a cluster is deleted, the list opens on the kept project.
  const { items } = await api<{
    items: { id: string; name: string; project_id: string }[];
  }>(page, '/clusters');
  const cluster = items.find((item) => item.project_id === platform)!;
  await go(page, `/clusters/${cluster.id}?tab=settings`);
  await page.getByRole('button', { name: 'Delete cluster' }).click();
  const dialog = page.getByRole('dialog', { name: 'Delete cluster?' });
  await dialog.getByLabel('Cluster name to confirm').fill(cluster.name);
  await dialog
    .getByRole('button', { name: /^(Confirm|Delete cluster)$/ })
    .click();
  await expect(page).toHaveURL(kept);
  // Clear filters is a choice of every project.
  await page.getByLabel('Search clusters').fill('no-such-cluster-zz');
  await page.getByRole('button', { name: 'Clear filters' }).click();
  await expect(page).toHaveURL(/\/clusters$/);
  await go(page, '/history');
  await expect(sidebarClusters(page)).toHaveAttribute('href', '/clusters');
});

test('D11: every way to the list keeps the choice; only a choice changes it', async ({
  page,
}) => {
  await signIn(page);
  const platform = await projectId(page, 'Platform');
  const commerce = await projectId(page, 'Commerce');
  await go(page, '/clusters');
  await chooseProject(page, /Platform/);
  // A link that names another project shows it without keeping it, and the
  // list without a project (the discovered tab) does not clear it.
  await go(page, `/clusters?project_id=${commerce}`);
  await go(page, '/clusters?tab=discovered');
  await go(page, '/clusters');
  await go(page, '/history');
  await sidebarClusters(page).click();
  await expect(page).toHaveURL(new RegExp(`project_id=${platform}`));
  // The command palette's Clusters. (It closes when another page opens, so
  // it is opened once History is there.)
  await go(page, '/history');
  await expect(
    page.getByRole('heading', { level: 1, name: 'Query history' }),
  ).toBeVisible();
  await page.keyboard.press('Control+k');
  await page
    .getByRole('combobox', { name: 'Search pages and clusters' })
    .fill('Clusters');
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(new RegExp(`project_id=${platform}`));
  // The list's own filter is a choice.
  await page.getByRole('combobox', { name: 'Filter project' }).click();
  await page.getByRole('option', { name: 'Commerce', exact: true }).click();
  await go(page, '/history');
  await sidebarClusters(page).click();
  await expect(page).toHaveURL(new RegExp(`project_id=${commerce}`));
  // "All projects" clears it.
  await chooseProject(page, /All projects/);
  await go(page, '/history');
  await sidebarClusters(page).click();
  await expect(page).not.toHaveURL(/project_id=/);
});

test('D11: the header names the page’s scope, and a workspace page ticks none', async ({
  page,
}) => {
  await signIn(page);
  await go(page, `/clusters/${PRODUCTION}?tab=health`);
  const cluster = page.getByRole('button', { name: 'Project: Commerce' });
  await expect(cluster).toHaveAttribute('title', 'This cluster is in Commerce');
  await go(page, '/history');
  const trigger = page.getByRole('button', {
    name: 'Projects: open a project’s clusters',
  });
  await expect(trigger).toHaveText('Projects');
  await trigger.click();
  await expect(page.getByRole('menuitemradio')).toHaveCount(0);
  await expect(page.getByRole('menu')).toContainText('Open clusters in…');
  await page.getByRole('menuitem', { name: 'Platform' }).click();
  await expect(page).toHaveURL(/\/clusters\?project_id=/);
});

test('D11: a long project name fits the header and its menu at 390', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.clock.install();
  await signIn(page);
  const platform = await projectId(page, 'Platform');
  await api(page, `/projects/${platform}`, {
    method: 'PATCH',
    body: JSON.stringify({
      name: 'Platform engineering and shared infrastructure services',
    }),
  });
  // The header reads the projects again when the window comes back.
  await page.clock.fastForward(20_000);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await go(page, `/clusters?project_id=${platform}`);
  const trigger = page.getByRole('button', { name: /^Project: Platform/ });
  await expect(trigger).toContainText('shared infrastructure');
  const fit = await trigger.evaluate((button) => {
    const chevron = button.querySelector('svg')!.getBoundingClientRect();
    const box = button.getBoundingClientRect();
    // The element that holds the name is cut with an ellipsis.
    const holder = [...button.querySelectorAll<HTMLElement>('span')].find(
      (element) => element.textContent?.includes('Platform'),
    );
    return {
      chevronInside: chevron.width > 0 && chevron.right <= box.right + 0.5,
      ellipsis:
        !!holder &&
        getComputedStyle(holder).textOverflow === 'ellipsis' &&
        holder.scrollWidth > holder.clientWidth,
    };
  });
  expect(fit.chevronInside).toBe(true);
  expect(fit.ellipsis).toBe(true);
  await trigger.click();
  const menu = (await page.getByRole('menu').boundingBox())!;
  expect(menu.x).toBeGreaterThanOrEqual(0);
  expect(menu.x + menu.width).toBeLessThanOrEqual(390);
});

/** Wait until nothing animates, so measurements and colours are final. */
const settled = (page: Page) =>
  page.waitForFunction(() =>
    document.getAnimations().every((a) => a.playState !== 'running'),
  );

for (const [width, theme] of [
  [1440, 'Dark'],
  [1024, 'Light'],
  [390, 'Light'],
] as const)
  test(`V02: segment labels sit in the middle of their segments (${width}, ${theme})`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await signIn(page);
    // The theme, chosen from the user menu.
    await page.getByRole('button', { name: 'User menu' }).click();
    await page.getByRole('menuitem', { name: theme, exact: false }).click();
    await expect(page.locator('html')).toHaveAttribute(
      'data-theme',
      theme.toLowerCase(),
    );
    for (const [path, ready] of [
      [
        '/settings?tab=preferences',
        page.getByRole('button', { name: 'Compact' }),
      ],
      ['/approvals', page.getByRole('tab', { name: /^Done/ })],
      [
        `/clusters/${PRODUCTION}?tab=schema`,
        page.getByRole('tab', { name: 'Schema', selected: true }),
      ],
      [
        '/clusters?tab=discovered',
        page.getByRole('heading', { name: 'Clusters' }),
      ],
    ] as const) {
      await go(page, path);
      await ready.waitFor();
      await settled(page);
      const offsets = await page.evaluate(() =>
        [...document.querySelectorAll('.segmented button, .tabs .tab')]
          .filter((button) => button.getClientRects().length > 0)
          .map((button) => {
            const range = document.createRange();
            range.selectNodeContents(button);
            const text = range.getBoundingClientRect();
            const box = button.getBoundingClientRect();
            // Only what is on screen: a strip can scroll sideways.
            return Math.abs(
              text.left + text.width / 2 - (box.left + box.width / 2),
            );
          }),
      );
      expect(offsets.length).toBeGreaterThan(1);
      for (const offset of offsets)
        expect(offset, path).toBeLessThanOrEqual(0.5);
    }
  });

const STAGING = id(105);
async function setTheme(page: Page, theme: 'Dark' | 'Light') {
  await page.getByRole('button', { name: 'User menu' }).click();
  await page.getByRole('menuitem', { name: theme, exact: false }).click();
  await expect(page.locator('html')).toHaveAttribute(
    'data-theme',
    theme.toLowerCase(),
  );
  await settled(page);
}

test('D12 and V03: deleting a cluster asks in its own words, in the risk colour', async ({
  page,
}) => {
  await signIn(page);
  await go(page, `/clusters/${STAGING}?tab=settings`);
  const open = page.getByRole('button', {
    name: 'Delete cluster',
    exact: true,
  });
  for (const theme of ['Dark', 'Light'] as const) {
    await setTheme(page, theme);
    const colours = await open.evaluate((element) => {
      const style = getComputedStyle(element);
      const probe = document.createElement('span');
      document.body.append(probe);
      probe.style.color = 'var(--danger)';
      probe.style.backgroundColor = 'var(--danger-bg)';
      const token = getComputedStyle(probe);
      const result = {
        color: style.color,
        background: style.backgroundColor,
        danger: token.color,
        soft: token.backgroundColor,
      };
      probe.remove();
      return result;
    });
    expect(colours.color).toBe(colours.danger);
    expect(colours.background).toBe(colours.soft);
  }
  await open.click();
  const dialog = page.getByRole('dialog', { name: 'Delete cluster?' });
  const confirm = dialog.getByRole('button', {
    name: 'Delete cluster',
    exact: true,
  });
  await expect(confirm).toBeDisabled();
  await expect(dialog.getByText('Working…')).toHaveCount(0);
  await settled(page);
  const contrast = await new AxeBuilder({ page })
    .include('[role="dialog"]')
    .withRules(['color-contrast'])
    .analyze();
  expect(contrast.violations).toEqual([]);
  const name = await page.locator('h1').first().textContent();
  await dialog.getByLabel('Cluster name to confirm').fill(name ?? '');
  await expect(confirm).toBeEnabled();
});

/** The contrast between a control's text and its fill, as it is drawn. */
const contrastOf = (locator: import('@playwright/test').Locator) =>
  locator.evaluate((element) => {
    // Any CSS colour to sRGB channels, through a canvas.
    const rgb = (colour: string) => {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 1;
      const context = canvas.getContext('2d')!;
      context.fillStyle = colour;
      context.fillRect(0, 0, 1, 1);
      return [...context.getImageData(0, 0, 1, 1).data.slice(0, 3)];
    };
    const luminance = (colour: string) => {
      const [r, g, b] = rgb(colour).map((value) => {
        const c = value / 255;
        return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
    };
    const style = getComputedStyle(element);
    const [a, b] = [
      luminance(style.color),
      luminance(style.backgroundColor),
    ].sort((x, y) => y - x);
    return (a! + 0.05) / (b! + 0.05);
  });

test('V03: destructive buttons keep their label readable when enabled, hovered and in a dialog', async ({
  page,
}) => {
  await signIn(page);
  for (const theme of ['Light', 'Dark'] as const) {
    await setTheme(page, theme);
    await go(page, `/clusters/${STAGING}?tab=settings`);
    const open = page.getByRole('button', {
      name: 'Delete cluster',
      exact: true,
    });
    await open.hover();
    await settled(page);
    expect(
      await contrastOf(open),
      `page hover, ${theme}`,
    ).toBeGreaterThanOrEqual(4.5);
    await open.click();
    const dialog = page.getByRole('dialog', { name: 'Delete cluster?' });
    const name = await page.locator('h1').first().textContent();
    await dialog.getByLabel('Cluster name to confirm').fill(name ?? '');
    const confirm = dialog.getByRole('button', {
      name: 'Delete cluster',
      exact: true,
    });
    await expect(confirm).toBeEnabled();
    await settled(page);
    expect(
      await contrastOf(confirm),
      `dialog, ${theme}`,
    ).toBeGreaterThanOrEqual(4.5);
    await confirm.hover();
    await settled(page);
    expect(
      await contrastOf(confirm),
      `dialog hover, ${theme}`,
    ).toBeGreaterThanOrEqual(4.5);
    await page.keyboard.press('Escape');
  }
});

/** As `contrastOf`, with what fades a control counted in: its own opacity,
 * and a fill that lets the surface behind it show through. */
const drawnContrastOf = (locator: import('@playwright/test').Locator) =>
  locator.evaluate((element) => {
    const rgba = (colour: string) => {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 1;
      const context = canvas.getContext('2d')!;
      context.fillStyle = colour;
      context.fillRect(0, 0, 1, 1);
      const [r, g, b, a] = context.getImageData(0, 0, 1, 1).data;
      return [r!, g!, b!, a! / 255];
    };
    const over = (top: number[], under: number[]) =>
      [0, 1, 2].map((i) => top[i]! * top[3]! + under[i]! * (1 - top[3]!));
    const luminance = (colour: number[]) => {
      const [r, g, b] = colour.map((value) => {
        const c = value / 255;
        return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
    };
    // What is drawn behind the control: every fill above it, bottom up.
    const above: Element[] = [];
    for (let node = element.parentElement; node; node = node.parentElement)
      above.unshift(node);
    let behind = [255, 255, 255];
    for (const node of above)
      behind = over(rgba(getComputedStyle(node).backgroundColor), behind);
    const style = getComputedStyle(element);
    const fill = over(rgba(style.backgroundColor), behind);
    const text = over(rgba(style.color), fill);
    const faded = (colour: number[]) =>
      over([...colour, Number(style.opacity)], behind);
    const [a, b] = [luminance(faded(text)), luminance(faded(fill))].sort(
      (x, y) => y - x,
    );
    return (a! + 0.05) / (b! + 0.05);
  });
const fillOf = (locator: import('@playwright/test').Locator) =>
  locator.evaluate((element) => getComputedStyle(element).backgroundColor);

test('V03: a destructive button that waits keeps a readable label', async ({
  page,
}) => {
  await installAuditTransport(page);
  await signIn(page);
  // One cluster for each theme: the second half of the test deletes it.
  for (const [theme, cluster] of [
    ['Light', STAGING],
    ['Dark', POSTGRES],
  ] as const) {
    await setTheme(page, theme);
    await go(page, `/clusters/${cluster}?tab=settings`);
    await page
      .getByRole('button', { name: 'Delete cluster', exact: true })
      .click();
    const dialog = page.getByRole('dialog', { name: 'Delete cluster?' });
    const confirm = dialog.getByRole('button', {
      name: 'Delete cluster',
      exact: true,
    });
    // It waits for the name.
    await expect(confirm).toBeDisabled();
    await settled(page);
    expect(
      await drawnContrastOf(confirm),
      `waiting for the name, ${theme}`,
    ).toBeGreaterThanOrEqual(4.5);
    const waiting = await fillOf(confirm);
    const name = (await page.locator('h1').first().textContent()) ?? '';
    await dialog.getByLabel('Cluster name to confirm').fill(name);
    await expect(confirm).toBeEnabled();
    await settled(page);
    // It still looks unready while it waits: not the fill of a ready one.
    expect(await fillOf(confirm)).not.toBe(waiting);
    // While it works, its label ("Deleting…") is as readable.
    await fault(page, { path: `/clusters/${cluster}`, kind: 'hold' });
    await confirm.click();
    const busy = dialog.getByRole('button', { name: 'Deleting…' });
    await expect(busy).toBeDisabled();
    await settled(page);
    expect(
      await drawnContrastOf(busy),
      `while deleting, ${theme}`,
    ).toBeGreaterThanOrEqual(4.5);
    await release(page);
    await expect(dialog).toHaveCount(0);
  }
});

test('V03: a focused destructive button keeps its label readable and shows the focus', async ({
  page,
}) => {
  await signIn(page);
  /** Focused from the keyboard, so that the focus is drawn. */
  const tabTo = async (button: import('@playwright/test').Locator) => {
    await button.focus();
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Tab');
    await expect(button).toBeFocused();
    expect(
      await button.evaluate((element) => element.matches(':focus-visible')),
    ).toBe(true);
    await settled(page);
  };
  const ringOf = (button: import('@playwright/test').Locator) =>
    button.evaluate((element) => {
      const style = getComputedStyle(element);
      return style.outlineStyle !== 'none' || style.boxShadow !== 'none';
    });
  for (const theme of ['Light', 'Dark'] as const) {
    await setTheme(page, theme);
    await go(page, `/clusters/${STAGING}?tab=settings`);
    const open = page.getByRole('button', {
      name: 'Delete cluster',
      exact: true,
    });
    await tabTo(open);
    expect(
      await drawnContrastOf(open),
      `page focus, ${theme}`,
    ).toBeGreaterThanOrEqual(4.5);
    expect(await ringOf(open), `page focus ring, ${theme}`).toBe(true);
    await open.click();
    const dialog = page.getByRole('dialog', { name: 'Delete cluster?' });
    const name = (await page.locator('h1').first().textContent()) ?? '';
    await dialog.getByLabel('Cluster name to confirm').fill(name);
    const confirm = dialog.getByRole('button', {
      name: 'Delete cluster',
      exact: true,
    });
    await tabTo(confirm);
    expect(
      await drawnContrastOf(confirm),
      `dialog focus, ${theme}`,
    ).toBeGreaterThanOrEqual(4.5);
    expect(await ringOf(confirm), `dialog focus ring, ${theme}`).toBe(true);
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
  }
});

test('D12: a confirmation opened from a row’s menu gives the focus back to that row', async ({
  page,
}) => {
  await signIn(page);
  for (const [path, item, title] of [
    ['/access', 'Revoke', 'Revoke this grant?'],
    ['/users', 'Disable', 'Disable this user?'],
  ] as const) {
    await go(page, path);
    const trigger = page.getByRole('button', { name: /^Actions for / }).last();
    const dialog = page.getByRole('dialog', { name: title });
    const open = async () => {
      await trigger.click();
      await page.getByRole('menuitem', { name: item, exact: true }).click();
      await expect(
        dialog.getByRole('button', { name: 'Cancel', exact: true }),
      ).toBeFocused();
    };
    // Escape, Enter where the dialog opens (on Cancel), and Cancel.
    await open();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(trigger, `${title} Escape`).toBeFocused();
    await open();
    await page.keyboard.press('Enter');
    await expect(dialog).toHaveCount(0);
    await expect(trigger, `${title} Enter`).toBeFocused();
    await open();
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(trigger, `${title} Cancel`).toBeFocused();
  }
  // A user who is disabled keeps their row: the focus stays with it.
  const row = page.getByRole('row').filter({ hasText: 'member@visp.dev' });
  const menu = row.getByRole('button', { name: /^Actions for / });
  await menu.click();
  await page.getByRole('menuitem', { name: 'Disable', exact: true }).click();
  await page
    .getByRole('dialog', { name: 'Disable this user?' })
    .getByRole('button', { name: 'Disable user', exact: true })
    .click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(menu).toBeFocused();
});

test('D12: when a confirmed action removes its own control, the focus goes to a stable place', async ({
  page,
}) => {
  await signIn(page);
  // A revoked grant: the count above the table, which says what is left.
  await go(page, '/access');
  const count = page.locator('.section-toolbar .muted');
  const rows = page.locator('tbody tr');
  await expect(rows).toHaveCount(3);
  const before = await rows.count();
  await page
    .getByRole('button', { name: /^Actions for / })
    .first()
    .click();
  await page.getByRole('menuitem', { name: 'Revoke', exact: true }).click();
  await page
    .getByRole('dialog', { name: 'Revoke this grant?' })
    .getByRole('button', { name: 'Revoke grant', exact: true })
    .click();
  await expect(rows).toHaveCount(before - 1);
  await expect(count, 'after Revoke grant').toBeFocused();
  // Several at once: the same place.
  await page
    .getByRole('checkbox', { name: /^Select grant for / })
    .first()
    .check();
  await page.getByRole('button', { name: /^Revoke selected/ }).click();
  await page
    .getByRole('dialog')
    .getByRole('button', { name: 'Revoke grants', exact: true })
    .click();
  await expect(rows).toHaveCount(before - 2);
  await expect(count, 'after Revoke grants').toBeFocused();
  // A removed webhook address: the heading of its section.
  const notices = await api<Record<string, unknown>>(page, '/settings/notices');
  await api(
    page,
    '/settings/notices',
    put({
      enabled: false,
      format: notices.format,
      url: 'https://hooks.example.com/services/x',
      events: notices.events,
      include_reason: notices.include_reason,
      include_row_count: notices.include_row_count,
    }),
  );
  await go(page, '/settings?tab=notices');
  await page
    .getByRole('button', { name: 'Remove address', exact: true })
    .click();
  await page
    .getByRole('dialog', { name: 'Remove the webhook address?' })
    .getByRole('button', { name: 'Remove webhook', exact: true })
    .click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(
    page.getByRole('heading', { name: 'Delivery', exact: true }),
    'after Remove webhook',
  ).toBeFocused();
  // A deleted discovery source: the heading above the sources.
  await page.getByRole('tab', { name: 'Cloud discovery', exact: true }).click();
  const source = page.getByRole('row').filter({ hasText: 'APAC sandbox' });
  await source.getByRole('button', { name: 'Delete', exact: true }).click();
  await page
    .getByRole('dialog', { name: 'Delete discovery source?' })
    .getByRole('button', { name: 'Delete source', exact: true })
    .click();
  await expect(source).toHaveCount(0);
  await expect(
    page.getByRole('heading', { name: 'Cloud discovery', exact: true }),
    'after Delete source',
  ).toBeFocused();
  // Query drafts discarded with the last tab but one: the Close button is
  // disabled then, so the menu of the tab that is left.
  await go(page, `/console?cluster_id=${PRODUCTION}`);
  await consoleReady(page);
  await page.getByRole('button', { name: 'New query tab' }).click();
  await editor(page).click();
  await page.keyboard.type('SELECT 42');
  const bar = page.locator('.query-tabbar');
  await bar.getByRole('button', { name: /^Close / }).click();
  await page
    .getByRole('dialog', { name: 'Discard changed query drafts?' })
    .getByRole('button', { name: 'Discard drafts', exact: true })
    .click();
  await expect(bar.getByRole('tab')).toHaveCount(1);
  await expect(
    bar.getByRole('button', { name: /^Manage / }),
    'after Discard drafts',
  ).toBeFocused();
  // A deleted cluster: its page is gone, so the list's heading.
  await go(page, `/clusters/${STAGING}?tab=settings`);
  await page
    .getByRole('button', { name: 'Delete cluster', exact: true })
    .click();
  const dialog = page.getByRole('dialog', { name: 'Delete cluster?' });
  const name = (await page.locator('h1').first().textContent()) ?? '';
  await dialog.getByLabel('Cluster name to confirm').fill(name);
  await dialog
    .getByRole('button', { name: 'Delete cluster', exact: true })
    .click();
  await expect(page).toHaveURL(/\/clusters(\?|$)/);
  await expect(
    page.getByRole('heading', { level: 1, name: /^Clusters/ }),
    'after Delete cluster',
  ).toBeFocused();
});

for (const theme of ['Dark', 'Light'] as const)
  test(`D12: Remove address is a destructive button (${theme})`, async ({
    page,
  }) => {
    await signIn(page);
    await setTheme(page, theme);
    const notices = await api<Record<string, unknown>>(
      page,
      '/settings/notices',
    );
    await api(
      page,
      '/settings/notices',
      put({
        enabled: false,
        format: notices.format,
        url: 'https://hooks.example.com/services/x',
        events: notices.events,
        include_reason: notices.include_reason,
        include_row_count: notices.include_row_count,
      }),
    );
    await go(page, '/settings?tab=notices');
    const remove = page.getByRole('button', {
      name: 'Remove address',
      exact: true,
    });
    // It opens a confirmation in the risk colour, so it says so itself.
    const colours = await remove.evaluate((element) => {
      const probe = document.createElement('span');
      probe.style.color = 'var(--danger)';
      document.body.append(probe);
      const danger = getComputedStyle(probe).color;
      probe.remove();
      return { text: getComputedStyle(element).color, danger };
    });
    expect(colours.text).toBe(colours.danger);
    expect(await contrastOf(remove)).toBeGreaterThanOrEqual(4.5);
    // A cue besides hue: an edge a neutral button does not have.
    const edge = (name: string) =>
      page.getByRole('button', { name, exact: true }).evaluate((element) => {
        const style = getComputedStyle(element);
        return style.borderTopWidth !== '0px' &&
          style.borderTopStyle !== 'none' &&
          !/rgba\(.*, 0\)$|transparent/.test(style.borderTopColor)
          ? 'edge'
          : 'none';
      });
    expect(await edge('Remove address')).toBe('edge');
    expect(await edge('Send test')).toBe('none');
  });

test('D12: every destructive confirmation names its action and starts on Cancel', async ({
  page,
}) => {
  await signIn(page);
  await go(page, `/clusters/${STAGING}?tab=settings`);
  await page
    .getByRole('button', { name: 'Delete cluster', exact: true })
    .click();
  const dialog = page.getByRole('dialog', { name: 'Delete cluster?' });
  // Enter alone does not destroy: the focus starts on Cancel.
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
  // Why the button waits is said, and goes once the name is typed.
  const confirm = dialog.getByRole('button', {
    name: 'Delete cluster',
    exact: true,
  });
  const name = (await page.locator('h1').first().textContent()) ?? '';
  await expect(confirm).toHaveAccessibleDescription(
    `Type ${name} above to delete it.`,
  );
  await dialog.getByLabel('Cluster name to confirm').fill(name);
  await expect(confirm).toHaveAccessibleDescription('');
  await page.keyboard.press('Escape');
  // A request's Withdraw, a grant's Revoke and a user's Disable.
  await go(page, '/access');
  await page
    .getByRole('button', { name: /^Actions for / })
    .first()
    .click();
  const revoke = page.getByRole('menuitem', { name: 'Revoke', exact: true });
  expect(
    await revoke.evaluate((element) => getComputedStyle(element).color),
  ).toBe(
    await page.evaluate(() => {
      const probe = document.createElement('span');
      probe.style.color = 'var(--danger)';
      document.body.append(probe);
      const colour = getComputedStyle(probe).color;
      probe.remove();
      return colour;
    }),
  );
  await revoke.click();
  await expect(
    page
      .getByRole('dialog', { name: 'Revoke this grant?' })
      .getByRole('button', { name: 'Revoke grant', exact: true }),
  ).toBeVisible();
  await page.keyboard.press('Escape');
  await go(page, '/users');
  await page
    .getByRole('button', { name: /^Actions for / })
    .last()
    .click();
  await page.getByRole('menuitem', { name: 'Disable', exact: true }).click();
  await expect(
    page
      .getByRole('dialog', { name: 'Disable this user?' })
      .getByRole('button', {
        name: 'Disable user',
        exact: true,
      }),
  ).toBeVisible();
  // No confirmation in the console says only "Confirm".
  await page.keyboard.press('Escape');
  await expect(
    page.getByRole('button', { name: 'Confirm', exact: true }),
  ).toHaveCount(0);
});

test('D12: pausing an agent is not shown as destructive', async ({ page }) => {
  await signIn(page, 'member@visp.dev');
  await go(page, `/agents?agent=${DEMO_AGENT}`);
  const pause = page.getByRole('button', { name: 'Pause agent' });
  await expect(pause).not.toHaveClass(/\bdanger\b/);
});

const fits = (page: Page) =>
  page.evaluate(
    () =>
      document.documentElement.scrollWidth <=
      document.documentElement.clientWidth,
  );

test('V05: at 1024x768 the inbox is a list, then a full-width request', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await signIn(page);
  await go(page, '/approvals?tab=all');
  // Who asked and where are readable, not cut to nothing.
  const cluster = page.locator('.ar-row-cluster').first();
  await expect(cluster).toBeVisible();
  expect((await cluster.boundingBox())!.width).toBeGreaterThan(60);
  const list = page.locator('.ar-list-pane');
  expect((await list.boundingBox())!.width).toBeGreaterThan(700);
  await expect(page.locator('.ar-detail-pane')).toBeHidden();
  await page.locator('.ar-row').first().click();
  const detail = page.getByRole('region', { name: 'Query approval' });
  await expect(detail).toBeVisible();
  expect((await detail.boundingBox())!.width).toBeGreaterThan(700);
  // The row that had the focus is hidden: the request's title has it.
  await expect(detail.locator('.ar-title')).toBeFocused();
  await expect(
    detail.getByRole('button', { name: 'All requests' }),
  ).toBeVisible();
  expect(await fits(page)).toBe(true);
});

for (const [width, sidebar, two] of [
  [1180, 'full', false],
  [1280, 'full', false],
  [1280, 'rail', true],
  [1440, 'full', true],
  [1179, 'rail', false],
] as const)
  test(`V05: two panes only when both are readable (${width}, sidebar ${sidebar})`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await signIn(page);
    if (sidebar === 'rail')
      await page.getByRole('button', { name: 'Collapse sidebar' }).click();
    await go(page, '/approvals?tab=all');
    await expect(page.locator('.ar-row').first()).toBeVisible();
    await settled(page);
    if (two) {
      await expect(page.locator('.ar-detail-pane')).toBeVisible();
      // In two panes, who asked and where still read whole.
      const cut = await page
        .locator('.ar-row-cluster')
        .evaluateAll(
          (cells) =>
            cells.filter((cell) => cell.scrollWidth > cell.clientWidth + 1)
              .length,
        );
      expect(cut).toBe(0);
    } else await expect(page.locator('.ar-detail-pane')).toBeHidden();
  });

test('D29: Escape closes a request opened on a phone', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page);
  await go(page, `/approvals?tab=all&id=${MYSQL_PENDING}`);
  await expect(
    page.getByRole('region', { name: 'Query approval' }),
  ).toBeVisible();
  // The list behind it has loaded.
  await expect(page.locator(`#row-${MYSQL_PENDING}`)).toBeAttached();
  await page.keyboard.press('Escape');
  await expect(page.locator('.ar-list-pane')).toBeVisible();
  await expect(page).not.toHaveURL(/id=/);
  // The row it came from has the focus again.
  await expect(page.locator(`#row-${MYSQL_PENDING}`)).toBeFocused();
});

test('D29: Escape leaves the note first, and a dialog first', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await signIn(page, 'reviewer@visp.dev');
  await go(page, '/approvals?tab=pending');
  await page.locator('.ar-row').first().click();
  const detail = page.getByRole('region', { name: 'Query approval' });
  await expect(detail).toBeVisible();
  const note = detail.getByLabel('Review note');
  await note.fill('Checked the rows');
  await note.press('Escape');
  await expect(detail).toBeVisible();
  await expect(note).not.toBeFocused();
  await expect(note).toHaveValue('Checked the rows');
  // A dialog over the request closes alone.
  await detail.getByRole('button', { name: 'Approve and run' }).click();
  const dialog = page.getByRole('dialog', {
    name: 'Approve and run this write?',
  });
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(detail).toBeVisible();
  await expect(page).toHaveURL(/id=/);
});

for (const [width, height] of [
  [390, 844],
  [1024, 768],
] as const)
  test(`D29: Tab from an open request never lands behind it (${width})`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    await signIn(page);
    await go(page, '/approvals?tab=all');
    await page.locator('.ar-row').first().click();
    const detail = page.getByRole('region', { name: 'Query approval' });
    await expect(detail.locator('.ar-title')).toBeFocused();
    const address = page.url();
    // Every stop of the keyboard, both ways round: the filters of the
    // list behind the request are not among them, so nothing typed
    // reaches them.
    const stops: string[] = [];
    for (const key of ['Tab', 'Shift+Tab']) {
      await detail.locator('.ar-title').focus();
      for (let step = 0; step < 45; step++) {
        await page.keyboard.press(key);
        // A key typed at a text field: one of the list's filters would
        // take it and change the address.
        if (
          await page.evaluate(
            () =>
              (document.activeElement as HTMLInputElement)?.type === 'search',
          )
        )
          await page.keyboard.type('z');
        stops.push(
          await page.evaluate(() => {
            const at = document.activeElement;
            return (
              at?.getAttribute('aria-label') ||
              at?.textContent?.trim().slice(0, 40) ||
              at?.tagName ||
              ''
            );
          }),
        );
      }
    }
    // The walk went all the way round: it met the request's own button
    // more than once.
    expect(
      stops.filter((stop) => stop === 'All requests').length,
    ).toBeGreaterThan(1);
    expect(stops).not.toContain('Search approvals');
    expect(stops).not.toContain('Approval cluster');
    expect(page.url()).toBe(address);
    // Back in the list, the filters are there again. (The walk may end on
    // a time whose exact time is shown: Escape hides that first.)
    if (await page.getByRole('tooltip').count()) {
      await page.keyboard.press('Escape');
      await expect(page.getByRole('tooltip')).toHaveCount(0);
    }
    await page.keyboard.press('Escape');
    await expect(page.getByLabel('Search approvals')).toBeVisible();
    await expect(page.getByLabel('Approval cluster')).toBeVisible();
  });

test('D29: after Permalink, one press goes back to the list', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page);
  await go(page, '/approvals?tab=all');
  const detail = page.getByRole('region', { name: 'Query approval' });
  const list = page.locator('.ar-list-pane');
  // A request that stays in its view (one that waits for a review).
  const id = MYSQL_PENDING;
  for (const leave of ['button', 'Escape'] as const) {
    await page.locator(`#row-${id}`).click();
    await expect(detail).toBeVisible();
    await detail
      .getByRole('link', { name: 'Permalink to this approval' })
      .click();
    // The link names the request alone; the page adds the view it is in.
    await expect(page).toHaveURL(/tab=pending/);
    await expect(detail).toBeVisible();
    // The list of that view has loaded behind it.
    await expect(page.locator(`#row-${id}`)).toBeAttached();
    if (leave === 'button')
      await detail.getByRole('button', { name: 'All requests' }).click();
    else {
      await detail.locator('.ar-title').focus();
      await page.keyboard.press('Escape');
    }
    await expect(list).toBeVisible();
    await expect(page).not.toHaveURL(/id=/);
    await expect(page.locator(`#row-${id}`)).toBeFocused();
  }
});

test('D29: Escape after Forward to a request goes back one step', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page);
  await go(page, '/approvals?tab=all');
  const detail = page.getByRole('region', { name: 'Query approval' });
  await page.locator('.ar-row').first().click();
  await expect(detail).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('.ar-list-pane')).toBeVisible();
  await page.goForward();
  await expect(detail).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('.ar-list-pane')).toBeVisible();
  await expect(page).not.toHaveURL(/id=/);
  // The step forward is still there: Escape went back, it did not write
  // a second list over the request.
  await page.goForward();
  await expect(detail).toBeVisible();
});

test('V05: Back from a request opened in the list returns to the list', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await signIn(page);
  await go(page, '/approvals?tab=done');
  await page
    .getByRole('searchbox')
    .or(page.getByLabel(/Search/))
    .first()
    .fill('a');
  await expect(page).toHaveURL(/q=a/);
  const row = page.locator('.ar-row').first();
  const id = (await row.getAttribute('id'))!.replace('row-', '');
  await row.click();
  await expect(
    page.getByRole('region', { name: 'Query approval' }),
  ).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(/\/approvals\?/);
  await expect(page).not.toHaveURL(/id=/);
  await expect(page).toHaveURL(/tab=done/);
  await expect(page).toHaveURL(/q=a/);
  await expect(page.locator('.ar-list-pane')).toBeVisible();
  await expect(page.locator(`#row-${id}`)).toBeFocused();
  // The request's own back button does the same, without a second entry.
  await page.locator(`#row-${id}`).click();
  await page
    .getByRole('region', { name: 'Query approval' })
    .getByRole('button', { name: 'All requests' })
    .click();
  await expect(page).not.toHaveURL(/id=/);
  await page.goBack();
  await expect(page).not.toHaveURL(/\/approvals/);
});

test('D30: audit targets show a name, linked, with the id on hover', async ({
  page,
}) => {
  await signIn(page);
  await go(page, '/audit');
  const rows = page.locator('tbody > tr:not(.day-heading)');
  await expect(rows.first()).toContainText('query · execute');
  const target = rows.first().locator('td').nth(2).getByRole('link');
  await expect(target).not.toHaveText(/^[0-9a-f]{8}-/);
  await expect(target).toHaveAttribute('title', /^[0-9a-f-]{36}$/);
});

test('D30: a time in the approval preview reads whole, with the value as sent at hand', async ({
  page,
}) => {
  await signIn(page);
  await go(page, `/approvals?tab=all&id=${id(810)}`);
  const view = page.getByRole('region', { name: 'Query approval' });
  await view.getByRole('button', { name: 'Preview', exact: true }).click();
  await page
    .getByRole('dialog', { name: 'Preview this write?' })
    .getByRole('button', { name: 'Preview write', exact: true })
    .click();
  const changes = view.getByRole('region', { name: 'What changes' });
  await expect(changes.locator('table').first()).toBeVisible();
  // Not the raw ISO text on the page (a screen reader hears it after)...
  await expect(changes.locator('table td').first()).toBeVisible();
  const shown = await changes.evaluate((element) => {
    const copy = element.cloneNode(true) as Element;
    copy.querySelectorAll('.sr-only').forEach((hidden) => hidden.remove());
    return copy.textContent ?? '';
  });
  expect(shown).not.toMatch(/T\d{2}:\d{2}:\d{2}/);
  // ...but every part of it: the year and the seconds.
  const time = changes.locator('time').first();
  // The fraction of a second as sent, when there is one.
  await expect(time).toHaveText(
    /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)? \S+/,
  );
  // The value as sent is a focus away.
  const sent = (await time.getAttribute('datetime'))!;
  await time.focus();
  await expect(page.getByRole('tooltip')).toContainText(sent);
});

test('D30: audit targets name what they point at, or say their kind and id', async ({
  page,
}) => {
  // Time can be moved on, so that the page reads the people again.
  await page.clock.install();
  await signIn(page);
  await api(page, '/users', {
    method: 'POST',
    body: JSON.stringify({
      name: 'Audit Target',
      email: 'target@visp.dev',
      org_role: 'member',
      password: 'audit-target-password',
    }),
  });
  const agents = await api<{ items: { id: string; name: string }[] }>(
    page,
    '/agents?limit=200',
  );
  const gone = agents.items.find((agent) => agent.name === 'pricing-bot')!;
  await api(page, `/agents/${gone.id}`, { method: 'DELETE' });
  await api(page, `/approvals/${id(810)}/preview`, { method: 'POST' });
  await page.clock.fastForward(20_000);
  await go(page, '/audit');
  const target = (action: RegExp) =>
    page
      .locator('tbody > tr:not(.day-heading)')
      .filter({ hasText: action })
      .first()
      .locator('td')
      .nth(2);
  // A person by email, linked to Users.
  await expect(target(/user · create/)).toHaveText('target@visp.dev');
  await expect(target(/user · create/).getByRole('link')).toHaveAttribute(
    'href',
    '/users',
  );
  // A deleted agent by the name its event recorded, not linked.
  await expect(target(/agent · delete/)).toHaveText('pricing-bot');
  await expect(target(/agent · delete/).getByRole('link')).toHaveCount(0);
  // A request by its short id, linked to it, with the whole id on hover.
  const request = target(/approval · preview/).getByRole('link');
  await expect(request).toHaveText(`Request ${id(810).slice(0, 8)}`);
  await expect(request).toHaveAttribute('title', id(810));
});

test.describe('D30: a day is the day where the person is', () => {
  test.use({ timezoneId: 'Asia/Colombo' });
  test('fifteen minutes after midnight in Colombo is already the next day', async ({
    page,
  }) => {
    // 18:45 UTC on 2 December is 00:15 on 3 December in Colombo.
    await page.clock.install({ time: new Date('2026-12-02T18:45:00Z') });
    await signIn(page);
    await go(page, '/history');
    await expect(page.locator('.loaded-note')).toContainText(
      'Dates in your time zone (GMT+5:30)',
    );
    await page.getByRole('button', { name: 'Date range', exact: true }).click();
    await page.getByRole('button', { name: 'Today', exact: true }).click();
    const params = new URL(page.url()).searchParams;
    expect(params.get('from')).toBe('2026-12-03');
    expect(params.get('to')).toBe('2026-12-03');
  });
});

test('D13: an empty approvals search says so and can be cleared', async ({
  page,
}) => {
  await signIn(page);
  await go(page, '/approvals?tab=all');
  const search = page.getByLabel('Search approvals');
  await search.fill('zzzz-no-such-request');
  await expect(
    page.getByRole('heading', { name: 'No requests match these filters' }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Clear filters' }).click();
  await expect(search).toHaveValue('');
  await expect(page.locator('.ar-row').first()).toBeVisible();
});

test('D13: History filters say when nothing matches; Clear is a step back', async ({
  page,
}) => {
  await signIn(page);
  await go(page, '/history');
  await page.getByRole('combobox', { name: 'Status' }).click();
  await page.getByRole('option', { name: 'Cancelled' }).click();
  await expect(page).toHaveURL(/status=cancelled/);
  await expect(
    page.getByRole('heading', { name: 'No queries match these filters' }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Clear filters' }).click();
  await expect(page).toHaveURL(/\/history$/);
  // The focus is on the first filter, not lost with the empty state.
  await expect(page.getByRole('combobox', { name: 'Cluster' })).toBeFocused();
  // Back brings the filtered view again.
  await page.goBack();
  await expect(page).toHaveURL(/status=cancelled/);
});

test('D15: a custom range whose start is after its end is refused', async ({
  page,
}) => {
  await signIn(page);
  await go(page, '/history');
  await page.getByRole('button', { name: 'Date range', exact: true }).click();
  await page.getByRole('button', { name: 'Custom', exact: true }).click();
  await page.getByLabel('Through date', { exact: true }).fill('2026-01-10');
  await page.getByLabel('From date', { exact: true }).fill('2026-02-01');
  await expect(page.getByRole('alert')).toHaveText(
    'The start is after the end. Change one of the dates.',
  );
  await expect(page.getByLabel('From date', { exact: true })).toHaveAttribute(
    'aria-invalid',
    'true',
  );
  // The backwards range is not applied, and cannot be closed as if it were.
  expect(new URL(page.url()).searchParams.get('from')).toBeNull();
  await expect(page.getByRole('button', { name: 'Done' })).toBeDisabled();
  await page.getByLabel('From date', { exact: true }).fill('2026-01-01');
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(page).toHaveURL(/from=2026-01-01/);
  await expect(page).toHaveURL(/to=2026-01-10/);
  await expect(page.getByRole('button', { name: 'Done' })).toBeEnabled();
});

test('D15: a year still being typed is not judged', async ({ page }) => {
  await signIn(page);
  await go(page, '/history');
  await page.getByRole('button', { name: 'Date range', exact: true }).click();
  await page.getByRole('button', { name: 'Custom', exact: true }).click();
  await page.getByLabel('Through date', { exact: true }).fill('2026-01-10');
  const from = page.getByLabel('From date', { exact: true });
  // Not a click: the date applied above makes the button longer, which moves
  // the popover, and a click made just then lands on the day, not the month.
  await from.focus();
  // Month, day, then the year a digit at a time: 0002, 0020, 0202, 2026.
  await page.keyboard.type('0105');
  for (const digit of '2026') {
    await page.keyboard.type(digit);
    await expect(page.getByRole('alert')).toHaveCount(0);
  }
  await expect(from).toHaveValue('2026-01-05');
});

for (const [path, rows] of [
  ['/history', '.history-table tbody tr'],
  ['/audit', 'tbody > tr:not(.day-heading)'],
] as const)
  test(`D15: a date range written in the address is checked (${path})`, async ({
    page,
  }) => {
    await signIn(page);
    const range = page.getByRole('button', { name: 'Date range', exact: true });
    for (const [query, said] of [
      ['from=2026-12-04&to=2026-12-01', 'starts after it ends'],
      ['from=garbage', 'not a date'],
      ['from=12/01/2026', 'not a date'],
      ['from=2026-12', 'not a date'],
      ['to=2026-13-45', 'not a date'],
      ['from=2026-12-01T10:00:00Z', 'not a date'],
    ] as const) {
      await go(page, `${path}?${query}`);
      // The range is not applied: the rows are there…
      await expect(page.locator(rows).first()).toBeVisible();
      // …the button does not show it as applied…
      await expect(range).toHaveText('Date range');
      // …and the button says why, without its popover.
      const why = page.getByRole('alert').filter({ hasText: said });
      await expect(why).toBeVisible();
      await expect(range).toHaveAttribute('aria-invalid', 'true');
      expect(await range.getAttribute('aria-describedby')).toBe(
        await why.getAttribute('id'),
      );
      await expect(page.getByRole('button', { name: 'All dates' })).toHaveCount(
        0,
      );
    }
    // Choosing the dates again puts the address right.
    await range.click();
    await page.getByRole('button', { name: 'All dates' }).click();
    await expect(page.getByRole('alert')).toHaveCount(0);
    await expect(range).not.toHaveAttribute('aria-invalid', 'true');
    expect(new URL(page.url()).searchParams.get('from')).toBeNull();
  });

test('D15: a date half deleted keeps the range that was applied', async ({
  page,
}) => {
  await signIn(page);
  await go(page, '/history?from=2020-01-01&to=2020-01-02');
  const none = page.getByRole('heading', {
    name: 'No queries match these filters',
  });
  await expect(none).toBeVisible();
  const range = page.getByRole('button', { name: /date range$/i });
  await range.click();
  await page.getByRole('button', { name: 'Custom', exact: true }).click();
  const through = page.getByLabel('Through date', { exact: true });
  const done = page.getByRole('button', { name: 'Done' });
  const unfinished = page.getByText('The Through date is not a whole date');
  // Month, day, year: the year is the third part. Delete it.
  await through.focus();
  await page.keyboard.press('ArrowRight', { delay: 40 });
  await page.keyboard.press('ArrowRight', { delay: 40 });
  await page.keyboard.press('Backspace', { delay: 40 });
  await expect(through).toHaveValue('');
  // The range that was applied stays, on the button and in the list.
  await expect(page).toHaveURL(/to=2020-01-02/);
  await expect(range).toContainText('2020-01-01 – 2020-01-02');
  await expect(none).toBeVisible();
  // The field says it is not finished, and Done waits for it.
  await expect(unfinished).toBeVisible();
  await expect(done).toBeDisabled();
  // Finished again: applied, and nothing to say.
  await page.keyboard.type('2021', { delay: 60 });
  await expect(through).toHaveValue('2021-01-02');
  await expect(page).toHaveURL(/to=2021-01-02/);
  await expect(unfinished).toHaveCount(0);
  await expect(done).toBeEnabled();
  // Emptied whole, the end is open: that is a choice, and it is applied.
  // (The year has the caret: from there back to the month.)
  for (const key of ['Backspace', 'ArrowLeft', 'Backspace', 'ArrowLeft'])
    await page.keyboard.press(key, { delay: 40 });
  await page.keyboard.press('Backspace', { delay: 40 });
  await expect(page).not.toHaveURL(/to=/);
  await expect(page).toHaveURL(/from=2020-01-01/);
  await expect(unfinished).toHaveCount(0);
  await expect(done).toBeEnabled();
});

test('D15: a year of fewer than four digits is said, and Done waits', async ({
  page,
}) => {
  await signIn(page);
  await go(page, '/history');
  await page.getByRole('button', { name: 'Date range', exact: true }).click();
  await page.getByRole('button', { name: 'Custom', exact: true }).click();
  const from = page.getByLabel('From date', { exact: true });
  await from.focus();
  await page.keyboard.type('01020026', { delay: 60 });
  await expect(from).toHaveValue('0026-01-02');
  await expect(page.getByRole('button', { name: 'Done' })).toBeDisabled();
  expect(new URL(page.url()).searchParams.get('from')).toBeNull();
  await expect(
    page.getByText('The From date is not a whole date'),
  ).toBeVisible();
  // While it is typed the field is not marked wrong; left like this, it is.
  await expect(from).not.toHaveAttribute('aria-invalid', 'true');
  await page.getByLabel('Through date', { exact: true }).focus();
  await expect(from).toHaveAttribute('aria-invalid', 'true');
});

test('D13: Discovered databases tell "none match" from "none yet"', async ({
  page,
}) => {
  await installAuditTransport(page);
  await signIn(page);
  await go(page, '/clusters?tab=discovered');
  const search = page.getByLabel('Search discovered databases');
  await search.pressSequentially('zzzz', { delay: 40 });
  await expect(
    page.getByRole('heading', {
      name: 'No discovered databases match these filters',
    }),
  ).toBeVisible();
  // Adding a source is not the way out of a search.
  await expect(
    page.getByRole('link', { name: 'Add a discovery source' }),
  ).toHaveCount(0);
  await page
    .locator('.empty')
    .getByRole('button', { name: 'Clear filters' })
    .click();
  await expect(search).toHaveValue('');
  await expect(search).toBeFocused();
  await expect(
    page.locator('.discovered-table tbody tr').first(),
  ).toBeVisible();
});

test('D13: with no database discovered yet, the list says how to find some', async ({
  page,
}) => {
  await installAuditTransport(page);
  await signIn(page);
  await fault(page, { path: '/discovery/resources', kind: 'empty' });
  await go(page, '/clusters?tab=discovered');
  await expect(
    page.getByRole('heading', { name: 'No discovered databases yet' }),
  ).toBeVisible();
  // No filter is set, so the way on is a source and a scan, not "Clear".
  const empty = page.locator('.empty');
  await expect(
    empty.getByRole('button', { name: 'Clear filters' }),
  ).toHaveCount(0);
  await expect(empty.getByRole('link')).toBeVisible();
});

test('D13: with nothing yet, History, the audit log and Approvals say so', async ({
  page,
}) => {
  await installAuditTransport(page);
  await signIn(page);
  for (const [path, api, title] of [
    ['/history', '/history', 'No queries yet'],
    ['/audit', '/audit', 'No audit events yet'],
    ['/approvals?tab=all', '/approvals', 'No requests yet'],
  ] as const) {
    await fault(page, { path: api, kind: 'empty' });
    await go(page, path);
    await expect(page.getByRole('heading', { name: title })).toBeVisible();
    // Nothing is filtered, so there is nothing to clear.
    await expect(page.getByText(/match these filters/)).toHaveCount(0);
    await expect(
      page.getByRole('button', { name: 'Clear filters' }),
    ).toHaveCount(0);
    await release(page);
    await go(page, '/overview');
  }
});

test('D14: History offers to load more only when there is more', async ({
  page,
}) => {
  // Time can be moved on, so that History reads the queries again.
  await page.clock.install();
  await signIn(page);
  await go(page, '/history');
  await page.locator('.history-table').waitFor();
  const note = page.locator('.loaded-note');
  await expect(note).not.toContainText('Load more');
  const more = page.getByRole('button', { name: 'Load more queries' });
  await expect(more).toHaveCount(0);
  // With more than a page of queries: the line and the button say so.
  await runAll(
    page,
    Array.from({ length: 20 }, (_, n) => `SELECT ${n + 1} AS page_two`),
  );
  await page.clock.fastForward(20_000);
  await go(page, '/overview');
  // History must be left before it is opened again, or it reads nothing.
  await page.getByRole('heading', { name: 'Workspace overview' }).waitFor();
  await go(page, '/history');
  await expect(note).toContainText('50 matching of 50 loaded queries');
  await expect(note).toContainText('Load more');
  await expect(more).toBeVisible();
  await more.click();
  await expect(note).toContainText('56 matching of 56 loaded queries');
  await expect(more).toHaveCount(0);
  await expect(note).not.toContainText('Load more');
  // A filter the server applies: its rows fit one page, so nothing more.
  await page.getByRole('combobox', { name: 'Status' }).click();
  await page.getByRole('option', { name: 'Blocked' }).click();
  await expect(note).toContainText(/· (\d+) matching of \1 loaded queries\.$/);
  await expect(more).toHaveCount(0);
});

test('D13: an audit filter that hides everything says so', async ({ page }) => {
  await signIn(page);
  await go(page, '/audit');
  await page
    .getByRole('combobox', { name: 'Filter audit action' })
    .fill('nothing.like.this');
  // Older events are still to be read, so it speaks of the loaded ones only.
  await expect(
    page.getByRole('heading', {
      name: 'No matches in the loaded events yet',
    }),
  ).toBeVisible();
  await expect(
    page.getByText('Load more to look in older events'),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Load more events' }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Clear filters' }).click();
  const filter = page.getByRole('combobox', { name: 'Filter audit action' });
  await expect(filter).toBeFocused();
  await expect(filter).toHaveValue('');
  await expect(
    page.locator('tbody > tr:not(.day-heading)').first(),
  ).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(/action_start=nothing/);
});

test('D13: dates that no audit event is in say so, with nothing more to load', async ({
  page,
}) => {
  await signIn(page);
  await go(page, '/audit?from=2020-01-01&to=2020-01-02');
  await expect(
    page.getByRole('heading', { name: 'No audit events match these filters' }),
  ).toBeVisible();
  // The server looked in the whole log: there is no older page to offer.
  // (day-range.spec.ts has the page trimmed to empty while more exist.)
  await expect(
    page.getByRole('button', { name: 'Load more events' }),
  ).toHaveCount(0);
  await expect(page.getByText('Load more to look in older events')).toHaveCount(
    0,
  );
});

test('D13: Approvals, Access, Clusters and Users clear their filters the same way', async ({
  page,
}) => {
  await signIn(page);
  // Approvals: a search, cleared, is a step back, and focus stays put.
  await go(page, '/approvals?tab=all');
  const search = page.getByLabel('Search approvals');
  await search.fill('zzzz-no-such-request');
  await expect(
    page.getByRole('heading', { name: 'No requests match these filters' }),
  ).toBeVisible();
  await expect(page.locator('.ar-list-pane')).toContainText(
    'Clear the search to see every request in this view.',
  );
  await page.getByRole('button', { name: 'Clear filters' }).click();
  await expect(search).toHaveValue('');
  await expect(search).toBeFocused();
  await page.goBack();
  await expect(search).toHaveValue('zzzz-no-such-request');
  // Access: a search that hides every grant says so, not "No explicit
  // grants", and says nothing about loading more when there is no more.
  await go(page, '/access');
  const grants = page.getByLabel('Search grants');
  await grants.fill('zzzz');
  await expect(
    page.getByRole('heading', { name: 'No grants match these filters' }),
  ).toBeVisible();
  await expect(
    page.getByText('Load more to include the next page'),
  ).toHaveCount(0);
  await page.getByRole('button', { name: 'Clear filters' }).click();
  await expect(grants).toHaveValue('');
  await expect(grants).toBeFocused();
  // Clusters.
  await go(page, '/clusters?q=zzzz');
  await expect(
    page.getByRole('heading', { name: 'No clusters match these filters' }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Clear filters' }).click();
  await expect(page.getByLabel('Search clusters')).toBeFocused();
  await page.goBack();
  await expect(page).toHaveURL(/q=zzzz/);
  // Users: one search, so "Clear search".
  await go(page, '/users');
  const users = page.getByLabel('Search users');
  await users.fill('zzzz');
  await expect(
    page.getByRole('heading', { name: 'No users match this search' }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Clear search' }).click();
  await expect(users).toBeFocused();
});

test('D21: a page that is not there says so, and takes the focus at its heading', async ({
  page,
}) => {
  await signIn(page);
  for (const [path, name] of [
    [`/clusters/${id(199)}`, 'Cluster not found'],
    [`/agents?agent=${id(199)}`, 'Agent not found'],
    [`/agents/${DEMO_AGENT}/sessions/${id(199)}`, 'Session not found'],
    ['/no-such-page', 'Page not found'],
    ['/clusters/%20', 'Cluster not found'],
  ] as const) {
    await go(page, path);
    const heading = page.getByRole('heading', { level: 1, name });
    await expect(heading).toBeVisible();
    await expect(heading).toBeFocused();
    await expect(page.getByText('Resource not found')).toHaveCount(0);
    await go(page, '/overview');
  }
});

test('D21: no access is said apart from not found; a malformed id is not found', async ({
  page,
}) => {
  await installAuditTransport(page);
  await signIn(page);
  await fault(page, {
    path: `/clusters/${PRODUCTION}`,
    kind: 'answer',
    answer: { code: 'forbidden', message: 'Access denied', status: 403 },
  });
  await go(page, `/clusters/${PRODUCTION}`);
  await expect(
    page.getByRole('heading', { level: 1, name: 'No access to this cluster' }),
  ).toBeVisible();
  await expect(page.locator('main')).toContainText('Ask an administrator');
  await go(page, '/overview');
  await fault(page, {
    path: `/clusters/${PRODUCTION}`,
    kind: 'answer',
    answer: { code: 'validation', message: 'Invalid UUID', status: 400 },
  });
  await go(page, `/clusters/${PRODUCTION}`);
  await expect(
    page.getByRole('heading', { level: 1, name: 'Cluster not found' }),
  ).toBeVisible();
  // A request link with an id that is not one.
  await fault(page, {
    path: '/approvals/not-a-uuid',
    kind: 'answer',
    answer: { code: 'validation', message: 'Invalid UUID', status: 400 },
  });
  await go(page, '/approvals?tab=all&id=not-a-uuid');
  await expect(
    page.getByText('This request is not here (or you cannot see it)'),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Try again' })).toHaveCount(0);
});

test('D21: a gateway that cannot be reached is said in plain words', async ({
  page,
}) => {
  await installAuditTransport(page);
  await signIn(page);
  await fault(page, { path: `/clusters/${PRODUCTION}`, kind: 'offline' });
  await go(page, `/clusters/${PRODUCTION}?tab=health`);
  await expect(page.locator('main')).toContainText(
    'The gateway could not be reached.',
  );
  await expect(page.locator('main')).not.toContainText('Failed to fetch');
});

test('D21: an unknown help document is a page of its own', async ({ page }) => {
  await page.goto('/help/nope');
  const heading = page.getByRole('heading', {
    level: 1,
    name: 'Document not found',
  });
  await expect(heading).toBeVisible();
  await expect(heading).toBeFocused();
  await expect(page).toHaveTitle('Document not found — visp gate docs');
  await expect(page.getByRole('link', { name: 'Open Settings' })).toBeVisible();
});

test('D22: the browser tab names the page, the most specific part first', async ({
  page,
}) => {
  await page.goto('/login');
  await expect(page).toHaveTitle('Sign in — visp gate');
  await signIn(page);
  await go(page, `/clusters/${id(199)}`);
  await expect(page).toHaveTitle('Cluster not found — visp gate');
  await go(page, '/no-such-page');
  await expect(page).toHaveTitle('Page not found — visp gate');
  await go(page, `/clusters/${PRODUCTION}?tab=agent-login`);
  await expect(page).toHaveTitle('Agent login · commerce-primary — visp gate');
  await go(page, `/agents?agent=${DEMO_AGENT}`);
  await expect(page).toHaveTitle('support-assistant · Agents — visp gate');
  const sessions = await api<{ items: { id: string }[] }>(
    page,
    `/agents/${DEMO_AGENT}/sessions`,
  );
  await go(page, `/agents/${DEMO_AGENT}/sessions/${sessions.items[0]!.id}`);
  await expect(page).toHaveTitle(
    'Session · support-assistant · Agents — visp gate',
  );
  await go(page, `/approvals?tab=all&id=${id(810)}`);
  await expect(page).toHaveTitle(
    `Request ${id(810).slice(0, 8)} · Approvals — visp gate`,
  );
  // A rename shows at once.
  await go(page, `/clusters/${STAGING}?tab=settings`);
  await page
    .getByLabel('Cluster name', { exact: true })
    .fill('renamed-staging');
  await page.getByRole('button', { name: 'Save connection' }).click();
  await expect(page).toHaveTitle('Settings · renamed-staging — visp gate');
  await page.goto('/help/api');
  await expect(page).toHaveTitle('HTTP API contract (v1) — visp gate docs');
});

test('D21: a new page takes the focus at its heading', async ({ page }) => {
  await signIn(page);
  await page
    .getByRole('navigation')
    .getByRole('link', { name: 'History', exact: true })
    .click();
  await expect(
    page.getByRole('heading', { level: 1, name: 'Query history' }),
  ).toBeFocused();
});

test('D21: a visit that starts at the bare address reaches the skip link first', async ({
  page,
}) => {
  // Signed out: `/` → sign-in → back to `/`, which shows the overview.
  await page.goto('/');
  await expect(page).toHaveURL(/\/login$/);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  const heading = page.getByRole('heading', {
    level: 1,
    name: 'Workspace overview',
  });
  await expect(heading).toBeVisible();
  await expect(page).toHaveURL(/\/overview$/);
  // The first page of a visit keeps the focus where the browser put it.
  await page.waitForTimeout(300);
  await expect(heading).not.toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.locator('.skip-link')).toBeFocused();
});

test('D21: a visit to the bare address with a live session reaches the skip link first', async ({
  page,
}) => {
  await installAuditTransport(page);
  await page.addInitScript(() => {
    window.__uiAuditAutoLogin = true;
  });
  await page.goto('/');
  const heading = page.getByRole('heading', {
    level: 1,
    name: 'Workspace overview',
  });
  await expect(heading).toBeVisible();
  await expect(page).toHaveURL(/\/overview$/);
  await page.waitForTimeout(300);
  await expect(heading).not.toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.locator('.skip-link')).toBeFocused();
});

test('D23: the console page shown last is forgotten at sign-out and when the session is lost', async ({
  page,
}) => {
  const last = () =>
    page.evaluate(() => sessionStorage.getItem('vda.lastPage'));
  await installAuditTransport(page);
  await signIn(page);
  await go(page, '/history?search=private');
  await page
    .getByRole('heading', { level: 1, name: 'Query history' })
    .waitFor();
  expect(await last()).toBe('/history?search=private');
  // A lost session: the next person must not be sent to this page. The
  // same person who signs in again stays on it.
  await page.evaluate(() => {
    window.__uiAuditFault = { path: '/approvals', kind: 'expired' };
  });
  await go(page, '/approvals');
  await expect(
    page.getByRole('dialog', { name: 'Your session expired' }),
  ).toBeVisible();
  expect(await last()).toBeNull();
  await page.evaluate(() => {
    delete window.__uiAuditFault;
  });
  await page
    .getByRole('dialog')
    .getByLabel('Password', { exact: true })
    .fill('demo-password');
  await page.getByRole('button', { name: 'Resume session' }).click();
  await expect(
    page.getByRole('dialog', { name: 'Your session expired' }),
  ).toHaveCount(0);
  expect(await last()).toBe('/approvals');
  // Sign-out.
  await go(page, '/history?search=private');
  await page
    .getByRole('heading', { level: 1, name: 'Query history' })
    .waitFor();
  await page.getByRole('button', { name: 'User menu' }).click();
  await page.getByRole('menuitem', { name: /Log out/ }).click();
  await expect(page).toHaveURL(/\/login$/);
  expect(await last()).toBeNull();
  await page.goto('/help/api');
  await expect(
    page.getByRole('banner').getByRole('link', { name: 'Open the console' }),
  ).toHaveAttribute('href', '/overview');
  // A session found gone when the console loads (the mock forgets it on
  // a new load): the sign-in page shows, and the page is forgotten too.
  await signIn(page);
  await go(page, '/history?search=private');
  await page
    .getByRole('heading', { level: 1, name: 'Query history' })
    .waitFor();
  await page.goto('/agents');
  await expect(page).toHaveURL(/\/login$/);
  expect(await last()).toBeNull();
});

test('D21: a detail page takes the focus at its heading, however it is reached', async ({
  page,
}) => {
  await signIn(page);
  // A cluster seen for the first time shows a stand-in while it loads.
  await page
    .getByRole('navigation')
    .getByRole('link', { name: 'Clusters', exact: true })
    .click();
  await page.getByRole('link', { name: 'orders-replica' }).first().click();
  await expect(
    page.getByRole('heading', { level: 1, name: 'orders-replica' }),
  ).toBeFocused();
  // An agent's page and the list share one path: `?agent=` is a page too.
  await go(page, `/agents?agent=${DEMO_AGENT}`);
  const agent = page.getByRole('heading', {
    level: 1,
    name: 'Agent support-assistant',
  });
  await expect(agent).toBeFocused();
  const list = page.getByRole('heading', { level: 1, name: 'Agents' });
  await page
    .getByRole('navigation', { name: 'Breadcrumb' })
    .getByRole('link', { name: 'Agents' })
    .click();
  await expect(list).toBeFocused();
  await page.goBack();
  await expect(agent).toBeFocused();
  await page.goForward();
  await expect(list).toBeFocused();
  await go(page, `/agents?agent=${id(199)}`);
  await page.getByRole('link', { name: 'Back to agents' }).click();
  await expect(list).toBeFocused();
});

test('D22: settings tabs, the connect wizard and an error page name the tab', async ({
  page,
}) => {
  await installAuditTransport(page);
  await signIn(page);
  for (const [path, title] of [
    ['/settings?tab=notices', 'Notices · Settings — visp gate'],
    ['/settings?tab=discovery', 'Cloud discovery · Settings — visp gate'],
    ['/settings?tab=preferences', 'Profile · Settings — visp gate'],
    ['/settings', 'Settings — visp gate'],
    ['/agents?connect=true', 'Connect an agent · Agents — visp gate'],
  ] as const) {
    await go(page, path);
    await expect(page, path).toHaveTitle(title);
  }
  await fault(page, { path: `/clusters/${PRODUCTION}`, kind: 'error' });
  await go(page, `/clusters/${PRODUCTION}?tab=health`);
  await expect(page.getByRole('button', { name: 'Try again' })).toBeVisible();
  await expect(page).toHaveTitle('Cluster not loaded — visp gate');
  await fault(page, { path: `/agents/${DEMO_AGENT}`, kind: 'error' });
  await go(page, `/agents?agent=${DEMO_AGENT}`);
  await expect(page.getByRole('button', { name: 'Try again' })).toBeVisible();
  await expect(page).toHaveTitle('Agent not loaded — visp gate');
});

test('D23: the help page goes back where the reader came from, and says so', async ({
  page,
}) => {
  // The session lives on across loads (the mock forgets it otherwise, and
  // the console would then go on to the sign-in page).
  await installAuditTransport(page);
  await page.addInitScript(() => {
    window.__uiAuditAutoLogin = true;
  });
  // Opened on its own (a new tab): the link opens the console.
  await page.goto('/help/api');
  const open = page.getByRole('link', { name: 'Open the console' });
  await expect(open).toHaveAttribute('href', '/overview');
  await open.click();
  await expect(
    page.getByRole('heading', { level: 1, name: 'Workspace overview' }),
  ).toBeVisible();
  // Opened from a page of the console in the same tab, with no referrer
  // (the gateway sends none): its back link returns to that page, also
  // after moving around its contents.
  await go(page, '/history?status=blocked');
  await page
    .getByRole('heading', { level: 1, name: 'Query history' })
    .waitFor();
  await page.goto('/help/api');
  expect(await page.evaluate(() => document.referrer)).toBe('');
  const contents = page.getByRole('navigation').first();
  await page.getByRole('link', { name: 'Endpoints' }).first().click();
  await page.getByRole('link', { name: 'Shared types' }).first().click();
  await expect(contents).toBeVisible();
  const back = page.getByRole('banner').getByRole('link');
  await back.click();
  await expect(
    page.getByRole('heading', { level: 1, name: 'Query history' }),
  ).toBeVisible();
  await expect(page).toHaveURL(/\/history\?status=blocked$/);
  // It says where it goes.
  await page.goto('/help/architecture');
  await expect(back).toHaveText('Back to the console');
});

test('D24: the command palette opens empty and gives focus back on Escape', async ({
  page,
}) => {
  await signIn(page);
  // Nothing has focus: the palette opens from the keyboard alone.
  await page.evaluate(() => (document.activeElement as HTMLElement)?.blur());
  await page.keyboard.press('Control+k');
  const input = page.getByLabel('Search pages and clusters');
  await input.fill('zzz');
  await page.keyboard.press('Escape');
  await expect(page.locator('.search-trigger')).toBeFocused();
  await page.locator('.search-trigger').click();
  await expect(input).toHaveValue('');
  // The shortcut closes it too, and the focus is back where it was.
  await page.keyboard.press('Control+k');
  await expect(input).toBeHidden();
  await expect(page.locator('.search-trigger')).toBeFocused();
});

test('D24: choosing a page from the palette lands on that page’s heading', async ({
  page,
}) => {
  await signIn(page);
  // A control on the page had the focus, and goes with the page.
  await page.getByRole('link', { name: /^Open console/ }).focus();
  await page.keyboard.press('Control+k');
  const input = page.getByLabel('Search pages and clusters');
  await input.fill('History');
  await page.keyboard.press('Enter');
  await expect(
    page.getByRole('heading', { level: 1, name: 'Query history' }),
  ).toBeFocused();
  // Opened again, it is empty.
  await page.keyboard.press('Control+k');
  await expect(input).toHaveValue('');
  await page.keyboard.press('Escape');
});

test('D24: the palette is a combobox with a list of options and a count', async ({
  page,
}) => {
  await signIn(page);
  await page.keyboard.press('Control+k');
  const input = page.getByRole('combobox', {
    name: 'Search pages and clusters',
  });
  await input.fill('History');
  await expect(
    page.getByRole('listbox', { name: 'Commands' }).getByRole('option', {
      name: 'History',
      exact: true,
    }),
  ).toHaveAttribute('aria-selected', 'true');
  await expect(
    page.getByRole('status').filter({ hasText: /result/ }),
  ).toHaveText(/^\d+ results?$/);
  const axe = await new AxeBuilder({ page })
    .include('.palette-dialog')
    .withTags(['wcag2a', 'wcag2aa'])
    .analyze();
  expect(axe.violations.map((violation) => violation.id)).toEqual([]);
});

test('D24: a dialog whose opener is gone gives the focus to a stable place', async ({
  page,
}) => {
  await signIn(page);
  // From the user menu (gone once an item is chosen).
  await page.getByRole('button', { name: 'User menu' }).click();
  await page.getByRole('menuitem', { name: /Change password/ }).click();
  await expect(
    page.getByRole('dialog', { name: 'Change password' }),
  ).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button', { name: 'User menu' })).toBeFocused();
  // From the user menu while it is open: Ctrl K, then Escape.
  await page.getByRole('button', { name: 'User menu' }).click();
  await page.keyboard.press('Control+k');
  await page.keyboard.press('Escape');
  await expect(page.locator('body')).not.toBeFocused();
  expect(await page.evaluate(() => document.activeElement?.tagName)).not.toBe(
    'BODY',
  );
});

test('D24: the palette does not open over another dialog, and closes with Back', async ({
  page,
}) => {
  await signIn(page);
  await go(page, '/clusters');
  await page.getByRole('button', { name: 'Add cluster' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('combobox', { name: 'Project', exact: true }).click();
  await page.keyboard.press('Control+k');
  // (The open select hides the rest from the accessibility tree.)
  await expect(page.locator('[role="dialog"]')).toHaveCount(1);
  await expect(page.locator('.palette-dialog')).toHaveCount(0);
  // Escape closes the select, then the dialog.
  await page.keyboard.press('Escape');
  await expect(page.getByRole('listbox')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(page.locator('[role="dialog"]')).toHaveCount(0);
  // Back in the browser while it is open: the palette goes with the page.
  await go(page, '/history');
  await expect(
    page.getByRole('heading', { level: 1, name: 'Query history' }),
  ).toBeVisible();
  await page.keyboard.press('Control+k');
  await expect(
    page.getByRole('combobox', { name: 'Search pages and clusters' }),
  ).toBeVisible();
  await page.goBack();
  await expect(page).not.toHaveURL(/\/history/);
  await expect(page.locator('.palette-dialog')).toHaveCount(0);
});

test('D24: the palette opens on Audit and stays open when the page writes its own address', async ({
  page,
}) => {
  await signIn(page);
  await go(page, '/audit');
  await expect(
    page.getByRole('heading', { level: 1, name: 'Audit log' }),
  ).toBeVisible();
  // The action filter keeps its list of suggestions in the page, hidden;
  // a hidden list is not an open one.
  await page.keyboard.press('Control+k');
  const search = page.getByRole('combobox', {
    name: 'Search pages and clusters',
  });
  await expect(search).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.locator('.palette-dialog')).toHaveCount(0);
  // The action filter writes the address once typing pauses; the palette
  // opened in that pause is still the one in use.
  await page
    .getByRole('combobox', { name: 'Filter audit action' })
    .fill('nothing.like.this');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Control+k');
  await expect(search).toBeFocused();
  await expect(page).toHaveURL(/action_start=nothing/);
  // The page has answered the new address (behind the palette).
  await expect(
    page.getByText('No matches in the loaded events yet'),
  ).toBeAttached();
  await expect(search).toBeVisible();
  await expect(search).toBeFocused();
});

test('D24: another cluster chosen from the palette in the console takes the focus at its heading', async ({
  page,
}) => {
  await signIn(page);
  await go(page, `/console?cluster_id=${PRODUCTION}`);
  await consoleReady(page);
  await editor(page).click();
  await page.keyboard.press('Control+k');
  await page.getByLabel('Search pages and clusters').fill('orders-replica');
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(new RegExp(`cluster_id=${POSTGRES}`));
  // The console of the other cluster has loaded: the focus is still on
  // its heading, not on the page itself.
  await expect(editor(page)).toHaveCount(1);
  await consoleReady(page);
  await page.waitForTimeout(500);
  await expect(
    page.getByRole('heading', { level: 1, name: 'orders-replica' }),
  ).toBeFocused();
});

test('D24: the palette does not open over an open select on a page', async ({
  page,
}) => {
  await signIn(page);
  await go(page, '/history');
  const cluster = page.getByRole('combobox', { name: 'Cluster' });
  await cluster.click();
  await expect(page.getByRole('listbox')).toBeVisible();
  await page.keyboard.press('Control+k');
  await page.keyboard.type('zz');
  // The keys are not lost in a palette that cannot take them.
  await expect(page.locator('.palette-dialog')).toHaveCount(0);
  await expect(page.getByRole('listbox')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('listbox')).toHaveCount(0);
  // The select gives the focus back to its field a moment after it closes.
  await expect(cluster).toBeFocused();
  await page.keyboard.press('Control+k');
  const input = page.getByRole('combobox', {
    name: 'Search pages and clusters',
  });
  await expect(input).toBeFocused();
  // A search that finds nothing is said, not only shown.
  await page.keyboard.type('zzzz');
  await expect(
    page.getByRole('status').filter({ hasText: 'No matches' }),
  ).toHaveCount(1);
});

test('D24: the palette opens over the suggestions of the field being typed in', async ({
  page,
}) => {
  const input = page.getByRole('combobox', {
    name: 'Search pages and clusters',
  });
  await signIn(page);
  // The SQL editor's completions: the keyboard stays in the editor.
  await go(page, `/console?cluster_id=${PRODUCTION}`);
  await consoleReady(page);
  await editor(page).click();
  await page.keyboard.type('SEL');
  await expect(page.locator('.cm-tooltip-autocomplete')).toBeVisible();
  await page.keyboard.press('Control+k');
  await expect(input).toBeFocused();
  await page.keyboard.type('History');
  await expect(input).toHaveValue('History');
  await page.keyboard.press('Escape');
  await expect(input).toBeHidden();
  // The Audit action filter's suggestions: the keyboard stays in the field.
  await go(page, '/audit');
  const filter = page.getByRole('combobox', { name: 'Filter audit action' });
  await filter.fill('auth');
  await expect(
    page.getByRole('listbox', { name: 'Audit actions' }),
  ).toBeVisible();
  await page.keyboard.press('Control+k');
  await expect(input).toBeFocused();
  await page.keyboard.type('History');
  await expect(input).toHaveValue('History');
});

test('D24: on a phone the search button is a whole touch target', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page);
  const box = (await page.locator('.search-trigger').boundingBox())!;
  expect(box.width).toBeGreaterThanOrEqual(44);
  expect(box.height).toBeGreaterThanOrEqual(44);
});

for (const [width, height] of [
  [1440, 900],
  // Either side of the widths where the page's sides change.
  [1101, 900],
  [1100, 900],
  [1024, 768],
  [768, 1024],
  [601, 844],
  [600, 844],
  [390, 844],
] as const)
  for (const [cluster, kind] of [
    [PRODUCTION, 'production'],
    [STAGING, 'staging'],
  ] as const)
    test(`V04: the cluster header stays put between all tabs (${width}, ${kind})`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height });
      await signIn(page);
      const tops = new Map<string, string>();
      for (const tab of [
        'Console',
        'Schema',
        'Health',
        'Access',
        'Policy',
        'Agent login',
        'Settings',
      ]) {
        await go(
          page,
          `/clusters/${cluster}?tab=${tab.toLowerCase().replace(' ', '-')}`,
        );
        await page.getByRole('tab', { name: tab, selected: true }).waitFor();
        await settled(page);
        tops.set(
          tab,
          // Where the heading, the tab strip and each tab in it stand: not
          // higher or lower, nor to one side, nor wider when it is chosen.
          await page.evaluate(() => {
            const heading = document.querySelector('h1')!;
            const strip = heading
              .closest('main')!
              .querySelector('[role="tablist"]')!;
            return [heading, strip, ...strip.querySelectorAll('[role="tab"]')]
              .map((element) => element.getBoundingClientRect())
              .map((box) => `${box.left},${box.top},${box.width}`)
              .join(' ');
          }),
        );
      }
      expect(new Set(tops.values()), JSON.stringify([...tops])).toHaveProperty(
        'size',
        1,
      );
    });

test('V04: a cluster filter does not move the History heading', async ({
  page,
}) => {
  await signIn(page);
  await go(page, '/history');
  const heading = page.getByRole('heading', {
    level: 1,
    name: 'Query history',
  });
  await expect(heading).toBeVisible();
  const before = (await heading.boundingBox())!.y;
  await go(page, `/history?cluster_id=${PRODUCTION}`);
  await settled(page);
  expect((await heading.boundingBox())!.y).toBe(before);
});

for (const [width, sidebar] of [
  [1440, 'full'],
  [1440, 'rail'],
  [1024, 'full'],
] as const)
  test(`V06: the expand chevrons in History stand in one column (${width}, ${sidebar})`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await signIn(page);
    if (sidebar === 'rail')
      await page.getByRole('button', { name: 'Collapse sidebar' }).click();
    await go(page, '/history');
    await page.locator('.history-table').waitFor();
    const xs = await page
      .locator('.history-table .sql-preview > button > svg')
      .evaluateAll((icons) =>
        icons.map((icon) => Math.round(icon.getBoundingClientRect().x)),
      );
    expect(xs.length).toBeGreaterThan(5);
    expect(new Set(xs).size).toBe(1);
  });

test('V07: a cluster name in the agents list never breaks inside a word, and is whole a tap away', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page);
  await go(page, '/agents');
  const name = page.locator('.agent-reach-cell .identifier').first();
  await expect(name).toBeVisible();
  const box = (await name.boundingBox())!;
  expect(box.height).toBeLessThan(24);
  expect(await fits(page)).toBe(true);
  // The whole name is its cluster's page, a link away.
  await expect(name).toHaveAttribute('href', /^\/clusters\/[0-9a-f-]{36}$/);
});

for (const [width, height] of [
  [1440, 900],
  [1024, 768],
  [768, 1024],
  [390, 844],
] as const)
  test(`V08: search placeholders are not cut (${width})`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await signIn(page);
    for (const [path, label] of [
      ['/clusters', 'Search clusters'],
      ['/access', 'Search grants'],
      ['/users', 'Search users'],
      ['/approvals?tab=all', 'Search approvals'],
    ] as const) {
      await go(page, path);
      const field = page.getByLabel(label);
      await expect(field).toBeVisible();
      // The placeholder as typed text: it fits the field.
      const fits = await field.evaluate((input: HTMLInputElement) => {
        input.value = input.placeholder;
        const fit = input.scrollWidth <= input.clientWidth;
        input.value = '';
        return fit;
      });
      expect(fits, `${path} at ${width}`).toBe(true);
      // Were it longer, it would end in an ellipsis, not be clipped.
      expect(
        await field.evaluate((input) => getComputedStyle(input).textOverflow),
      ).toBe('ellipsis');
    }
  });

for (const [width, height] of [
  [1440, 900],
  [1024, 768],
  [768, 1024],
] as const)
  test(`V08: the console's cluster picker shows the whole cluster name (${width})`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    await signIn(page);
    // The longest choice the picker offers.
    const clusters = await api<{
      items: { id: string; name: string; environment: string }[];
    }>(page, '/clusters');
    const longest = clusters.items.reduce((a, b) =>
      `${b.name} · ${b.environment}`.length >
      `${a.name} · ${a.environment}`.length
        ? b
        : a,
    );
    await go(page, `/console?cluster_id=${longest.id}`);
    const picker = page.getByRole('combobox', { name: 'Choose cluster' });
    await expect(picker).toContainText(longest.name);
    const room = await picker.evaluate((trigger) => {
      const value = trigger.firstElementChild!;
      const icon = trigger.querySelector('svg')!;
      return {
        cut: value.scrollWidth > value.clientWidth,
        over:
          value.getBoundingClientRect().right -
          icon.getBoundingClientRect().left,
      };
    });
    expect(room.cut, `${width}`).toBe(false);
    expect(room.over, `${width}`).toBeLessThanOrEqual(0);
  });

test('V09: an empty user list says why, as an option of the list', async ({
  page,
}) => {
  await signIn(page);
  await go(page, '/access');
  await page.getByRole('button', { name: 'Add grant' }).first().click();
  await page.getByRole('combobox', { name: 'User', exact: true }).click();
  const list = page.getByRole('listbox');
  await expect(list).toContainText(
    'Type 2 or more letters in Find user first.',
  );
  const axe = await new AxeBuilder({ page })
    .include('[role="listbox"]')
    .analyze();
  expect(axe.violations.map((violation) => violation.id)).toEqual([]);
  // Said once: not again outside the list.
  await page.keyboard.press('Escape');
  await page.getByLabel('Find user').fill('zzzz');
  await page.getByRole('combobox', { name: 'User', exact: true }).click();
  await expect(page.getByRole('listbox')).toContainText('No users match.');
  await expect(page.getByText('No matching active users.')).toHaveCount(0);
});

test('V09: other lists that can be empty say why, and say when they load', async ({
  page,
}) => {
  await installAuditTransport(page, { path: '/projects', kind: 'empty' });
  await signIn(page);
  await go(page, '/clusters');
  await page.getByRole('button', { name: 'Add cluster' }).click();
  await page
    .getByRole('dialog')
    .getByRole('combobox', { name: 'Project', exact: true })
    .click();
  await expect(page.getByRole('listbox')).toContainText('No projects yet');
});

for (const theme of ['Dark', 'Light'] as const)
  test(`V11: the avatar has the focus ring of every control (${theme})`, async ({
    page,
  }) => {
    await signIn(page, 'member@visp.dev');
    await setTheme(page, theme);
    const ring = (locator: import('@playwright/test').Locator) =>
      locator.evaluate((element) => {
        const style = getComputedStyle(element);
        return [
          style.outlineStyle,
          style.outlineWidth,
          style.outlineOffset,
          style.boxShadow.replace(/rgba?\([^)]*\)|color\([^)]*\)/, 'C'),
        ].join(' | ');
      });
    const search = page.locator('.search-trigger');
    await search.focus();
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Tab');
    await expect(search).toBeFocused();
    const neighbour = await ring(search);
    const avatar = page.getByRole('button', { name: 'User menu' });
    await page.keyboard.press('Tab');
    await expect(avatar).toBeFocused();
    expect(await ring(avatar)).toBe(neighbour);
  });

test('V13: on a phone a long SQL line wraps', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page);
  await go(page, `/console?cluster_id=${PRODUCTION}`);
  await consoleReady(page);
  // Not empty: an empty editor wraps anyway, for its placeholder.
  await expect(editor(page)).toHaveText(MYSQL_STARTER);
  // Nothing scrolls sideways, and every line starts on screen.
  const scroller = page.locator('.cm-scroller');
  expect(
    await scroller.evaluate(
      (element) => element.scrollWidth <= element.clientWidth + 1,
    ),
  ).toBe(true);
  const box = (await scroller.boundingBox())!;
  const lines = await page
    .locator('.cm-line')
    .evaluateAll((items) =>
      items.map((item) => item.getBoundingClientRect().right),
    );
  for (const right of lines)
    expect(right).toBeLessThanOrEqual(box.x + box.width + 1);
});

test('D31: a check measured under a millisecond reads "<1 ms" on the Health tab', async ({
  page,
}) => {
  // The gateway counts whole milliseconds: a fast check comes back as 0.
  await page.route('**/src/api/mock.ts*', async (route) => {
    const response = await route.fetch();
    const text = (await response.text()).replace(
      'export function createMockTransport(',
      'function createOriginalMockTransport(',
    );
    await route.fulfill({
      response,
      body:
        text +
        `\nexport function createMockTransport(options) {
  const original = createOriginalMockTransport(options);
  return async (path, init) => {
    const value = await original(path, init);
    if (/^\\/clusters\\/[^/]+\\/health/.test(path) && value?.current)
      return { ...value, current: { ...value.current, latency_ms: 0 } };
    return value;
  };
}`,
    });
  });
  await signIn(page);
  await go(page, `/clusters/${PRODUCTION}?tab=health`);
  const status = page.locator('.health-summary .health');
  await expect(status).toContainText('<1 ms');
  await expect(status).not.toContainText(/\b0 ms/);
});

test('D31: a check that was not measured shows no latency', async ({
  page,
}) => {
  await signIn(page);
  // checkout-production is down: its last check has no latency.
  const clusters = await api<{
    items: { id: string; health: { status: string } }[];
  }>(page, '/clusters?limit=200');
  const down = clusters.items.find((c) => c.health.status === 'down')!;
  await go(page, `/clusters/${down.id}?tab=health`);
  const status = page.locator('.health-summary .health');
  await expect(status).toContainText('down');
  await expect(status).not.toContainText('ms');
});

/** Makes the mock answer `path` with `change(value)`: the body of a
 * function of `value`, in the page. */
const answerWith = (page: Page, path: string, change: string) =>
  page.route('**/src/api/mock.ts*', async (route) => {
    const response = await route.fetch();
    const text = (await response.text()).replace(
      'export function createMockTransport(',
      'function createOriginalMockTransport(',
    );
    await route.fulfill({
      response,
      body:
        text +
        `\nexport function createMockTransport(options) {
  const original = createOriginalMockTransport(options);
  return async (path, init) => {
    let value = await original(path, init);
    if (path.startsWith(${JSON.stringify(path)})) { ${change} }
    return value;
  };
}`,
    });
  });
const historyRows = (page: Page) =>
  page.locator('.history-table tbody > tr:not(.day-heading)');

test.describe('E14 E21: times in New York, the day summer time begins', () => {
  test.use({ timezoneId: 'America/New_York' });
  // 05:30 UTC on 8 March 2026 is 00:30 EST, half an hour into the day
  // whose 02:00 becomes 03:00 EDT.
  test.beforeEach(async ({ page }) => {
    await page.clock.install({ time: new Date('2026-03-08T05:30:00Z') });
  });
  test('History: day headings and a row, in the zone where the person is', async ({
    page,
  }) => {
    await signIn(page);
    await go(page, '/history');
    await expect(page.locator('.loaded-note')).toContainText(
      // Named as the rows name it.
      'Dates in your time zone (EST)',
    );
    // The newest rows are minutes old; then last evening; two are from
    // the day before, which needs no year in the year it is.
    await expect(page.locator('tr.day-heading')).toHaveText([
      'Today',
      'Yesterday',
      'Mar 6',
    ]);
    // The words, then the exact time for a screen reader.
    const time = historyRows(page).first().locator('time');
    await expect(time).toHaveText(
      /^Just now \(Mar 8, 2026, 00:3\d:\d\d EST\)$/,
    );
    await expect(time).toHaveAttribute('datetime', /^2026-03-08T05:3\d:/);
    // An older row reads in hours; the one from two days ago in days.
    await expect(
      page
        .locator('.history-table tbody > tr')
        .filter({ has: page.locator('time') })
        .last()
        .locator('time'),
    ).toHaveText(/^1 day ago \(Mar 6, 2026, 22:3\d:\d\d EST\)$/);
  });
  test('a relative time is reached with the keyboard and says its exact time', async ({
    page,
  }) => {
    await signIn(page);
    await go(page, '/history');
    const row = historyRows(page).first();
    await row.getByRole('link').first().focus();
    // Tab along the row to its time.
    for (let step = 0; step < 6; step++) {
      if (await page.evaluate(() => document.activeElement?.tagName === 'TIME'))
        break;
      await page.keyboard.press('Tab');
    }
    const time = row.locator('time');
    await expect(time).toBeFocused();
    await expect(page.getByRole('tooltip')).toHaveText(
      /^Mar 8, 2026, 00:3\d:\d\d EST$/,
    );
  });
});

test.describe('E21: on a phone, a time off to the side', () => {
  test.use({ viewport: { width: 390, height: 844 } });
  test('keeps its exact time shown when the table scrolls to it; Escape hides it', async ({
    page,
  }) => {
    await signIn(page);
    await go(page, '/history');
    const row = historyRows(page).first();
    await row.getByRole('link').first().focus();
    for (let step = 0; step < 6; step++) {
      if (await page.evaluate(() => document.activeElement?.tagName === 'TIME'))
        break;
      await page.keyboard.press('Tab');
    }
    await expect(row.locator('time')).toBeFocused();
    // The table scrolled sideways to show it: the tooltip stays.
    await page.waitForTimeout(500);
    await expect(page.getByRole('tooltip')).toHaveText(
      /, 20\d\d, \d\d:\d\d:\d\d /,
    );
    await page.keyboard.press('Escape');
    await expect(page.getByRole('tooltip')).toHaveCount(0);
  });
});

test.describe('E21: a list open across midnight moves its rows to Yesterday', () => {
  test.use({ timezoneId: 'Asia/Colombo' });
  test('History, two minutes before and after midnight in Colombo', async ({
    page,
  }) => {
    // 18:28 UTC is 23:58 in Colombo.
    await page.clock.install({ time: new Date('2026-12-05T18:28:00Z') });
    await signIn(page);
    await go(page, '/history');
    const first = page.locator('tr.day-heading').first();
    await expect(first).toHaveText('Today');
    await page.clock.fastForward('03:00');
    await expect(first).toHaveText('Yesterday');
  });
});

test('E21: one row with a bad time does not take History down', async ({
  page,
}) => {
  await answerWith(
    page,
    '/history',
    `if (value?.items?.length > 3) value = { ...value, items: value.items.map((item, i) =>
      i === 1 ? { ...item, created_at: 'not a time' }
      : i === 2 ? { ...item, created_at: '' }
      : i === 3 ? { ...item, created_at: new Date(Date.now() + 2 * 3600000 + 90000).toISOString() }
      : item) };`,
  );
  await signIn(page);
  await go(page, '/history');
  await expect(historyRows(page)).toHaveCount(36);
  await expect(page.getByRole('main')).not.toContainText(/Invalid|NaN/);
  await expect(page.locator('tr.day-heading')).toContainText(['Unknown date']);
  await expect(historyRows(page).nth(1).locator('td').nth(6)).toHaveText(
    'Unknown',
  );
  await expect(historyRows(page).nth(2).locator('td').nth(6)).toHaveText(
    'Unknown',
  );
  // A time ahead of the clock is not "Just now".
  await expect(historyRows(page).nth(3).locator('td').nth(6)).toHaveText(
    /^In 2 hr 1 min \(/,
  );
});

test('E21: one event with a bad time does not take the audit log down', async ({
  page,
}) => {
  await answerWith(
    page,
    '/audit?',
    `if (value?.items?.length > 2) value = { ...value, items: value.items.map((item, i) =>
      i === 1 ? { ...item, created_at: 'not a time' } : i === 2 ? { ...item, created_at: '1970-01-01T00:00:00Z' } : item) };`,
  );
  await signIn(page);
  await go(page, '/audit');
  const rows = page.locator('tbody > tr:not(.day-heading)');
  await expect(rows.first()).toBeVisible();
  expect(await rows.count()).toBeGreaterThan(3);
  await expect(page.getByRole('main')).not.toContainText(
    /Invalid|NaN|days ago/,
  );
  await expect(rows.nth(1).locator('td').nth(4)).toHaveText('Unknown');
  await expect(rows.nth(2).locator('td').nth(4)).toHaveText('Unknown');
});

test('E21: Users says Unknown for a bad last sign-in, Never for none, and years', async ({
  page,
}) => {
  await page.clock.install({ time: new Date('2026-12-05T12:00:00Z') });
  await answerWith(
    page,
    '/users',
    `if (value?.items?.length > 2) value = { ...value, items: value.items.map((user, i) =>
      i === 0 ? { ...user, last_login_at: 'garbage' }
      : i === 1 ? { ...user, last_login_at: null, created_at: '2025-03-02T10:00:00Z' }
      : { ...user, last_login_at: '1970-01-01T00:00:00Z' }) };`,
  );
  await signIn(page);
  await go(page, '/users');
  const rows = page.locator('main tbody > tr');
  const cell = (row: number, column: number) =>
    rows.nth(row).locator('td').nth(column);
  await expect(cell(0, 3)).toHaveText('Unknown');
  await expect(cell(1, 3)).toHaveText('Never');
  await expect(cell(2, 3)).toHaveText('Unknown');
  // Created: always with its year, which tells this year from the last.
  await expect(cell(0, 4)).toContainText('2026');
  await expect(cell(1, 4)).toContainText('Mar 2, 2025,');
  await expect(page.getByRole('main')).not.toContainText(/Invalid|1970/);
});

test.describe('E21: times inside the Approvals list rows', () => {
  test.use({ timezoneId: 'America/New_York' });
  test('each row says its reason, when it was asked and when it expires, with the exact times', async ({
    page,
  }) => {
    // 17:00 UTC on 5 December 2026 is 12:00 EST.
    await page.clock.install({ time: new Date('2026-12-05T17:00:00Z') });
    await signIn(page);
    await go(page, '/approvals');
    const rows = page.locator('.ar-row');
    await expect(rows.first()).toBeVisible();
    const count = await rows.count();
    expect(count).toBeGreaterThan(1);
    const names = new Set<string>();
    let expiring = 0;
    for (let i = 0; i < count; i++) {
      const row = rows.nth(i);
      const reason = (await row.locator('.ar-row-reason').textContent())!;
      const asked = row.locator('.ar-row-age time');
      const askedWords = (await asked.evaluate(
        (time) => time.firstChild!.textContent,
      ))!;
      const askedExact = (await asked.getAttribute('title'))!;
      expect(askedExact).toMatch(/, 2026, \d\d:\d\d:\d\d EST$/);
      const words = async (part: string) =>
        (await row.locator(part).allTextContents()).join(' ');
      // The name: the action, then all the words of the row in their order,
      // each time with its exact time.
      let name = [
        'Review',
        await words('.ar-row-line:has(> .ar-row-reason) > :first-child'),
        reason,
        await words('.ar-row-who > :not(.ar-row-age)'),
        `Asked ${askedWords} (${askedExact})`,
        await words('.ar-row-meta > .env-mark'),
        await words('.ar-row-cluster'),
        await words('.risk-gauge'),
      ].join(' ');
      const end = row.locator('.ar-row-end time');
      if (await end.count()) {
        const endWords = (await row
          .locator('.ar-row-end')
          .evaluate((span) =>
            [...span.childNodes]
              .map((node) =>
                node.nodeName === 'TIME'
                  ? node.firstChild!.textContent
                  : node.textContent,
              )
              .join(''),
          ))!;
        const endExact = (await end.getAttribute('title'))!;
        if (endWords.startsWith('Expires in ')) expiring++;
        name += ` ${endWords} (${endExact})`;
      }
      await expect(row).toHaveAccessibleName(name);
      names.add(name);
    }
    // Every row is told apart, and the waiting ones say when they expire.
    expect(names.size).toBe(count);
    expect(expiring).toBeGreaterThan(0);
    await expect(
      rows.filter({ hasText: 'Expires in' }).first(),
    ).toHaveAccessibleName(
      /^Review Held .+ Asked (Just now|\d+ (min|hr) ago) \(Dec 5, 2026, \d\d:\d\d:\d\d EST\) .+ risk Expires in (1 day|\d+ hr( \d+ min)?) \(Dec 6, 2026, \d\d:\d\d:\d\d EST\)$/,
    );
    // No more tab stops: one per row, the row itself.
    await expect(page.locator('.ar-row [tabindex]')).toHaveCount(0);
  });
});

test('E21: an agent’s token countdown reads as an approval expiry does', async ({
  page,
}) => {
  await page.clock.install({ time: new Date('2026-12-05T12:00:00Z') });
  // The demo agent's token ends in 36 hours; another agent's in 20.
  await answerWith(
    page,
    '/agents',
    `if (Array.isArray(value?.items) && value.items.length > 1) value = { ...value, items: value.items.map((agent, i) =>
      i > 1 ? agent : { ...agent, paused: false, tokens: (agent.tokens.length ? agent.tokens : [{ id: 'token-' + i, hint: 'abcd',
        created_at: new Date(Date.now() - 86400000).toISOString(), last_used_at: null }]).map((token) => ({ ...token, revoked_at: null,
        expires_at: new Date(Date.now() + (i === 0 ? 36 : 20) * 3600000).toISOString() })) }) };`,
  );
  await signIn(page);
  const agents = await api<{ items: { name: string }[] }>(page, '/agents');
  await go(page, '/agents');
  const tokens = (name: string) =>
    page
      .locator('main tbody > tr')
      .filter({ has: page.getByRole('link', { name: `Agent ${name}` }) })
      .locator('td[data-label="Tokens"]');
  // 36 hours is "1 day", as "Expires in 1 day" on a request; 20 hours is
  // "20 hr", never "today".
  await expect(tokens(agents.items[0]!.name)).toContainText(
    /, ends in 1 day \(/,
  );
  await expect(tokens(agents.items[1]!.name)).toContainText(
    /, ends in 20 hr \(/,
  );
  for (const text of await page
    .locator('td[data-label="Tokens"]')
    .allTextContents())
    expect(text).not.toMatch(/ends today|ends in 2 days/);
});
