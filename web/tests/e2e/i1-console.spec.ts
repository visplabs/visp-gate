// I1: the console (E20 Format, E22 results label and stale mark, E03 schema
// marks and the unknown-name warning, E02 the hidden error). Each test of a
// change fails on the code before it; the tests that say there is no warning
// (for a CTE, a function, …) pass before it too, and guard the warning
// against false alarms.
import { test, expect, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { installAuditTransport, type AuditFault } from './audit-transport';

const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const POSTGRES = id(101); // orders-replica, production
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
/** A call to the demo server, as the signed-in person. */
const api = (
  page: Page,
  path: string,
  init?: { method: string; body: string },
) =>
  page.evaluate(
    async ({ path, init }) => {
      const modulePath =
        performance
          .getEntriesByType('resource')
          .map((entry) => entry.name)
          .filter((name) => name.includes('/src/api/client.ts'))
          .pop() ?? '/src/api/client.ts';
      const client = (await import(/* @vite-ignore */ modulePath)) as {
        request: (path: string, init?: RequestInit) => Promise<unknown>;
      };
      return client.request(path, init);
    },
    { path, init },
  );
const editor = (page: Page) =>
  page.getByRole('textbox', { name: 'SQL editor' });
const STARTER =
  'SELECT "id", "name", "email", "created_at"FROM "public"."users"LIMIT 10;';
async function open(page: Page, before?: () => Promise<void>) {
  await installAuditTransport(page);
  await signIn(page);
  await before?.();
  await go(page, `/console?cluster_id=${POSTGRES}`);
  await expect(editor(page)).toHaveText(STARTER, { timeout: 20_000 });
}
/** Replaces the editor's text. */
async function setSql(page: Page, sql: string) {
  await editor(page).click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.insertText(sql);
}
const bar = (page: Page) =>
  page.getByRole('group', { name: 'Pre-flight check' });
const runButton = (page: Page) =>
  page.getByRole('button', { name: 'Run on production' });
async function settledCheck(page: Page) {
  await expect(bar(page)).toHaveAttribute('aria-busy', 'false');
  await expect(bar(page)).toHaveAttribute(
    'data-state',
    /safe|needs_approval|blocked/,
  );
}

test.describe('I1 E20 Format', () => {
  test('a short statement becomes one line, every letter as typed', async ({
    page,
  }) => {
    await open(page);
    await setSql(page, 'select id,name\nfrom Users\nwhere id=1');
    await page.getByRole('button', { name: 'Format SQL' }).click();
    // Only line breaks change: no space is added where none was typed.
    await expect(editor(page)).toHaveText(
      'select id,name from Users where id=1',
    );
    // Formatting again changes nothing.
    await page.getByRole('button', { name: 'Format SQL' }).click();
    await expect(editor(page)).toHaveText(
      'select id,name from Users where id=1',
    );
  });

  const MYSQL = id(100); // commerce-primary, production
  const UNAVAILABLE =
    'Format is not available on MySQL yet. It works on PostgreSQL only.';
  const typed = 'select id,name\nfrom Users\nwhere id=1';
  const formatButton = (page: Page) =>
    page.getByRole('button', { name: 'Format SQL' });
  /** Two frames: a render the click caused has reached the editor. */
  const settle = (page: Page) =>
    page.evaluate(
      () =>
        new Promise<void>((done) =>
          requestAnimationFrame(() => requestAnimationFrame(() => done())),
        ),
    );
  async function openMysql(page: Page) {
    await installAuditTransport(page);
    await signIn(page);
    await go(page, `/console?cluster_id=${MYSQL}`);
    await expect(editor(page)).not.toBeEmpty({ timeout: 20_000 });
    await setSql(page, typed);
    await expect(editor(page)).toHaveText(typed.replaceAll('\n', ''));
  }
  async function expectUnavailable(page: Page) {
    const button = formatButton(page);
    await expect(button).toHaveAttribute('aria-disabled', 'true');
    await expect(button).toHaveAccessibleDescription(UNAVAILABLE);
  }

  test('on MySQL, Format is shown unavailable with the reason, and changes nothing', async ({
    page,
  }) => {
    await openMysql(page);
    await expectUnavailable(page);
    const unchanged = async () => {
      await settle(page);
      await expect(editor(page)).toHaveText(typed.replaceAll('\n', ''));
    };
    // A click does nothing.
    await formatButton(page).click({ force: true });
    await unchanged();
    // Nor do Enter and Space with the focus on it: it keeps the focus.
    await formatButton(page).focus();
    await page.keyboard.press('Enter');
    await page.keyboard.press('Space');
    await unchanged();
    await expect(formatButton(page)).toBeFocused();
    // The reason shows when the focus comes to it, and on hover. (The
    // pointer leaves first: it rests on the button since the click.)
    await page.mouse.move(0, 0);
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Tab');
    await expect(formatButton(page)).toBeFocused();
    await expect(page.getByRole('tooltip')).toHaveText(UNAVAILABLE);
    // Heard once: the tip does not say it again.
    await expectUnavailable(page);
    await page.keyboard.press('Escape');
    await expect(page.getByRole('tooltip')).toHaveCount(0);
    await formatButton(page).hover();
    await expect(page.getByRole('tooltip')).toHaveText(UNAVAILABLE);
    await expect(page.locator('.toast')).toHaveCount(0);
  });

  test('switching the cluster between MySQL and PostgreSQL switches Format at once', async ({
    page,
  }) => {
    await openMysql(page);
    await expectUnavailable(page);
    const choose = async (name: string) => {
      await page.getByRole('combobox', { name: 'Choose cluster' }).click();
      await page.getByRole('option', { name }).click();
    };
    await choose('orders-replica · production');
    await expect(editor(page)).toHaveText(STARTER, { timeout: 20_000 });
    const button = formatButton(page);
    await expect(button).not.toHaveAttribute('aria-disabled', /.*/);
    await expect(button).toBeEnabled();
    await expect(button).not.toHaveAccessibleDescription(UNAVAILABLE);
    await setSql(page, typed);
    await button.click();
    await expect(editor(page)).toHaveText(
      'select id,name from Users where id=1',
    );
    await choose('commerce-primary · production');
    await expect(
      page.getByRole('combobox', { name: 'Choose cluster' }),
    ).toContainText('commerce-primary');
    await expectUnavailable(page);
  });

  test('axe: the unavailable Format button and its reason', async ({
    page,
  }) => {
    await openMysql(page);
    await expectUnavailable(page);
    await formatButton(page).focus();
    await expect(page.getByRole('tooltip')).toHaveText(UNAVAILABLE);
    const scan = await new AxeBuilder({ page })
      .include('.editor-toolbar')
      .include('[role="tooltip"]')
      .analyze();
    expect(scan.violations.map((v) => v.id)).toEqual([]);
  });
});

test.describe('I1 E22 the results say which statement made them', () => {
  test('names the statement and when it ran; an edit marks them stale; a run clears it', async ({
    page,
  }) => {
    await open(page);
    await runButton(page).click();
    const results = page.getByRole('region', { name: 'Query results' });
    const source = results.locator('.results-source');
    await expect(source).toContainText(
      'SELECT "id", "name", "email", "created_at"',
    );
    await expect(source.locator('code')).toHaveAttribute(
      'title',
      'SELECT "id", "name", "email", "created_at"\nFROM "public"."users"\nLIMIT 10;',
    );
    await expect(source.locator('time')).toContainText('Just now');
    const note = results.getByRole('status').filter({ hasText: /earlier/ });
    await expect(note).toHaveCount(0);
    await expect(results.locator('.results')).not.toHaveAttribute(
      'data-stale',
      'true',
    );

    await editor(page).click();
    await page.keyboard.press('ControlOrMeta+End');
    await page.keyboard.type(' -- changed');
    await expect(
      results.getByText('Results are from an earlier statement'),
    ).toBeVisible();
    await expect(results.locator('.results')).toHaveAttribute(
      'data-stale',
      'true',
    );
    // Dimmed: the cells take the third text tone.
    const dim = await results
      .locator('.result-row .cell-value')
      .first()
      .evaluate((cell) => getComputedStyle(cell).color);
    const tertiary = await page.evaluate(() => {
      const probe = document.createElement('span');
      probe.style.color = 'var(--label-tertiary)';
      document.body.append(probe);
      const color = getComputedStyle(probe).color;
      probe.remove();
      return color;
    });
    expect(dim).toBe(tertiary);
    // The cue is in one live region, said once: typing on does not repeat
    // it. The region is the same element and its text does not change, so a
    // screen reader has nothing new to say.
    const live = results.locator('[role="status"].results-stale');
    await expect(live).toHaveCount(1);
    await expect(live).toHaveAttribute('aria-live', 'polite');
    await live.evaluate((region) => {
      const seen = window as unknown as {
        staleRegion: Element;
        staleChanges: number;
      };
      seen.staleRegion = region;
      seen.staleChanges = 0;
      new MutationObserver((changes) => {
        seen.staleChanges += changes.length;
      }).observe(region, {
        childList: true,
        subtree: true,
        characterData: true,
      });
    });
    await page.keyboard.type(' more');
    await expect(editor(page)).toContainText('-- changed more');
    expect(
      await page.evaluate(() => {
        const seen = window as unknown as {
          staleRegion: Element;
          staleChanges: number;
        };
        return {
          same:
            document.querySelector('[role="status"].results-stale') ===
            seen.staleRegion,
          changes: seen.staleChanges,
        };
      }),
    ).toEqual({ same: true, changes: 0 });
    for (let i = 0; i < ' more'.length; i++)
      await page.keyboard.press('Backspace');

    // Back to the same text: no longer stale, and the cue is gone.
    for (let i = 0; i < ' -- changed'.length; i++)
      await page.keyboard.press('Backspace');
    await expect(results.locator('.results')).not.toHaveAttribute(
      'data-stale',
      'true',
    );
    await expect(live).toHaveText('');
    await expect(
      results.getByText('Results are from an earlier statement'),
    ).toHaveCount(0);

    await page.keyboard.type(' -- again');
    await expect(
      results.getByText('Results are from an earlier statement'),
    ).toBeVisible();
    await settledCheck(page);
    await runButton(page).click();
    await expect(source).toContainText('SELECT "id"');
    await expect(
      results.getByText('Results are from an earlier statement'),
    ).toHaveCount(0);
    await expect(source.locator('code')).toHaveAttribute(
      'title',
      /LIMIT 10; -- again$/,
    );
  });

  test('the label fits a phone and the page passes axe while stale', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await open(page);
    await runButton(page).click();
    const source = page.locator('.results-source');
    await expect(source).toBeVisible();
    await editor(page).click();
    await page.keyboard.type('-- x ');
    await expect(
      page.getByText('Results are from an earlier statement'),
    ).toBeVisible();
    const box = await source.boundingBox();
    expect(box && box.x + box.width).toBeLessThanOrEqual(390);
    // The statement has room to be read: more than its first two letters.
    const code = await source.locator('code').boundingBox();
    expect(code!.width).toBeGreaterThanOrEqual(150);
    const scan = await new AxeBuilder({ page })
      .include('.console-results')
      .analyze();
    expect(scan.violations.map((v) => v.id)).toEqual([]);
  });
});

