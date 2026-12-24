/**
 * FLAC corners that ffmpeg's encoder never produces, written by the test
 * suite's own encoder (flac-writer.ts) and decoded back to the same integers.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { measureFile } from '../src/analyze.ts';
import { bufferReader, openFlac } from '../src/audio/flac.ts';
import { UserError } from '../src/audio/types.ts';
import { encodeFlac, type FlacOptions } from './flac-writer.ts';
import { LIMITS, OPEN, scratchDir } from './helpers.ts';
import { noise } from './signals.ts';

const dir = scratchDir();
const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;

type Pcm = number[][];

/** Deterministic integer audio: a tone under noise, different in each channel. */
function material(frames: number, channels: number, bits: number, seed = 5): Pcm {
  const full = 2 ** (bits - 1);
  const hiss = noise(frames * channels, seed);
  return Array.from({ length: channels }, (_, c) =>
    Array.from({ length: frames }, (_, i) => {
      const v = 0.6 * Math.sin((i * (c + 3)) / 40) + 0.35 * hiss[i * channels + c]!;
      // `+ 0` turns a rounded -0 into 0, which is what a decoder returns.
      return Math.max(-full, Math.min(full - 1, Math.round(v * full))) + 0;
    }),
  );
}

/**
 * Where two decodes first differ, or null. `assert.deepEqual` would do, but on
 * a mismatch it tries to diff half a million numbers and never comes back.
 */
function firstDifference(actual: Pcm, expected: Pcm): string | null {
  if (actual.length !== expected.length) return `${actual.length} channels, not ${expected.length}`;
  for (let c = 0; c < expected.length; c++) {
    const a = actual[c]!;
    const e = expected[c]!;
    if (a.length !== e.length) return `channel ${c}: ${a.length} samples, not ${e.length}`;
    for (let i = 0; i < e.length; i++) {
      if (a[i] !== e[i]) return `channel ${c}, sample ${i}: ${a[i]}, not ${e[i]}`;
    }
  }
  return null;
}

const quiet32 = (frames: number, seed: number): number[] =>
  material(frames, 1, 32, seed)[0]!.map((v) => Math.round(v / 16) + 0);

async function decode(file: Buffer): Promise<{ pcm: Pcm; bits: number; notes: string[] }> {
  const source = await openFlac(bufferReader(file));
  const bits = source.format.bitsPerSample!;
  const pcm: Pcm = Array.from({ length: source.format.channels }, () => []);
  for await (const block of source.blocks()) {
    block.channels.forEach((channel, c) => {
      for (let i = 0; i < block.frames; i++) pcm[c]!.push(channel[i]! * 2 ** (bits - 1));
    });
  }
  return { pcm, bits, notes: source.notes };
}

/** What ffmpeg makes of the same file, as integers at the stream's bit depth. */
function ffmpegDecode(file: Buffer, channels: number, bits: number): Pcm {
  const run = spawnSync(
    'ffmpeg',
    ['-nostdin', '-v', 'error', '-f', 'flac', '-i', 'pipe:0', '-f', 'f64le', 'pipe:1'],
    { input: file, maxBuffer: 1 << 28 },
  );
  assert.equal(run.status, 0, run.stderr.toString());
  const samples = new Float64Array(run.stdout.buffer, run.stdout.byteOffset, run.stdout.length / 8);
  const pcm: Pcm = Array.from({ length: channels }, () => []);
  samples.forEach((v, i) => pcm[i % channels]!.push(v * 2 ** (bits - 1)));
  return pcm;
}

interface Case {
  name: string;
  /** Left out of the comparison against ffmpeg, with the reason alongside. */
  notFfmpeg?: true;
  pcm: Pcm;
  options: FlacOptions;
}

const fixed = (size: number, order: number): FlacOptions['frames'][number] => ({ size, order });

