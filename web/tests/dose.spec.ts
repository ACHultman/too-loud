import { AxeBuilder } from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import { expected, expectNoSidewaysScroll, shoot } from './helpers.ts';

const WCAG = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

test.beforeEach(async ({ page }) => {
  await page.goto('dose.html');
});

test('the doses are the ones src/exposure.ts computes', async ({ page }) => {
  for (const want of expected().dose) {
    await page.getByLabel('Level, dBA').fill(String(want.levelDba));
    await page.getByLabel('Hours').fill(String(Math.floor(want.minutes / 60)));
    await page.getByLabel('Minutes').fill(String(want.minutes % 60));
    const values = await page
      .locator('#dose-result .figures data')
      .evaluateAll((nodes) => nodes.map((node) => Number((node as HTMLDataElement).value)));
    expect(values[0], `NIOSH at ${want.levelDba} dBA`).toBeCloseTo(want.niosh, 9);
    expect(values[1], `OSHA at ${want.levelDba} dBA`).toBeCloseTo(want.osha, 9);
    expect(values[2], `WHO-ITU at ${want.levelDba} dBA`).toBeCloseTo(want.who, 9);
  }
});

test('the figures everybody knows come out', async ({ page }, info) => {
  // The page opens on 94 dBA for an hour: exactly the NIOSH day, a quarter of OSHA's.
  const cards = page.locator('#dose-result .figure');
  await expect(cards.nth(0)).toContainText('100%');
  await expect(cards.nth(0)).toContainText('1 h a day allowed at this level.');
  await expect(cards.nth(1)).toContainText('22%');
  await expect(cards.nth(1)).toContainText('4 h 36 min a day allowed at this level.');
  await expect(page.locator('.headline')).toHaveText('Inside both daily limits.');

  await page.getByLabel('Level, dBA').fill('97');
  await page.getByLabel('Hours').fill('2');
  await page.getByLabel('Minutes').fill('30');
  await expect(page.locator('.headline')).toHaveText(
    'Over the NIOSH limit and legal under OSHA. Both statements are true.',
  );
  await expect(cards.nth(0)).toContainText('500%');
  await shoot(page, info, 'dose-light');

  await page.getByLabel('Level, dBA').fill('75');
  await expect(page.locator('.headline')).toHaveText(
    'Under 80 dBA, neither daily limit counts it.',
  );
  await expect(page.locator('.dose-notes')).toContainText(
    'Levels under 80 dBA are below the range',
  );
  await expect(page.locator('.dose-notes')).toContainText('not a medical device');
  await expectNoSidewaysScroll(page);
});

test('the caveats are on the page, not behind a click', async ({ page }) => {
  const caveats = page.locator('.caveats');
  await expect(caveats).toBeVisible();
  await expect(caveats).toContainText('The limits are defined for sound measured in the open');
  await expect(caveats).toContainText('not at the eardrum');
  await expect(caveats).toContainText('This is not a safety device.');
});

test('nonsense is refused next to the field that holds it', async ({ page }) => {
  const level = page.getByLabel('Level, dBA');
  await level.fill('300');
  await expect(page.locator('#level-error')).toHaveText('Give a level between 40 and 150 dBA.');
  await expect(level).toHaveAttribute('aria-invalid', 'true');
  await expect(page.locator('#dose-result')).toBeEmpty();
  const { violations } = await new AxeBuilder({ page }).withTags(WCAG).analyze();
  expect(violations.map((v) => v.id)).toEqual([]);

  await level.fill('90');
  await page.getByLabel('Hours').fill('0');
  await page.getByLabel('Minutes').fill('0');
  await expect(page.locator('#duration-error')).toHaveText(
    'Give a duration longer than nothing and no longer than a week.',
  );
  await page.getByLabel('Minutes').fill('30');
  await expect(page.locator('#duration-error')).toBeHidden();
  await expect(page.locator('#dose-result .figure')).toHaveCount(3);
});

for (const scheme of ['light', 'dark'] as const) {
  test(`axe finds nothing on the dose page, ${scheme}`, async ({ page }, info) => {
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
    await page.evaluate(() => {
      for (const details of document.querySelectorAll('details')) details.open = true;
    });
    const { violations } = await new AxeBuilder({ page }).withTags(WCAG).analyze();
    expect(
      violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`),
    ).toEqual([]);
    await shoot(page, info, `dose-open-${scheme}`);
  });
}

test('the dose page loads three files and asks for nothing else', async ({ page, baseURL }) => {
  const requests: string[] = [];
  const fresh = await page.context().newPage();
  fresh.on('request', (request) => requests.push(request.url()));
  await fresh.goto('dose.html', { waitUntil: 'networkidle' });
  await fresh.getByLabel('Level, dBA').fill('101');
  await fresh.waitForTimeout(300);
  expect(requests).toHaveLength(3);
  expect(requests.every((url) => url.startsWith(baseURL!))).toBe(true);
  await fresh.close();
});
