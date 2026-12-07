// W22.5 review fixes (findings/w22-5-r1.md). Each test fails on the code
// before its fix.
import { test, expect, type Page } from '@playwright/test';

const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const POSTGRES = id(101); // orders-replica
async function signIn(page: Page, theme?: 'dark' | 'light') {
  if (theme)
    await page.addInitScript(
      (t) => localStorage.setItem('vda.theme', t),
      theme,
    );
  await page.goto('/login');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('heading', { name: 'Workspace overview' }).waitFor();
}
/** Rewrites the demo's answers: `change` is code run on each `value` the
 * mock gives for `path`. */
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
async function go(page: Page, path: string) {
  await page.evaluate((path) => {
    history.pushState({}, '', path);
    dispatchEvent(new PopStateEvent('popstate'));
  }, path);
}
const settled = (page: Page) =>
  page.waitForFunction(() =>
    document.getAnimations().every((a) => a.playState !== 'running'),
  );
const SIZES = [
  { width: 1440, height: 900 },
  { width: 1024, height: 768 },
  { width: 390, height: 844 },
];

/** How far each tab's words sit from the middle of their tab, up and down:
 * negative is higher. */
const middles = (page: Page, strip: string) =>
  page
    .locator(strip)
    .first()
    .evaluate((list) =>
      [...list.querySelectorAll('[role="tab"]')].map((tab) => {
        const text = document
          .createTreeWalker(tab, NodeFilter.SHOW_TEXT)
          .nextNode()!;
        const range = document.createRange();
        range.selectNodeContents(text);
        const words = range.getBoundingClientRect(),
          box = tab.getBoundingClientRect();
        return {
          tab: tab.textContent!.trim(),
          dy: words.top + words.height / 2 - (box.top + box.height / 2),
        };
      }),
    );

test.describe('W22.5 fix: a tab’s words sit in its middle', () => {
  for (const theme of ['dark', 'light'] as const)
    test(`on Settings, a cluster, Clusters and Approvals (${theme})`, async ({
      page,
    }) => {
      await signIn(page, theme);
      const all: { strip: string; tab: string; dy: number }[] = [];
      for (const [name, path, strip, chosen] of [
        [
          'Settings',
          '/settings?tab=notices',
          'main [role="tablist"]',
          'Notices',
        ],
        [
          'a cluster',
          `/clusters/${POSTGRES}?tab=health`,
          'main [role="tablist"]',
          'Health',
        ],
        // "Connected" alone and "Discovered" with its count.
        ['Clusters', '/clusters', 'main [role="tablist"]', 'Connected'],
        // Every view with its count.
        ['Approvals', '/approvals', '.ar-tabs > [role="tablist"]', 'Pending'],
      ] as const) {
        await go(page, path);
        // This page's strip, not the last page's, with its counts come.
        await expect(
          page
            .locator(strip)
            .first()
            .getByRole('tab', { name: chosen, selected: true }),
        ).toBeVisible();
        await expect(page.locator(strip).first()).not.toContainText('—');
        await settled(page);
        for (const seen of await middles(page, strip))
          all.push({ strip: name, ...seen });
      }
      const report = JSON.stringify(all);
      // As near the middle as the text's own line allows (it was 0.92 px
      // above before the steady labels), and every tab at one height,
      // with or without a count.
      for (const seen of all)
        expect(Math.abs(seen.dy), report).toBeLessThanOrEqual(1.5);
      const heights = all.map((seen) => seen.dy);
      expect(Math.max(...heights) - Math.min(...heights), report).toBeLessThan(
        0.5,
      );
    });
});

/** Every tab's or segment's left edge and width, as one string. */
const boxes = (page: Page, items: string) =>
  page.locator(items).evaluateAll((all) =>
    all
      .map((item) => item.getBoundingClientRect())
      .map((box) => `${box.left.toFixed(1)},${box.width.toFixed(1)}`)
      .join(' '),
  );

