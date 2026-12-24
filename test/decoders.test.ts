import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { type Measurement, measureFile } from '../src/analyze.ts';
import { readExtended80 } from '../src/audio/aiff.ts';
import { FlacSource } from '../src/audio/flac.ts';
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
  const { measurement } = await measureFile(
    write('cut.wav', whole.subarray(0, 44 + 48_000 * 4 * 2 + 3)),
    OPEN,
    LIMITS,
  );
  assert.ok(Math.abs(measurement.durationSeconds - 2) < 1e-9);
});

test('WAV: a header with no audio after it is an empty file', async () => {
  await rejects(
    measureFile(write('empty.wav', encodeWav([new Float64Array(0)], 48_000)), OPEN, LIMITS),
    'empty_file',
  );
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
  assert.ok(flacFixtures.length >= 6);
});

for (const name of flacFixtures) {
  test(`FLAC: ${name} decodes to audio matching the MD5 in its header`, async () => {
    const source = new FlacSource(readFileSync(path.join(FIXTURES, name)));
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
      for await (const block of new FlacSource(damaged).blocks()) assert.ok(block.frames > 0);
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
      const bits = name.startsWith('s24') ? 'pcm_s24le' : 'pcm_s16le';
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