const cases: Case[] = [
  {
    name: 'variable block sizes, every fixed predictor order',
    pcm: material(6000, 2, 16),
    options: {
      sampleRate: 44_100,
      bitsPerSample: 16,
      variableBlockSize: true,
      frames: [
        fixed(16, 0),
        fixed(1000, 1),
        fixed(1, 0),
        fixed(777, 2),
        fixed(2048, 3),
        fixed(4096, 4),
      ],
    },
  },
  {
    name: 'left-side, side-right and mid-side in one stream',
    pcm: material(3 * 1024, 2, 24),
    options: {
      sampleRate: 48_000,
      bitsPerSample: 24,
      frames: [
        { size: 1024, assignment: 'left-side' },
        { size: 1024, assignment: 'side-right' },
        { size: 1024, assignment: 'mid-side' },
      ],
    },
  },
  {
    name: 'escape-coded residual partitions, including a zero-width one',
    pcm: [[...material(2048, 1, 16)[0]!, ...new Array<number>(2048).fill(0)]],
    options: {
      sampleRate: 48_000,
      bitsPerSample: 16,
      frames: [
        { size: 2048, order: 2, partitionOrder: 2, escape: [0, 3] },
        { size: 2048, order: 0, partitionOrder: 1, escape: [0, 1] },
      ],
    },
  },
  {
    name: '5-bit Rice parameters, one above the 4-bit range',
    pcm: material(1024, 2, 24),
    options: {
      sampleRate: 96_000,
      bitsPerSample: 24,
      frames: [{ size: 1024, order: 0, riceBits: 5, parameter: 20, partitionOrder: 3 }],
    },
  },
  {
    name: 'wasted bits in constant, verbatim and predicted subframes',
    pcm: [
      [...new Array<number>(512).fill(-4096), ...material(1024, 1, 16)[0]!.map((v) => v & ~0xff)],
    ],
    options: {
      sampleRate: 48_000,
      bitsPerSample: 16,
      frames: [
        { size: 512, subframe: 'constant', wasted: 12 },
        { size: 512, subframe: 'verbatim', wasted: 8 },
        { size: 512, order: 1, wasted: 8 },
      ],
    },
  },
  {
    name: '8-bit',
    pcm: material(2000, 2, 8),
    options: { sampleRate: 22_050, bitsPerSample: 8, frames: [{ size: 1000 }] },
  },
  {
    name: '20-bit',
    pcm: material(2000, 1, 20),
    options: { sampleRate: 48_000, bitsPerSample: 20, frames: [{ size: 500, order: 3 }] },
  },
  {
    // RFC 9639 requires every residual to fit in 32 bits, so only the verbatim
    // frame runs rail to rail; the predicted frames sit 24 dB down.
    name: '32-bit at both rails, where the side channel needs 33 bits',
    pcm: [
      [-(2 ** 31), 2 ** 31 - 1, ...material(254, 1, 32, 9)[0]!, ...quiet32(768, 11)],
      [2 ** 31 - 1, -(2 ** 31), ...material(254, 1, 32, 10)[0]!, ...quiet32(768, 12)],
    ],
    options: {
      sampleRate: 48_000,
      bitsPerSample: 32,
      frames: [
        { size: 256, subframe: 'verbatim', assignment: 'left-side' },
        { size: 256, order: 1, assignment: 'mid-side', riceBits: 5 },
        { size: 256, order: 2, assignment: 'side-right', riceBits: 5 },
        { size: 256, order: 0, riceBits: 5 },
      ],
    },
  },
  {
    name: 'megabytes of metadata before the first frame',
    pcm: material(4096, 2, 16),
    options: {
      sampleRate: 44_100,
      bitsPerSample: 16,
      frames: [{ size: 4096 }],
      metadata: [
        [6, Buffer.alloc(3 * 1024 * 1024, 0x55)],
        [1, Buffer.alloc(8192)],
      ],
    },
  },
  {
    // ffmpeg 9.0.1 returns no audio and no error for a frame this size (about
    // 1.5 MB; 2-channel frames of 16 384 samples are fine), so this one is
    // checked by the stream's own MD5 and CRCs only.
    name: 'a single frame larger than the read window',
    notFfmpeg: true,
    pcm: material(65_535, 8, 24),
    options: {
      sampleRate: 48_000,
      bitsPerSample: 24,
      frames: [{ size: 65_535, subframe: 'verbatim' }],
    },
  },
];

