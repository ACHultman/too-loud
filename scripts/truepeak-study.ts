/**
 * How good is the BS.1770 Annex 2 true-peak filter, and what would a better
 * one buy? Prints the table in docs/true-peak.md. `npm run truepeak-study`.
 *
 * Each signal is measured four ways:
 *
 *   Annex 2    the meter this server ships as its default (src/dsp/truepeak.ts)
 *   precise    the opt-in alternative: 8x, 48 taps per phase (same file)
 *   ffmpeg     ffmpeg's ebur128 filter with peak=true, where ffmpeg is installed
 *   reference  the analytic peak where the signal has one, otherwise band-limited
 *              interpolation by FFT zero-padding to 64x around the highest peak
 *
 * The lossy-codec rows also need ffmpeg, to encode and decode.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { toDecibels, TruePeakMeter, type TruePeakMode } from '../src/dsp/truepeak.ts';
import {
  encodeWav,
  interSampleBurst,
  interSampleSine,
  noise,
  type Signal,
} from '../test/signals.ts';
import { loudMaster } from './demo-signal.ts';

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
const dir = mkdtempSync(path.join(os.tmpdir(), 'too-loud-truepeak-'));

function meter(signal: Signal, sampleRate: number, mode: TruePeakMode): number {
  let peak = 0;
  for (const channel of signal) {
    const m = new TruePeakMeter(sampleRate, mode);
    m.process(channel, channel.length);
    const tail = new Float64Array(64);
    m.process(tail, tail.length);
    peak = Math.max(peak, m.truePeak);
  }
  return toDecibels(peak);
}

/** In-place radix-2 FFT; `sign` is -1 forward, +1 inverse (unscaled). */
function fft(re: Float64Array, im: Float64Array, sign: 1 | -1): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j]!, re[i]!];
      [im[i], im[j]] = [im[j]!, im[i]!];
    }
  }
  for (let size = 2; size <= n; size *= 2) {
    const angle = (sign * 2 * Math.PI) / size;
    const wr = Math.cos(angle);
    const wi = Math.sin(angle);
    for (let start = 0; start < n; start += size) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < size / 2; k++) {
        const a = start + k;
        const b = a + size / 2;
        const tr = re[b]! * cr - im[b]! * ci;
        const ti = re[b]! * ci + im[b]! * cr;
        re[b] = re[a]! - tr;
        im[b] = im[a]! - ti;
        re[a]! += tr;
        im[a]! += ti;
        [cr, ci] = [cr * wr - ci * wi, cr * wi + ci * wr];
      }
    }
  }
}

/**
 * The peak of the band-limited waveform through these samples, by zero-padding
 * the spectrum of a window around the largest sample-domain peak. Only the
 * middle half of the window is searched, so the window's edges do not count.
 */
export function referencePeak(signal: Signal, factor = 64, size = 1 << 15): number {
  let best = 0;
  for (const channel of signal) {
    // Candidate locations: the largest readings of the long interpolator.
    const probe = new TruePeakMeter(48_000, 'precise');
    const hop = size / 4;
    const scores: [number, number][] = [];
    for (let start = 0; start < channel.length; start += hop) {
      const before = probe.truePeak;
      probe.process(channel.subarray(start, start + hop), Math.min(hop, channel.length - start));
      scores.push([probe.truePeak > before ? probe.truePeak : 0, start]);
    }
    scores.sort((a, b) => b[0] - a[0]);
    for (const [, start] of scores.slice(0, 6)) {
      const from = Math.max(0, Math.min(channel.length - size, start + hop / 2 - size / 2));
      const re = new Float64Array(size * factor);
      const im = new Float64Array(size * factor);
      const n = Math.min(size, channel.length);
      const lowRe = new Float64Array(size);
      const lowIm = new Float64Array(size);
      lowRe.set(channel.subarray(Math.max(0, from), Math.max(0, from) + n));
      fft(lowRe, lowIm, -1);
      const half = size / 2;
      for (let k = 0; k < half; k++) {
        re[k] = lowRe[k]!;
        im[k] = lowIm[k]!;
        re[re.length - 1 - k] = lowRe[size - 1 - k]!;
        im[im.length - 1 - k] = lowIm[size - 1 - k]!;
      }
      // The Nyquist bin is shared between the two halves.
      re[half] = lowRe[half]! / 2;
      im[half] = lowIm[half]! / 2;
      re[re.length - half] = lowRe[half]! / 2;
      im[im.length - half] = lowIm[half]! / 2;
      fft(re, im, 1);
      const quarter = (size * factor) / 4;
      const whole = n < size;
      for (let i = whole ? 0 : quarter; i < (whole ? re.length : 3 * quarter); i++) {
        const a = Math.abs(re[i]!) / size;
        if (a > best) best = a;
      }
    }
  }
  return toDecibels(best);
}

