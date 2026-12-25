// W22.5: CSS, tokens and docs, and the W22.1 review's leftovers. Each test
// fails on the code before its fix.
import { test, expect, type Page } from '@playwright/test';

const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const POSTGRES = id(101); // orders-replica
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
const REQUEST = id(810); // support-assistant's pending request on staging
const settled = (page: Page) =>
  page.waitForFunction(() =>
    document.getAnimations().every((a) => a.playState !== 'running'),
  );
const SIZES = [
  { width: 1440, height: 900 },
  { width: 1024, height: 768 },
  { width: 390, height: 844 },
];

test.describe('W22.5 Overview', () => {
  test('"for …" beside a long agent name keeps room, an ellipsis and its whole text', async ({
    page,
  }) => {
    // Every agent's name is long enough to take the whole column.
    await answerWith(
      page,
      `if (path.split('?')[0] === '/agents' && value && Array.isArray(value.items))
        value = { ...value, items: value.items.map((agent) => ({ ...agent, name: agent.name + '-reading-the-nightly-reconciliation-ledgers' })) };`,
    );
    await signIn(page);
    for (const size of SIZES) {
      await page.setViewportSize(size);
      await go(page, '/overview');
      await page
        .getByRole('group', { name: 'Recent query scope' })
        .getByRole('button', { name: 'Everyone' })
        .click();
      const owner = page.locator('.ov-activity-who > .ov-owner').first();
      await expect(owner).toBeVisible({ timeout: 20_000 });
      const seen = await owner.evaluate((element) => {
        const style = getComputedStyle(element);
        return {
          width: element.getBoundingClientRect().width,
          text: element.textContent,
          title: element.getAttribute('title'),
          ellipsis: style.textOverflow,
        };
      });
      const at = `at ${size.width}`;
      // Room for "for" and a little more, however long the agent's name.
      expect(seen.width, at).toBeGreaterThanOrEqual(30);
      expect(seen.ellipsis, at).toBe('ellipsis');
      expect(seen.title, at).toBe(seen.text);
      expect(seen.title, at).toMatch(/^for \S/);
    }
  });
});

test.describe('W22.5 History', () => {
  test('an approved write the policy now denies reads Blocked, tried by its person', async ({
    page,
  }) => {
    // The demo records an approved write it refuses only for the lowered
    // row limit; here the gateway's verdict on it is a deny.
    await answerWith(
      page,
      `if (path.startsWith('/history') && value && Array.isArray(value.items))
        value = { ...value, items: value.items.map((entry) => entry.kind === 'approved_write' && entry.status === 'blocked' ? { ...entry, verdict: 'deny' } : entry) };`,
    );
    await signIn(page);
    const previewed = (await api(page, `/approvals/${REQUEST}/preview`, post))
      .ok as { cluster_id: string };
    await api(page, `/approvals/${REQUEST}/approve`, post);
    const policy = (await api(page, `/clusters/${previewed.cluster_id}/policy`))
      .ok as Record<string, unknown>;
    await api(page, `/clusters/${previewed.cluster_id}/policy`, {
      method: 'PUT',
      body: JSON.stringify({ ...policy, max_affected_rows: 1 }),
    });
    await api(page, `/approvals/${REQUEST}/execute`, post);
    await go(page, '/history?kind=approved_write');
    const row = page
      .locator('.history-table tbody tr[data-entry]')
      .filter({ hasText: 'Approved write' })
      .first();
    await expect(row).toContainText('Blocked', { timeout: 20_000 });
    await expect(row).not.toContainText('Not run');
    await row.locator('td.sql-preview > button').click();
    const expanded = page.locator('.history-expanded');
    await expect(expanded).toContainText('Tried by');
    await expect(expanded).not.toContainText('Run by');
  });
});

test.describe('W22.5 chips', () => {
  test('a value that is not valid is marked by a sign and words, in both lists', async ({
    page,
  }) => {
    await signIn(page);
    for (const [path, field] of [
      ['/settings?tab=general', 'Add Organization allowed CIDRs'],
      [`/clusters/${POSTGRES}?tab=policy`, 'Add Allowed CIDRs'],
    ] as const) {
      await go(page, path);
      const input = page.getByLabel(field, { exact: true });
      for (const value of ['10.20.0.0/16', 'not-a-range']) {
        await input.fill(value);
        await input.press('Enter');
      }
      const chip = page.locator('.chip', { hasText: 'not-a-range' });
      await expect(chip).toHaveClass(/\binvalid\b/);
      // The sign stands before the value (the X inside Remove is not it).
      await expect(chip.locator(':scope > svg')).toBeVisible();
      await expect(chip.locator('.sr-only')).toHaveText(' (not valid)');
      // Not by colour alone: an edge a valid chip does not have.
      const edge = await chip.evaluate(
        (element) => getComputedStyle(element).boxShadow,
      );
      expect(edge, path).not.toBe('none');
      const valid = page.locator('.chip', { hasText: '10.20.0.0/16' });
      await expect(valid).not.toHaveClass(/\binvalid\b/);
      await expect(valid.locator('.sr-only')).toHaveCount(0);
      expect(
        await valid.evaluate((element) => getComputedStyle(element).boxShadow),
        path,
      ).toBe('none');
    }
  });

  test('a long value wraps inside the Network allowlist on a phone', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await signIn(page);
    await go(page, '/settings?tab=general');
    const input = page.getByLabel('Add Organization allowed CIDRs', {
      exact: true,
    });
    const long =
      '2001:0db8:85a3:0000:0000:8a2e:0370:7334:2001:0db8:85a3:0000:0000/128';
    await input.fill(long);
    await input.press('Enter');
    const chip = page.locator('.chip', { hasText: long });
    await expect(chip).toBeVisible();
    const [box, list] = await Promise.all([
      chip.evaluate((element) => element.getBoundingClientRect().toJSON()),
      chip.evaluate((element) =>
        element.closest('.chips')!.getBoundingClientRect().toJSON(),
      ),
    ]);
    expect(box.right).toBeLessThanOrEqual(list.right + 0.5);
    expect(box.right).toBeLessThanOrEqual(390);
    // Its remove button stays on screen.
    const remove = await chip
      .getByRole('button', { name: `Remove ${long}` })
      .boundingBox();
    expect(remove!.x + remove!.width).toBeLessThanOrEqual(390);
  });
});