for (const { name, pcm, options } of cases) {
  test(`FLAC: ${name}`, async () => {
    const file = encodeFlac(pcm, options);
    const decoded = await decode(file);
    assert.deepEqual(decoded.notes, []);
    assert.equal(firstDifference(decoded.pcm, pcm), null);
  });
}

test(
  'FLAC: ffmpeg decodes the hand-written streams to the same samples',
  { skip: !hasFfmpeg },
  () => {
    for (const { name, pcm, options } of cases.filter((c) => !c.notFfmpeg)) {
      const file = encodeFlac(pcm, options);
      const theirs = ffmpegDecode(file, pcm.length, options.bitsPerSample);
      assert.equal(firstDifference(theirs, pcm), null, name);
    }
  },
);

const streamed: FlacOptions = {
  sampleRate: 48_000,
  bitsPerSample: 16,
  unknownLength: true,
  noMd5: true,
  frames: [{ size: 1152, assignment: 'mid-side' }],
};

test('FLAC: unknown length and no MD5, as a streaming encoder writes it', async () => {
  const pcm = material(1152 * 5, 2, 16);
  const decoded = await decode(encodeFlac(pcm, streamed));
  assert.equal(firstDifference(decoded.pcm, pcm), null);
  assert.match(decoded.notes.join(' '), /no MD5.*CRC/);
});

test('FLAC: a tag appended after a stream of unknown length ends the audio cleanly', async () => {
  const pcm = material(1152 * 2, 2, 16);
  const tag = Buffer.alloc(128);
  tag.write('TAG', 0, 'latin1');
  const decoded = await decode(Buffer.concat([encodeFlac(pcm, streamed), tag]));
  assert.equal(firstDifference(decoded.pcm, pcm), null);
});

test('FLAC: with no MD5 to fall back on, the frame CRCs still catch a flipped bit', async () => {
  const file = encodeFlac(material(1152 * 4, 2, 16), streamed);
  let caught = 0;
  // One flip in a frame header (caught by its CRC-8) and several in frame bodies.
  const firstFrame = 4 + 4 + 34;
  const positions = [firstFrame + 3, 2000, 4001, 8002, file.length - 20];
  for (const position of positions) {
    const damaged = Buffer.from(file);
    damaged[position]! ^= 0x04;
    await assert.rejects(decode(damaged), (error: unknown) => {
      assert.ok(error instanceof UserError, String(error));
      assert.equal(error.code, 'corrupt_file');
      caught++;
      return true;
    });
  }
  assert.equal(caught, positions.length);
});

test('FLAC: an ID3v2 tag with a footer is skipped whole', async () => {
  const pcm = material(2048, 1, 16);
  const tag = Buffer.alloc(10 + 200 + 10);
  tag.write('ID3', 0, 'latin1');
  tag[3] = 4;
  tag[5] = 0x10; // footer present
  tag[8] = 200 >> 7;
  tag[9] = 200 & 0x7f;
  const file = path.join(dir, 'footer.flac');
  writeFileSync(
    file,
    Buffer.concat([
      tag,
      encodeFlac(pcm, { sampleRate: 48_000, bitsPerSample: 16, frames: [{ size: 2048 }] }),
    ]),
  );
  const { format, measurement } = await measureFile(file, OPEN, LIMITS);
  assert.equal(format.container, 'flac');
  assert.equal(measurement.frames, 2048);
});

test('FLAC: a file larger than the read window streams through it', async () => {
  // Verbatim noise: 20 s of 24-bit stereo is about 5.8 MB, several windows long.
  const pcm = material(48_000 * 20, 2, 24);
  const file = path.join(dir, 'long.flac');
  writeFileSync(
    file,
    encodeFlac(pcm, {
      sampleRate: 48_000,
      bitsPerSample: 24,
      frames: [{ size: 4096, subframe: 'verbatim' }],
    }),
  );
  const { measurement, notes } = await measureFile(file, OPEN, LIMITS);
  assert.equal(measurement.frames, 48_000 * 20);
  assert.deepEqual(notes, []);
});