function ffmpegPeak(signal: Signal, sampleRate: number, name: string): number | null {
  if (!hasFfmpeg) return null;
  const file = path.join(dir, `${name}.wav`);
  writeFileSync(file, encodeWav(signal, sampleRate, 'float32'));
  const run = spawnSync('ffmpeg', [
    '-nostdin',
    '-i',
    file,
    '-af',
    'ebur128=peak=true',
    '-f',
    'null',
    '-',
  ]);
  const summary = run.stderr.toString().split('Summary:').pop() ?? '';
  const match = /Peak:\s+(-?[\d.]+) dBFS/.exec(summary);
  return match ? Number(match[1]) : null;
}

/** Encode with ffmpeg, decode again, and return what came back. */
export function throughCodec(
  signal: Signal,
  sampleRate: number,
  codec: string[],
  ext: string,
): Signal {
  const wav = path.join(dir, `codec-in.wav`);
  const coded = path.join(dir, `coded.${ext}`);
  const back = path.join(dir, 'codec-out.f64');
  writeFileSync(wav, encodeWav(signal, sampleRate, 'pcm24'));
  const quiet = ['-nostdin', '-v', 'error', '-y'];
  execFileSync('ffmpeg', [...quiet, '-i', wav, ...codec, coded]);
  execFileSync('ffmpeg', [...quiet, '-i', coded, '-f', 'f64le', '-c:a', 'pcm_f64le', back]);
  const raw = readFileSync(back);
  const samples = new Float64Array(raw.buffer, raw.byteOffset, raw.length / 8);
  const channels = signal.length;
  return Array.from({ length: channels }, (_, c) =>
    Float64Array.from({ length: samples.length / channels }, (_, i) => samples[i * channels + c]!),
  );
}

function sine(sampleRate: number, frequency: number, amplitude: number, phaseDegrees: number) {
  const x = new Float64Array(sampleRate);
  const phase = (phaseDegrees * Math.PI) / 180;
  for (let n = 0; n < x.length; n++) {
    // A 20 ms raised-cosine fade so the start and stop are not part of the test.
    const edge = Math.min(n, x.length - 1 - n) / (0.02 * sampleRate);
    const gain = edge >= 1 ? 1 : 0.5 - 0.5 * Math.cos(Math.PI * edge);
    x[n] = gain * amplitude * Math.sin((2 * Math.PI * frequency * n) / sampleRate + phase);
  }
  return [x];
}

