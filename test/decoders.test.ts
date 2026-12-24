import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { type Measurement, measureFile } from '../src/analyze.ts';
import { readExtended80 } from '../src/audio/aiff.ts';
import { bufferReader, openFlac } from '../src/audio/flac.ts';
import { decodePcm, type PcmLayout } from '../src/audio/pcm.ts';
import { UserError } from '../src/audio/types.ts';
import { encodeAiff, FIXTURES, LIMITS, OPEN, scratchDir } from './helpers.ts';
import { encodeWav, noise, type Signal, tones } from './signals.ts';

const dir = scratchDir();
const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
const withFfmpeg = { ...OPEN, env: process.env };

function write(name: string, bytes: Buffer): string {
  const file = path.join(dir, name);
  writeFileSync(file, bytes);
  return file;
}

async function rejects(promise: Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof UserError, `expected a UserError, got ${String(error)}`);
    assert.equal(error.code, code);
    return true;
  });
}

/** Equal up to the rounding that different block sizes introduce into long sums. */
function sameMeasurement(a: Measurement, b: Measurement): boolean {
  const flat = (m: Measurement): unknown[] => (Object.values(m) as unknown[]).flat();
  const x = flat(a);
  const y = flat(b);
  return (
    x.length === y.length &&
    x.every((value, i) => {
      const other = y[i];
      return typeof value === 'number' && typeof other === 'number'
        ? Math.abs(value - other) < 1e-9
        : value === other;
    })
  );
}

const reference: Signal = tones([{ seconds: 5, dbfs: -20 }]);

test('WAV: 16-bit, 24-bit and float agree on the same signal', async () => {
  const results = await Promise.all(
    (['pcm16', 'pcm24', 'float32'] as const).map((format) =>
      measureFile(write(`tone-${format}.wav`, encodeWav(reference, 48_000, format)), OPEN, LIMITS),
    ),
  );
  assert.deepEqual(
    results.map((r) => r.format.encoding),
    ['pcm_s16le', 'pcm_s24le', 'pcm_f32le'],
  );
  for (const { measurement, format } of results) {
    assert.equal(format.container, 'wav');
    assert.equal(format.sampleRate, 48_000);
    assert.equal(format.channels, 2);
    assert.ok(Math.abs(measurement.durationSeconds - 5) < 1e-9);
    assert.ok(Math.abs(measurement.integrated! - -20) < 0.05, String(measurement.integrated));
    assert.ok(Math.abs(measurement.samplePeak! - -20) < 0.01, String(measurement.samplePeak));
  }
});

test('WAV: 8-bit unsigned is centred on 128', async () => {
  const frames = 48_000;
  const data = Buffer.alloc(frames);
  for (let i = 0; i < frames; i++)
    data[i] = 128 + Math.round(64 * Math.sin((2 * Math.PI * i) / 48));
  const header = Buffer.from(encodeWav([new Float64Array(0)], 48_000, 'pcm16').subarray(0, 44));
  header.writeUInt32LE(36 + frames, 4);
  header.writeUInt32LE(48_000, 28);
  header.writeUInt16LE(1, 32);
  header.writeUInt16LE(8, 34);
  header.writeUInt32LE(frames, 40);
  const { measurement, format } = await measureFile(
    write('u8.wav', Buffer.concat([header, data])),
    OPEN,
    LIMITS,
  );
  assert.equal(format.encoding, 'pcm_u8');
  assert.ok(Math.abs(measurement.samplePeak! - -6.02) < 0.01, String(measurement.samplePeak));
});

