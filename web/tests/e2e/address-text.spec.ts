// A search kept in the address: an older address that comes back late does
// not undo keys typed since. The address is moved by hand (see
// harness/address-text.tsx), so the test does not depend on timing.
import { expect, test, type Page } from '@playwright/test';

declare global {
  interface Window {
    __address: { set: (text: string) => void; writes: string[] };
  }
}

/** Moves the address and waits until React has drawn it. */
async function addressBecomes(page: Page, text: string) {
  await page.evaluate(
    (value) =>
      new Promise<void>((done) => {
        window.__address.set(value);
        requestAnimationFrame(() => requestAnimationFrame(() => done()));
      }),
    text,
  );
}

test('the search field keeps keys typed after the address it wrote', async ({
  page,
}) => {
  await page.goto('/login');
  await page.evaluate(
    () => import('/tests/e2e/harness/address-text.tsx' as string),
  );
  const field = page.getByLabel('Harness search');
  await field.pressSequentially('ab');
  expect(await page.evaluate(() => window.__address.writes)).toEqual([
    'a',
    'ab',
  ]);
  // The address answers the first key only now, after the second key.
  await addressBecomes(page, 'a');
  await expect(field).toHaveValue('ab');
  await field.pressSequentially('c');
  await addressBecomes(page, 'ab');
  await expect(field).toHaveValue('abc');
  await addressBecomes(page, 'abc');
  await expect(field).toHaveValue('abc');
  // A change from elsewhere (Back, a link, Clear filters) is put into the
  // field.
  await addressBecomes(page, 'elsewhere');
  await expect(field).toHaveValue('elsewhere');
  await addressBecomes(page, '');
  await expect(field).toHaveValue('');
});