function main(): void {
  interface Row {
    name: string;
    sampleRate: number;
    signal: Signal;
    /** The true peak in dBTP where it is known in closed form. */
    analytic?: number;
  }

  const ebu = (id: number, divisor: number, amplitude: number, phase: number): Row => ({
    name: `Tech 3341 #${id}: fs/${divisor} sine, ${amplitude.toFixed(2)} FFS, phase ${phase}°`,
    sampleRate: 48_000,
    signal: interSampleSine({ rateDivisor: divisor, amplitude, phaseDegrees: phase }),
    analytic: toDecibels(amplitude),
  });

  const master = loudMaster(20);
  const rows: Row[] = [
    ebu(15, 4, 0.5, 0),
    ebu(16, 4, 0.5, 45),
    ebu(17, 6, 0.5, 60),
    ebu(18, 8, 0.5, 67.5),
    ebu(19, 4, 1.41, 45),
    ...([0, 1, 2, 3] as const).map((offset) => {
      const { signal, oversampledPeak } = interSampleBurst(offset);
      return {
        name: `Tech 3341 #${20 + offset}: inter-sample burst, offset ${offset}`,
        sampleRate: 48_000,
        signal,
        analytic: toDecibels(oversampledPeak),
      };
    }),
    {
      name: '997 Hz sine, 0 dBFS, 48 kHz',
      sampleRate: 48_000,
      signal: sine(48_000, 997, 1, 0),
      analytic: 0,
    },
    {
      name: '11 025 Hz sine (fs/4), 0 dBFS, phase 45°, 44.1 kHz',
      sampleRate: 44_100,
      signal: sine(44_100, 11_025, 1, 45),
      analytic: 0,
    },
    {
      name: '15 kHz sine, 0 dBFS, 48 kHz',
      sampleRate: 48_000,
      signal: sine(48_000, 15_000, 1, 30),
      analytic: 0,
    },
    {
      name: '19 kHz sine, 0 dBFS, 48 kHz',
      sampleRate: 48_000,
      signal: sine(48_000, 19_000, 1, 30),
      analytic: 0,
    },
    {
      name: '20 kHz sine, 0 dBFS, 44.1 kHz',
      sampleRate: 44_100,
      signal: sine(44_100, 20_000, 1, 30),
      analytic: 0,
    },
    {
      name: '24 kHz sine (fs/4), 0 dBFS, phase 45°, 96 kHz',
      sampleRate: 96_000,
      signal: sine(96_000, 24_000, 1, 45),
      analytic: 0,
    },
    {
      name: 'Clipped synthetic master (the demo file), 44.1 kHz',
      sampleRate: 44_100,
      signal: master,
    },
    {
      name: 'White noise at full scale, 48 kHz',
      sampleRate: 48_000,
      signal: [noise(48_000 * 5, 3).map((v) => v * 0.999)],
    },
  ];
  if (hasFfmpeg) {
    rows.push(
      {
        name: 'The master after MP3 at 128 kbit/s',
        sampleRate: 44_100,
        signal: throughCodec(master, 44_100, ['-c:a', 'libmp3lame', '-b:a', '128k'], 'mp3'),
      },
      {
        name: 'The master after AAC at 128 kbit/s',
        sampleRate: 44_100,
        signal: throughCodec(master, 44_100, ['-c:a', 'aac', '-b:a', '128k'], 'm4a'),
      },
    );
  }

  const show = (value: number | null): string =>
    value === null ? 'n/a' : `${value >= 0 ? '+' : ''}${value.toFixed(2)}`;
  const delta = (value: number | null, reference: number): string =>
    value === null ? 'n/a' : `${show(value)} (${show(value - reference)})`;

  console.log(
    '| Signal | Reference | Annex 2 (error) | precise (error) | ffmpeg (error) | Sample peak |',
  );
  console.log('| --- | --- | --- | --- | --- | --- |');
  try {
    rows.forEach((row, index) => {
      const reference = row.analytic ?? referencePeak(row.signal);
      const samplePeak = toDecibels(
        Math.max(...row.signal.map((c) => c.reduce((m, v) => Math.max(m, Math.abs(v)), 0))),
      );
      console.log(
        `| ${row.name} | ${show(reference)}${row.analytic === undefined ? ' (64x FFT)' : ''} | ` +
          `${delta(meter(row.signal, row.sampleRate, 'bs1770'), reference)} | ` +
          `${delta(meter(row.signal, row.sampleRate, 'precise'), reference)} | ` +
          `${delta(ffmpegPeak(row.signal, row.sampleRate, `row-${index}`), reference)} | ` +
          `${show(samplePeak)} |`,
      );
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.main) main();