test('WAV: WAVE_FORMAT_EXTENSIBLE, odd-sized chunks before the data, and a streamed length', async () => {
  const plain = encodeWav(reference, 48_000, 'pcm24');
  const fmt = Buffer.alloc(8 + 40);
  fmt.write('fmt ', 0, 'latin1');
  fmt.writeUInt32LE(40, 4);
  plain.copy(fmt, 8, 20, 36);
  fmt.writeUInt16LE(0xfffe, 8);
  fmt.writeUInt16LE(22, 24); // cbSize
  fmt.writeUInt16LE(24, 26); // valid bits
  fmt.writeUInt32LE(3, 28); // channel mask
  fmt.writeUInt16LE(1, 32); // sub-format: PCM
  // An odd-sized chunk: 3 bytes of body plus the pad byte.
  const list8 = Buffer.concat([
    Buffer.from('LIST', 'latin1'),
    Buffer.from([3, 0, 0, 0]),
    Buffer.from('abc\0'),
  ]);
  const dataHeader = Buffer.from('data\0\0\0\0', 'latin1'); // length never filled in
  const file = Buffer.concat([plain.subarray(0, 12), fmt, list8, dataHeader, plain.subarray(44)]);
  const { measurement, format } = await measureFile(write('ext.wav', file), OPEN, LIMITS);
  assert.equal(format.bitsPerSample, 24);
  assert.ok(Math.abs(measurement.durationSeconds - 5) < 1e-9);
  assert.ok(Math.abs(measurement.integrated! - -20) < 0.05);
});

test('WAV: compressed audio in a WAV container is refused by name', async () => {
  const adpcm = Buffer.from(encodeWav(reference, 48_000, 'pcm16'));
  adpcm.writeUInt16LE(0x0011, 20);
  await rejects(
    measureFile(write('adpcm.wav', adpcm), { ...OPEN, env: { TOO_LOUD_FFMPEG: 'off' } }, LIMITS),
    'unsupported_format',
  );
});

test('WAV: a truncated file is measured as far as it goes, and says so', async () => {
  const whole = encodeWav(reference, 48_000, 'pcm16');
  const { measurement, notes } = await measureFile(
    write('cut.wav', whole.subarray(0, 44 + 48_000 * 4 * 2 + 3)),
    OPEN,
    LIMITS,
  );
  assert.ok(Math.abs(measurement.durationSeconds - 2) < 1e-9);
  assert.match(notes.join(' '), /ends before its header says/);
});

test('WAV: a header with no audio after it is an empty file', async () => {
  await rejects(
    measureFile(write('empty.wav', encodeWav([new Float64Array(0)], 48_000)), OPEN, LIMITS),
    'empty_file',
  );
});

test('PCM: every sample format decodes bit-for-bit as the general reader does', () => {
  const layouts: PcmLayout[] = [
    { kind: 'uint', bytesPerSample: 1, littleEndian: true },
    ...[1, 2, 3, 4].flatMap((bytesPerSample) =>
      [true, false].map((littleEndian): PcmLayout => ({
        kind: 'int',
        bytesPerSample,
        littleEndian,
      })),
    ),
    ...[4, 8].flatMap((bytesPerSample) =>
      [true, false].map((littleEndian): PcmLayout => ({
        kind: 'float',
        bytesPerSample,
        littleEndian,
      })),
    ),
  ];
  const frames = 1000;
  for (const layout of layouts) {
    const { kind, bytesPerSample: size, littleEndian: le } = layout;
    for (const count of [1, 2, 6]) {
      // Random bytes: every bit pattern, including both rails and float NaNs.
      const bytes = Buffer.from(
        Uint8Array.from(noise(frames * count * size, size * 7 + count), (v) => (v + 1) * 128),
      );
      const decoded = Array.from({ length: count }, () => new Float64Array(frames));
      decodePcm(bytes, layout, decoded, frames);
      for (let i = 0; i < frames; i++) {
        for (let c = 0; c < count; c++) {
          const offset = (i * count + c) * size;
          let expected: number;
          if (kind === 'float') {
            expected =
              size === 4
                ? le
                  ? bytes.readFloatLE(offset)
                  : bytes.readFloatBE(offset)
                : le
                  ? bytes.readDoubleLE(offset)
                  : bytes.readDoubleBE(offset);
            if (!Number.isFinite(expected)) expected = 0;
          } else if (kind === 'uint') {
            expected = (bytes[offset]! - 128) / 128;
          } else {
            const raw = le ? bytes.readIntLE(offset, size) : bytes.readIntBE(offset, size);
            expected = raw / 2 ** (size * 8 - 1);
          }
          assert.ok(
            Object.is(decoded[c]![i], expected),
            `${kind} ${size * 8}-bit ${le ? 'LE' : 'BE'}, ${count} ch, frame ${i}`,
          );
        }
      }
    }
  }
});

