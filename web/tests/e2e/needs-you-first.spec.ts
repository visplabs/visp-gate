// Owner decision after I2: when a review waits, "Needs you" is the
// Overview's first section, so its one primary button ("Review") is on the
// first screen. When nothing waits, or the reviews could not be read, the
// order stays as it was. The page waits for the reviews at most 300 ms
// after its own read: answered by then, the section is in its place from
// the first frame. Later, the page shows in the usual order and the section
// moves up once when the first review arrives; it moves down when the last
// one goes. A read that fails keeps its place. It moves as it is (the focus
// stays on its control), and where the page is after a move is tested in
// "where the page is after a move" below.
//
// No test here measures time on the wall clock: the reads answer when the
// test releases them, and the page's 300 ms wait runs on Playwright's clock.
import { test, expect, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

/** What this spec's demo server reads and records in the page (switches). */
type Needs = {
  /** Reads whose path starts with one of these answer only on release. */
  hold?: string[];
  held?: { path: string; go: () => void }[];
  release?: (prefix: string) => void;
  /** Every read, when it is asked and once it has answered. */
  started?: string[];
  answered?: string[];
  /** The reviews reads fail (500) or are refused (403). */
  failReviews?: boolean;
  refuseReviews?: boolean;
  /** Every waiting request is the person's own: nothing to review. */
  inboxOwn?: boolean;
  /** The person has waiting requests of their own. */
  mineOwn?: boolean;
  /** How long each answer of the demo server takes (180 ms if unset). */
  mockDelay?: number;
  /** The page's time when it set a 300 ms timer: the wait for the reviews. */
  graceAt?: number;
  /** Each new order of the sections, and the page's layout shift. */
  seen?: string[][];
  shift?: number;
  /** How many times the page set the scroll of its main box. */
  scrolls?: number;
};
declare global {
  interface Window {
    __needs?: Needs;
  }
}

async function signIn(page: Page, email = 'admin@visp.dev') {
  await page.goto('/login');
  await page.getByLabel('Email').fill(email);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('heading', { name: 'Workspace overview' }).waitFor();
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
const NOTHING_PENDING = `
  if (path.startsWith('/approvals?')) value = ${NO_REQUESTS};
`;
const NEW_WORKSPACE = `
  if (path.startsWith('/approvals?')) value = ${NO_REQUESTS};
  if (path.startsWith('/history') || path.startsWith('/agents'))
    value = { items: [], next_cursor: null };
  if (path === '/clusters') value = { ...value, items: [] };
  if (path === '/overview')
    value = { ...value, recent_queries: [], pending_approvals: 0, queries_24h: 0, blocked_24h: 0, errors_24h: 0 };
`;
const FAIL_MINE = `
  if (path.startsWith('/approvals?mine=true'))
    throw new ApiError('internal', 'The server could not answer.', 500);
`;
const primaries = (page: Page) =>
  page.locator('main :is(a, button).button.primary:visible');
/** The Overview's sections in page order, by their class. */
const order = (page: Page) =>
  page
    .locator('.ov section')
    .evaluateAll((all) =>
      all
        .map((s) => s.className.split(' ')[0] ?? '')
        .filter((name) =>
          ['ov-needs', 'ov-setup', 'ov-demo', 'ov-agents', 'ov-gate'].includes(
            name,
          ),
        ),
    );
const USUAL = ['ov-setup', 'ov-agents', 'ov-gate', 'ov-needs'];
/** What has scrolled away from its top, the window included. */
const scrolled = (page: Page) =>
  page.evaluate(() => [
    ...(scrollY ? ['window'] : []),
    ...[...document.querySelectorAll('*')]
      .filter((element) => element.scrollTop > 0)
      .map((element) => element.tagName + '.' + element.className),
  ]);
const SIZES = [
  { width: 1440, height: 900 },
  { width: 1024, height: 768 },
  { width: 390, height: 844 },
];

test.describe('Needs you first when a review waits', () => {
  for (const size of SIZES)
    for (const theme of ['dark', 'light'])
      test(`${size.width}px ${theme}: setup shows, Review is on the first screen`, async ({
        page,
      }) => {
        await page.addInitScript(
          (theme) => localStorage.setItem('vda.theme', theme),
          theme,
        );
        await page.setViewportSize(size);
        await signIn(page);
        await expect(page.locator('.ov-review').first()).toBeVisible();
        await expect(page.locator('.ov-setup')).toBeVisible();
        expect((await order(page))[0]).toBe('ov-needs');
        expect(await order(page)).toEqual(
          expect.arrayContaining(['ov-setup', 'ov-agents', 'ov-gate']),
        );
        await expect(primaries(page)).toHaveCount(1);
        await expect(primaries(page)).toHaveText('Review');
        // Nothing has scrolled: not the window, not the box the page
        // scrolls in.
        expect(await scrolled(page)).toEqual([]);
        const box = (await primaries(page).boundingBox())!;
        expect(box.y).toBeGreaterThanOrEqual(0);
        expect(box.y + box.height).toBeLessThanOrEqual(size.height);
        // In tab order too: the first review comes before setup's steps.
        const before = await page.evaluate(() => {
          const review = document.querySelector('.ov-review .button.primary');
          const setup = document.querySelector('.ov-setup');
          return !!(
            review &&
            setup &&
            review.compareDocumentPosition(setup) &
              Node.DOCUMENT_POSITION_FOLLOWING
          );
        });
        expect(before).toBe(true);
        // The whole page, every rule (as the phone test this replaced).
        const axe = await new AxeBuilder({ page }).analyze();
        expect(axe.violations.map((violation) => violation.id)).toEqual([]);
      });

  test('setup dismissed: Needs you first, Review on the first screen', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await signIn(page);
    await page.getByRole('button', { name: 'Dismiss setup' }).click();
    await expect(page.locator('.ov-setup')).toHaveCount(0);
    expect((await order(page))[0]).toBe('ov-needs');
    await expect(primaries(page)).toHaveText('Review');
    const box = (await primaries(page).boundingBox())!;
    expect(box.y + box.height).toBeLessThanOrEqual(844);
  });

  // Setup shows once its own reads have answered (users, history, audit,
  // agents), which can be after "Nothing needs you." shows: the order is
  // read until it settles.
  test('nothing waiting: the order is as it was', async ({ page }) => {
    // Every database healthy: no line about their health above setup.
    await answerWith(
      page,
      `${NOTHING_PENDING}
  if (path === '/overview')
    value = { ...value, down: 0, degraded: 0, unknown: 0 };`,
    );
    await signIn(page);
    await expect(page.getByText('Nothing needs you.')).toBeVisible();
    await expect.poll(() => order(page)).toEqual(USUAL);
    // The empty first place takes no room: setup is just the heading's
    // space below it, as before the place existed.
    const { gap, space } = await page.evaluate(() => {
      const heading = document.querySelector('.ov > .page-heading')!;
      const setup = document.querySelector('.ov-setup')!;
      return {
        gap:
          setup.getBoundingClientRect().top -
          heading.getBoundingClientRect().bottom,
        space: parseFloat(getComputedStyle(heading).marginBottom),
      };
    });
    expect(gap).toBe(space);
  });

  test('a new workspace: setup first, Needs you as it was', async ({
    page,
  }) => {
    await answerWith(page, NEW_WORKSPACE);
    await signIn(page);
    await expect(page.getByText('Nothing needs you.')).toBeVisible();
    await expect
      .poll(async () => {
        const sections = await order(page);
        return [sections[0], sections.at(-1)];
      })
      .toEqual(['ov-setup', 'ov-needs']);
  });

  test('the reviews could not be read: the order is as it was', async ({
    page,
  }) => {
    await answerWith(page, FAIL_MINE);
    await signIn(page);
    await expect(
      page.locator('.ov-needs [role="alert"], .ov-needs .error-panel').first(),
    ).toBeVisible();
    await expect.poll(() => order(page)).toEqual(USUAL);
  });

  test('reading the reviews again keeps the page: only Needs you shows it is loading', async ({
    page,
  }) => {
    await answerWith(page, FAIL_MINE);
    await signIn(page);
    const needs = page.locator('.ov-needs');
    await needs.getByRole('button', { name: 'Try again' }).waitFor();
    await expect.poll(() => order(page)).toEqual(USUAL);
    // From the click until the read has failed again: in every frame the
    // sections are all there, in the same order.
    await page.evaluate(() => {
      const w = window as unknown as { frames: string[][]; on: boolean };
      w.frames = [];
      w.on = true;
      const sample = () => {
        w.frames.push(
          [...document.querySelectorAll('.ov section')]
            .map((s) => s.className.split(' ')[0] ?? '')
            .filter((n) =>
              ['ov-needs', 'ov-setup', 'ov-agents', 'ov-gate'].includes(n),
            ),
        );
        if (w.on) requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    });
    await needs.getByRole('button', { name: 'Try again' }).click();
    await expect(page.getByRole('button', { name: 'Try again' })).toHaveCount(
      0,
    );
    await needs
      .getByRole('button', { name: 'Try again' })
      .waitFor({ timeout: 10000 });
    const frames = await page.evaluate(() => {
      const w = window as unknown as { frames: string[][]; on: boolean };
      w.on = false;
      return w.frames;
    });
    expect(frames.length).toBeGreaterThan(5);
    for (const frame of frames) expect(frame).toEqual(USUAL);
  });
});

/** The two reads of what waits for review, as the page asks them. */
const REVIEW_READS = [
  '/approvals?mine=true&status=pending&limit=5',
  '/approvals?reviewable=true&limit=50',
];
/** Every read of what waits for review. */
const REVIEWS = [
  '/approvals?mine=true&status=pending',
  '/approvals?reviewable=true',
];
/** The demo server, with the switches of `Needs` (set them with `before`
 * or `set`). */
const switches = (page: Page) =>
  page.route('**/src/api/mock.ts*', async (route) => {
    const response = await route.fetch();
    const text = (await response.text()).replace(
      'export function createMockTransport(',
      'function createOriginalMockTransport(',
    );
    await route.fulfill({
      response,
      body: `${text}
const needs = (window.__needs ??= {});
needs.release = (prefix) => {
  needs.hold = (needs.hold ?? []).filter((held) => held !== prefix);
  const held = needs.held ?? [];
  needs.held = held.filter((read) => !read.path.startsWith(prefix));
  for (const read of held) if (read.path.startsWith(prefix)) read.go();
};
export function createMockTransport(options) {
  const original = createOriginalMockTransport(
    needs.mockDelay === undefined ? options : { ...options, delay: needs.mockDelay },
  );
  const answer = async (path, init) => {
    if ((needs.hold ?? []).some((prefix) => path.startsWith(prefix)))
      await new Promise((go) => (needs.held ??= []).push({ path, go }));
    const reviews = path.startsWith('/approvals?') && /status=pending|reviewable=true/.test(path);
    if (reviews && needs.failReviews)
      throw new ApiError('internal', 'The server could not answer.', 500);
    if (reviews && needs.refuseReviews)
      throw new ApiError('forbidden', 'You cannot see these requests.', 403);
    let value = await original(path, init);
    // Own requests: the same requests, as if the person had made them.
    const own = async (items) => {
      const { user } = await original('/auth/me', {});
      return items.map((a) => ({ ...a, requester: { id: user.id, email: user.email, name: user.name } }));
    };
    if (reviews && path.includes('mine=true') && needs.mineOwn)
      value = { ...value, items: await own((await original('/approvals?status=pending&limit=5', {})).items) };
    if (reviews && !path.includes('mine=true') && needs.inboxOwn)
      value = { ...value, items: await own(value.items) };
    return value;
  };
  return async (path, init) => {
    (needs.started ??= []).push(path);
    try {
      return await answer(path, init);
    } finally {
      (needs.answered ??= []).push(path);
    }
  };
}`,
    });
  });
const set = (page: Page, flags: Needs) =>
  page.evaluate(
    (flags) =>
      void (window.__needs = Object.assign(window.__needs ?? {}, flags)),
    flags,
  );
const before = (page: Page, flags: Needs) =>
  page.addInitScript(
    (flags) =>
      void (window.__needs = Object.assign(window.__needs ?? {}, flags)),
    flags,
  );
const release = (page: Page, prefix: string) =>
  page.evaluate((prefix) => window.__needs!.release!(prefix), prefix);
const records = (page: Page) =>
  page.evaluate(() => ({
    started: window.__needs?.started ?? [],
    answered: window.__needs?.answered ?? [],
  }));
/** The page reads again what is stale, as when its tab comes back. */
async function readAgain(page: Page) {
  await page.clock.fastForward(20000);
  await page.evaluate(() =>
    window.dispatchEvent(new Event('visibilitychange')),
  );
}
/** From the first page change: each new order of the `names` sections, in
 * `seen`, and the page's layout shift, in `shift`. (Run after `switches`.) */
const watch = (page: Page, names: string[]) =>
  page.addInitScript((names) => {
    const needs = (window.__needs ??= {});
    needs.seen = [];
    needs.shift = 0;
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries() as unknown as {
        value: number;
        hadRecentInput: boolean;
      }[])
        if (!entry.hadRecentInput) needs.shift! += entry.value;
    }).observe({ type: 'layout-shift' });
    new MutationObserver(() => {
      const now = [...document.querySelectorAll('.ov section')]
        .map((s) => s.className.split(' ')[0] ?? '')
        .filter((n) => names.includes(n));
      if (now.length && now.join() !== needs.seen!.at(-1)?.join())
        needs.seen!.push(now);
    }).observe(document, { childList: true, subtree: true });
  }, names);