test.describe('W22.5 fix: choosing moves no other tab or segment', () => {
  for (const size of SIZES)
    test(`Approvals views and Clusters tabs, with their counts (${size.width})`, async ({
      page,
    }) => {
      await page.setViewportSize(size);
      await signIn(page);
      for (const [path, strip, names] of [
        [
          '/approvals',
          '.ar-tabs > [role="tablist"]',
          ['Pending', 'Approved', 'Done', 'Mine', 'All'],
        ],
        ['/clusters', 'main [role="tablist"]', ['Connected', 'Discovered']],
      ] as const) {
        await go(page, path);
        const tabs = `${strip} > [role="tab"]`;
        await expect(page.locator(tabs).first()).toBeVisible();
        const seen = new Map<string, string>();
        for (const name of names) {
          const tab = page
            .locator(tabs)
            .filter({ hasText: new RegExp(`^${name}\\b`) });
          await tab.click();
          await expect(tab).toHaveAttribute('aria-selected', 'true');
          // The counts have come.
          await expect(page.locator(strip).first()).not.toContainText('—');
          await settled(page);
          seen.set(name, await boxes(page, tabs));
        }
        expect(
          new Set(seen.values()),
          JSON.stringify([...seen]),
        ).toHaveProperty('size', 1);
      }
    });

  for (const size of SIZES)
    test(`a chosen segment moves no other (${size.width})`, async ({
      page,
    }) => {
      await page.setViewportSize(size);
      await signIn(page);
      for (const [path, group, names] of [
        ['/', 'Recent query scope', ['Mine', 'Everyone']],
        ['/settings?tab=preferences', 'Theme', ['Light', 'Dark', 'System']],
      ] as const) {
        await go(page, path);
        const items = `[role="group"][aria-label="${group}"] > button`;
        await expect(page.locator(items).first()).toBeVisible();
        const seen = new Map<string, string>();
        for (const name of names) {
          const segment = page
            .getByRole('group', { name: group, exact: true })
            .getByRole('button', { name, exact: true });
          await segment.click();
          await expect(segment).toHaveAttribute('aria-pressed', 'true');
          await settled(page);
          seen.set(name, await boxes(page, items));
        }
        expect(
          new Set(seen.values()),
          JSON.stringify([...seen]),
        ).toHaveProperty('size', 1);
      }
    });
});

/** The strip's words and boxes, once they stop changing. */
async function steadyStrip(page: Page, strip: string) {
  const read = () =>
    page.locator(`${strip} > [role="tab"]`).evaluateAll((all) =>
      all
        .map((tab) => {
          const box = tab.getBoundingClientRect();
          return `${tab.textContent} ${box.left.toFixed(1)},${box.width.toFixed(1)}`;
        })
        .join(' | '),
    );
  let last = '';
  await expect
    .poll(async () => {
      const before = await read();
      await page.waitForTimeout(300);
      last = await read();
      return before === last && !last.includes('—');
    })
    .toBe(true);
  return last;
}

