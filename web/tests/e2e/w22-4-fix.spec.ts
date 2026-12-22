// W22.4 review fixes, and tests that make the W22.4 changes fail when they
// are undone.
import { test, expect, type Page } from '@playwright/test';

const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const POSTGRES = id(101); // orders-replica
const PENDING = id(810); // support-assistant's pending request on staging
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
const SIZES = [
  { width: 1440, height: 900 },
  { width: 1024, height: 768 },
  { width: 390, height: 844 },
];

test.describe('W22.4 fix: a result’s time is whole', () => {
  for (const { zone, micro } of [
    { zone: 'Asia/Colombo', micro: false },
    { zone: 'Australia/Adelaide', micro: true },
  ])
    test(`in ${zone}${micro ? ', with microseconds' : ''}, at every width`, async ({
      browser,
    }) => {
      test.setTimeout(120_000);
      const context = await browser.newContext({ timezoneId: zone });
      const page = await context.newPage();
      // The longest the console writes: microseconds and "GMT+10:30".
      if (micro)
        await answerWith(
          page,
          `if (Array.isArray(value?.rows) && Array.isArray(value.columns))
            value = { ...value, rows: value.rows.map((row) => row.map((cell, i) =>
              /timestamp/i.test(value.columns[i]?.type_name ?? '') ? '2026-11-20 19:58:32.099966+00' : cell)) };`,
        );
      await signIn(page);
      for (const size of SIZES) {
        await page.setViewportSize(size);
        // A new console: the last size's rows stay until the run starts, and
        // measuring them then would read a grid that is going away.
        await go(page, '/overview');
        await expect(page.getByRole('grid')).toHaveCount(0);
        await go(page, `/console?cluster_id=${POSTGRES}`);
        await expect(
          page.getByRole('textbox', { name: 'SQL editor' }),
        ).toContainText('created_at', { timeout: 20_000 });
        await page.getByRole('button', { name: /^Run/ }).first().click();
        const grid = page.getByRole('grid');
        await expect(grid.getByRole('gridcell').first()).toBeVisible({
          timeout: 20_000,
        });
        const cells = await grid.evaluate((grid) =>
          [...grid.querySelectorAll<HTMLElement>('[role="gridcell"]')]
            .filter((cell) =>
              /^\d{4}-\d{2}-\d{2} \d{2}:.* \S+$/.test(cell.textContent ?? ''),
            )
            .slice(0, 3)
            .map((cell) => {
              // The text against the nearest box that clips it.
              const walker = document.createTreeWalker(
                cell,
                NodeFilter.SHOW_TEXT,
              );
              const node = walker.nextNode()!;
              const range = document.createRange();
              range.selectNodeContents(node);
              let clip: HTMLElement | null = node.parentElement;
              while (
                clip &&
                clip !== cell &&
                getComputedStyle(clip).overflowX === 'visible'
              )
                clip = clip.parentElement;
              const box = (clip ?? cell).getBoundingClientRect();
              const padding = parseFloat(
                getComputedStyle(clip ?? cell).paddingRight,
              );
              return {
                text: cell.textContent,
                cut: Math.round(
                  range.getBoundingClientRect().right - (box.right - padding),
                ),
              };
            }),
        );
        expect(cells.length, `${size.width}`).toBeGreaterThan(0);
        for (const cell of cells) {
          if (micro) expect(cell.text).toContain('.099966 GMT+10:30');
          else expect(cell.text).toMatch(/\.\d{3} GMT\+5:30$/);
          expect(cell.cut, `${size.width}: ${cell.text}`).toBeLessThanOrEqual(
            0,
          );
        }
      }
      await context.close();
    });
});

test.describe('W22.4 fix: a request states no impossible end', () => {
  test('neither its header nor its timeline', async ({ page }) => {
    await answerWith(
      page,
      `if (path.startsWith('/approvals/') && value?.status)
        value = { ...value, status: 'executed', reviewed_at: value.created_at, executed_at: '2099-01-01T00:00:00Z', result: null, error: null };`,
    );
    await signIn(page);
    await go(page, `/approvals?tab=all&id=${PENDING}`);
    const timeline = page.getByRole('region', { name: 'What happened' });
    await expect(timeline).toContainText('Ran');
    await expect(timeline).not.toContainText('2099');
    await expect(timeline).not.toContainText(/\bIn \d/);
    const where = page.locator('.ar-where');
    await expect(where).toContainText('Asked');
    await expect(where).not.toContainText('2099');
    // No separator with nothing after it.
    expect(
      await where.evaluate(
        (line) => line.lastElementChild?.className.includes('ar-sep') ?? false,
      ),
    ).toBe(false);
  });

  test('the countdown is not read out; the moments that matter are', async ({
    page,
  }) => {
    await page.clock.install();
    await signIn(page);
    await go(page, `/approvals?tab=all&id=${PENDING}`);
    const countdown = page.locator('.approval-expiry');
    await expect(countdown).toContainText('Expires in');
    // The ticking text is in no live region.
    expect(
      await countdown.evaluate(
        (element) =>
          !!element.closest('[role="status"], [role="alert"], [aria-live]'),
      ),
    ).toBe(false);
    const news = page.locator('.ar-where [role="status"]');
    await expect(news).toHaveText('');
    const expires = await page.evaluate(async (id) => {
      const modulePath = '/src/api/client.ts';
      const { request } = await import(modulePath);
      const approval = await request(`/approvals/${id}`);
      return Date.parse(approval.expires_at);
    }, PENDING);
    const now = await page.evaluate(() => Date.now());
    await page.clock.fastForward(expires - now - 4 * 60_000);
    await expect(news).toHaveText('Less than 5 minutes left on this request.');
    await page.clock.fastForward(5 * 60_000);
    await expect(news).toHaveText('This request has expired.');
  });
});

