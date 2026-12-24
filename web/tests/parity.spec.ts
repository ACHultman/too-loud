import { readdirSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { engine, expected, fixture } from './helpers.ts';

/**
 * The same samples, the same numbers.
 *
 * The EBU synthetic cases are written out as raw 32-bit floats, measured in
 * Node by the Analyzer the MCP server uses, and then handed to the page's own
 * built worker in each browser, in the chunks the page would send. Every
 * figure has to agree to twelve significant digits.
 *
 * It is not bit-for-bit across engines and cannot be: the meter calls
 * Math.log10, tan and atan, which V8, SpiderMonkey and JavaScriptCore are each
 * allowed to round differently in the last place.
 */
test('the browser build reads the EBU synthetic cases as Node does', async ({ page }, info) => {
  test.skip(engine(info).phone, 'the meter does not depend on the size of the window');
  test.skip(!!process.env.TOO_LOUD_SITE_URL, 'needs the local build to find the worker script');
  test.setTimeout(300_000);
  const site = path.join(import.meta.dirname, '..', '..', 'site');
  const workerScript = readdirSync(site).find((name) => /^worker\.[0-9a-f]+\.js$/.test(name));
  expect(workerScript).toBeDefined();

  await page.goto('./');
  // A file input of the test's own, so megabytes of floats reach the page as a File.
  await page.evaluate(() => {
    const input = document.createElement('input');
    input.type = 'file';
    input.id = 'parity-input';
    document.body.append(input);
  });

  const cases = expected().cases;
  expect(cases.length).toBeGreaterThanOrEqual(29);
  let worst = 0;
  for (const want of cases) {
    await page.setInputFiles('#parity-input', fixture(want.file));
    const got = await page.evaluate(
      async ({ workerScript, sampleRate, channels, frames }) => {
        const file = document.querySelector<HTMLInputElement>('#parity-input')!.files![0]!;
        const planar = new Float32Array(await file.arrayBuffer());
        const worker = new Worker(workerScript);
        const done = new Promise<{
          measurement: Record<string, unknown>;
          series: Record<string, number>;
        }>((resolve, reject) => {
          worker.onmessage = (event: MessageEvent) => {
            const message = event.data as {
              type: string;
              message?: string;
              measurement: Record<string, unknown>;
              series: { hopSeconds: number; momentary: Float32Array; shortTerm: Float32Array };
            };
            if (message.type === 'error') reject(new Error(message.message));
            if (message.type !== 'done') return;
            const sum = (values: Float32Array): number => {
              let total = 0;
              for (const v of values) if (Number.isFinite(v)) total += v;
              return total;
            };
            resolve({
              measurement: message.measurement,
              series: {
                hopSeconds: message.series.hopSeconds,
                momentaryCount: message.series.momentary.length,
                shortTermCount: message.series.shortTerm.length,
                momentarySum: sum(message.series.momentary),
                shortTermSum: sum(message.series.shortTerm),
              },
            });
          };
        });
        worker.postMessage({ type: 'start', job: 1, sampleRate, channels });
        for (let start = 0; start < frames; start += 131_072) {
          const count = Math.min(131_072, frames - start);
          const chunk = Array.from({ length: channels }, (_, c) =>
            planar.slice(c * frames + start, c * frames + start + count),
          );
          worker.postMessage(
            { type: 'chunk', job: 1, channels: chunk, frames: count },
            chunk.map((channel) => channel.buffer),
          );
        }
        worker.postMessage({ type: 'finish', job: 1 });
        const result = await done;
        worker.terminate();
        return result;
      },
      {
        workerScript: workerScript!,
        sampleRate: want.sampleRate,
        channels: want.channels,
        frames: want.frames,
      },
    );

    const compare = (a: unknown, b: unknown, where: string): void => {
      if (typeof a === 'number' && typeof b === 'number') {
        const scale = Math.max(1, Math.abs(a), Math.abs(b));
        const error = Math.abs(a - b) / scale;
        worst = Math.max(worst, error);
        expect(error, `${want.id} ${where}: browser ${b}, Node ${a}`).toBeLessThan(1e-12);
      } else if (Array.isArray(a) && Array.isArray(b)) {
        expect(b.length, `${want.id} ${where}`).toBe(a.length);
        a.forEach((value, index) => {
          compare(value, b[index], `${where}[${index}]`);
        });
      } else {
        expect(b, `${want.id} ${where}`).toEqual(a);
      }
    };
    for (const [key, value] of Object.entries(want.measurement)) {
      compare(value, got.measurement[key], key);
    }
    for (const [key, value] of Object.entries(want.series)) {
      // The curves cross the wire as 32-bit floats; their sums agree to that precision.
      if (key.endsWith('Sum')) expect(got.series[key]).toBeCloseTo(value, 2);
      else expect(got.series[key], `${want.id} ${key}`).toBe(value);
    }
  }
  console.log(
    `${info.project.name}: ${cases.length} cases, largest relative difference from Node ${worst.toExponential(2)}`,
  );
  info.annotations.push({
    type: 'largest relative difference',
    description: worst.toExponential(2),
  });
});