test.describe('W22.5 fix 2: an Approvals count with a "+"', () => {
  const STRIP = '.ar-tabs > [role="tablist"]';
  const NAMES = ['Pending', 'Approved', 'Done', 'Mine', 'All'];
  /** Chooses each view in turn; every tab's box must stay as it was. */
  async function chooseEach(page: Page) {
    const seen = new Map<string, string>();
    for (const name of NAMES) {
      const tab = page
        .locator(`${STRIP} > [role="tab"]`)
        .filter({ hasText: new RegExp(`^${name}\\b`) });
      await tab.click();
      await expect(tab).toHaveAttribute('aria-selected', 'true');
      await settled(page);
      const strip = await steadyStrip(page, STRIP);
      seen.set(name, strip.replace(/[^|]*? (?=[\d.]+,)/g, ''));
      seen.set(`${name} (words)`, strip);
    }
    const places = [...seen].filter(([key]) => !key.endsWith('(words)'));
    expect(
      new Set(places.map(([, value]) => value)),
      JSON.stringify([...seen], null, 1),
    ).toHaveProperty('size', 1);
    return seen;
  }

  /** Sixty more requests, made as sweep.spec.ts D05 does: through the
   * app's own API; `withdraw` also withdraws each as its requester. */
  const sixtyMore = (page: Page, withdraw: boolean) =>
    page.evaluate(
      async ({ cluster, withdraw }) => {
        const modulePath = '/src/api/client.ts';
        const { request } = await import(modulePath);
        for (let n = 0; n < 60; n++) {
          const made: { id: string } = await request('/approvals', {
            method: 'POST',
            body: JSON.stringify({
              cluster_id: cluster,
              sql: `UPDATE users SET name = 'n${n}' WHERE id = ${n + 1}`,
              reason: `Bulk fix ${n}`,
            }),
          });
          if (withdraw)
            await request(`/approvals/${made.id}/withdraw`, {
              method: 'POST',
              body: '{}',
            });
        }
      },
      { cluster: id(105), withdraw },
    );

  for (const size of SIZES)
    test(`a count losing its "+" below fifty moves no tab (${size.width})`, async ({
      page,
    }) => {
      await page.setViewportSize(size);
      await signIn(page);
      // Sixty newer requests, all withdrawn: the newest fifty hold none
      // pending or approved, so those counts read "7+" and "0+" until
      // their view is read to its end, as a chosen view is.
      await sixtyMore(page, true);
      await go(page, '/approvals');
      await expect(page.locator(STRIP).first()).toContainText('50+');
      const seen = await chooseEach(page);
      // "Approved", the longest word, lost its "+" when it was chosen,
      // with a count below fifty.
      expect(seen.get('Pending (words)')).toMatch(/Approved \d\+/);
      expect(seen.get('Approved (words)')).toMatch(/Approved \d /);
      // Its name is what it shows, said once.
      await expect(
        page.getByRole('tab', { name: /^Approved \d\+$/ }),
      ).toBeVisible();
      // Chosen, its count stands next to its words: the room for the "+"
      // it lost stays at the right, not on both sides.
      const approved = page
        .locator(`${STRIP} > [role="tab"]`)
        .filter({ hasText: /^Approved/ });
      await approved.click();
      await expect(approved).toHaveText(/^Approved \d$/);
      await settled(page);
      const offset = await approved
        .locator('.muted .steady-label')
        .evaluate((count) => {
          const range = document.createRange();
          range.selectNodeContents(count.firstChild!);
          return (
            range.getBoundingClientRect().left -
            count.getBoundingClientRect().left
          );
        });
      expect(Math.abs(offset)).toBeLessThan(0.5);
    });

  for (const size of [...SIZES, { width: 412, height: 915 }])
    test(`with exact counts no room is kept for a "+" (${size.width})`, async ({
      page,
    }) => {
      await page.setViewportSize(size);
      await signIn(page);
      await go(page, '/approvals');
      await steadyStrip(page, STRIP);
      await expect(page.locator(STRIP).first()).not.toContainText('+');
      const tabs = await page
        .locator(`${STRIP} > [role="tab"]`)
        .evaluateAll((all) =>
          all.map((tab) => {
            // From the first letter shown to the last (a hidden copy
            // that keeps room is not text on screen).
            const walker = document.createTreeWalker(tab, NodeFilter.SHOW_TEXT),
              texts: Node[] = [];
            while (walker.nextNode())
              if (walker.currentNode.textContent!.trim())
                texts.push(walker.currentNode);
            const range = document.createRange();
            range.setStart(texts[0]!, 0);
            range.setEnd(texts.at(-1)!, texts.at(-1)!.textContent!.length);
            const box = tab.getBoundingClientRect(),
              label = range.getBoundingClientRect();
            return {
              tab: tab.textContent,
              top: box.top,
              dx: label.left + label.width / 2 - (box.left + box.width / 2),
            };
          }),
        );
      const at = JSON.stringify(tabs);
      if (size.width < 600)
        // On a phone the five views fit one row, as before the room.
        expect(new Set(tabs.map((tab) => tab.top)), at).toHaveProperty(
          'size',
          1,
        );
      // Each label's words and count sit in the middle of its tab: within
      // the half of their own bold the words keep on each side (a room
      // for a "+" put them 2.75 to 3.5 px left).
      for (const tab of tabs)
        expect(Math.abs(tab.dx), at).toBeLessThanOrEqual(1);
    });

  for (const size of SIZES)
    test(`with sixty more requests, choosing a view moves no tab (${size.width})`, async ({
      page,
    }) => {
      await page.setViewportSize(size);
      await signIn(page);
      await sixtyMore(page, false);
      await go(page, '/approvals');
      await expect(page.locator(STRIP).first()).toContainText('50+');
      const seen = await chooseEach(page);
      expect(seen.get('Approved (words)')).toMatch(/Approved \d+ /);
      await page
        .locator(`${STRIP} > [role="tab"]`)
        .filter({ hasText: /^Approved/ })
        .click();
      await expect(
        page.getByRole('tab', { name: /^Approved \d+$/, selected: true }),
      ).toBeVisible();
    });
});