/** Notes in `graceAt` the page's time when it sets a 300 ms timer: the
 * Overview's wait for the reviews. (Run after `page.clock.install`.) */
const watchTheWait = (page: Page) =>
  page.addInitScript(() => {
    const setTimer = window.setTimeout;
    window.setTimeout = ((run: () => void, ms?: number, ...rest: unknown[]) => {
      if (ms === 300) (window.__needs ??= {}).graceAt ??= Date.now();
      return setTimer(run, ms, ...rest);
    }) as typeof setTimeout;
  });
/** Stops the page's clock: its timers then run only as the test moves it. */
async function pause(page: Page) {
  const now = await page.evaluate(() => Date.now());
  await page.clock.pauseAt(now + 1000);
}
/** Moves the paused clock a millisecond at a time until `check` holds. */
const until = (page: Page, check: () => Promise<boolean>) =>
  expect
    .poll(async () => {
      await page.clock.runFor(1);
      return check();
    })
    .toBe(true);
const pageTime = (page: Page) => page.evaluate(() => Date.now());
const isOrder = (page: Page, expected: string[]) => async () =>
  (await order(page)).join() === expected.join();
const needsFirst = (page: Page) => async () =>
  (await order(page))[0] === 'ov-needs';

test.describe('Needs you: in its place from the first frame', () => {
  test('the reviews answer after the overview, within the 300 ms wait', async ({
    page,
  }) => {
    await page.clock.install();
    await watchTheWait(page);
    await switches(page);
    await watch(page, ['ov-needs', 'ov-setup', 'ov-agents', 'ov-gate']);
    await before(page, { hold: ['/overview', ...REVIEWS], mockDelay: 0 });
    await signIn(page);
    await pause(page);
    await set(page, { graceAt: undefined });
    await release(page, '/overview');
    // The page has its own read and waits for the reviews.
    await until(page, async () =>
      page.evaluate(() => window.__needs!.graceAt !== undefined),
    );
    await page.clock.runFor(200);
    await expect(page.locator('.ov')).toHaveCount(0);
    for (const prefix of REVIEWS) await release(page, prefix);
    await until(page, needsFirst(page));
    expect(
      (await pageTime(page)) -
        (await page.evaluate(() => window.__needs!.graceAt!)),
    ).toBeLessThan(300);
    const { seen, shift } = (await page.evaluate(() => window.__needs))!;
    // One order from the first frame: Needs you first.
    expect(seen!.map((frame) => frame[0])).toEqual(['ov-needs']);
    expect(shift).toBeLessThan(0.01);
  });

  test('the overview answers after the reviews', async ({ page }) => {
    await page.clock.install();
    await switches(page);
    await watch(page, ['ov-needs', 'ov-setup', 'ov-agents', 'ov-gate']);
    await before(page, { hold: ['/overview', ...REVIEWS], mockDelay: 0 });
    await signIn(page);
    await pause(page);
    for (const prefix of REVIEWS) await release(page, prefix);
    await until(page, async () => {
      const { answered } = await records(page);
      return REVIEW_READS.every((read) => answered.includes(read));
    });
    await expect(page.locator('.ov')).toHaveCount(0);
    await release(page, '/overview');
    await until(page, needsFirst(page));
    const { seen, shift } = (await page.evaluate(() => window.__needs))!;
    expect(seen!.map((frame) => frame[0])).toEqual(['ov-needs']);
    expect(shift).toBeLessThan(0.01);
  });

  test('the reviews answer after the wait: the page shows at 300 ms, then Needs you moves up once', async ({
    page,
  }) => {
    await page.clock.install();
    await watchTheWait(page);
    await switches(page);
    await watch(page, ['ov-needs', 'ov-setup']);
    await before(page, { hold: ['/overview', ...REVIEWS], mockDelay: 0 });
    await signIn(page);
    await pause(page);
    await set(page, { graceAt: undefined });
    await release(page, '/overview');
    await until(page, async () =>
      page.evaluate(() => window.__needs!.graceAt !== undefined),
    );
    const graceAt = await page.evaluate(() => window.__needs!.graceAt!);
    // 299 ms after the page set its wait: still waiting.
    await page.clock.runFor(graceAt + 299 - (await pageTime(page)));
    await expect(page.locator('.ov')).toHaveCount(0);
    // At 300 ms: the page, in the usual order, Needs you loading.
    await page.clock.runFor(1);
    await until(page, isOrder(page, USUAL));
    await expect(page.locator('.ov-needs .skeleton').first()).toBeVisible();
    for (const prefix of REVIEWS) await release(page, prefix);
    await until(page, needsFirst(page));
    // Below setup while it loads, then first: one move.
    expect((await page.evaluate(() => window.__needs!.seen))!).toEqual([
      ['ov-setup', 'ov-needs'],
      ['ov-needs', 'ov-setup'],
    ]);
  });
});

