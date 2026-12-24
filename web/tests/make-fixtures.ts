/**
 * Everything the browser tests need on disk, generated: `node
 * web/tests/make-fixtures.ts <dir>`. Nothing here is a recording.
 *
 * For each audio file it also writes what the MCP server's own path makes of
 * it (native decoders, or ffmpeg where the server would use ffmpeg), so a
 * browser's reading can be put beside the server's. And it writes the EBU
 * synthetic cases as raw 32-bit floats, with the Node meter's reading of
 * exactly those floats, for the parity test.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { loudMaster } from '../../scripts/demo-signal.ts';
import { measureFile } from '../../src/analyze.ts';
import { Analyzer, type Measurement } from '../../src/dsp/analyzer.ts';
import { dailyDose, NIOSH, OSHA, weeklyDose } from '../../src/exposure.ts';
import { outcomes } from '../../src/targets.ts';
import { CASE_SIGNALS } from '../../test/conformance-cases.ts';
import { encodeFlac } from '../../test/flac-writer.ts';
import { noise } from '../../test/noise.ts';
import { encodeWav, type Signal, tones } from '../../test/signals.ts';

const out = path.resolve(process.argv[2] ?? 'web/tests/.fixtures');
const longMinutes = Number(process.env.TOO_LOUD_LONG_MINUTES ?? 0);
mkdirSync(path.join(out, 'cases'), { recursive: true });

const ffmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
const encoders = ffmpeg
  ? spawnSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8' }).stdout
  : '';

function write(name: string, data: Uint8Array): string {
  const file = path.join(out, name);
  writeFileSync(file, data);
  return file;
}

function transcode(from: string, name: string, args: string[]): string | null {
  if (!ffmpeg) return null;
  const to = path.join(out, name);
  const run = spawnSync('ffmpeg', ['-y', '-v', 'error', '-i', from, ...args, to], {
    encoding: 'utf8',
  });
  if (run.status !== 0) {
    console.error(`ffmpeg could not make ${name}: ${run.stderr.trim()}`);
    return null;
  }
  return to;
}

/** Measure the way the page does: 32-bit floats, in the page's chunk size. */
function measureFloats(signal: readonly Float32Array[], sampleRate: number) {
  const analyzer = new Analyzer(sampleRate, signal.length);
  const length = signal[0]!.length;
  for (let start = 0; start < length; start += 131_072) {
    const frames = Math.min(131_072, length - start);
    analyzer.process(
      signal.map((channel) => channel.subarray(start, start + frames)),
      frames,
    );
  }
  const series = analyzer.series();
  return { measurement: analyzer.finish(), series };
}

const sum = (values: Float32Array): number => {
  let total = 0;
  for (const v of values) if (Number.isFinite(v)) total += v;
  return total;
};

// -- audio files ---------------------------------------------------------------

const master44 = loudMaster(20, 44_100);
const files: Record<string, string | null> = {};
files['master-44k-16.wav'] = write('master-44k-16.wav', encodeWav(master44, 44_100, 'pcm16'));
files['master-44k-24.wav'] = write('master-44k-24.wav', encodeWav(master44, 44_100, 'pcm24'));
files['master-48k-f32.wav'] = write(
  'master-48k-f32.wav',
  encodeWav(loudMaster(20, 48_000), 48_000, 'float32'),
);
files['master-96k-24.wav'] = write(
  'master-96k-24.wav',
  encodeWav(loudMaster(8, 96_000), 96_000, 'pcm24'),
);
files['tone-8k.wav'] = write(
  'tone-8k.wav',
  encodeWav(
    tones([{ seconds: 10, dbfs: -20 }], { sampleRate: 8000, frequency: 440 }),
    8000,
    'pcm16',
  ),
);
// 5.1: the same tone everywhere, louder in the surrounds, and noise in the LFE to be ignored.
const surround: Signal = tones([{ seconds: 12, dbfs: -20 }], {
  channelDbOffsets: [0, 0, -3, 0, -6, -6],
});
surround[3] = noise(surround[0]!.length, 7).map((v) => v * 0.5);
files['surround-51.wav'] = write('surround-51.wav', encodeWav(surround, 48_000, 'pcm16'));
files['quiet.wav'] = write(
  'quiet.wav',
  encodeWav(
    loudMaster(12, 44_100).map((channel) => channel.map((v) => v * 0.05)),
    44_100,
    'pcm16',
  ),
);
files['silence.wav'] = write(
  'silence.wav',
  encodeWav([new Float64Array(44_100 * 3), new Float64Array(44_100 * 3)], 44_100, 'pcm16'),
);
files['master-44k.flac'] = write(
  'master-44k.flac',
  encodeFlac(
    master44.map((channel) =>
      Array.from(channel, (v) => Math.max(-32768, Math.min(32767, Math.round(v * 32768)))),
    ),
    {
      sampleRate: 44_100,
      bitsPerSample: 16,
      frames: [{ size: 4096, subframe: 'fixed', order: 2 }],
    },
  ),
);

const wav = files['master-44k-16.wav'];
// WebKit does not decode what the test-side FLAC writer makes; it does decode ffmpeg's.
files['master-44k-ffmpeg.flac'] = transcode(wav, 'master-44k-ffmpeg.flac', ['-c:a', 'flac']);
files['master-44k.mp3'] = transcode(wav, 'master-44k.mp3', ['-c:a', 'libmp3lame', '-b:a', '192k']);
files['master-44k.m4a'] = transcode(wav, 'master-44k.m4a', ['-c:a', 'aac', '-b:a', '192k']);
files['master-44k.ogg'] = transcode(
  wav,
  'master-44k.ogg',
  encoders.includes('libvorbis')
    ? ['-c:a', 'libvorbis', '-q:a', '6']
    : ['-c:a', 'vorbis', '-strict', '-2', '-b:a', '192k'],
);
files['master-44k.opus'] = encoders.includes('libopus')
  ? transcode(wav, 'master-44k.opus', ['-c:a', 'libopus', '-b:a', '160k'])
  : null;