test.describe('W22.5 tab strips', () => {
  for (const size of SIZES)
    test(`choosing a Settings tab moves no other tab (${size.width})`, async ({
      page,
    }) => {
      await page.setViewportSize(size);
      await signIn(page);
      await go(page, '/settings?tab=general');
      const tabs = page.getByRole('tab');
      await expect(tabs).toHaveCount(4);
      const boxes = new Map<string, string>();
      for (const name of ['General', 'Notices', 'Cloud discovery', 'Profile']) {
        await page.getByRole('tab', { name, exact: true }).click();
        await expect(
          page.getByRole('tab', { name, exact: true, selected: true }),
        ).toBeVisible();
        await settled(page);
        boxes.set(
          name,
          await tabs.evaluateAll((all) =>
            all
              .map((tab) => tab.getBoundingClientRect())
              .map((box) => `${box.left},${box.width}`)
              .join(' '),
          ),
        );
      }
      expect(
        new Set(boxes.values()),
        JSON.stringify([...boxes]),
      ).toHaveProperty('size', 1);
    });

  test('the Settings strip is not sized by a long label', async ({ page }) => {
    await signIn(page);
    await go(page, '/settings?tab=general');
    const tab = page.getByRole('tab', { name: 'General', exact: true });
    await expect(tab).toBeVisible();
    const box = (await tab.boundingBox())!;
    // Segments are as wide as the widest label, "Cloud discovery".
    expect(box.width).toBeLessThan(150);
  });

  test('a desktop page keeps room for a scroll bar whether or not it scrolls', async ({
    page,
  }) => {
    await signIn(page);
    await expect(page.locator('#main-content')).toHaveCSS(
      'scrollbar-gutter',
      'stable',
    );
    // Not on a phone, whose scroll bar takes no room: its screen keeps its
    // whole width (layout.spec.ts measures that).
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator('#main-content')).toHaveCSS(
      'scrollbar-gutter',
      'auto',
    );
  });
});

test.describe('W22.5 agent sessions', () => {
  test('a first task cut at its cell is whole in its title', async ({
    page,
  }) => {
    await signIn(page);
    await page
      .getByRole('navigation')
      .getByRole('link', { name: 'Agents', exact: true })
      .click();
    await page
      .getByRole('table', { name: 'Agents' })
      .getByRole('link', { name: 'Agent support-assistant' })
      .click();
    const cells = page
      .getByRole('table', { name: 'Sessions' })
      .locator('td.session-task');
    await expect(cells.first()).toBeVisible();
    let checked = 0;
    for (const cell of await cells.all()) {
      const text = (await cell.textContent()) ?? '';
      if (text === 'No task given') continue;
      await expect(cell).toHaveAttribute('title', text);
      checked++;
    }
    expect(checked).toBeGreaterThan(0);
  });
});

test.describe('W22.5 placeholders', () => {
  test('a placeholder too long for its field ends in an ellipsis', async ({
    page,
  }) => {
    await signIn(page);
    await go(page, '/clusters');
    const field = page.getByLabel('Search clusters');
    await expect(field).toBeVisible();
    expect(
      await field.evaluate(
        (element) => getComputedStyle(element, '::placeholder').textOverflow,
      ),
    ).toBe('ellipsis');
    // Chromium's own placeholder takes the field's ellipsis; other browsers
    // draw the placeholder apart and need the console's own rule, which is
    // what this checks.
    const own = await page.evaluate(() =>
      [...document.styleSheets].some((sheet) => {
        try {
          return [...sheet.cssRules].some(
            (rule) =>
              rule instanceof CSSStyleRule &&
              rule.selectorText === 'input::placeholder' &&
              rule.style.textOverflow === 'ellipsis',
          );
        } catch {
          return false;
        }
      }),
    );
    expect(own).toBe(true);
  });
});