test.describe('Needs you: the page does not wait for it', () => {
  test('the reviews read never answers: the page shows, only Needs you is loading', async ({
    page,
  }) => {
    await switches(page);
    await before(page, { hold: REVIEWS });
    await signIn(page);
    await expect(page.locator('.ov-gate')).toBeVisible();
    await expect(page.locator('.ov-setup')).toBeVisible();
    await expect(page.locator('.ov-needs .skeleton').first()).toBeVisible();
    expect(await order(page)).toEqual(USUAL);
  });

  test("the reviews are asked before the page's code has arrived", async ({
    page,
  }) => {
    // The page waits a moment for them: asked only once its code had
    // arrived, they would hold every first visit back by a whole read.
    let arrive = () => {};
    const arrived = new Promise<void>((go) => (arrive = go));
    await page.route(
      '**/src/features/overview/overview.tsx*',
      async (route) => {
        await arrived;
        await route.continue();
      },
    );
    await switches(page);
    await page.goto('/login');
    await page.getByLabel('Email').fill('admin@visp.dev');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect
      .poll(async () => (await records(page)).started)
      .toEqual(expect.arrayContaining(REVIEW_READS));
    arrive();
    await expect(page.locator('.ov-review').first()).toBeVisible();
  });

  test('the reviews are asked ahead only on the Overview', async ({ page }) => {
    await switches(page);
    // Signed out, History sends to sign-in, and back to History after it:
    // the console starts on History.
    await page.goto('/history');
    await page.getByLabel('Email').fill('admin@visp.dev');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page
      .getByRole('heading', { level: 1, name: 'Query history' })
      .waitFor();
    await expect
      .poll(async () => (await records(page)).answered)
      .toContain('/overview');
    expect((await records(page)).started).not.toEqual(
      expect.arrayContaining([
        expect.stringMatching(/status=pending|reviewable=true/),
      ]),
    );
    await page
      .getByRole('navigation')
      .getByRole('link', { name: 'Overview', exact: true })
      .click();
    await expect(page.locator('.ov-review').first()).toBeVisible();
    expect((await records(page)).started).toEqual(
      expect.arrayContaining(REVIEW_READS),
    );
  });

  test('a refused reviews read is asked once', async ({ page }) => {
    // The page's code arrives only once the read has been refused, so the
    // page meets the answer the shell got.
    let arrive = () => {};
    const arrived = new Promise<void>((go) => (arrive = go));
    await page.route(
      '**/src/features/overview/overview.tsx*',
      async (route) => {
        await arrived;
        await route.continue();
      },
    );
    await switches(page);
    await before(page, { refuseReviews: true });
    await page.goto('/login');
    await page.getByLabel('Email').fill('admin@visp.dev');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect
      .poll(async () => (await records(page)).answered)
      .toEqual(expect.arrayContaining(REVIEW_READS));
    arrive();
    await expect(
      page.locator('.ov-needs').getByRole('button', { name: 'Try again' }),
    ).toBeVisible();
    const { started } = await records(page);
    for (const read of REVIEW_READS)
      expect(
        started.filter((path) => path === read),
        read,
      ).toHaveLength(1);
  });
});