test.describe('W22.5 fix: Overview, who ran it', () => {
  // How much of the demo agent's name the console showed before W22.5.
  const BEFORE: Record<number, number> = { 1440: 63, 1024: 46, 390: 60 };
  const LONG = '-reading-the-nightly-reconciliation-ledgers';
  for (const [kind, change] of [
    ['the demo agent', ''],
    [
      'a long agent name',
      `if (path.split('?')[0] === '/agents' && value && Array.isArray(value.items))
      value = { ...value, items: value.items.map((agent) => ({ ...agent, name: agent.name + '${LONG}' })) };`,
    ],
    [
      'a long owner',
      `if (path.split('?')[0] === '/history' && value && Array.isArray(value.items))
      value = { ...value, items: value.items.map((entry) => ({ ...entry, user_email: entry.user_email && 'someone${LONG}@visp.dev' })) };`,
    ],
  ] as const)
    test(`${kind}: the name and "for …" both stay readable`, async ({
      page,
    }) => {
      if (change) await answerWith(page, change);
      await signIn(page);
      // Measured as before W22.5, without the room a desktop page keeps
      // for a scroll bar (its 15 px are a separate, known cost).
      await page.addStyleTag({
        content: '.page { scrollbar-gutter: auto !important; }',
      });
      for (const size of SIZES) {
        await page.setViewportSize(size);
        await go(page, '/');
        await page
          .getByRole('group', { name: 'Recent query scope' })
          .getByRole('button', { name: 'Everyone' })
          .click();
        const who = page
          .locator('.ov-activity-who')
          .filter({ has: page.locator('.actor-badge[data-actor="agent"]') })
          .first();
        await expect(who.locator('.ov-owner')).toBeVisible({ timeout: 20_000 });
        await settled(page);
        // Measured once the row is laid out (a list that reloads has none
        // for a moment); what is measured is not waited for.
        let seen!: Awaited<ReturnType<typeof measure>>;
        const measure = () =>
          who.evaluate((cell) => {
            const name = cell.querySelector<HTMLElement>('.actor-name')!,
              owner = cell.querySelector<HTMLElement>('.ov-owner')!;
            const nameBox = name.getBoundingClientRect(),
              cellBox = cell.getBoundingClientRect(),
              ownerBox = owner.getBoundingClientRect(),
              badgeBox = cell
                .querySelector('.actor-badge')!
                .getBoundingClientRect();
            // The width of "for " and three letters with an ellipsis, in the
            // owner's own font.
            const probe = document.createElement('span');
            probe.style.font = getComputedStyle(owner).font;
            probe.style.position = 'absolute';
            probe.style.whiteSpace = 'pre';
            probe.textContent = `${owner.textContent!.trim().slice(0, 7)}…`;
            document.body.append(probe);
            const three = probe.getBoundingClientRect().width;
            probe.remove();
            const visible = (box: DOMRect) =>
              Math.max(
                0,
                Math.min(box.right, cellBox.right) -
                  Math.max(box.left, cellBox.left),
              );
            return {
              name: name.textContent,
              nameShown: visible(nameBox),
              nameWhole: name.scrollWidth <= name.clientWidth + 0.5,
              ownerShown: visible(ownerBox),
              ownerInside:
                ownerBox.left >= cellBox.left - 0.5 &&
                ownerBox.right <= cellBox.right + 0.5,
              three,
              // On its own line "for …" sits below the badge, never above.
              ownerNotAbove: ownerBox.top >= badgeBox.top - 0.5,
              title: owner.getAttribute('title'),
              text: owner.textContent,
              nameTitle: name.getAttribute('title'),
              cellWidth: cellBox.width,
            };
          });
        await expect
          .poll(async () => (seen = await measure()).cellWidth)
          .toBeGreaterThan(0);
        const at = `${kind} at ${size.width}: ${JSON.stringify(seen)}`;
        expect(
          seen.nameWhole || seen.nameShown >= BEFORE[size.width]! - 0.5,
          at,
        ).toBe(true);
        expect(seen.ownerShown, at).toBeGreaterThanOrEqual(seen.three - 0.5);
        expect(seen.ownerInside, at).toBe(true);
        expect(seen.ownerNotAbove, at).toBe(true);
        expect(seen.title, at).toBe(seen.text);
        // A name cut at its cell is whole on hover.
        expect(seen.nameTitle, at).toBe(seen.name);
      }
    });

  test('a person who ran a write for someone keeps "for …" beside the name', async ({
    page,
  }) => {
    // The newest row: an approved write a reviewer ran for its requester.
    await answerWith(
      page,
      `if (path.split('?')[0] === '/history' && value && Array.isArray(value.items) && value.items.length)
      value = { ...value, items: [{ ...value.items[0], kind: 'approved_write', agent_id: null,
        executed_by: '00000000-0000-4000-8000-00000000abcd',
        executed_by_email: 'a-reviewer-with-a-rather-long-address@visp.dev',
        user_id: '00000000-0000-4000-8000-00000000abce', user_email: 'requester@visp.dev' },
        ...value.items.slice(1)] };`,
    );
    await signIn(page);
    for (const size of SIZES) {
      await page.setViewportSize(size);
      await go(page, '/');
      await page
        .getByRole('group', { name: 'Recent query scope' })
        .getByRole('button', { name: 'Everyone' })
        .click();
      const who = page
        .locator('.ov-activity-who')
        .filter({ has: page.locator('.actor-badge[data-actor="human"]') })
        .filter({ has: page.locator('.ov-owner') })
        .first();
      await expect(who).toContainText('for requester@visp.dev');
      await settled(page);
      let seen!: Awaited<ReturnType<typeof measure>>;
      const measure = () =>
        who.evaluate((cell) => {
          const badge = cell.querySelector('.actor-badge')!,
            owner = cell.querySelector<HTMLElement>('.ov-owner')!;
          const cellBox = cell.getBoundingClientRect(),
            badgeBox = badge.getBoundingClientRect(),
            ownerBox = owner.getBoundingClientRect();
          // "for " and a letter with an ellipsis, in the owner's own font.
          const probe = document.createElement('span');
          probe.style.font = getComputedStyle(owner).font;
          probe.style.position = 'absolute';
          probe.style.whiteSpace = 'pre';
          probe.textContent = `${owner.textContent!.trim().slice(0, 5)}…`;
          document.body.append(probe);
          const one = probe.getBoundingClientRect().width;
          probe.remove();
          return {
            cellWidth: cellBox.width,
            oneLine:
              ownerBox.top < badgeBox.bottom && ownerBox.bottom > badgeBox.top,
            ownerInside:
              ownerBox.left >= cellBox.left - 0.5 &&
              ownerBox.right <= cellBox.right + 0.5,
            ownerShown:
              Math.min(ownerBox.right, cellBox.right) -
              Math.max(ownerBox.left, badgeBox.right),
            one,
          };
        });
      await expect
        .poll(async () => (seen = await measure()).cellWidth)
        .toBeGreaterThan(0);
      const at = `at ${size.width}: ${JSON.stringify(seen)}`;
      // The badge leaves "for …" its room on the same line.
      expect(seen.oneLine, at).toBe(true);
      expect(seen.ownerInside, at).toBe(true);
      expect(seen.ownerShown, at).toBeGreaterThanOrEqual(seen.one - 0.5);
    }
  });
});

test.describe('W22.5 fix: the Profile tab’s name', () => {
  test('the user menu says Profile and opens that tab', async ({ page }) => {
    await signIn(page);
    await page.getByRole('button', { name: 'User menu' }).click();
    await expect(
      page.getByRole('menuitem', { name: 'Preferences' }),
    ).toHaveCount(0);
    await page.getByRole('menuitem', { name: 'Profile', exact: true }).click();
    await expect(page).toHaveURL(/[?&]tab=preferences(&|$)/);
    await expect(
      page.getByRole('tab', { name: 'Profile', exact: true, selected: true }),
    ).toBeVisible();
  });
});

test.describe('W22.5 fix: where a page keeps room for a scroll bar', () => {
  test('from 601 px, not at 600', async ({ page }) => {
    await signIn(page);
    const main = page.locator('#main-content');
    for (const [width, gutter] of [
      [601, 'stable'],
      [600, 'auto'],
      [1440, 'stable'],
      [390, 'auto'],
    ] as const) {
      await page.setViewportSize({ width, height: 844 });
      await expect(main, `at ${width}`).toHaveCSS('scrollbar-gutter', gutter);
    }
  });
});