/** A RIFF-style chunk: id, little-endian size, body, pad byte if odd. */
function chunk(id: string, body: Buffer, declaredSize = body.length): Buffer {
  const header = Buffer.alloc(8);
  header.write(id, 0, 'latin1');
  header.writeUInt32LE(declaredSize, 4);
  return Buffer.concat([header, body, Buffer.alloc(body.length % 2)]);
}

function riff(magic: string, ...chunks: Buffer[]): Buffer {
  const body = Buffer.concat([Buffer.from('WAVE', 'latin1'), ...chunks]);
  const header = Buffer.alloc(8);
  header.write(magic, 0, 'latin1');
  header.writeUInt32LE(magic === 'RIFF' ? body.length : 0xffffffff, 4);
  return Buffer.concat([header, body]);
}

/** The fmt and data chunks of the 16-bit reference tone, to rearrange. */
function referenceChunks(): { fmt: Buffer; pcm: Buffer } {
  const plain = encodeWav(reference, 48_000, 'pcm16');
  return { fmt: chunk('fmt ', plain.subarray(20, 36)), pcm: plain.subarray(44) };
}

async function measuresAsReference(name: string, file: Buffer): Promise<string> {
  const { measurement, format, notes } = await measureFile(write(name, file), OPEN, LIMITS);
  assert.ok(Math.abs(measurement.durationSeconds - 5) < 1e-9, String(measurement.durationSeconds));
  assert.ok(Math.abs(measurement.integrated! - -20) < 0.05, String(measurement.integrated));
  assert.deepEqual(notes, []);
  return format.container;
}

test('WAV: a data chunk that comes before the fmt chunk', async () => {
  const { fmt, pcm } = referenceChunks();
  // An odd-sized chunk in between, so the walk past the audio has to honour padding too.
  const file = riff('RIFF', chunk('data', pcm), chunk('note', Buffer.from('odd')), fmt);
  assert.equal(await measuresAsReference('data-first.wav', file), 'wav');
});

test('WAV: a data length of 0xFFFFFFFF from a streaming writer means "to the end"', async () => {
  const { fmt, pcm } = referenceChunks();
  const file = riff('RIFF', fmt, chunk('data', pcm, 0xffffffff));
  assert.equal(await measuresAsReference('streamed.wav', file), 'wav');
});

test('WAV: RF64 and BW64 take the data length from ds64', async () => {
  const { fmt, pcm } = referenceChunks();
  const ds64 = Buffer.alloc(28);
  ds64.writeBigUInt64LE(BigInt(pcm.length + 100), 0);
  ds64.writeBigUInt64LE(BigInt(pcm.length), 8);
  ds64.writeBigUInt64LE(BigInt(pcm.length / 4), 16);
  // Something after the audio, which a reader ignoring ds64 would measure as noise.
  const trailer = chunk('junk', Buffer.alloc(4000, 0x7f));
  for (const magic of ['RF64', 'BW64']) {
    const file = riff(magic, chunk('ds64', ds64), fmt, chunk('data', pcm, 0xffffffff), trailer);
    assert.equal(await measuresAsReference(`${magic}.wav`, file), 'wav (RF64)');
  }
});

