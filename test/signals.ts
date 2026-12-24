/**
 * Test signals, synthesised from their published definitions. Nothing here is
 * a recording, so nothing here is anyone's copyright.
 */

export type Signal = Float64Array[];

export const dbToLinear = (db: number): number => 10 ** (db / 20);

export interface ToneSegment {
  seconds: number;
  /** Peak level in dBFS, or null for silence. */
  dbfs: number | null;
}

/**
 * Consecutive segments of one continuous sine, the same in every channel.
 * `channelDbOffsets` shifts the level per channel (EBU Tech 3341 case 6).
 */
export function tones(
  segments: readonly ToneSegment[],
  options: {
    sampleRate?: number;
    frequency?: number;
    channels?: number;
    channelDbOffsets?: readonly number[];
  } = {},
): Signal {
  const sampleRate = options.sampleRate ?? 48_000;
  const frequency = options.frequency ?? 1000;
  const offsets = options.channelDbOffsets ?? new Array<number>(options.channels ?? 2).fill(0);
  const lengths = segments.map((s) => Math.round(s.seconds * sampleRate));
  const total = lengths.reduce((a, b) => a + b, 0);
  const mono = new Float64Array(total);

  let n = 0;
  segments.forEach((segment, index) => {
    const amplitude = segment.dbfs === null ? 0 : dbToLinear(segment.dbfs);
    for (let i = 0; i < lengths[index]!; i++, n++) {
      mono[n] = amplitude * Math.sin((2 * Math.PI * frequency * n) / sampleRate);
    }
  });

  return offsets.map((offset) => {
    if (offset === 0) return mono.slice();
    const gain = dbToLinear(offset);
    return mono.map((v) => v * gain);
  });
}

export function repeat<T>(items: readonly T[], times: number): T[] {
  return Array.from({ length: times }, () => items).flat();
}

/** Raised-cosine fade in and out, in place. */
export function fade(signal: Signal, samples: number): Signal {
  for (const channel of signal) {
    const n = Math.min(samples, Math.floor(channel.length / 2));
    for (let i = 0; i < n; i++) {
      const gain = 0.5 - 0.5 * Math.cos((Math.PI * i) / n);
      channel[i]! *= gain;
      channel[channel.length - 1 - i]! *= gain;
    }
  }
  return signal;
}

/**
 * EBU Tech 3341 cases 15 to 19: a stereo sine at a fraction of the sample
 * rate with a chosen starting phase, so the waveform's crest falls between
 * samples by a known amount.
 */
export function interSampleSine(options: {
  sampleRate?: number;
  rateDivisor: number;
  amplitude: number;
  phaseDegrees: number;
  seconds?: number;
}): Signal {
  const sampleRate = options.sampleRate ?? 48_000;
  const length = Math.round((options.seconds ?? 1) * sampleRate);
  const phase = (options.phaseDegrees * Math.PI) / 180;
  const mono = new Float64Array(length);
  for (let n = 0; n < length; n++) {
    mono[n] = options.amplitude * Math.sin((2 * Math.PI * n) / options.rateDivisor + phase);
  }
  // "Tapered with a 10 ms fade-in and fade-out."
  return fade([mono, mono.slice()], Math.round(0.01 * sampleRate));
}

function besselI0(x: number): number {
  let sum = 1;
  let term = 1;
  for (let k = 1; k < 64; k++) {
    term *= (x / (2 * k)) ** 2;
    sum += term;
  }
  return sum;
}

/** Kaiser-windowed sinc low-pass; `cutoff` is a fraction of the sample rate. */
export function lowPassKernel(cutoff: number, taps: number, beta: number): Float64Array {
  const kernel = new Float64Array(taps);
  const centre = (taps - 1) / 2;
  let sum = 0;
  for (let i = 0; i < taps; i++) {
    const t = i - centre;
    const sinc = t === 0 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * t) / (Math.PI * t);
    const window = besselI0(beta * Math.sqrt(1 - (t / centre) ** 2)) / besselI0(beta);
    kernel[i] = sinc * window;
    sum += kernel[i]!;
  }
  return kernel.map((v) => v / sum);
}

