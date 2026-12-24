import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { AxeBuilder } from '@axe-core/playwright';
import { expect, type Page, test } from '@playwright/test';
import {
  engine,
  expected,
  expectNoSidewaysScroll,
  figures,
  give,
  settled,
  shoot,
  SHOTS,
} from './helpers.ts';

const WCAG = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

async function expectAxeClean(page: Page, what: string): Promise<void> {
  const { violations } = await new AxeBuilder({ page }).withTags(WCAG).analyze();
  expect(
    violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`),
    `axe, ${what}`,
  ).toEqual([]);
}

test.beforeEach(async ({ page }) => {
  await page.goto('./');
});

test('the demo measures to what Node measures for the same samples', async ({ page }, info) => {
  await page.getByRole('button', { name: 'Try the demo' }).click();
  expect(await settled(page)).toBe('result');
  const got = await figures(page);
  const want = expected().demo;
  // The demo is synthesised with Math.sin, exp and tanh, which engines round differently in
  // the last place. The meter itself is compared exactly in parity.spec.ts.
  for (const key of ['integrated', 'loudnessRange', 'truePeak', 'samplePeak'] as const) {
    expect(got[key], key).toBeCloseTo(want[key]!, 4);
  }
  await expect(page.locator('.headline')).toHaveText('Spotify will turn this down 4.8 dB.');
  await expect(page.locator('.headline')).toBeFocused();
  await expect(page.locator('#announce')).toHaveText(
    'Measured. Spotify will turn this down 4.8 dB.',
  );
  await expect(page.locator('.platform')).toHaveCount(14);
  await expect(page.locator('.platform[data-target="spotify"] .verdict')).toContainText(
    'Turned down 4.8 dB to \u221214.0 LUFS.',
  );
  await expect(page.locator('.platform[data-target="bandcamp"] .verdict')).toContainText(
    'Played as mastered',
  );
  await expect(page.locator('.platform[data-target="youtube"] .verdict')).toContainText(
    'No published figure',
  );
  await expect(page.locator('.meaning')).toContainText('louder than the \u221214 LUFS Spotify');
  await expectNoSidewaysScroll(page);
  await shoot(page, info, 'demo-light');
});

test('the chart has a picture, a sentence, a keyboard reading and a table', async ({ page }) => {
  await page.getByRole('button', { name: 'Try the demo' }).click();
  expect(await settled(page)).toBe('result');
  const plot = page.getByRole('img', { name: 'Chart of loudness over time' });
  await expect(plot).toBeVisible();
  await expect(plot.locator('path.line')).toHaveCount(2);
  await expect(page.locator('#chart-summary')).toContainText(
    /Short-term loudness runs from \u221212\.\d to \u22126\.\d LUFS\. The loudest three seconds end at 0:2\d/,
  );
  await expect(page.locator('.legend li')).toHaveText(['Short-term, 3 s', 'Momentary, 0.4 s']);

  const slider = page.getByRole('slider', { name: 'Read the curve at' });
  const readout = page.locator('.chart-readout');
  await slider.focus();
  const before = await readout.textContent();
  await page.keyboard.press('Home');
  await expect(readout).toHaveText('0:00: short-term n/a, momentary n/a');
  await page.keyboard.press('End');
  await expect(readout).toHaveText(
    /^0:24: short-term \u2212\d+\.\d LUFS, momentary \u2212\d+\.\d LUFS$/,
  );
  expect(before).not.toBe('');
  await expect(slider).toHaveAttribute('aria-valuetext', /^0:24: short-term/);

  await page.getByText('The same curve as a table').click();
  const rows = page.locator('.chart-table tbody tr');
  await expect(rows).toHaveCount(8);
  await expect(rows.first().locator('th')).toHaveText('0:00 to 0:03');
});

test('copy as text gives the report the server would print', async ({ page, context }, info) => {
  const chromium = engine(info).name === 'chromium';
  if (chromium) await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.getByRole('button', { name: 'Try the demo' }).click();
  expect(await settled(page)).toBe('result');
  await page.getByRole('button', { name: 'Copy as text' }).click();
  const status = page.locator('.copied');
  await expect(status).toHaveText(/Copied\.|Could not reach the clipboard/);
  // Whether or not this engine lets a headless page at the clipboard, the text exists.
  const text = chromium
    ? await page.evaluate(() => navigator.clipboard.readText())
    : await page.locator('.report-text').inputValue();
  expect(text).toContain('Synthetic demo');
  expect(text).toMatch(/Integrated loudness {3}\u22129\.2 LUFS/);
  expect(text).toMatch(/True peak {13}\u22120\.40 dBTP {2}\(4x oversampled\)/);
  expect(text).toMatch(/Spotify \(Normal\) +Turned down 4\.8 dB to \u221214\.0 LUFS\./);
  expect(text).toContain('Over time: Short-term loudness runs from');
});

test('nothing about the file goes in the URL, the title or storage', async ({ page }) => {
  const before = page.url();
  const title = await page.title();
  expect(await give(page, 'master-44k-16.wav')).toBe('result');
  expect(page.url()).toBe(before);
  expect(await page.title()).toBe(title);
  const kept = await page.evaluate(() => ({
    local: localStorage.length,
    session: sessionStorage.length,
    cookie: document.cookie,
    history: history.length,
  }));
  expect(kept).toMatchObject({ local: 0, session: 0, cookie: '' });
});

test('a file dropped on the page is measured', async ({ page }) => {
  await page.evaluate(() => {
    // 0.5 s of a 16-bit mono tone, built here so the drop carries a real File.
    const rate = 44_100;
    const frames = rate / 2;
    const bytes = new DataView(new ArrayBuffer(44 + frames * 2));
    const text = (at: number, value: string): void => {
      for (let i = 0; i < value.length; i++) bytes.setUint8(at + i, value.charCodeAt(i));
    };
    text(0, 'RIFF');
    bytes.setUint32(4, 36 + frames * 2, true);
    text(8, 'WAVEfmt ');
    bytes.setUint32(16, 16, true);
    bytes.setUint16(20, 1, true);
    bytes.setUint16(22, 1, true);
    bytes.setUint32(24, rate, true);
    bytes.setUint32(28, rate * 2, true);
    bytes.setUint16(32, 2, true);
    bytes.setUint16(34, 16, true);
    text(36, 'data');
    bytes.setUint32(40, frames * 2, true);
    for (let i = 0; i < frames; i++) {
      bytes.setInt16(
        44 + i * 2,
        Math.round(8192 * Math.sin((2 * Math.PI * 1000 * i) / rate)),
        true,
      );
    }
    const transfer = new DataTransfer();
    transfer.items.add(new File([bytes], 'dropped <b>tone</b>.wav', { type: 'audio/wav' }));
    for (const type of ['dragenter', 'dragover', 'drop']) {
      window.dispatchEvent(
        new DragEvent(type, { dataTransfer: transfer, bubbles: true, cancelable: true }),
      );
    }
  });
  expect(await settled(page)).toBe('result');
  // The name is shown as text. It is never parsed as HTML.
  await expect(page.locator('.file-name')).toHaveText('dropped <b>tone</b>.wav');
  await expect(page.locator('.file-name b')).toHaveCount(0);
  await expect(page.locator('.file-line')).toContainText('wav, pcm_s16le, 44100 Hz, mono, 0:01');
  expect((await figures(page)).samplePeak).toBeCloseTo(-12.04, 1);
});

test('things that are not audio are refused in words', async ({ page }, info) => {
  for (const name of ['notes.txt', 'picture.png', 'garbage.mp3']) {
    expect(await give(page, name), name).toBe('error');
    await expect(page.locator('#status-text')).toHaveText(
      'That does not look like an audio file, and the browser could not decode it.',
    );
    await expect(page.locator('#result')).toBeHidden();
  }
  await expect(page.locator('#announce')).toHaveText(/does not look like an audio file/);
  await expectAxeClean(page, 'after a refusal');
  await shoot(page, info, 'refused-light');

  expect(await give(page, 'empty.wav')).toBe('error');
  await expect(page.locator('#status-text')).toHaveText('That file is empty.');

  expect(await give(page, 'corrupt.flac')).toBe('error');
  await expect(page.locator('#status-text')).toHaveText(
    /could not decode that FLAC file|damaged or cut short, so I have not measured it/,
  );

  // And the page still works afterwards.
  expect(await give(page, 'master-44k-24.wav')).toBe('result');
  await expect(page.locator('#status')).toBeHidden();
});

test('a file at a rate the meter does not take is resampled, and the page says so', async ({
  page,
}) => {
  expect(await give(page, 'tone-8k.wav')).toBe('result');
  await expect(page.locator('.notes')).toContainText(
    'The file is at 8000 Hz, which this page cannot measure directly in this browser, so the ' +
      'browser resampled it to 48000 Hz first.',
  );
  await expect(page.locator('.file-line')).toContainText('48000 Hz');
  // A 440 Hz tone at -20 dBFS peak, in both channels.
  const got = await figures(page);
  expect(got.samplePeak).toBeCloseTo(-20, 1);
  expect(got.truePeak).toBeCloseTo(-20, 1);
});

test('silence and a quiet file get sensible words', async ({ page }) => {
  expect(await give(page, 'silence.wav')).toBe('result');
  await expect(page.locator('.headline')).toHaveText('There is nothing here to measure.');
  await expect(page.locator('.platform')).toHaveCount(0);
  await expect(page.locator('.over-time')).toBeHidden();

  expect(await give(page, 'quiet.wav')).toBe('result');
  const want = expected().server['quiet.wav']!;
  expect((await figures(page)).integrated).toBeCloseTo(want.integrated!, 2);
  // -37.9 LUFS with a true peak of -28.2 dBTP: Spotify has 27 dB of headroom and wants 23.9.
  await expect(page.locator('.headline')).toHaveText('Spotify will turn this up 23.9 dB.');
  await expect(page.locator('.platform[data-target="apple_music"] .verdict')).toContainText(
    'not documented',
  );
});

test('5.1 is weighted as 5.1, and says the layout is assumed', async ({ page }) => {
  expect(await give(page, 'surround-51.wav')).toBe('result');
  const want = expected().server['surround-51.wav']!;
  const got = await figures(page);
  expect(got.integrated).toBeCloseTo(want.integrated!, 2);
  await expect(page.locator('.notes')).toContainText(
    'Channel layout assumed from the channel count: 5.1 (L R C LFE Ls Rs).',
  );
});

test('the keyboard reaches everything, in order', async ({ page }, info) => {
  test.skip(
    engine(info).name === 'webkit',
    'Tab skips links in WebKit unless a macOS setting is on',
  );
  const focused = (): Promise<string> =>
    page.evaluate(() => {
      const node = document.activeElement;
      return node ? `${node.tagName.toLowerCase()}${node.id ? `#${node.id}` : ''}` : '';
    });
  await page.keyboard.press('Tab');
  await expect(page.locator('.skip')).toBeFocused();
  const order: string[] = [];
  for (let i = 0; i < 6; i++) {
    await page.keyboard.press('Tab');
    order.push(await focused());
  }
  expect(order).toEqual(['a', 'a', 'a', 'input#file', 'button#demo', 'summary']);

  await page.locator('#file').focus();
  const chooser = page.waitForEvent('filechooser');
  await page.keyboard.press(engine(info).name === 'firefox' ? 'Space' : 'Enter');
  await (await chooser).setFiles([]);

  await page.locator('#demo').focus();
  await page.keyboard.press('Enter');
  expect(await settled(page)).toBe('result');
  await expect(page.locator('.headline')).toBeFocused();
});

for (const scheme of ['light', 'dark'] as const) {
  test(`axe finds nothing, ${scheme}`, async ({ page }, info) => {
    // Reduced motion, so no colour is caught half way through a transition.
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
    await expectAxeClean(page, 'before a file');
    await shoot(page, info, `start-${scheme}`);

    await page.getByRole('button', { name: 'Try the demo' }).click();
    expect(await settled(page)).toBe('result');
    // Open everything that can be opened, so its contents are checked too.
    await page.evaluate(() => {
      for (const details of document.querySelectorAll('details')) details.open = true;
    });
    await expectAxeClean(page, 'with a result and every disclosure open');
    await expectNoSidewaysScroll(page);
    await shoot(page, info, `demo-open-${scheme}`);

    const paper = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    expect(paper).toBe(scheme === 'dark' ? 'rgb(23, 22, 20)' : 'rgb(251, 250, 247)');
  });
}

test('the page asks the network for four files and then nothing', async ({
  page,
  baseURL,
}, info) => {
  const requests: { url: string; afterLoad: boolean }[] = [];
  const violations: string[] = [];
  let loaded = false;
  const fresh = await page.context().newPage();
  // Two records. `requests` is everything the page so much as tried to start. `sent` is what
  // got as far as the network: a request the policy refuses is never offered to this route.
  const sent: string[] = [];
  await fresh.route('**/*', async (route) => {
    sent.push(route.request().url());
    await route.continue();
  });
  fresh.on('request', (request) => requests.push({ url: request.url(), afterLoad: loaded }));
  fresh.on('websocket', (socket) => requests.push({ url: socket.url(), afterLoad: loaded }));
  await fresh.exposeFunction('reportViolation', (directive: string) => violations.push(directive));
  await fresh.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (event) => {
      void (window as unknown as { reportViolation(d: string): Promise<void> }).reportViolation(
        `${event.violatedDirective} ${event.blockedURI}`,
      );
    });
  });
  await fresh.goto('./', { waitUntil: 'networkidle' });
  loaded = true;

  // Use every feature: the demo, a file, the chart, the copy button, a refusal.
  await fresh.getByRole('button', { name: 'Try the demo' }).click();
  expect(await settled(fresh)).toBe('result');
  expect(await give(fresh, 'master-44k-16.wav')).toBe('result');
  await fresh.getByRole('slider').focus();
  await fresh.keyboard.press('ArrowLeft');
  await fresh.getByRole('button', { name: 'Copy as text' }).click();
  expect(await give(fresh, 'notes.txt')).toBe('error');
  expect(await give(fresh, 'master-44k-24.wav')).toBe('result');
  await fresh.waitForTimeout(500);

  const site = new URL(baseURL!);
  const names = requests.map((r) => new URL(r.url).pathname.replace(site.pathname, ''));
  expect(
    requests.filter((r) => r.afterLoad),
    'requests after the page loaded',
  ).toEqual([]);
  expect(requests.every((r) => r.url.startsWith(site.href))).toBe(true);
  expect(names.map((n) => n.replace(/\.[0-9a-f]{10}\./, '.')).sort()).toEqual([
    '',
    'main.js',
    'styles.css',
    'worker.js',
  ]);
  // Ordinary use trips no policy.
  expect(violations).toEqual([]);

  // And the policy is not decoration: the page cannot reach out even if it tries.
  const attempts = await fresh.evaluate(async () => {
    const tried: Record<string, string> = {};
    try {
      await fetch('https://example.com/collect', { method: 'POST', body: 'x' });
      tried.fetch = 'sent';
    } catch {
      tried.fetch = 'blocked';
    }
    tried.beacon = navigator.sendBeacon('https://example.com/collect', 'x') ? 'queued' : 'blocked';
    tried.image = await new Promise<string>((resolve) => {
      const image = new Image();
      image.onload = () => {
        resolve('loaded');
      };
      image.onerror = () => {
        resolve('blocked');
      };
      image.src = 'https://example.com/pixel.gif';
    });
    try {
      new WebSocket('wss://example.com/socket');
      tried.socket = 'opened';
    } catch {
      tried.socket = 'blocked';
    }
    return tried;
  });
  await fresh.waitForTimeout(500);
  expect(attempts.fetch).toBe('blocked');
  expect(attempts.image).toBe('blocked');
  expect(
    sent.filter((url) => !url.startsWith(site.href)),
    'requests that left the page',
  ).toEqual([]);
  expect(sent).toHaveLength(4);
  expect(violations.some((v) => v.startsWith('connect-src'))).toBe(true);
  expect(violations.some((v) => v.startsWith('img-src'))).toBe(true);

  const policy = await fresh
    .locator('meta[http-equiv="Content-Security-Policy"]')
    .getAttribute('content');
  expect(policy).toContain("default-src 'none'");
  expect(policy).toContain("connect-src 'none'");
  expect(policy).not.toContain('unsafe');
  expect(await fresh.locator('script:not([src]), style, [style], [onclick]').count()).toBe(0);

  mkdirSync(SHOTS, { recursive: true });
  writeFileSync(
    path.join(SHOTS, `${info.project.name}-network.json`),
    JSON.stringify({ requests, sent, violations, attempts, policy }, null, 2),
  );
  await fresh.close();
});
