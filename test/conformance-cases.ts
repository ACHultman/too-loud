/**
 * The "minimum requirements" conformance cases of EBU Tech 3341 (Table 1) and
 * EBU Tech 3342 (Table 1), 2023 editions, with the published tolerances.
 *
 * The same table drives the test suite and `npm run conformance`, which
 * prints the results quoted in the README.
 */
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { Analyzer, measureFile } from '../src/analyze.ts';
import { energyToLufs, LoudnessMeter } from '../src/dsp/loudness.ts';
import {
  interSampleBurst,
  interSampleSine,
  repeat,
  type Signal,
  type ToneSegment,
  tones,
} from './signals.ts';

export interface CaseResult {
  doc: 'Tech 3341' | 'Tech 3342';
  id: string;
  signal: string;
  quantity: string;
  expected: number;
  /** Allowed deviation below and above the expected value. */
  tolerance: [number, number];
  /** One value, or the extremes when the case checks many readings. */
  measured: number[];
  unit: string;
}

export function passes(result: CaseResult): boolean {
  return (
    result.measured.length > 0 &&
    result.measured.every(
      (m) =>
        Number.isFinite(m) &&
        m >= result.expected - result.tolerance[0] - 1e-9 &&
        m <= result.expected + result.tolerance[1] + 1e-9,
    )
  );
}

/** Feed a signal through the analyzer in awkward block sizes, as a file would arrive. */
export function analyze(signal: Signal, sampleRate = 48_000, blockSize = 4099): Analyzer {
  const analyzer = new Analyzer(sampleRate, signal.length);
  const length = signal[0]!.length;
  for (let start = 0; start < length; start += blockSize) {
    const frames = Math.min(blockSize, length - start);
    analyzer.process(
      signal.map((channel) => channel.subarray(start, start + frames)),
      frames,
    );
  }
  return analyzer;
}

function meter(signal: Signal, sampleRate = 48_000): LoudnessMeter {
  const m = new LoudnessMeter(sampleRate, signal.length === 5 ? [1, 1, 1, 1.41, 1.41] : [1, 1]);
  m.process(signal, signal[0]!.length);
  return m;
}

const LU = 0.1;
const tone = (seconds: number, dbfs: number | null): ToneSegment => ({ seconds, dbfs });
const extremes = (values: Iterable<number>): number[] => {
  const all = [...values];
  return all.length === 0 ? [] : [Math.min(...all), Math.max(...all)];
};
const required = (value: number | null): number => value ?? Number.NaN;

function integratedCase(id: string, signal: string, segments: ToneSegment[]): () => CaseResult {
  return () => ({
    doc: 'Tech 3341',
    id,
    signal,
    quantity: 'I',
    expected: -23.0,
    tolerance: [LU, LU],
    measured: [required(analyze(tones(segments)).finish().integrated)],
    unit: 'LUFS',
  });
}

function truePeakCase(
  id: string,
  signal: string,
  expected: number,
  make: () => Signal,
): () => CaseResult {
  return () => ({
    doc: 'Tech 3341',
    id,
    signal,
    quantity: 'max true peak',
    expected,
    tolerance: [0.4, 0.2],
    measured: [required(analyze(make()).finish().truePeak)],
    unit: 'dBTP',
  });
}

function lraCase(id: string, signal: string, expected: number, levels: number[]): () => CaseResult {
  return () => ({
    doc: 'Tech 3342',
    id,
    signal,
    quantity: 'LRA',
    expected,
    tolerance: [1, 1],
    measured: [
      required(analyze(tones(levels.map((level) => tone(20, level)))).finish().loudnessRange),
    ],
    unit: 'LU',
  });
}

