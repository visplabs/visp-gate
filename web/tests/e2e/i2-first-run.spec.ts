// I2: first run and empty states (E06 the demo card, E17 one primary
// action on the Overview, E19 the empty Approvals card, E12 why the login
// page shows). The tests of a change fail on the code before it; those that
// say what does not happen (no card for a member, no reason on a first
// visit, the "no match" state kept) pass before it too, as guards.
import { test, expect, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { DEMO_AGENT, DEMO_START } from '../../src/lib/demo';

async function signIn(page: Page, email = 'admin@visp.dev') {
  await page.goto('/login');
  await page.getByLabel('Email').fill(email);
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
/** An empty answer to `GET /approvals`, which always counts. */
const NO_REQUESTS = `{
    items: [], next_cursor: null,
    counts: { all: 0, mine: 0, pending: 0, approved: 0, executing: 0, done: 0, reviewable: 0 },
  }`;
/** A workspace where nothing has run and nobody asked for a write. */
const NO_ACTIVITY = `
  if (path.startsWith('/approvals?')) value = ${NO_REQUESTS};
  if (path.startsWith('/history'))
    value = { items: [], next_cursor: null };
  if (path === '/overview')
    value = { ...value, recent_queries: [], pending_approvals: 0, queries_24h: 0, blocked_24h: 0, errors_24h: 0 };
`;
/** Nothing in Needs you either. */
const NOTHING_PENDING = `
  if (path.startsWith('/approvals?')) value = ${NO_REQUESTS};
`;
/** Queries have run, but nobody asked for a write. */
const HISTORY_ONLY = `
  if (path.startsWith('/approvals?')) value = ${NO_REQUESTS};
`;
/** Nobody ran a query, but someone asked for a write. */
const APPROVALS_ONLY = `
  if (path.startsWith('/history')) value = { items: [], next_cursor: null };
`;
/** No agent connected. */
const NO_AGENTS = `
  if (path.startsWith('/agents')) value = { items: [], next_cursor: null };
`;
/** A workspace just made: no database, no agent, nothing run. */
const NEW_WORKSPACE = `
  if (path.startsWith('/approvals?')) value = ${NO_REQUESTS};
  if (path.startsWith('/history') || path.startsWith('/agents'))
    value = { items: [], next_cursor: null };
  if (path === '/clusters') value = { ...value, items: [] };
  if (path === '/overview')
    value = { ...value, recent_queries: [], pending_approvals: 0, queries_24h: 0, blocked_24h: 0, errors_24h: 0 };
`;
/** The read at `prefix` fails; `window.failures` counts its answers. */
const fail = (prefix: string) => `
  if (path.startsWith('${prefix}')) {
    window.failures = (window.failures ?? 0) + 1;
    throw new ApiError('internal', 'The server could not answer.', 500);
  }
`;
const primaries = (page: Page) =>
  page.locator('main :is(a, button).button.primary:visible');
const demoCard = (page: Page) =>
  page.getByRole('region', { name: 'Try the demo' });
const SIZES = [
  { width: 1440, height: 900 },
  { width: 1024, height: 768 },
  { width: 390, height: 844 },
];

test.describe('I2 E06 the demo card', () => {
  test('a workspace without activity offers the demo, with a copy button and the guide', async ({
    page,
    context,
  }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await answerWith(page, NO_ACTIVITY);
    await signIn(page);
    const card = demoCard(page);
    await expect(card).toBeVisible();
    await expect(card.locator('code').first()).toContainText(
      'docker compose -f visp-gate-demo.yml up',
    );
    await card.getByRole('button', { name: /^Copy/ }).first().click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
      DEMO_START,
    );
    await card.getByRole('button', { name: /^Copy/ }).nth(1).click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
      DEMO_AGENT,
    );
    // The agent command reads the Compose file by a relative path.
    await expect(card).toContainText('in the same directory');
    await expect(card).not.toContainText('second terminal');
    await expect(card.getByRole('link', { name: /guide/i })).toHaveAttribute(
      'href',
      '/help/demo',
    );
    const scan = await new AxeBuilder({ page }).include('main').analyze();
    expect(scan.violations.map((v) => v.id)).toEqual([]);
  });

  for (const [what, change] of [
    ['queries and requests', ''],
    ['queries only', HISTORY_ONLY],
    ['requests only', APPROVALS_ONLY],
    ['a failed read of the queries', NO_ACTIVITY + fail('/history?limit=1')],
    ['a failed read of the requests', NO_ACTIVITY + fail('/approvals?limit=1')],
  ] as const)
    test(`it is not offered with ${what}`, async ({ page }) => {
      if (change) await answerWith(page, change);
      await signIn(page);
      await expect(
        page.getByRole('heading', { name: 'At the gate' }),
      ).toBeVisible();
      if (what.includes('failed')) {
        // The read and its one retry have failed: the page knows.
        await expect
          .poll(() =>
            page.evaluate(
              () => (window as unknown as { failures?: number }).failures,
            ),
          )
          .toBeGreaterThanOrEqual(2);
        await page.waitForTimeout(500);
      }
      await expect(demoCard(page)).toHaveCount(0);
    });

  test('it never shows on remembered answers while they are read again', async ({
    page,
  }) => {
    // No activity until the page says so; then the demo's own activity.
    await answerWith(page, `if (!window.__active) {${NO_ACTIVITY}}`);
    await signIn(page);
    await expect(demoCard(page)).toBeVisible();
    await page.evaluate(() => {
      (window as unknown as { __active: boolean }).__active = true;
    });
    // A first query: the console's run marks every remembered answer out of
    // date, so the Overview reads them again when it comes back.
    await go(page, '/console?cluster_id=00000000-0000-4000-8000-000000000101');
    await expect(
      page.getByRole('textbox', { name: 'SQL editor' }),
    ).toContainText('LIMIT', { timeout: 20_000 });
    await page.getByRole('button', { name: /^Run on/ }).click();
    await page
      .getByRole('region', { name: 'Query results' })
      .getByRole('grid')
      .waitFor();
    // Watch for the card from the moment the Overview comes back.
    await page.evaluate(() => {
      const seen = window as unknown as { cardSeen: boolean };
      seen.cardSeen = false;
      new MutationObserver(() => {
        if (document.querySelector('.ov-demo')) seen.cardSeen = true;
      }).observe(document.body, { childList: true, subtree: true });
    });
    await go(page, '/overview');
    await expect(
      page.getByRole('heading', { name: 'At the gate' }),
    ).toBeVisible();
    await page.waitForTimeout(1500);
    expect(
      await page.evaluate(
        () => (window as unknown as { cardSeen: boolean }).cardSeen,
      ),
    ).toBe(false);
  });

  test('its heading has the colour of the other section headings', async ({
    page,
  }) => {
    await answerWith(page, NO_ACTIVITY);
    await signIn(page);
    const colour = (name: string) =>
      page
        .getByRole('heading', { name, exact: true })
        .evaluate((heading) => getComputedStyle(heading).color);
    await expect(demoCard(page)).toBeVisible();
    expect(await colour('Try the demo')).toBe(await colour('Needs you'));
  });

  test('a member, who cannot set the workspace up, is not offered it', async ({
    page,
  }) => {
    await answerWith(page, NO_ACTIVITY);
    await signIn(page, 'member@visp.dev');
    await expect(
      page.getByRole('heading', { name: 'At the gate' }),
    ).toBeVisible();
    await expect(demoCard(page)).toHaveCount(0);
  });
});