test.describe('Needs you: what moves it and what does not', () => {
  for (const email of ['admin@visp.dev', 'member@visp.dev'])
    test(`${email.split('@')[0]}: their own waiting requests alone do not move it`, async ({
      page,
    }) => {
      await switches(page);
      await before(page, { inboxOwn: true, mineOwn: true });
      await signIn(page, email);
      await expect(
        page
          .locator('.ov-needs')
          .getByRole('heading', { name: 'Your requests' }),
      ).toBeVisible();
      await expect(page.locator('.ov-needs .ov-group')).toHaveText([
        'Your requests',
      ]);
      const sections = await order(page);
      expect(sections.at(-1)).toBe('ov-needs');
      expect(sections[0]).not.toBe('ov-needs');
    });

  test('a read that fails again keeps the place; Try again keeps it too', async ({
    page,
  }) => {
    await page.clock.install();
    await switches(page);
    await signIn(page);
    await expect(page.locator('.ov-review').first()).toBeVisible();
    expect((await order(page))[0]).toBe('ov-needs');
    await set(page, { failReviews: true });
    await readAgain(page);
    await expect(
      page.locator('.ov-needs').getByRole('button', { name: 'Try again' }),
    ).toBeVisible({ timeout: 10000 });
    expect((await order(page))[0]).toBe('ov-needs');
    await set(page, { failReviews: false });
    await page
      .locator('.ov-needs')
      .getByRole('button', { name: 'Try again' })
      .click();
    await expect(page.locator('.ov-review').first()).toBeVisible();
    expect((await order(page))[0]).toBe('ov-needs');
  });
});