export const CASES: (() => CaseResult[] | CaseResult)[] = [
  // Tech 3341 case 1: all three time scales read the level of a steady tone.
  () => {
    const m = meter(tones([tone(20, -23)]));
    const r = m.result();
    const base = { doc: 'Tech 3341', id: '1', signal: '1 kHz stereo, -23 dBFS, 20 s' } as const;
    const common = { expected: -23.0, tolerance: [LU, LU] as [number, number], unit: 'LUFS' };
    return [
      { ...base, ...common, quantity: 'M', measured: extremes(lufs(m.momentaryEnergies())) },
      { ...base, ...common, quantity: 'S', measured: extremes(lufs(m.shortTermEnergies())) },
      { ...base, ...common, quantity: 'I', measured: [required(r.integrated)] },
    ];
  },
  () => {
    const m = meter(tones([tone(20, -33)]));
    const r = m.result();
    const base = { doc: 'Tech 3341', id: '2', signal: 'as 1, at -33 dBFS' } as const;
    const common = { expected: -33.0, tolerance: [LU, LU] as [number, number], unit: 'LUFS' };
    return [
      { ...base, ...common, quantity: 'M', measured: extremes(lufs(m.momentaryEnergies())) },
      { ...base, ...common, quantity: 'S', measured: extremes(lufs(m.shortTermEnergies())) },
      { ...base, ...common, quantity: 'I', measured: [required(r.integrated)] },
    ];
  },
  integratedCase('3', '10 s at -36, 60 s at -23, 10 s at -36 dBFS', [
    tone(10, -36),
    tone(60, -23),
    tone(10, -36),
  ]),
  integratedCase('4', '10 s each at -72, -36; 60 s at -23; 10 s each at -36, -72 dBFS', [
    tone(10, -72),
    tone(10, -36),
    tone(60, -23),
    tone(10, -36),
    tone(10, -72),
  ]),
  integratedCase('5', '20 s at -26, 20.1 s at -20, 20 s at -26 dBFS', [
    tone(20, -26),
    tone(20.1, -20),
    tone(20, -26),
  ]),
  () => ({
    doc: 'Tech 3341',
    id: '6',
    signal: '5.0: L, R at -28; C at -24; Ls, Rs at -30 dBFS',
    quantity: 'I',
    expected: -23.0,
    tolerance: [LU, LU],
    measured: [
      required(
        analyze(tones([tone(20, 0)], { channelDbOffsets: [-28, -28, -24, -30, -30] })).finish()
          .integrated,
      ),
    ],
    unit: 'LUFS',
  }),
  // Case 9: short-term loudness of a pattern exactly 3 s long must hold still.
  () => {
    const m = meter(tones(repeat([tone(1.34, -20), tone(1.66, -30)], 5)));
    return {
      doc: 'Tech 3341',
      id: '9',
      signal: '(1.34 s at -20, 1.66 s at -30 dBFS) x 5',
      quantity: 'S, every reading after 3 s',
      expected: -23.0,
      tolerance: [LU, LU],
      measured: extremes(lufs(m.shortTermEnergies())),
      unit: 'LUFS',
    };
  },
  // Case 10: 20 files; the 3 s tone starts at a different offset in each.
  () => ({
    doc: 'Tech 3341',
    id: '10',
    signal: 'i x 0.15 s silence, 3 s at -23 dBFS, 1 s silence; i = 0..19',
    quantity: 'max S, each of 20 files',
    expected: -23.0,
    tolerance: [LU, LU],
    measured: extremes(
      Array.from({ length: 20 }, (_, i) =>
        required(
          analyze(tones([tone(i * 0.15, null), tone(3, -23), tone(1, null)])).finish().maxShortTerm,
        ),
      ).map((value) => value),
    ),
    unit: 'LUFS',
  }),
  // Case 11: the live-meter twin of case 10. Twenty tones, each 1 dB louder.
  () => {
    const m = new LoudnessMeter(48_000, [1, 1]);
    const errors: number[] = [];
    for (let i = 0; i < 20; i++) {
      const segment = tones([tone(i * 0.15, null), tone(3, -38 + i), tone(3 - i * 0.15, null)]);
      m.process(segment, segment[0]!.length);
      errors.push(m.maxShortTerm - (-38 + i));
    }
    return {
      doc: 'Tech 3341',
      id: '11',
      signal: '20 tones of 3 s from -38 to -19 dBFS, staggered by 0.15 s',
      quantity: 'max S after each tone, error',
      expected: 0,
      tolerance: [LU, LU],
      measured: extremes(errors),
      unit: 'LU',
    };
  },
  () => {
    const m = meter(tones(repeat([tone(0.18, -20), tone(0.22, -30)], 25)));
    return {
      doc: 'Tech 3341',
      id: '12',
      signal: '(0.18 s at -20, 0.22 s at -30 dBFS) x 25',
      quantity: 'M, every reading after 1 s',
      expected: -23.0,
      tolerance: [LU, LU],
      measured: extremes(lufs(m.momentaryEnergies())),
      unit: 'LUFS',
    };
  },
  () => ({
    doc: 'Tech 3341',
    id: '13',
    signal: 'i x 20 ms silence, 400 ms at -23 dBFS, 1 s silence; i = 0..19',
    quantity: 'max M, each of 20 files',
    expected: -23.0,
    tolerance: [LU, LU],
    measured: extremes(
      Array.from({ length: 20 }, (_, i) =>
        required(
          analyze(tones([tone(i * 0.02, null), tone(0.4, -23), tone(1, null)])).finish()
            .maxMomentary,
        ),
      ),
    ),
    unit: 'LUFS',
  }),
  () => {
    const m = new LoudnessMeter(48_000, [1, 1]);
    const errors: number[] = [];
    for (let i = 0; i < 20; i++) {
      const segment = tones([tone(i * 0.02, null), tone(0.4, -38 + i), tone(0.4 - i * 0.02, null)]);
      m.process(segment, segment[0]!.length);
      errors.push(m.maxMomentary - (-38 + i));
    }
    return {
      doc: 'Tech 3341',
      id: '14',
      signal: '20 tones of 400 ms from -38 to -19 dBFS, staggered by 20 ms',
      quantity: 'max M after each tone, error',
      expected: 0,
      tolerance: [LU, LU],
      measured: extremes(errors),
      unit: 'LU',
    };
  },
  truePeakCase('15', 'fs/4 sine, 0.50 FFS, phase 0', -6.0, () =>
    interSampleSine({ rateDivisor: 4, amplitude: 0.5, phaseDegrees: 0 }),
  ),
  truePeakCase('16', 'fs/4 sine, 0.50 FFS, phase 45', -6.0, () =>
    interSampleSine({ rateDivisor: 4, amplitude: 0.5, phaseDegrees: 45 }),
  ),
  truePeakCase('17', 'fs/6 sine, 0.50 FFS, phase 60', -6.0, () =>
    interSampleSine({ rateDivisor: 6, amplitude: 0.5, phaseDegrees: 60 }),
  ),
  truePeakCase('18', 'fs/8 sine, 0.50 FFS, phase 67.5', -6.0, () =>
    interSampleSine({ rateDivisor: 8, amplitude: 0.5, phaseDegrees: 67.5 }),
  ),
  truePeakCase('19', 'fs/4 sine, 1.41 FFS, phase 45', 3.0, () =>
    interSampleSine({ rateDivisor: 4, amplitude: 1.41, phaseDegrees: 45 }),
  ),
  ...([0, 1, 2, 3] as const).map((offset) =>
    truePeakCase(
      String(20 + offset),
      `fs/6 at 0.50 with one period of fs/4 at 1.00, decimated at offset ${offset}`,
      0.0,
      () => interSampleBurst(offset).signal,
    ),
  ),
  lraCase('1', '20 s at -20 then 20 s at -30 dBFS', 10, [-20, -30]),
  lraCase('2', '20 s at -20 then 20 s at -15 dBFS', 5, [-20, -15]),
  lraCase('3', '20 s at -40 then 20 s at -20 dBFS', 20, [-40, -20]),
  lraCase('4', '20 s each at -50, -35, -20, -35, -50 dBFS', 15, [-50, -35, -20, -35, -50]),
];