test('WAV: 32-bit integer and 64-bit float', async () => {
  const frames = 48_000;
  const fmt = (tag: number, bytes: number): Buffer => {
    const body = Buffer.alloc(16);
    body.writeUInt16LE(tag, 0);
    body.writeUInt16LE(1, 2);
    body.writeUInt32LE(48_000, 4);
    body.writeUInt32LE(48_000 * bytes, 8);
    body.writeUInt16LE(bytes, 12);
    body.writeUInt16LE(bytes * 8, 14);
    return chunk('fmt ', body);
  };
  const s32 = Buffer.alloc(frames * 4);
  const f64 = Buffer.alloc(frames * 8);
  for (let i = 0; i < frames; i++) {
    const v = 0.25 * Math.sin((2 * Math.PI * i) / 48);
    s32.writeInt32LE(Math.round(v * 2 ** 31), i * 4);
    f64.writeDoubleLE(v, i * 8);
  }
  const a = await measureFile(
    write('s32.wav', riff('RIFF', fmt(1, 4), chunk('data', s32))),
    OPEN,
    LIMITS,
  );
  const b = await measureFile(
    write('f64.wav', riff('RIFF', fmt(3, 8), chunk('data', f64))),
    OPEN,
    LIMITS,
  );
  assert.equal(a.format.encoding, 'pcm_s32le');
  assert.equal(b.format.encoding, 'pcm_f64le');
  for (const { measurement } of [a, b]) {
    assert.ok(Math.abs(measurement.samplePeak! - -12.04) < 0.01, String(measurement.samplePeak));
  }
  assert.ok(Math.abs(a.measurement.integrated! - b.measurement.integrated!) < 1e-6);
});

test(
  'WAV and AIFF-C holding a codec that is not PCM go to ffmpeg when it is there',
  { skip: !hasFfmpeg },
  async () => {
    const pcm = write('for-codecs.wav', encodeWav(reference, 48_000, 'pcm16'));
    for (const [name, args] of [
      ['adpcm.wav', ['-c:a', 'adpcm_ms']],
      ['mulaw.wav', ['-c:a', 'pcm_mulaw']],
      ['mulaw.aifc', ['-c:a', 'pcm_mulaw', '-f', 'aiff']],
    ] as const) {
      const file = path.join(dir, name);
      execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-y', '-i', pcm, ...args, file]);
      const { format, measurement } = await measureFile(file, withFfmpeg, LIMITS);
      assert.equal(format.decoder, 'ffmpeg', name);
      assert.ok(
        Math.abs(measurement.integrated! - -20) < 0.5,
        `${name}: ${measurement.integrated}`,
      );
      // Without ffmpeg the refusal still names what is in the file.
      await assert.rejects(
        measureFile(file, { ...OPEN, env: { TOO_LOUD_FFMPEG: 'off' } }, LIMITS),
        /compress/,
      );
    }
  },
);

test('AIFF-C: 32-bit float, with the sound chunk ahead of the common chunk', async () => {
  const frames = 48_000;
  const data = Buffer.alloc(8 + frames * 4);
  for (let i = 0; i < frames; i++) {
    data.writeFloatBE(0.5 * Math.sin((2 * Math.PI * i) / 48), 8 + i * 4);
  }
  const comm = Buffer.alloc(18 + 4 + 2);
  comm.writeUInt16BE(1, 0);
  comm.writeUInt32BE(frames, 2);
  comm.writeUInt16BE(32, 6);
  comm.writeUInt16BE(16383 + 15, 8);
  comm.writeBigUInt64BE(BigInt(48_000) << 48n, 10);
  comm.write('fl32', 18, 'latin1');
  const bigChunk = (id: string, body: Buffer): Buffer => {
    const header = Buffer.alloc(8);
    header.write(id, 0, 'latin1');
    header.writeUInt32BE(body.length, 4);
    return Buffer.concat([header, body, Buffer.alloc(body.length % 2)]);
  };
  const body = Buffer.concat([
    Buffer.from('AIFC', 'latin1'),
    bigChunk('FVER', Buffer.from([0xa2, 0x80, 0x51, 0x40])),
    bigChunk('ANNO', Buffer.from('odd')),
    bigChunk('SSND', data),
    bigChunk('COMM', comm),
  ]);
  const form = Buffer.alloc(8);
  form.write('FORM', 0, 'latin1');
  form.writeUInt32BE(body.length, 4);
  const { format, measurement } = await measureFile(
    write('fl32.aifc', Buffer.concat([form, body])),
    OPEN,
    LIMITS,
  );
  assert.equal(format.encoding, 'pcm_f32be');
  assert.equal(format.sampleRate, 48_000);
  assert.equal(measurement.frames, frames);
  assert.ok(Math.abs(measurement.samplePeak! - -6.02) < 0.01, String(measurement.samplePeak));
});