/** Counts in `scrolls` every time something sets the scroll of the
 * page's main box (the browser's own scroll anchoring does not count). */
const countScrolls = (page: Page) =>
  page.addInitScript(() => {
    const scrollTop = Object.getOwnPropertyDescriptor(
      Element.prototype,
      'scrollTop',
    )!;
    Object.defineProperty(Element.prototype, 'scrollTop', {
      ...scrollTop,
      set(this: Element, value: number) {
        if (this.matches('main.page'))
          (window.__needs ??= {}).scrolls = (window.__needs?.scrolls ?? 0) + 1;
        scrollTop.set!.call(this, value);
      },
    });
  });
const scrolls = (page: Page) =>
  page.evaluate(() => window.__needs?.scrolls ?? 0);
/** Where the page is, as the person sees it. The page scrolls in its main
 * box, under the top bar: what is in view is the part of that box below
 * the bar. */
const where = (page: Page) =>
  page.evaluate(() => {
    const main = document.querySelector('main.page')!;
    const box = main.getBoundingClientRect();
    const bar = document.querySelector('.topbar')!.getBoundingClientRect();
    const view = { top: Math.max(box.top, bar.bottom), bottom: box.bottom };
    const rect = (element: Element) => {
      const { top, bottom } = element.getBoundingClientRect();
      return { top, bottom };
    };
    const inView = (r: { top: number; bottom: number }) =>
      r.bottom > view.top && r.top < view.bottom;
    const needs = rect(document.querySelector('.ov-needs')!);
    const active = document.activeElement;
    const focus =
      active && active !== main && main.contains(active)
        ? {
            ...rect(active),
            inNeeds: !!active.closest('.ov-needs'),
            name: (active.getAttribute('href') ?? '') + active.textContent,
          }
        : null;
    return {
      scrollTop: main.scrollTop,
      windowY: scrollY,
      view,
      needs,
      needsSeen: inView(needs),
      focus,
      focusSeen: !!focus && inView(focus),
    };
  });
