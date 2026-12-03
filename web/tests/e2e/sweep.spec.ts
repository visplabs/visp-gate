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
    // Both reads of the policy (one retry) have failed by now.
    await page.waitForTimeout(1500);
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
    await page.waitForTimeout(700); // the drafts are saved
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
    ['0.2.3', OLD_HIDDEN],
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
    await expect(failure(page).getByRole('button')).toHaveText(['Run again']);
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