test('AIFF and AIFF-C (sowt) decode to the same thing as WAV', async () => {
  const signal = tones([{ seconds: 3, dbfs: -12 }], { sampleRate: 44_100 });
  const wav = await measureFile(write('a.wav', encodeWav(signal, 44_100, 'pcm16')), OPEN, LIMITS);
  const aiff = await measureFile(write('a.aiff', encodeAiff(signal, 44_100)), OPEN, LIMITS);
  const aifc = await measureFile(write('a.aifc', encodeAiff(signal, 44_100, true)), OPEN, LIMITS);
  assert.equal(aiff.format.container, 'aiff');
  assert.equal(aiff.format.encoding, 'pcm_s16be');
  assert.equal(aifc.format.container, 'aiff (AIFF-C)');
  assert.equal(aifc.format.encoding, 'pcm_s16le');
  for (const other of [aiff, aifc]) {
    assert.equal(other.format.sampleRate, 44_100);
    assert.ok(sameMeasurement(other.measurement, wav.measurement));
  }
});

test('AIFF: 80-bit extended sample rates', () => {
  const buffer = Buffer.alloc(10);
  for (const rate of [8000, 22_050, 44_100, 48_000, 96_000, 192_000]) {
    const exponent = Math.floor(Math.log2(rate));
    buffer.writeUInt16BE(16383 + exponent, 0);
    buffer.writeBigUInt64BE(BigInt(rate * 2 ** (63 - exponent)), 2);
    assert.equal(readExtended80(buffer, 0), rate);
  }
});

const flacFixtures = readdirSync(FIXTURES).filter((name) => name.endsWith('.flac'));

test('FLAC: there are fixtures to test', () => {
  assert.ok(flacFixtures.length >= 9);
});

for (const name of flacFixtures) {
  test(`FLAC: ${name} decodes to audio matching the MD5 in its header`, async () => {
    const source = await openFlac(bufferReader(readFileSync(path.join(FIXTURES, name))));
    let frames = 0;
    let energy = 0;
    // The generator throws at the end if the decoded PCM does not hash to the
    // MD5 the encoder stored, so finishing this loop is the assertion.
    for await (const block of source.blocks()) {
      frames += block.frames;
      for (const channel of block.channels) {
        for (let i = 0; i < block.frames; i++) energy += channel[i]! ** 2;
      }
    }
    assert.equal(frames, source.format.sampleRate);
    assert.ok(energy > 0);
    assert.deepEqual(source.notes, []);
  });
}

test('FLAC: one flipped bit in the audio is caught', async () => {
  const bytes = Buffer.from(readFileSync(path.join(FIXTURES, 's16-stereo-44k-lpc.flac')));
  // Deep in the noise section, where a flipped bit still parses as valid Rice codes.
  let caught = 0;
  for (const position of [40_000, 45_001, 50_003, 55_007]) {
    const damaged = Buffer.from(bytes);
    damaged[position]! ^= 0x10;
    try {
      const source = await openFlac(bufferReader(damaged));
      for await (const block of source.blocks()) assert.ok(block.frames > 0);
    } catch (error) {
      assert.ok(error instanceof UserError);
      assert.equal(error.code, 'corrupt_file');
      caught++;
    }
  }
  assert.equal(caught, 4);
});

test('FLAC: a truncated file is measured as far as it goes, and says so', async () => {
  const bytes = readFileSync(path.join(FIXTURES, 's16-stereo-44k-fixed.flac'));
  const { measurement, notes } = await measureFile(
    write('cut.flac', bytes.subarray(0, Math.floor(bytes.length * 0.6))),
    OPEN,
    LIMITS,
  );
  assert.ok(measurement.frames > 0 && measurement.frames < 44_100);
  assert.match(notes.join(' '), /ends after \d+ of 44100 samples/);
});

test('FLAC: an ID3v2 tag in front is skipped', async () => {
  const bytes = readFileSync(path.join(FIXTURES, 's24-mono-96k.flac'));
  const tag = Buffer.alloc(10 + 300);
  tag.write('ID3', 0, 'latin1');
  tag[3] = 4;
  tag[8] = 300 >> 7;
  tag[9] = 300 & 0x7f;
  const { format } = await measureFile(
    write('tagged.flac', Buffer.concat([tag, bytes])),
    OPEN,
    LIMITS,
  );
  assert.equal(format.container, 'flac');
  assert.equal(format.sampleRate, 96_000);
});