files['master-44k-alac.m4a'] = transcode(wav, 'master-44k-alac.m4a', ['-c:a', 'alac']);
files['master-44k.aiff'] = transcode(wav, 'master-44k.aiff', ['-c:a', 'pcm_s16be']);
files['master-22k.mp3'] = transcode(wav, 'master-22k.mp3', [
  '-ar',
  '22050',
  '-c:a',
  'libmp3lame',
  '-b:a',
  '96k',
]);

// Things that are not audio, or not any more.
const flacBytes = encodeFlac([Array.from({ length: 44_100 }, (_, i) => (i * 7919) % 2000)], {
  sampleRate: 44_100,
  bitsPerSample: 16,
  frames: [{ size: 4096, subframe: 'verbatim' }],
});
const broken = Buffer.from(flacBytes);
for (let i = 60; i < broken.length; i++) broken[i] = (i * 197 + 13) % 256;
write('corrupt.flac', broken);
write('garbage.mp3', Buffer.from(Array.from({ length: 20_000 }, (_, i) => (i * 131 + 7) % 251)));
write('notes.txt', Buffer.from('Remember to check the master before sending it.\n'));
write(
  'picture.png',
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
    'base64',
  ),
);
write('empty.wav', new Uint8Array(0));

if (longMinutes > 0) {
  // A long file, cheaply: four seconds of the master, looped. FLAC keeps it small on disk.
  const loop = path.join(out, 'loop.wav');
  writeFileSync(loop, encodeWav(loudMaster(4, 44_100), 44_100, 'pcm16'));
  for (const [name, args] of [
    ['long.flac', ['-c:a', 'flac']],
    ['long.mp3', ['-c:a', 'libmp3lame', '-b:a', '128k']],
  ] as const) {
    if (!ffmpeg) continue;
    const run = spawnSync(
      'ffmpeg',
      [
        '-y',
        '-v',
        'error',
        '-stream_loop',
        '-1',
        '-i',
        loop,
        '-t',
        String(longMinutes * 60),
        ...args,
        path.join(out, name),
      ],
      { encoding: 'utf8' },
    );
    files[name] = run.status === 0 ? path.join(out, name) : null;
  }
}

const brief = (m: Measurement) => ({
  integrated: m.integrated,
  loudnessRange: m.loudnessRange,
  maxMomentary: m.maxMomentary,
  maxShortTerm: m.maxShortTerm,
  truePeak: m.truePeak,
  samplePeak: m.samplePeak,
  durationSeconds: m.durationSeconds,
  frames: m.frames,
  channelLayout: m.channelLayout,
});

const server: Record<string, unknown> = {};
for (const [name, file] of Object.entries(files)) {
  if (file === null) continue;
  try {
    const measured = await measureFile(
      file,
      { maxBytes: 4 * 1024 ** 3, allowedDirs: [], env: process.env },
      { timeoutMs: 600_000, maxHours: 12 },
    );
    server[name] = {
      format: measured.format,
      ...brief(measured.measurement),
      spotify:
        measured.measurement.integrated === null
          ? null
          : outcomes(measured.measurement.integrated, measured.measurement.truePeak, ['spotify'])[0]
              ?.verdict,
    };
  } catch (error) {
    server[name] = { error: error instanceof Error ? error.message : String(error) };
  }
}

// -- the demo, as Node measures it ----------------------------------------------

const demo = measureFloats(
  loudMaster(24, 44_100).map((channel) => Float32Array.from(channel)),
  44_100,
);

// -- the EBU synthetic cases, as raw floats --------------------------------------

const cases = CASE_SIGNALS.map(({ id, make }) => {
  const signal = make().map((channel) => Float32Array.from(channel));
  const frames = signal[0]!.length;
  const planar = new Float32Array(frames * signal.length);
  signal.forEach((channel, c) => {
    planar.set(channel, c * frames);
  });
  writeFileSync(path.join(out, 'cases', `${id}.f32`), new Uint8Array(planar.buffer));
  const { measurement, series } = measureFloats(signal, 48_000);
  return {
    id,
    file: `cases/${id}.f32`,
    sampleRate: 48_000,
    channels: signal.length,
    frames,
    measurement,
    series: {
      hopSeconds: series.hopSeconds,
      momentaryCount: series.momentary.length,
      shortTermCount: series.shortTerm.length,
      momentarySum: sum(series.momentary),
      shortTermSum: sum(series.shortTerm),
    },
  };
});

const dose = [
  [94, 60],
  [100, 15],
  [85, 480],
  [79, 120],
  [97, 150],
].map(([levelDba, minutes]) => {
  const segment = [{ levelDba: levelDba!, minutes: minutes! }];
  return {
    levelDba,
    minutes,
    niosh: dailyDose(NIOSH, segment),
    osha: dailyDose(OSHA, segment),
    who: weeklyDose(segment),
  };
});

writeFileSync(
  path.join(out, 'expected.json'),
  JSON.stringify(
    {
      ffmpeg,
      files: Object.fromEntries(Object.entries(files).map(([name, file]) => [name, file !== null])),
      server,
      demo: brief(demo.measurement),
      cases,
      dose,
    },
    null,
    2,
  ),
);
console.log(
  `Fixtures in ${out}: ${Object.values(files).filter(Boolean).length} audio files, ${cases.length} cases.`,
);