type Where = Awaited<ReturnType<typeof where>>;
const scrollTo = async (page: Page, y: number) => {
  await page.evaluate((y) => {
    document.querySelector('main.page')!.scrollTop = y;
    window.__needs!.scrolls = 0;
  }, y);
  expect((await where(page)).scrollTop).toBe(y);
};
/** Puts the focus on the first control of `selector`, without scrolling,
 * and marks it (data-test-focus); null: nothing in the page has it. */
const focusOn = (page: Page, selector: string | null) =>
  page.evaluate((selector) => {
    (document.activeElement as HTMLElement | null)?.blur();
    if (!selector) return;
    const control = document.querySelector<HTMLElement>(selector)!;
    control.dataset.testFocus = '';
    control.focus({ preventScroll: true });
  }, selector);
/** The rest of the page has loaded: the section is in the same place for
 * half a second. (What the agents did last comes late and moves it; the
 * rule is about where it was just before its own move.) */
const atRest = async (page: Page) => {
  let last = NaN,
    since = 0;
  await expect
    .poll(
      async () => {
        const { top } = (await where(page)).needs;
        if (top !== last) [last, since] = [top, Date.now()];
        return Date.now() - since;
      },
      { intervals: [100] },
    )
    .toBeGreaterThanOrEqual(500);
};
const fullyIn = (r: { top: number; bottom: number }, w: Where) => {
  expect(r.top).toBeGreaterThanOrEqual(w.view.top - 0.5);
  expect(r.bottom).toBeLessThanOrEqual(w.view.bottom + 0.5);
};
/** The rule of DESIGN.md, from how the page was just before the change
 * (`then`):
 * - the focus was in the section, on a control that is still there: that
 *   control is in view, whole, below the top bar;
 * - else the section was in view: moved up, the page is at its top; moved
 *   down, the section's top is in view below the top bar;
 * - else the page did not set the scroll at all, wherever else the focus
 *   is. */