test('FLAC: garbage after the marker is reported as a damaged file', async () => {
  const junk = Buffer.concat([Buffer.from('fLaC', 'latin1'), Buffer.from(noise(4096, 3).buffer)]);
  await rejects(measureFile(write('junk.flac', junk), OPEN, LIMITS), 'corrupt_file');
});

test(
  'FLAC: native decode measures the same as the WAV ffmpeg decodes it to',
  { skip: !hasFfmpeg },
  async () => {
    for (const name of flacFixtures) {
      const flac = path.join(FIXTURES, name);
      const wav = path.join(dir, `${name}.wav`);
      const bits = `pcm_${name.slice(0, 3)}le`;
      execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-y', '-i', flac, '-c:a', bits, wav]);
      const a = await measureFile(flac, OPEN, LIMITS);
      const b = await measureFile(wav, OPEN, LIMITS);
      assert.ok(sameMeasurement(a.measurement, b.measurement), name);
    }
  },
);

test('ffmpeg: an MP3 is decoded, and flagged as lossy', { skip: !hasFfmpeg }, async () => {
  const wav = write(
    'for-mp3.wav',
    encodeWav(tones([{ seconds: 4, dbfs: -14 }], { sampleRate: 44_100 }), 44_100, 'pcm16'),
  );
  const mp3 = path.join(dir, 'tone.mp3');
  execFileSync('ffmpeg', [
    '-nostdin',
    '-v',
    'error',
    '-y',
    '-i',
    wav,
    '-c:a',
    'libmp3lame',
    '-b:a',
    '192k',
    mp3,
  ]);
  const { format, measurement } = await measureFile(mp3, withFfmpeg, LIMITS);
  assert.equal(format.decoder, 'ffmpeg');
  assert.equal(format.encoding, 'mp3');
  assert.equal(format.lossless, false);
  // Whatever the encoder did to the level, ffmpeg's own meter should agree about the result.
  const report = spawnSync('ffmpeg', ['-nostdin', '-i', mp3, '-af', 'ebur128', '-f', 'null', '-']);
  const summary = report.stderr.toString().split('Summary:').pop() ?? '';
  const theirs = Number(/I:\s+(-?[\d.]+) LUFS/.exec(summary)?.[1]);
  assert.ok(
    Math.abs(measurement.integrated! - theirs) < 0.1,
    `${measurement.integrated} vs ${theirs}`,
  );
  assert.ok(Math.abs(measurement.integrated! - -14) < 0.5, String(measurement.integrated));
});

test(
  'ffmpeg: playlists and concat scripts are refused, not followed',
  { skip: !hasFfmpeg },
  async () => {
    const target = write('secret.wav', encodeWav(reference, 48_000, 'pcm16'));
    const playlist = write(
      'list.m3u8',
      Buffer.from(`#EXTM3U\n#EXT-X-TARGETDURATION:5\n#EXTINF:5,\n${target}\n#EXT-X-ENDLIST\n`),
    );
    const script = write('list.ffconcat', Buffer.from(`ffconcat version 1.0\nfile '${target}'\n`));
    for (const file of [playlist, script]) {
      await assert.rejects(measureFile(file, withFfmpeg, LIMITS), (error: unknown) => {
        assert.ok(error instanceof UserError);
        assert.equal(error.code, 'unsupported_format');
        // Refused by the demuxer whitelist, before anything it names is opened.
        assert.match(error.message, /not on whitelist/i);
        return true;
      });
    }
  },
);

test('without ffmpeg, an unknown format is refused with the reason', async () => {
  const file = write('notes.txt', Buffer.from('this is not audio\n'));
  await assert.rejects(
    measureFile(file, { ...OPEN, env: { TOO_LOUD_FFMPEG: 'off' } }, LIMITS),
    /not WAV, AIFF or FLAC.*ffmpeg/s,
  );
});