/**
 * The signals of the synthetic cases above, by name, for anything that wants
 * to measure them some other way. The browser tests feed them to the web
 * page's worker and compare with this meter, figure for figure.
 *
 * Cases 10 and 13 are twenty files each; three of each are here. Cases 11 and
 * 14 are run as the one continuous signal a live meter would see.
 */
export const CASE_SIGNALS: { id: string; make: () => Signal }[] = [
  { id: '3341-1', make: () => tones([tone(20, -23)]) },
  { id: '3341-2', make: () => tones([tone(20, -33)]) },
  { id: '3341-3', make: () => tones([tone(10, -36), tone(60, -23), tone(10, -36)]) },
  {
    id: '3341-4',
    make: () => tones([tone(10, -72), tone(10, -36), tone(60, -23), tone(10, -36), tone(10, -72)]),
  },
  { id: '3341-5', make: () => tones([tone(20, -26), tone(20.1, -20), tone(20, -26)]) },
  {
    id: '3341-6',
    make: () => tones([tone(20, 0)], { channelDbOffsets: [-28, -28, -24, -30, -30] }),
  },
  { id: '3341-9', make: () => tones(repeat([tone(1.34, -20), tone(1.66, -30)], 5)) },
  ...[0, 7, 19].map((i) => ({
    id: `3341-10-${i}`,
    make: () => tones([tone(i * 0.15, null), tone(3, -23), tone(1, null)]),
  })),
  {
    id: '3341-11',
    make: () =>
      tones(
        Array.from({ length: 20 }, (_, i) => [
          tone(i * 0.15, null),
          tone(3, -38 + i),
          tone(3 - i * 0.15, null),
        ]).flat(),
      ),
  },
  { id: '3341-12', make: () => tones(repeat([tone(0.18, -20), tone(0.22, -30)], 25)) },
  ...[0, 7, 19].map((i) => ({
    id: `3341-13-${i}`,
    make: () => tones([tone(i * 0.02, null), tone(0.4, -23), tone(1, null)]),
  })),
  {
    id: '3341-14',
    make: () =>
      tones(
        Array.from({ length: 20 }, (_, i) => [
          tone(i * 0.02, null),
          tone(0.4, -38 + i),
          tone(0.4 - i * 0.02, null),
        ]).flat(),
      ),
  },
  ...(
    [
      ['15', 4, 0.5, 0],
      ['16', 4, 0.5, 45],
      ['17', 6, 0.5, 60],
      ['18', 8, 0.5, 67.5],
      ['19', 4, 1.41, 45],
    ] as const
  ).map(([id, rateDivisor, amplitude, phaseDegrees]) => ({
    id: `3341-${id}`,
    make: () => interSampleSine({ rateDivisor, amplitude, phaseDegrees }),
  })),
  ...([0, 1, 2, 3] as const).map((offset) => ({
    id: `3341-${20 + offset}`,
    make: () => interSampleBurst(offset).signal,
  })),
  ...(
    [
      ['1', [-20, -30]],
      ['2', [-20, -15]],
      ['3', [-40, -20]],
      ['4', [-50, -35, -20, -35, -50]],
    ] as const
  ).map(([id, levels]) => ({
    id: `3342-${id}`,
    make: () => tones(levels.map((level) => tone(20, level))),
  })),
];