test.describe('I2 E17 one primary action on the Overview', () => {
  // The order: the first review waiting, else setup's next step while setup
  // shows, else "Connect an agent" when there is no agent, else Open console.
  for (const size of SIZES)
    test(`${size.width}px: reviews waiting lead, also while setup shows`, async ({
      page,
    }) => {
      await page.setViewportSize(size);
      // The demo's own state: setup shows, and reviews wait.
      await signIn(page);
      await expect(page.locator('.ov-review').first()).toBeVisible();
      await expect(page.locator('.ov-setup')).toBeVisible();
      await expect(primaries(page)).toHaveCount(1);
      await expect(primaries(page)).toHaveText('Review');
      await expect(page.locator('.ov-review .button.primary')).toHaveCount(1);
      await expect(
        page.locator('.ov-review').first().locator('.button.primary'),
      ).toHaveCount(1);
      // Demoted buttons keep a whole touch target on a phone.
      if (size.width <= 600)
        for (const button of [
          page.getByRole('link', { name: /Open console/ }),
          page.locator('.ov-review').nth(1).locator('.ov-review-go'),
          page.locator('.ov-setup-steps .button').first(),
        ]) {
          const box = await button.boundingBox();
          expect(box!.height).toBeGreaterThanOrEqual(44);
        }
    });

  test('390px: with no agent, a demoted "Connect an agent" keeps 44px', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await answerWith(page, NO_AGENTS);
    await signIn(page);
    await expect(primaries(page)).toHaveText('Review');
    const connect = page.locator('.ov-agents-empty .button');
    await expect(connect).toHaveText(/Connect an agent/);
    await expect(connect).not.toHaveClass(/primary/);
    const box = await connect.boundingBox();
    expect(box!.height).toBeGreaterThanOrEqual(44);
  });

  test("no review waiting: setup's next step leads", async ({ page }) => {
    await answerWith(page, NOTHING_PENDING);
    await signIn(page);
    await expect(page.getByText('Nothing needs you.')).toBeVisible();
    await expect(primaries(page)).toHaveCount(1);
    await expect(primaries(page)).toHaveText('Review its safety policy');
  });

  test('reviews wait but they could not be read: setup leads, still one', async ({
    page,
  }) => {
    await answerWith(page, fail('/approvals?mine=true'));
    await signIn(page);
    await expect(
      page.locator('.ov-needs [role="alert"], .ov-needs .error-panel').first(),
    ).toBeVisible();
    await expect(page.locator('.ov-review')).toHaveCount(0);
    await expect(primaries(page)).toHaveCount(1);
    await expect(primaries(page)).toHaveText('Review its safety policy');
  });

  test('no review, setup dismissed, no agent: Connect an agent leads', async ({
    page,
  }) => {
    await answerWith(page, NOTHING_PENDING + NO_AGENTS);
    await signIn(page);
    await page.getByRole('button', { name: 'Dismiss setup' }).click();
    await expect(page.locator('.ov-setup')).toHaveCount(0);
    await expect(primaries(page)).toHaveCount(1);
    await expect(primaries(page)).toHaveText('Connect an agent');
  });

  test('first run in a new workspace: exactly one, the next setup step', async ({
    page,
  }) => {
    await answerWith(page, NEW_WORKSPACE);
    await signIn(page);
    await expect(demoCard(page)).toBeVisible();
    const setup = page.locator('.ov-setup');
    await expect(setup).toBeVisible();
    // No agent yet: its step is still to do.
    await expect(
      setup.locator('li', { hasText: 'Connect an agent' }),
    ).toHaveAttribute('data-state', 'todo');
    await expect(primaries(page)).toHaveCount(1);
    await expect(primaries(page)).toHaveText('Add a database');
    await expect(demoCard(page).locator('.button.primary')).toHaveCount(0);
  });

  test('nothing waiting, as a member: exactly one, Open console', async ({
    page,
  }) => {
    await answerWith(page, NOTHING_PENDING);
    await signIn(page, 'member@visp.dev');
    await expect(page.getByText('Nothing needs you.')).toBeVisible();
    await expect(primaries(page)).toHaveCount(1);
    await expect(primaries(page)).toHaveText(/Open console/);
  });
});

