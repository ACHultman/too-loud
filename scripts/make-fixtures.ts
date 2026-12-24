/**
 * Regenerates test/fixtures/*.flac. Needs ffmpeg; the committed files were
 * made with it so the test suite does not.
 *
 * Each fixture is synthesised here, then encoded with settings chosen to
 * reach a different corner of the FLAC format. None of it is recorded audio.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { encodeWav, noise, type Signal } from '../test/signals.ts';

const out = path.join(import.meta.dirname, '..', 'test', 'fixtures');
const temp = mkdtempSync(path.join(os.tmpdir(), 'too-loud-fixtures-'));

/** A quarter second each of silence, tone, loud noise and a decaying chord. */
function material(sampleRate: number, channels: number): Signal {
  const part = Math.round(sampleRate / 4);
  const length = part * 4;
  const hiss = noise(length, 42);
  return Array.from({ length: channels }, (_, c) => {
    const x = new Float64Array(length);
    for (let i = part; i < length; i++) {
      const t = i / sampleRate;
      if (i < 2 * part) {
        x[i] = 0.5 * Math.sin(2 * Math.PI * 440 * t + c);
      } else if (i < 3 * part) {
        x[i] = 0.9 * hiss[(i + c * 977) % length]!;
      } else {
        const decay = Math.exp(-6 * (t - 0.75));
        x[i] =
          decay *
          (0.3 * Math.sin(2 * Math.PI * 220 * t) +
            0.3 * Math.sin(2 * Math.PI * (277 + 3 * c) * t) +
            0.2 * Math.sin(2 * Math.PI * 330 * t));
      }
    }
    return x;
  });
}

interface Fixture {
  name: string;
  sampleRate: number;
  channels: number;
  wav: 'pcm16' | 'pcm24' | 'float32';
  /** Quantise to 16 bits inside a 24-bit file, to produce FLAC "wasted bits". */
  coarse?: boolean;
  args: string[];
}

const fixtures: Fixture[] = [
  // Fixed predictors only, independent channels.
  {
    name: 's16-stereo-44k-fixed',
    sampleRate: 44_100,
    channels: 2,
    wav: 'pcm16',
    args: ['-compression_level', '0'],
  },
  // LPC with stereo decorrelation: the common case.
  {
    name: 's16-stereo-44k-lpc',
    sampleRate: 44_100,
    channels: 2,
    wav: 'pcm16',
    args: ['-compression_level', '8'],
  },
  {
    name: 's24-stereo-48k-lpc',
    sampleRate: 48_000,
    channels: 2,
    wav: 'pcm24',
    args: ['-compression_level', '12', '-sample_fmt', 's32'],
  },
  {
    name: 's24-mono-96k',
    sampleRate: 96_000,
    channels: 1,
    wav: 'pcm24',
    args: ['-compression_level', '5', '-sample_fmt', 's32'],
  },
  {
    name: 's24-wasted-bits',
    sampleRate: 48_000,
    channels: 2,
    wav: 'pcm24',
    coarse: true,
    args: ['-compression_level', '5', '-sample_fmt', 's32'],
  },
  // 32 bits per sample: the side channel of a stereo pair needs 33.
  {
    name: 's32-stereo-48k-lpc',
    sampleRate: 48_000,
    channels: 2,
    wav: 'float32',
    args: [
      '-compression_level',
      '8',
      '-sample_fmt',
      's32',
      '-bits_per_raw_sample',
      '32',
      '-strict',
      'experimental',
    ],
  },
  // The largest block size the frame header can name directly, and an odd one it cannot.
  {
    name: 's16-mono-96k-block-32768',
    sampleRate: 96_000,
    channels: 1,
    wav: 'pcm16',
    args: ['-compression_level', '5', '-frame_size', '32768'],
  },
  {
    name: 's16-stereo-44k-block-1000',
    sampleRate: 44_100,
    channels: 2,
    wav: 'pcm16',
    args: ['-compression_level', '5', '-frame_size', '1000'],
  },
  {
    name: 's16-5.1-48k',
    sampleRate: 48_000,
    channels: 6,
    wav: 'pcm16',
    args: ['-compression_level', '5'],
  },
];

for (const fixture of fixtures) {
  const signal = material(fixture.sampleRate, fixture.channels);
  if (fixture.coarse) {
    for (const channel of signal) {
      for (let i = 0; i < channel.length; i++) channel[i] = Math.round(channel[i]! * 32768) / 32768;
    }
  }
  const wav = path.join(temp, `${fixture.name}.wav`);
  writeFileSync(wav, encodeWav(signal, fixture.sampleRate, fixture.wav));
  execFileSync('ffmpeg', [
    '-nostdin',
    '-hide_banner',
    '-v',
    'error',
    '-y',
    '-i',
    wav,
    '-c:a',
    'flac',
    ...fixture.args,
    '-map_metadata',
    '-1',
    '-fflags',
    '+bitexact',
    '-flags:a',
    '+bitexact',
    path.join(out, `${fixture.name}.flac`),
  ]);
  console.log(`wrote ${fixture.name}.flac`);
}
rmSync(temp, { recursive: true });