function* lufs(energies: Float64Array): Generator<number> {
  for (const e of energies) yield energyToLufs(e);
}

/**
 * The cases that need the EBU's two "authentic programme" recordings. Those
 * cannot be synthesised and the EBU's terms forbid redistributing them, so
 * they are not in this repository and these cases are opt-in: download the
 * EBU loudness test set yourself, unpack it, and point TOO_LOUD_EBU_DIR at the
 * directory. See the README for the terms and the link.
 *
 * The file names are matched loosely ("3341-7", or "3341-2011-8" as some
 * editions of the set have it) because I have not been able to download the
 * set to check them.
 */
export const AUTHENTIC = [
  {
    doc: 'Tech 3341',
    id: '7',
    file: /3341-(\d{4}-)?7[_-]/,
    signal: 'authentic programme 1, stereo, narrow loudness range',
    quantity: 'I',
    expected: -23.0,
    tolerance: [LU, LU],
    unit: 'LUFS',
  },
  {
    doc: 'Tech 3341',
    id: '8',
    file: /3341-(\d{4}-)?8[_-]/,
    signal: 'authentic programme 2, stereo, wide loudness range',
    quantity: 'I',
    expected: -23.0,
    tolerance: [LU, LU],
    unit: 'LUFS',
  },
  {
    doc: 'Tech 3342',
    id: '5',
    file: /3341-(\d{4}-)?7[_-]/,
    signal: 'authentic programme 1, stereo, narrow loudness range',
    quantity: 'LRA',
    expected: 5,
    tolerance: [1, 1],
    unit: 'LU',
  },
  {
    doc: 'Tech 3342',
    id: '6',
    file: /3341-(\d{4}-)?8[_-]/,
    signal: 'authentic programme 2, stereo, wide loudness range',
    quantity: 'LRA',
    expected: 15,
    tolerance: [1, 1],
    unit: 'LU',
  },
] as const satisfies readonly (Omit<CaseResult, 'measured'> & { file: RegExp })[];

/** The directory holding the unpacked EBU test set, if the user has supplied one. */
export function ebuDirectory(env: NodeJS.ProcessEnv = process.env): string | null {
  const dir = env.TOO_LOUD_EBU_DIR?.trim();
  return dir === undefined || dir === '' ? null : dir;
}

/** Measure the authentic-programme cases from the files under `dir`. */
export async function runAuthentic(dir: string): Promise<CaseResult[]> {
  const names = (await readdir(dir, { recursive: true })).filter((name) => /\.wav$/i.test(name));
  const open = { maxBytes: 1024 ** 3, allowedDirs: [], env: { TOO_LOUD_FFMPEG: 'off' } };
  const limits = { timeoutMs: 300_000, maxHours: 1 };
  const results: CaseResult[] = [];
  for (const { file, ...rest } of AUTHENTIC) {
    const name = names.find((candidate) => file.test(path.basename(candidate)));
    if (name === undefined) {
      throw new Error(`No file matching ${String(file)} under ${dir} for ${rest.doc} #${rest.id}.`);
    }
    const { measurement } = await measureFile(path.join(dir, name), open, limits);
    const value = rest.quantity === 'I' ? measurement.integrated : measurement.loudnessRange;
    results.push({ ...rest, tolerance: [...rest.tolerance], measured: [required(value)] });
  }
  return results;
}

export function runAll(): CaseResult[] {
  return CASES.flatMap((run) => run());
}
