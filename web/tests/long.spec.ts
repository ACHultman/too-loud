import { expect, test } from '@playwright/test';
import { engine, expected, figures, fixture, settled } from './helpers.ts';

/**
 * An hour of audio. Run with TOO_LOUD_LONG_MINUTES=60; without it there is no
 * fixture and the test is skipped, because the decoded audio is 1.2 GB and
 * not every machine that runs the suite has room for three browsers' worth.
 */
const minutes = Number(process.env.TOO_LOUD_LONG_MINUTES ?? 0);

test('an hour-long file is measured without freezing the tab', async ({ page }, info) => {
  test.skip(minutes === 0, 'set TOO_LOUD_LONG_MINUTES to run');
  test.skip(engine(info).phone, 'one size of window is enough for this');
  test.setTimeout(600_000);
  const want = expected();
  // FLAC where the engine reads ffmpeg's FLAC; MP3 otherwise.
  const name = want.files['long.flac'] && engine(info).name !== 'webkit' ? 'long.flac' : 'long.mp3';
  test.skip(!want.files[name], 'ffmpeg is needed to make the long fixture');

  await page.goto('./');
  // Watch the main thread from inside: the longest gap between animation frames.
  await page.evaluate(() => {
    const state = { gap: 0, last: performance.now(), seen: [] as number[] };
    (window as unknown as { watch: typeof state }).watch = state;
    const tick = (): void => {
      const now = performance.now();
      state.gap = Math.max(state.gap, now - state.last);
      state.last = now;
      const progress = document.querySelector<HTMLProgressElement>('#progress');
      if (progress && !progress.hidden && progress.hasAttribute('value'))
        state.seen.push(progress.value);
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });

  const started = Date.now();
  await page.setInputFiles('#file', fixture(name));
  expect(await settled(page, 540_000)).toBe('result');
  const seconds = (Date.now() - started) / 1000;

  const server = want.server[name]!;
  const got = await figures(page);
  expect(Math.abs(got.integrated! - server.integrated!)).toBeLessThan(0.03);
  expect(Math.abs(got.truePeak! - server.truePeak!)).toBeLessThan(0.1);
  await expect(page.locator('.file-line')).toContainText(
    `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')}:00`,
  );

  const watch = await page.evaluate(
    () => (window as unknown as { watch: { gap: number; seen: number[] } }).watch,
  );
  // Progress was shown, and it moved.
  expect(watch.seen.length).toBeGreaterThan(3);
  expect(Math.max(...watch.seen)).toBeGreaterThan(0.5);
  // The tab kept painting. Half a second is generous; a frozen tab would show tens of seconds.
  expect(watch.gap).toBeLessThan(1500);
  console.log(
    `${info.project.name}: ${minutes} min of ${name} in ${seconds.toFixed(1)} s, ` +
      `longest gap between frames ${Math.round(watch.gap)} ms`,
  );
});
