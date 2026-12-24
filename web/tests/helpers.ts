import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, type Page, type TestInfo } from '@playwright/test';

export const FIXTURES = path.join(import.meta.dirname, '.fixtures');
export const SHOTS = path.join(import.meta.dirname, '..', '..', 'test-results', 'screenshots');

export interface Figures {
  integrated: number | null;
  loudnessRange: number | null;
  truePeak: number | null;
  samplePeak: number | null;
}

interface ServerReading extends Figures {
  error?: string;
  durationSeconds: number;
  frames: number;
  spotify: string | null;
  format: { container: string; sampleRate: number };
}

export interface Expected {
  ffmpeg: boolean;
  files: Record<string, boolean>;
  server: Record<string, ServerReading>;
  demo: Figures & { maxShortTerm: number; maxMomentary: number };
  cases: {
    id: string;
    file: string;
    sampleRate: number;
    channels: number;
    frames: number;
    measurement: Record<string, unknown>;
    series: Record<string, number>;
  }[];
  dose: { levelDba: number; minutes: number; niosh: number; osha: number; who: number }[];
}

export const expected = (): Expected =>
  JSON.parse(readFileSync(path.join(FIXTURES, 'expected.json'), 'utf8')) as Expected;

export const fixture = (name: string): string => path.join(FIXTURES, name);

/** "chromium", "firefox" or "webkit", and whether this is the phone-sized run. */
export function engine(info: TestInfo): { name: string; phone: boolean } {
  const [name = '', size] = info.project.name.split('-');
  return { name, phone: size === 'phone' };
}

/** Give the page a file and wait for it to say something: a result or a refusal. */
export async function give(
  page: Page,
  name: string,
  timeout = 60_000,
): Promise<'result' | 'error'> {
  await page.setInputFiles('#file', fixture(name));
  return settled(page, timeout);
}

export async function settled(page: Page, timeout = 60_000): Promise<'result' | 'error'> {
  const handle = await page.waitForFunction(
    () => {
      if (document.querySelector('#status.error:not([hidden])')) return 'error';
      const result = document.querySelector<HTMLElement>('#result');
      return result && !result.hidden ? 'result' : false;
    },
    null,
    { timeout },
  );
  return (await handle.jsonValue()) as 'result' | 'error';
}

/** The four headline figures at full precision, from the page's <data value> attributes. */
export async function figures(page: Page): Promise<Figures> {
  const values = await page.locator('#result .figures data').evaluateAll((nodes) =>
    nodes.map((node) => {
      const value = (node as HTMLDataElement).value;
      return value === '' ? null : Number(value);
    }),
  );
  expect(values).toHaveLength(4);
  const [integrated, loudnessRange, truePeak, samplePeak] = values;
  return {
    integrated: integrated ?? null,
    loudnessRange: loudnessRange ?? null,
    truePeak: truePeak ?? null,
    samplePeak: samplePeak ?? null,
  };
}

export async function shoot(page: Page, info: TestInfo, name: string): Promise<void> {
  mkdirSync(SHOTS, { recursive: true });
  const file = path.join(SHOTS, `${info.project.name}-${name}.png`);
  try {
    await page.screenshot({ path: file, fullPage: true });
  } catch {
    // A long page at a phone's three device pixels per CSS pixel can pass the
    // 32,767-pixel limit some engines have. One pixel per CSS pixel then.
    await page.screenshot({ path: file, fullPage: true, scale: 'css' });
  }
}

/** The page must never be wider than the window it is in. */
export async function expectNoSidewaysScroll(page: Page): Promise<void> {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow, 'the page is wider than its window').toBeLessThanOrEqual(0);
}