export function convolveSame(input: Float64Array, kernel: Float64Array): Float64Array {
  const half = (kernel.length - 1) / 2;
  const out = new Float64Array(input.length);
  for (let n = 0; n < input.length; n++) {
    let acc = 0;
    const from = Math.max(0, n + half - (input.length - 1));
    const to = Math.min(kernel.length - 1, n + half);
    for (let k = from; k <= to; k++) acc += kernel[k]! * input[n + half - k]!;
    out[n] = acc;
  }
  return out;
}

/**
 * EBU Tech 3341 cases 20 to 23: a sine at fs/6, amplitude 0.5, interrupted by
 * one period of a sine at fs/4, amplitude 1.0, continuous in phase on both
 * sides. Synthesised at 4 fs, low-pass filtered, then decimated by four
 * starting at `offset`, so the same peak lands at four different places
 * between the output samples.
 *
 * Also returns the peak of the filtered signal at 4 fs: the best available
 * answer to "what is the true peak of this", independent of the meter.
 */
export function interSampleBurst(
  offset: 0 | 1 | 2 | 3,
  sampleRate = 48_000,
): { signal: Signal; oversampledPeak: number } {
  const highRate = 4 * sampleRate;
  const carrierPeriod = 24; // fs/6 at 4 fs
  const burstPeriod = 16; // fs/4 at 4 fs
  const cyclesEitherSide = Math.round((0.25 * highRate) / carrierPeriod);
  const lead = cyclesEitherSide * carrierPeriod;
  const dense = new Float64Array(2 * lead + burstPeriod);

  for (let n = 0; n < lead; n++) dense[n] = 0.5 * Math.sin((2 * Math.PI * n) / carrierPeriod);
  for (let n = 0; n < burstPeriod; n++) {
    dense[lead + n] = Math.sin((2 * Math.PI * n) / burstPeriod);
  }
  for (let n = 0; n < lead; n++) {
    dense[lead + burstPeriod + n] = 0.5 * Math.sin((2 * Math.PI * n) / carrierPeriod);
  }
  fade([dense], Math.round(0.01 * highRate));

  // Anti-alias below the new Nyquist (0.125 of the 4 fs rate).
  const filtered = convolveSame(dense, lowPassKernel(0.118, 1023, 12));
  const oversampledPeak = filtered.reduce((peak, v) => Math.max(peak, Math.abs(v)), 0);

  const length = Math.floor((filtered.length - offset) / 4);
  const mono = new Float64Array(length);
  for (let n = 0; n < length; n++) mono[n] = filtered[4 * n + offset]!;
  return { signal: [mono, mono.slice()], oversampledPeak };
}

/** Deterministic white noise in [-1, 1): a small LCG, so fixtures are reproducible. */
export function noise(length: number, seed = 1): Float64Array {
  const out = new Float64Array(length);
  let state = seed >>> 0;
  for (let i = 0; i < length; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    out[i] = state / 2 ** 31 - 1;
  }
  return out;
}

export function scale(signal: Signal, gainDb: number): Signal {
  const gain = dbToLinear(gainDb);
  return signal.map((channel) => channel.map((v) => v * gain));
}

/** Interleave into 16-bit, 24-bit or float WAV bytes. */
export function encodeWav(
  signal: Signal,
  sampleRate: number,
  format: 'pcm16' | 'pcm24' | 'float32' = 'pcm24',
): Buffer {
  const channels = signal.length;
  const frames = signal[0]!.length;
  const bytes = format === 'pcm16' ? 2 : format === 'pcm24' ? 3 : 4;
  const data = Buffer.alloc(frames * channels * bytes);
  let offset = 0;
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < channels; c++) {
      const v = signal[c]![i]!;
      if (format === 'float32') {
        data.writeFloatLE(v, offset);
      } else {
        const full = 2 ** (bytes * 8 - 1);
        const q = Math.max(-full, Math.min(full - 1, Math.round(v * full)));
        data.writeIntLE(q, offset, bytes);
      }
      offset += bytes;
    }
  }
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'latin1');
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVEfmt ', 8, 'latin1');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(format === 'float32' ? 3 : 1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * channels * bytes, 28);
  header.writeUInt16LE(channels * bytes, 32);
  header.writeUInt16LE(bytes * 8, 34);
  header.write('data', 36, 'latin1');
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}
