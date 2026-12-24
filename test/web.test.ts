/**
 * The parts of the web page that are plain functions: reading a header for a
 * sample rate, turning a measurement into a sentence, describing the curve.
 * What needs a browser is in web/tests, run by `npm run test:web`.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { Analyzer } from '../src/dsp/analyzer.ts';
import { outcomes } from '../src/targets.ts';
import { summarise, tabulate } from '../web/src/curve.ts';
import { explain } from '../web/src/explain.ts';
import { sniff } from '../web/src/sniff.ts';
import { analyze } from './conformance-cases.ts';
import { encodeFlac } from './flac-writer.ts';
import { encodeAiff, FIXTURES, scratchDir } from './helpers.ts';
import { encodeWav, scale, type Signal, tones } from './signals.ts';

const root = path.join(import.meta.dirname, '..');
const tone = (seconds: number, dbfs: number | null, sampleRate = 48_000): Signal =>
  tones([{ seconds, dbfs }], { sampleRate });

// -- the shared core ------------------------------------------------------------

test('nothing the web page bundles imports Node', () => {
  const seen = new Set<string>();
  const walk = (file: string): void => {
    if (seen.has(file)) return;
    seen.add(file);
    const source = readFileSync(file, 'utf8');
    for (const match of source.matchAll(/^(import|export)\s(type\s)?[^;]*?from\s+'([^']+)'/gms)) {
      const [, , typeOnly, specifier] = match;
      // A type-only import is erased; it brings no code with it.
      if (typeOnly || specifier === undefined) continue;
      assert.ok(specifier.startsWith('.'), `${path.relative(root, file)} imports ${specifier}`);
      walk(path.resolve(path.dirname(file), specifier));
    }
  };
  for (const entry of ['main.ts', 'worker.ts', 'dose.ts']) walk(path.join(root, 'web/src', entry));
  const files = [...seen].map((file) => path.relative(root, file).replaceAll(path.sep, '/'));
  // The page measures with the server's files, not with copies of them.
  for (const shared of [
    'src/dsp/analyzer.ts',
    'src/dsp/loudness.ts',
    'src/dsp/truepeak.ts',
    'src/dsp/kweighting.ts',
    'src/targets.ts',
    'src/exposure.ts',
    'src/report.ts',
  ]) {
    assert.ok(files.includes(shared), `the page does not use ${shared}`);
  }
  assert.deepEqual(
    readdirSync(path.join(root, 'web/src')).filter((name) => /loudness|truepeak|biquad/.test(name)),
    [],
  );
});

test('the analyzer hands back the two curves on the 100 ms grid', () => {
  const analyzer = analyze(tones([{ seconds: 5, dbfs: -23 }]));
  const series = analyzer.series();
  assert.equal(series.hopSeconds, 0.1);
  // 50 hops: 47 windows of four, 21 windows of thirty.
  assert.equal(series.momentary.length, 47);
  assert.equal(series.shortTerm.length, 21);
  for (const value of [...series.momentary, ...series.shortTerm]) {
    assert.ok(Math.abs(value - -23) < 0.1, String(value));
  }
  // Asking for the curves does not disturb the measurement.
  assert.ok(Math.abs(analyzer.finish().integrated! - -23) < 0.1);
});

// -- sniffing -------------------------------------------------------------------

test('sniff reads rate, channels and length from WAV, AIFF and FLAC headers', () => {
  const signal = tone(1, -20, 44_100);
  assert.deepEqual(sniff(encodeWav(signal, 44_100, 'pcm24')), {
    container: 'wav',
    encoding: 'pcm_s24le',
    sampleRate: 44_100,
    channels: 2,
    lossless: true,
    frames: 44_100,
    framesEstimated: false,
  });
  assert.equal(sniff(encodeWav(tone(1, -20, 96_000), 96_000, 'float32'))?.encoding, 'pcm_f32le');
  assert.equal(sniff(encodeWav(tone(1, -20, 96_000), 96_000, 'float32'))?.sampleRate, 96_000);

  const aiff = sniff(encodeAiff(signal, 44_100));
  assert.deepEqual(
    [aiff?.container, aiff?.encoding, aiff?.sampleRate, aiff?.channels, aiff?.frames],
    ['aiff', 'pcm_s16be', 44_100, 2, 44_100],
  );
  assert.equal(sniff(encodeAiff(signal, 44_100, true))?.encoding, 'pcm_s16le');

  const flac = sniff(
    encodeFlac([Array.from({ length: 9000 }, (_, i) => i % 100)], {
      sampleRate: 88_200,
      bitsPerSample: 24,
      frames: [{ size: 4096 }],
    }),
  );
  assert.deepEqual(
    [flac?.container, flac?.sampleRate, flac?.channels, flac?.frames, flac?.lossless],
    ['flac', 88_200, 1, 9000, true],
  );
});

test('sniff agrees with the FLAC files the native decoder is tested on', () => {
  const expectations: Record<string, [number, number]> = {
    's16-5.1-48k.flac': [48_000, 6],
    's16-mono-96k-block-32768.flac': [96_000, 1],
    's16-stereo-44k-fixed.flac': [44_100, 2],
    's24-mono-96k.flac': [96_000, 1],
    's32-stereo-48k-lpc.flac': [48_000, 2],
  };
  for (const [name, [rate, channels]] of Object.entries(expectations)) {
    const found = sniff(readFileSync(path.join(FIXTURES, name)));
    assert.deepEqual([found?.sampleRate, found?.channels], [rate, channels], name);
  }
});

test('sniff reads an MPEG audio frame header, with or without an ID3 tag', () => {
  // MPEG-1 layer III, 128 kbit/s, 44.1 kHz, joint stereo: frames of 417 bytes.
  const frame = Buffer.alloc(417);
  frame.set([0xff, 0xfb, 0x90, 0x64]);
  const stream = Buffer.concat([frame, frame, frame]);
  const bare = sniff(stream);
  assert.deepEqual(
    [bare?.container, bare?.sampleRate, bare?.channels, bare?.lossless],
    ['mp3', 44_100, 2, false],
  );
  assert.equal(bare?.framesEstimated, true);

  const tag = Buffer.alloc(10 + 300);
  tag.set([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 2, 44]); // "ID3", then a syncsafe 300
  assert.equal(sniff(Buffer.concat([tag, stream]))?.sampleRate, 44_100);

  // MPEG-2 layer III, 64 kbit/s, 22.05 kHz, mono: frames of 208 bytes.
  const low = Buffer.alloc(208);
  low.set([0xff, 0xf3, 0x80, 0xc4]);
  const half = sniff(Buffer.concat([low, low]));
  assert.deepEqual([half?.sampleRate, half?.channels], [22_050, 1]);
});

test('sniff says nothing about things that are not audio', () => {
  assert.equal(sniff(Buffer.from('Remember to check the master before sending it.\n')), null);
  assert.equal(
    sniff(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13])),
    null,
  );
  assert.equal(sniff(new Uint8Array(4)), null);
  assert.equal(sniff(Buffer.from('RIFF\0\0\0\0AVI LIST')), null);
  // Truncated headers are read as far as they go and never past the end.
  const wav = encodeWav(tone(0.1, -20), 48_000, 'pcm16');
  for (const length of [12, 20, 30, 40]) assert.doesNotThrow(() => sniff(wav.subarray(0, length)));
});

const ffmpeg = spawnSync('ffmpeg', ['-version']).status === 0;

test(
  'sniff finds the rate the decoder will use in what ffmpeg writes',
  { skip: !ffmpeg && 'ffmpeg is not installed' },
  () => {
    const dir = scratchDir();
    const source = path.join(dir, 'in.wav');
    writeFileSync(source, encodeWav(tone(2, -12, 44_100), 44_100, 'pcm16'));
    const cases: [string, string[], string, string, number][] = [
      ['a.mp3', ['-c:a', 'libmp3lame', '-b:a', '128k'], 'mp3', 'mp3', 44_100],
      ['b.mp3', ['-ar', '24000', '-c:a', 'libmp3lame'], 'mp3', 'mp3', 24_000],
      ['c.m4a', ['-c:a', 'aac'], 'mp4', 'aac', 44_100],
      ['d.m4a', ['-ar', '48000', '-c:a', 'aac'], 'mp4', 'aac', 48_000],
      ['e.m4a', ['-c:a', 'aac', '-movflags', '+faststart'], 'mp4', 'aac', 44_100],
      ['f.m4a', ['-c:a', 'alac'], 'mp4', 'alac', 44_100],
      ['g.aac', ['-c:a', 'aac'], 'aac (ADTS)', 'aac', 44_100],
      ['h.flac', ['-c:a', 'flac'], 'flac', 'flac', 44_100],
      ['i.opus', ['-c:a', 'libopus'], 'ogg', 'opus', 48_000],
      ['j.ogg', ['-c:a', 'flac'], 'ogg', 'flac', 44_100],
      ['k.wav', ['-ar', '96000', '-c:a', 'pcm_s24le'], 'wav', 'pcm_s24le', 96_000],
      ['l.aiff', ['-c:a', 'pcm_s24be'], 'aiff', 'pcm_s24be', 44_100],
      ['m.caf', ['-c:a', 'pcm_s16be'], 'caf', 'pcm', 44_100],
      ['n.webm', ['-c:a', 'libopus'], 'webm', 'opus', 48_000],
      ['o.mka', ['-c:a', 'flac'], 'webm', 'flac', 44_100],
      ['p.mov', ['-c:a', 'pcm_s16le'], 'mp4', 'pcm (sowt)', 44_100],
    ];
    let made = 0;
    for (const [name, args, container, encoding, rate] of cases) {
      const file = path.join(dir, name);
      const run = spawnSync('ffmpeg', ['-y', '-v', 'error', '-i', source, ...args, file]);
      if (run.status !== 0) continue; // this ffmpeg was built without that encoder
      made++;
      const found = sniff(readFileSync(file));
      assert.deepEqual(
        [found?.container, found?.encoding, found?.sampleRate],
        [container, encoding, rate],
        name,
      );
    }
    assert.ok(made >= 8, `ffmpeg made only ${made} of ${cases.length} files`);
  },
);

// -- words ----------------------------------------------------------------------

function told(dbfs: number, gainDb = 0) {
  const analyzer = analyze(scale(tones([{ seconds: 20, dbfs }]), gainDb));
  const series = analyzer.series();
  const m = analyzer.finish();
  const list = m.integrated === null ? [] : outcomes(m.integrated, m.truePeak);
  return { m, series, ...explain(m, list) };
}

test('the headline says what Spotify does, from the same table the server uses', () => {
  // A stereo 1 kHz sine at x dBFS reads x LUFS, to a hundredth.
  const loud = told(-8);
  assert.equal(loud.headline, 'Spotify will turn this down 6.0 dB.');
  assert.match(
    loud.paragraphs[0]!,
    /^At \u22128\.0 LUFS this is louder than the \u221214 LUFS Spotify/,
  );
  assert.match(loud.paragraphs[0]!, /Apple turns it down 8\.0 dB/);
  assert.match(
    loud.paragraphs[1]!,
    /The true peak is \u2212(7\.99|8\.00) dBTP, inside the \u22121 dBTP/,
  );

  assert.equal(told(-14).headline, 'Spotify will play this as it is.');
  assert.match(told(-14).paragraphs[0]!, /Spotify leaves it alone\. Apple turns it down 2\.0 dB\./);

  const between = told(-15);
  assert.equal(between.headline, 'Spotify will turn this up 1.0 dB.');
  assert.match(
    between.paragraphs[0]!,
    /sits between Spotify\u2019s default of \u221214 LUFS and the \u221216/,
  );

  const quiet = told(-30);
  assert.equal(quiet.headline, 'Spotify will turn this up 16.0 dB.');
  assert.match(quiet.paragraphs[0]!, /Apple does not document how far it raises one\./);

  const silent = told(-100);
  assert.equal(silent.headline, 'There is nothing here to measure.');
  assert.match(silent.paragraphs[0]!, /treats as silence/);
});

test('the headline knows about peak headroom', () => {
  // Quiet on average, with a click near full scale: there is nowhere to raise it to.
  const signal = tones([{ seconds: 20, dbfs: -30 }]);
  for (const channel of signal) channel[48_000] = 0.99;
  const analyzer = analyze(signal);
  const m = analyzer.finish();
  const { headline, paragraphs } = explain(m, outcomes(m.integrated!, m.truePeak));
  assert.equal(headline, 'Spotify will not turn this up: its peaks leave no room.');
  assert.match(paragraphs[0]!, /stays under \u22121 dBTP: here, not at all\./);
  assert.match(paragraphs[1]!, /under full scale, but over the \u22121 dBTP/);

  // Room for some of it, not all.
  for (const channel of signal) channel[48_000] = 0.5;
  const partly = analyze(signal).finish();
  const words = explain(partly, outcomes(partly.integrated!, partly.truePeak));
  assert.match(
    words.headline,
    /^Spotify will turn this up \d\.\d dB, which is as far as its peaks allow\.$/,
  );
  assert.match(words.paragraphs[0]!, /which leaves it \d+\.\d dB short/);
});

test('a true peak over full scale is called that', () => {
  const analyzer = new Analyzer(48_000, 2);
  const hot = scale(tones([{ seconds: 20, dbfs: 0 }]), 2);
  analyzer.process(hot, hot[0]!.length);
  const m = analyzer.finish();
  const { paragraphs } = explain(m, outcomes(m.integrated!, m.truePeak));
  assert.match(paragraphs[1]!, /The true peak is \+2\.0\d dBTP, which is over full scale/);
  assert.match(paragraphs[1]!, /ask for \u22122 from a master louder than \u221214 LUFS/);
  assert.match(paragraphs.at(-1)!, /not something a meter knows/);
});

test('the curve is described in a sentence and a table', () => {
  const analyzer = analyze(
    tones([
      { seconds: 12, dbfs: -30 },
      { seconds: 12, dbfs: -12 },
    ]),
  );
  const series = analyzer.series();
  const m = analyzer.finish();
  const sentence = summarise(series, m);
  assert.match(sentence, /^Short-term loudness runs from \u221230\.0 to \u221212\.0 LUFS\./);
  assert.match(sentence, /The loudest three seconds end at 0:\d\d, the quietest at 0:0\d\./);
  assert.match(sentence, /The whole file integrates to \u221212\.\d LUFS\.$/);

  const rows = tabulate(series);
  assert.equal(rows.length, 8);
  assert.deepEqual([rows[0]!.from, rows.at(-1)!.to], [0, 24]);
  assert.equal(rows[0]!.shortTerm?.toFixed(1), '-30.0');
  assert.equal(rows[0]!.momentary?.toFixed(1), '-30.0');
  assert.equal(rows.at(-1)!.momentary?.toFixed(1), '-12.0');

  // Silence is left out of the sentence and is not a number in the table.
  const gap = analyze(
    tones([
      { seconds: 6, dbfs: -20 },
      { seconds: 9, dbfs: null },
    ]),
  );
  const gapSeries = gap.series();
  assert.match(summarise(gapSeries, gap.finish()), /are left out\.$/);
  assert.equal(tabulate(gapSeries).at(-1)!.momentary, null);
  assert.equal(tabulate(gapSeries).at(-1)!.shortTerm, null);

  const steady = analyze(tones([{ seconds: 10, dbfs: -20 }]));
  assert.match(
    summarise(steady.series(), steady.finish()),
    /^Short-term loudness holds at about \u221220\.0 LUFS throughout\./,
  );
  const blip = analyze(tones([{ seconds: 1, dbfs: -20 }]));
  assert.match(summarise(blip.series(), blip.finish()), /^Too short for a 3-second reading\./);
});

test('a picture, a PDF, a zip and plain text are refused before the decoder sees them', async () => {
  const { plainlyNotAudio, decodeTimeoutMs } = await import('../web/src/not-audio.ts');
  const bytes = (...values: number[]): Uint8Array => Uint8Array.from(values);
  assert.equal(plainlyNotAudio(bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)), true);
  assert.equal(plainlyNotAudio(bytes(0xff, 0xd8, 0xff, 0xe0)), true);
  assert.equal(plainlyNotAudio(new TextEncoder().encode('%PDF-1.7')), true);
  assert.equal(plainlyNotAudio(bytes(0x50, 0x4b, 0x03, 0x04, 0, 0)), true);
  assert.equal(plainlyNotAudio(new TextEncoder().encode('Notes.\n\tNot audio.\r\n')), true);
  // An MP3 frame header, and bytes with a zero in them, go to the decoder.
  assert.equal(plainlyNotAudio(bytes(0xff, 0xfb, 0x90, 0x64, 0, 0)), false);
  assert.equal(plainlyNotAudio(bytes(0x41, 0x42, 0x00, 0x43)), false);
  assert.equal(plainlyNotAudio(bytes()), false);
  assert.equal(decodeTimeoutMs(0), 30_000);
  assert.equal(decodeTimeoutMs(58 * 1024 ** 2), 204_000);
});