async function expectTheRule(
  page: Page,
  move: 'up' | 'down',
  then: Where,
  now: Where,
) {
  expect(now.windowY).toBe(0);
  // A focus elsewhere stays where it was.
  if (then.focus && !then.focus.inNeeds)
    expect(now.focus?.name).toBe(then.focus.name);
  const still = (await page.locator('[data-test-focus]').count()) > 0;
  if (then.focus?.inNeeds && still) {
    expect(now.focus?.name).toBe(then.focus.name);
    fullyIn(now.focus!, now);
    return 'the focused control in view';
  }
  if (then.needsSeen) {
    if (move === 'up') expect(now.scrollTop).toBe(0);
    expect(now.needs.top).toBeGreaterThanOrEqual(now.view.top - 0.5);
    expect(now.needs.top).toBeLessThan(now.view.bottom);
    return 'the section shown';
  }
  expect(await scrolls(page)).toBe(0);
  return 'the scroll left alone';
}
const OFFSETS = [0, 100, 200, 300, 400];
/** Where the focus is before a move: nowhere, on a control in the section,
 * or on one elsewhere (setup's first control). */
const FOCUS = {
  none: null,
  inside: '.ov-needs .ov-reviews a',
  elsewhere: '.ov-setup a, .ov-setup button',
} as const;