test.describe('W22.4 fix: what each W22.4 change does, tested', () => {
  test('the session-expired dialog keeps the last page while it is open', async ({
    page,
  }) => {
    await signIn(page);
    await go(page, '/history');
    await expect(page.getByRole('heading', { name: 'History' })).toBeVisible();
    await page.evaluate(() => dispatchEvent(new Event('vda:session-expired')));
    await expect(page.getByRole('dialog')).toBeVisible();
    // Back or Forward under the dialog.
    await go(page, '/users');
    await page.waitForTimeout(300);
    expect(
      await page.evaluate(() => sessionStorage.getItem('vda.lastPage')),
    ).toBeNull();
  });

  test('an agent’s token countdown moves with the clock', async ({ page }) => {
    await page.clock.install({ time: new Date('2026-12-06T09:00:00Z') });
    await answerWith(
      page,
      `const fix = (agent) => agent?.name === 'support-assistant' && agent.tokens
        ? { ...agent, paused: false, tokens: agent.tokens.map((token, i) => i ? token : { ...token, revoked_at: null, expires_at: new Date(Date.now() + 3 * 86400000 + 1800000).toISOString() }) }
        : agent;
      if (path.startsWith('/agents')) value = Array.isArray(value?.items) ? { ...value, items: value.items.map(fix) } : fix(value);`,
    );
    await signIn(page);
    await go(page, '/agents');
    const cell = page
      .getByRole('row', { name: /support-assistant/ })
      .locator('td[data-label="Tokens"]');
    await expect(cell).toContainText('ends in 3 days');
    await page.clock.fastForward('24:00:00');
    await expect(cell).toContainText('ends in 2 days');
  });

  test('a copied time and a copied paused token read as they are seen', async ({
    page,
    context,
  }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await answerWith(
      page,
      `const fix = (agent) => agent?.name === 'support-assistant' && agent.tokens
        ? { ...agent, paused: true, tokens: agent.tokens.map((token) => ({ ...token, revoked_at: null, expires_at: new Date(Date.now() + 20 * 86400000).toISOString() })) }
        : agent;
      if (path.startsWith('/agents')) value = Array.isArray(value?.items) ? { ...value, items: value.items.map(fix) } : fix(value);`,
    );
    await signIn(page);
    const copy = async (selector: string) => {
      await page
        .locator(selector)
        .first()
        .evaluate((element) => {
          const range = document.createRange();
          range.selectNodeContents(element);
          getSelection()!.removeAllRanges();
          getSelection()!.addRange(range);
        });
      await page.keyboard.press('ControlOrMeta+c');
      return page.evaluate(() => navigator.clipboard.readText());
    };
    // A relative time's exact words are for a screen reader only.
    await go(page, '/history');
    const detail = page.locator('tbody tr .moment-detail').first();
    await expect(detail).toBeAttached();
    const words = (await detail.textContent())!.trim();
    expect(words.length).toBeGreaterThan(2);
    expect(await copy('tbody tr:has(.moment-detail)')).not.toContain(words);
    // A paused token: two sentences to a screen reader, none of the
    // hidden full stop in a copy.
    await go(page, '/agents');
    await page.getByRole('link', { name: 'Agent support-assistant' }).click();
    const state = page
      .getByRole('table', { name: 'Tokens' })
      .locator('td[data-label="State"]')
      .first();
    await expect(state).toContainText('Refused until the agent is resumed.');
    expect(await state.textContent()).toContain(
      'Paused. Refused until the agent is resumed.',
    );
    expect(
      await copy('table[aria-label="Tokens"] td[data-label="State"]'),
    ).not.toContain('.Refused');
    expect(
      await copy('table[aria-label="Tokens"] td[data-label="State"]'),
    ).not.toContain('. Refused');
  });

  test('a check time that is not a time reads "Check time unknown"', async ({
    page,
  }) => {
    await answerWith(
      page,
      `if (/^\\/clusters\\/[^/]+\\/health/.test(path) && value?.current) value = { ...value, current: { ...value.current, checked_at: 'yesterday' } };
      if (/\\/agent-login$/.test(path.split('?')[0]) && value && typeof value === 'object' && 'configured' in value) value = { configured: true, username: 'vda_agent', status: 'ok', findings: [], checked_at: '0000-00-00', stale: false, needs_password: false };`,
    );
    await signIn(page);
    await go(page, `/clusters/${POSTGRES}?tab=health`);
    await expect(page.locator('main')).toContainText('Check time unknown');
    await expect(page.locator('main')).not.toContainText('Unknown ago');
    // The agent login's check time too.
    await go(page, `/clusters/${POSTGRES}?tab=agent-login`);
    const state = page.locator('.agent-login-state');
    await expect(state).toContainText('vda_agent');
    await expect(state).toContainText('Check time unknown');
    await expect(state).not.toContainText('Checked Unknown');
  });

  test('the overview says "No databases" for an agent without any', async ({
    page,
  }) => {
    await answerWith(
      page,
      `if (path.startsWith('/agents') && Array.isArray(value?.items))
        value = { ...value, items: value.items.map((agent, i) => i ? agent : { ...agent, cluster_ids: [] }) };`,
    );
    await signIn(page);
    await expect(page.locator('main')).toContainText('No databases');
    await expect(page.locator('main')).not.toContainText('0 databases');
  });
});