test.describe('I2 E19 Approvals with no request at all', () => {
  test('one centred card says what lands here, with the demo command', async ({
    page,
  }) => {
    await answerWith(page, NOTHING_PENDING);
    await signIn(page);
    await go(page, '/approvals');
    const card = page.getByRole('region', { name: 'No requests yet' });
    await expect(card).toBeVisible();
    await expect(card).toContainText('wait here');
    // True for both engines: MySQL writes are approved without a row preview.
    await expect(card).toContainText(
      'Each shows what it would change before anyone approves it',
    );
    await expect(card).not.toContainText('the exact rows it changes');
    await expect(card.locator('code')).toContainText(
      'docker compose -f visp-gate-demo.yml run --rm agent --follow',
    );
    await expect(card.getByRole('button', { name: /^Copy/ })).toBeVisible();
    // Not the split layout with an empty list beside an empty detail.
    await expect(page.locator('.ar-split')).toHaveCount(0);
    await expect(page.getByText('Select a request to review')).toHaveCount(0);
    // Centred in the page.
    const box = await card.boundingBox();
    const main = await page.locator('.ar-page').boundingBox();
    expect(
      Math.abs(box!.x + box!.width / 2 - (main!.x + main!.width / 2)),
    ).toBeLessThan(4);
    const scan = await new AxeBuilder({ page }).include('main').analyze();
    expect(scan.violations.map((v) => v.id)).toEqual([]);
  });

  test('on a phone the card and its command fit the screen', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await answerWith(page, NOTHING_PENDING);
    await signIn(page);
    await go(page, '/approvals');
    const card = page.getByRole('region', { name: 'No requests yet' });
    await expect(card).toBeVisible();
    const box = await card.boundingBox();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(390);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
  });

  test('a request named in the address is not hidden by the card', async ({
    page,
  }) => {
    await answerWith(page, NOTHING_PENDING);
    await signIn(page);
    await go(page, '/approvals?id=00000000-0000-4000-8000-000000000999');
    await expect(page.locator('.ar-page')).toBeVisible();
    // The request the address names has its answer: the card had its chance.
    await expect(
      page.getByText('This request is not here (or you cannot see it)'),
    ).toBeVisible();
    await expect(
      page.getByRole('region', { name: 'No requests yet' }),
    ).toHaveCount(0);
  });

  test('with a search the "no match" state stays', async ({ page }) => {
    await answerWith(page, NOTHING_PENDING);
    await signIn(page);
    await go(page, '/approvals?q=orders');
    await expect(
      page.getByRole('heading', { name: 'No requests match these filters' }),
    ).toBeVisible();
    await expect(
      page.getByRole('region', { name: 'No requests yet' }),
    ).toHaveCount(0);
  });
});