test.describe('Needs you: where the page is after a move', () => {
  test.beforeEach(({ page }) => countScrolls(page));
  for (const size of SIZES)
    for (const offset of OFFSETS) {
      const at = `${size.width}px, scrolled ${offset}px`;

      test(`${at}: the first read answers late`, async ({ page }) => {
        await page.setViewportSize(size);
        await switches(page);
        await before(page, { hold: REVIEWS });
        await signIn(page);
        await expect.poll(() => order(page)).toEqual(USUAL);
        await atRest(page);
        await scrollTo(page, offset);
        const then = await where(page);
        for (const prefix of REVIEWS) await release(page, prefix);
        await expect.poll(needsFirst(page)).toBe(true);
        test.info().annotations.push({
          type: 'branch',
          description: await expectTheRule(page, 'up', then, await where(page)),
        });
      });

      for (const focus of ['none', 'inside', 'elsewhere'] as const)
        test(`${at}, focus ${focus}: a later read brings the first review`, async ({
          page,
        }) => {
          await page.setViewportSize(size);
          await page.clock.install();
          await switches(page);
          await before(page, { inboxOwn: true, mineOwn: true });
          await signIn(page);
          await expect(page.locator('.ov-needs .ov-group')).toHaveText([
            'Your requests',
          ]);
          await expect.poll(() => order(page)).toEqual(USUAL);
          await scrollTo(page, offset);
          await focusOn(page, FOCUS[focus]);
          const then = await where(page);
          await set(page, { inboxOwn: false });
          await readAgain(page);
          await expect.poll(needsFirst(page)).toBe(true);
          test.info().annotations.push({
            type: 'branch',
            description: await expectTheRule(
              page,
              'up',
              then,
              await where(page),
            ),
          });
        });

      for (const mineOwn of [true, false])
        for (const focus of ['none', 'inside'] as const)
          test(`${at}, focus ${focus}: the last review goes, ${mineOwn ? 'with' : 'without'} requests of my own`, async ({
            page,
          }) => {
            await page.setViewportSize(size);
            await page.clock.install();
            await switches(page);
            await before(page, { mineOwn });
            await signIn(page);
            await expect(page.locator('.ov-review').first()).toBeVisible();
            await expect.poll(needsFirst(page)).toBe(true);
            await expect(page.locator('.ov-setup')).toBeVisible();
            await scrollTo(page, offset);
            await focusOn(
              page,
              focus === 'inside'
                ? '.ov-needs .ov-reviews:last-of-type a'
                : null,
            );
            const then = await where(page);
            await set(page, { inboxOwn: true });
            await readAgain(page);
            await expect
              .poll(async () => (await order(page)).at(-1))
              .toBe('ov-needs');
            test.info().annotations.push({
              type: 'branch',
              description: await expectTheRule(
                page,
                'down',
                then,
                await where(page),
              ),
            });
          });

      for (const how of ['clicked', 'by keyboard'] as const)
        test(`${at}: Try again, ${how}, brings the first review`, async ({
          page,
        }) => {
          await page.setViewportSize(size);
          await switches(page);
          await before(page, { failReviews: true });
          await signIn(page);
          const retry = page
            .locator('.ov-needs')
            .getByRole('button', { name: 'Try again' });
          await retry.waitFor();
          await expect.poll(() => order(page)).toEqual(USUAL);
          await set(page, { failReviews: false, hold: REVIEWS });
          if (how === 'clicked') await retry.click();
          else {
            await retry.focus();
            await page.keyboard.press('Enter');
          }
          await expect(retry).toHaveCount(0);
          await scrollTo(page, offset);
          const then = await where(page);
          for (const prefix of REVIEWS) await release(page, prefix);
          await expect.poll(needsFirst(page)).toBe(true);
          test.info().annotations.push({
            type: 'branch',
            description: await expectTheRule(
              page,
              'up',
              then,
              await where(page),
            ),
          });
        });
    }
});