test.describe('I1 E03 the schema shows what the policy does', () => {
  test('a masked column and a blocked table carry a mark with words', async ({
    page,
  }) => {
    await open(page, async () => {
      const policy = (await api(page, `/clusters/${POSTGRES}/policy`)) as {
        blocked_tables: string[];
      };
      await api(page, `/clusters/${POSTGRES}/policy`, {
        method: 'PUT',
        body: JSON.stringify({
          ...policy,
          blocked_tables: [...policy.blocked_tables, 'analytics.*'],
        }),
      });
    });
    const schema = page.getByRole('complementary', { name: 'Schema panel' });
    await schema.getByText('users', { exact: true }).click();
    const email = schema.locator('.schema-column', { hasText: 'email' });
    await expect(email).toContainText('Masked');
    await expect(email.locator('.schema-mark')).toHaveAttribute(
      'title',
      /masks/,
    );
    const name = schema.locator('.schema-column', { hasText: /^name/ });
    await expect(name.locator('.schema-mark')).toHaveCount(0);
    const revenue = schema.locator('.schema-table summary', {
      hasText: 'daily_revenue',
    });
    await expect(revenue).toContainText('Blocked');
    await expect(revenue.locator('.schema-mark')).toHaveAttribute(
      'title',
      /blocks/,
    );
    const users = schema.locator('.schema-table summary', { hasText: 'users' });
    await expect(users.locator('.schema-mark')).toHaveCount(0);
  });

  test('the blocked mark stays in view when the row shows its actions', async ({
    page,
  }) => {
    await open(page, async () => {
      const policy = (await api(page, `/clusters/${POSTGRES}/policy`)) as {
        blocked_tables: string[];
      };
      await api(page, `/clusters/${POSTGRES}/policy`, {
        method: 'PUT',
        body: JSON.stringify({
          ...policy,
          blocked_tables: [...policy.blocked_tables, 'analytics.*'],
        }),
      });
    });
    const schema = page.getByRole('complementary', { name: 'Schema panel' });
    const revenue = schema.locator('.schema-table summary', {
      hasText: 'daily_revenue',
    });
    const mark = revenue.locator('.schema-mark');
    /** Whether the mark is what shows at its own centre. */
    const shown = () =>
      mark.evaluate((element) => {
        const box = element.getBoundingClientRect();
        const top = document.elementFromPoint(
          box.x + box.width / 2,
          box.y + box.height / 2,
        );
        return !!top && element.contains(top);
      });
    await expect(mark).toBeVisible();
    expect(await shown()).toBe(true);
    // Pointer on the row: its actions show, and the mark is still seen.
    await revenue.hover();
    await expect(
      schema.getByRole('button', { name: 'Query daily_revenue top 100' }),
    ).toBeVisible();
    expect(await shown()).toBe(true);
    // Keyboard on the row: the same.
    await page.mouse.move(0, 0);
    await revenue.focus();
    expect(await shown()).toBe(true);
  });

  test('the bar warns about a name not in the schema, and Run stays', async ({
    page,
  }) => {
    await open(page);
    await setSql(page, 'SELECT id FROM public.nosuch_table');
    await settledCheck(page);
    const warning = bar(page).locator('.preflight-unknown');
    await expect(warning).toContainText('not in the schema as loaded');
    await expect(warning).toContainText('public.nosuch_table');
    await expect(runButton(page)).toBeEnabled();
  });
  for (const width of [1440, 1024, 390])
    test(`${width}px: a long unknown name wraps inside the bar`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 900 });
      await open(page);
      await setSql(
        page,
        'SELECT * FROM customer_lifetime_value_by_quarter_and_region_snapshot_v2',
      );
      await settledCheck(page);
      const warning = bar(page).locator('.preflight-unknown');
      await expect(warning).toContainText('snapshot_v2');
      // Nothing spills out of the line, and the line stays inside the bar,
      // clear of the Run button.
      expect(
        await warning.evaluate((line) => line.scrollWidth <= line.clientWidth),
      ).toBe(true);
      const name = await warning.locator('code').boundingBox();
      const button = await runButton(page).boundingBox();
      const barBox = await bar(page).boundingBox();
      expect(name!.x + name!.width).toBeLessThanOrEqual(
        barBox!.x + barBox!.width,
      );
      const overlaps =
        name!.x < button!.x + button!.width &&
        button!.x < name!.x + name!.width &&
        name!.y < button!.y + button!.height &&
        button!.y < name!.y + name!.height;
      expect(overlaps).toBe(false);
    });

  for (const sql of [
    'WITH recent AS (SELECT id FROM users) SELECT * FROM recent r',
    'SELECT u.id FROM "public"."users" AS u',
    'SELECT day FROM analytics.daily_revenue',
    'SELECT * FROM generate_series(1, 3)',
    'SELECT count(*) FROM pg_stat_activity',
  ])
    test(`no warning for ${sql}`, async ({ page }) => {
      await open(page);
      await setSql(page, sql);
      await settledCheck(page);
      await expect(bar(page).locator('.preflight-unknown')).toHaveCount(0);
    });
});

test.describe('I1 E02 a hidden error', () => {
  test('says why the message is hidden and links to the policy', async ({
    page,
  }) => {
    await open(page);
    await page.evaluate(
      (fault) => {
        window.__uiAuditFault = fault;
      },
      {
        path: `/clusters/${POSTGRES}/query`,
        kind: 'answer',
        answer: {
          code: 'upstream',
          message:
            "Query failed. The database's message is hidden because it could contain values from masked columns.",
          status: 502,
          details: { reason: 'hidden' },
        },
      } satisfies AuditFault,
    );
    await runButton(page).click();
    const panel = page.locator('.query-failed');
    await expect(panel).toContainText(
      'The database’s message was hidden to protect masked values: it could contain values from masked columns.',
    );
    const link = panel.getByRole('link', { name: 'Open the policy' });
    await expect(link).toHaveAttribute(
      'href',
      `/clusters/${POSTGRES}?tab=policy`,
    );
    await link.click();
    await expect(page).toHaveURL(
      new RegExp(`/clusters/${POSTGRES}\\?tab=policy`),
    );
  });
});
