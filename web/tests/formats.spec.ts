import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { engine, expected, figures, give, SHOTS } from './helpers.ts';

/**
 * Each format, through the page, beside what the MCP server's own path reads
 * from the same file: its native decoders for WAV, AIFF and FLAC, ffmpeg for
 * the rest.
 *
 * `everywhere` formats must decode in all three engines. The others decode in
 * some builds and not in others (Playwright's Chromium on Linux has no AAC;
 * only WebKit reads ALAC and AIFF), so for those the test accepts either a
 * reading inside the tolerance or a refusal in words, and writes down which.
 * The matrix lands in test-results/screenshots/<project>-formats.json.
 */
interface Format {
  file: string;
  what: string;
  everywhere: boolean;
  /** Largest difference from the server allowed: [integrated LU, range LU, true peak dB]. */
  tolerance: [number, number, number];
  /** The page must say the audio was not resampled: its rate, as decoded. */
  rate: number;
}

// Lossless formats decode to the same integers everywhere, so the figures agree
// to rounding: Chrome and Firefox scale 16-bit samples a hair differently
// (0.0003 dB). Lossy decoders are different programs and agree to hundredths.
const LOSSLESS: [number, number, number] = [0.001, 0.001, 0.001];
const LOSSY: [number, number, number] = [0.03, 0.05, 0.1];

const FORMATS: Format[] = [
  {
    file: 'master-44k-16.wav',
    what: 'WAV, 16-bit',
    everywhere: true,
    tolerance: LOSSLESS,
    rate: 44_100,
  },
  {
    file: 'master-44k-24.wav',
    what: 'WAV, 24-bit',
    everywhere: true,
    tolerance: LOSSLESS,
    rate: 44_100,
  },
  {
    file: 'master-48k-f32.wav',
    what: 'WAV, 32-bit float, 48 kHz',
    everywhere: true,
    tolerance: LOSSLESS,
    rate: 48_000,
  },
  {
    file: 'master-96k-24.wav',
    what: 'WAV, 24-bit, 96 kHz',
    everywhere: true,
    tolerance: LOSSLESS,
    rate: 96_000,
  },
  { file: 'master-44k.mp3', what: 'MP3', everywhere: true, tolerance: LOSSY, rate: 44_100 },
  {
    file: 'master-22k.mp3',
    what: 'MP3, 22.05 kHz',
    everywhere: true,
    tolerance: LOSSY,
    rate: 22_050,
  },
  {
    file: 'master-44k-ffmpeg.flac',
    what: 'FLAC',
    everywhere: false,
    tolerance: LOSSLESS,
    rate: 44_100,
  },
  { file: 'master-44k.m4a', what: 'AAC in MP4', everywhere: false, tolerance: LOSSY, rate: 44_100 },
  // Vorbis: the browsers agree with each other and not with ffmpeg about the first
  // block, where this file has its highest peak. Loudness agrees; peak is given room.
  {
    file: 'master-44k.ogg',
    what: 'Ogg Vorbis',
    everywhere: false,
    tolerance: [0.03, 0.05, 1.5],
    rate: 44_100,
  },
  // Opus: WebKit on Linux decodes through GStreamer and reads this file's true peak
  // 0.32 dB away from ffmpeg. Everywhere else it agrees to a millionth.
  {
    file: 'master-44k.opus',
    what: 'Opus',
    everywhere: false,
    tolerance: [0.03, 0.05, 0.5],
    rate: 48_000,
  },
  {
    file: 'master-44k-alac.m4a',
    what: 'Apple Lossless in MP4',
    everywhere: false,
    tolerance: LOSSLESS,
    rate: 44_100,
  },
  { file: 'master-44k.aiff', what: 'AIFF', everywhere: false, tolerance: LOSSLESS, rate: 44_100 },
  {
    file: 'master-44k.flac',
    what: 'FLAC from the test-side encoder',
    everywhere: false,
    tolerance: LOSSLESS,
    rate: 44_100,
  },
];

test('each format, beside the server\u2019s reading of the same file', async ({ page }, info) => {
  test.setTimeout(240_000);
  const want = expected();
  const matrix: Record<string, unknown> = {};
  await page.goto('./');

  for (const format of FORMATS) {
    const server = want.server[format.file];
    if (!want.files[format.file] || !server || server.error) {
      matrix[format.what] = 'no fixture (ffmpeg could not make it here)';
      continue;
    }
    const outcome = await give(page, format.file);
    if (outcome === 'error') {
      const said = (await page.locator('#status-text').textContent()) ?? '';
      expect(format.everywhere, `${format.what} must decode in ${info.project.name}: ${said}`).toBe(
        false,
      );
      expect(said).toMatch(/could not decode that|damaged or cut short|no audio samples/);
      matrix[format.what] = `refused: ${said}`;
      continue;
    }
    const got = await figures(page);
    const difference = {
      integrated: got.integrated! - server.integrated!,
      loudnessRange: got.loudnessRange! - server.loudnessRange!,
      truePeak: got.truePeak! - server.truePeak!,
      samplePeak: got.samplePeak! - server.samplePeak!,
    };
    matrix[format.what] = { decoded: true, difference };
    const [integrated, range, peak] = format.tolerance;
    expect
      .soft(Math.abs(difference.integrated), `${format.what}: integrated`)
      .toBeLessThanOrEqual(integrated);
    expect
      .soft(Math.abs(difference.loudnessRange), `${format.what}: range`)
      .toBeLessThanOrEqual(range);
    expect
      .soft(Math.abs(difference.truePeak), `${format.what}: true peak`)
      .toBeLessThanOrEqual(peak);
    // Decoded at the file's own rate, with no resampling note.
    await expect(page.locator('.file-line')).toContainText(`${format.rate} Hz`);
    await expect(page.locator('#result')).not.toContainText('resampled');
    // The words agree with the server's words when the figures round the same way.
    if (Math.abs(difference.integrated) < 1e-6 && Math.abs(difference.truePeak) < 1e-6) {
      await expect(page.locator('.platform[data-target="spotify"] .verdict')).toHaveText(
        server.spotify!,
      );
    }
  }

  mkdirSync(SHOTS, { recursive: true });
  writeFileSync(
    path.join(SHOTS, `${info.project.name}-formats.json`),
    JSON.stringify(
      { browser: `${engine(info).name} ${page.context().browser()?.version()}`, matrix },
      null,
      2,
    ),
  );
  const line = Object.entries(matrix)
    .map(
      ([what, result]) =>
        `${what}: ${typeof result === 'string' ? result.split(':')[0] : 'decoded'}`,
    )
    .join('; ');
  console.log(`${info.project.name}: ${line}`);
});