test.describe('I2 E12 why the sign-in page shows', () => {
  const reason = (page: Page) => page.locator('.login-reason');

  test('a first visit says nothing', async ({ page }) => {
    for (const path of ['/login', '/overview']) {
      await page.goto(path);
      await expect(
        page.getByRole('heading', { name: 'Sign in to your workspace' }),
      ).toBeVisible();
      await expect(reason(page)).toHaveCount(0);
    }
  });

  test('after signing out: "You signed out."', async ({ page }) => {
    await signIn(page);
    await page.getByRole('button', { name: 'User menu' }).click();
    await page.getByRole('menuitem', { name: 'Log out' }).click();
    await expect(reason(page)).toHaveText('You signed out.');
    await expect(reason(page)).toHaveAttribute('role', 'status');
    // Said once: a reload of the sign-in page does not say it again.
    await page.reload();
    await expect(
      page.getByRole('heading', { name: 'Sign in to your workspace' }),
    ).toBeVisible();
    await expect(reason(page)).toHaveCount(0);
    // Signing out ends what this browser remembers of the session: a page
    // that needs one later does not say the session ended.
    await page.goto('/overview');
    await expect(
      page.getByRole('heading', { name: 'Sign in to your workspace' }),
    ).toBeVisible();
    await expect(reason(page)).toHaveCount(0);
  });

  test('after the session ended: "Your session ended. Sign in again."', async ({
    page,
  }) => {
    await signIn(page);
    // The demo's session lives in the page: a reload ends it.
    await page.reload();
    await expect(reason(page)).toHaveText('Your session ended. Sign in again.');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.getByRole('heading', { name: 'Workspace overview' }).waitFor();
    await expect(page.getByText('Your session ended')).toHaveCount(0);
  });

  test('the address cannot make it say anything', async ({ page }) => {
    for (const path of [
      '/login?reason=expired',
      '/login?reason=signed_out',
      '/login?message=Call%20us%20now',
      '/login#reason=expired',
    ]) {
      await page.goto(path);
      await expect(
        page.getByRole('heading', { name: 'Sign in to your workspace' }),
      ).toBeVisible();
      await expect(reason(page)).toHaveCount(0);
      await expect(page.getByText('Call us now')).toHaveCount(0);
    }
  });
});
