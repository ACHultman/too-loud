import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { type OpenOptions, openAudio } from './audio/open.ts';
import { type AudioFormat, type AudioSource, UserError } from './audio/types.ts';
import { aWeighting } from './dsp/aweighting.ts';
import { BiquadChain } from './dsp/biquad.ts';
import { channelLayout, MAX_SAMPLE_RATE, MIN_SAMPLE_RATE } from './dsp/kweighting.ts';
import { LoudnessMeter, type LoudnessResult } from './dsp/loudness.ts';
import { toDecibels, TruePeakMeter, type TruePeakMode } from './dsp/truepeak.ts';

/** A full-scale sine has a mean square of one half: the AES17 0 dBFS reference. */
const FULL_SCALE_SINE_MEAN_SQUARE = 0.5;

export interface Measurement extends LoudnessResult {
  durationSeconds: number;
  frames: number;
  /** Maximum true peak over all channels, dBTP. Null for digital silence. */
  truePeak: number | null;
  /** Maximum sample peak over all channels, dBFS. */
  samplePeak: number | null;
  truePeakOversampling: number;
  /** Which interpolator produced the true peak: Annex 2, or the opt-in alternative. */
  truePeakMode: TruePeakMode;
  /**
   * A-weighted RMS level of each channel over the whole file, ungated, in dB
   * relative to a full-scale sine. Null for a silent channel.
   */
  aWeightedLevels: (number | null)[];
  channelLayout: string;
  channelLayoutAssumed: boolean;
}

/** Streaming measurement of everything this tool reports about a signal. */
export class Analyzer {
  private readonly loudness: LoudnessMeter;
  private readonly peaks: TruePeakMeter[];
  private readonly aFilters: BiquadChain[];
  private readonly aEnergy: Float64Array;
  private readonly layout: ReturnType<typeof channelLayout>;
  private readonly sampleRate: number;
  private scratch = new Float64Array(0);
  private frames = 0;

  constructor(sampleRate: number, channels: number, truePeakMode: TruePeakMode = 'bs1770') {
    if (!(sampleRate >= MIN_SAMPLE_RATE && sampleRate <= MAX_SAMPLE_RATE)) {
      throw new UserError(
        'unsupported_format',
        `A sample rate of ${sampleRate} Hz is outside what this meter supports ` +
          `(${MIN_SAMPLE_RATE} to ${MAX_SAMPLE_RATE} Hz).`,
      );
    }
    this.sampleRate = sampleRate;
    this.layout = channelLayout(channels);
    this.loudness = new LoudnessMeter(sampleRate, this.layout.weights);
    this.peaks = Array.from(
      { length: channels },
      () => new TruePeakMeter(sampleRate, truePeakMode),
    );
    const sections = aWeighting(sampleRate);
    this.aFilters = Array.from({ length: channels }, () => new BiquadChain(sections));
    this.aEnergy = new Float64Array(channels);
  }

  process(channels: readonly ArrayLike<number>[], frames: number): void {
    if (this.scratch.length < frames) this.scratch = new Float64Array(frames);
    const { scratch } = this;
    this.loudness.process(channels, frames);
    for (let c = 0; c < channels.length; c++) {
      this.peaks[c]!.process(channels[c]!, frames);
      this.aFilters[c]!.process(channels[c]!, scratch, frames);
      let sum = 0;
      for (let i = 0; i < frames; i++) sum += scratch[i]! * scratch[i]!;
      this.aEnergy[c]! += sum;
    }
    this.frames += frames;
  }

  finish(): Measurement {
    // Let the interpolator ring out so a peak in the final samples is seen.
    const tail = new Float64Array(this.peaks[0]?.tail ?? 0);
    for (const peak of this.peaks) peak.process(tail, tail.length);

    const truePeak = Math.max(0, ...this.peaks.map((p) => p.truePeak));
    const samplePeak = Math.max(0, ...this.peaks.map((p) => p.samplePeak));
    return {
      ...this.loudness.result(),
      durationSeconds: this.frames / this.sampleRate,
      frames: this.frames,
      truePeak: truePeak > 0 ? toDecibels(truePeak) : null,
      samplePeak: samplePeak > 0 ? toDecibels(samplePeak) : null,
      truePeakOversampling: this.peaks[0]?.factor ?? 1,
      truePeakMode: this.peaks[0]?.mode ?? 'bs1770',
      aWeightedLevels: Array.from(this.aEnergy, (energy) =>
        energy > 0 && this.frames > 0
          ? 10 * Math.log10(energy / this.frames / FULL_SCALE_SINE_MEAN_SQUARE)
          : null,
      ),
      channelLayout: this.layout.name,
      channelLayoutAssumed: this.layout.assumed,
    };
  }
}

export interface AnalyzeLimits {
  /** Wall-clock budget for one measurement. */
  timeoutMs: number;
  /** Longest programme that will be measured, in hours. */
  maxHours: number;
}

export interface MeasureOptions {
  /** Defaults to the BS.1770 Annex 2 interpolator. */
  truePeakMode?: TruePeakMode;
}

export function analyzeLimitsFromEnv(env: NodeJS.ProcessEnv = process.env): AnalyzeLimits {
  const seconds = Number(env.TOO_LOUD_TIMEOUT_S);
  return {
    timeoutMs: Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 180_000,
    maxHours: 12,
  };
}

export interface FileMeasurement {
  path: string;
  bytes: number;
  format: AudioFormat;
  measurement: Measurement;
  notes: string[];
}

async function drain(
  source: AudioSource,
  limits: AnalyzeLimits,
  signal: AbortSignal,
  options: MeasureOptions,
): Promise<Measurement> {
  const { sampleRate, channels } = source.format;
  const analyzer = new Analyzer(sampleRate, channels, options.truePeakMode);
  const maxFrames = limits.maxHours * 3600 * sampleRate;
  let frames = 0;
  let lastYield = performance.now();

  for await (const block of source.blocks(signal)) {
    analyzer.process(block.channels, block.frames);
    frames += block.frames;
    if (frames > maxFrames) {
      throw new UserError(
        'file_too_long',
        `This runs past ${limits.maxHours} hours of audio, which is where I stop measuring.`,
      );
    }
    // Decoding from memory never awaits on its own; come up for air so the
    // transport stays responsive and a cancellation can land.
    if (performance.now() - lastYield > 20) {
      await yieldToEventLoop();
      lastYield = performance.now();
    }
  }
  if (frames === 0) throw new UserError('empty_file', 'The file contains no audio samples.');
  return analyzer.finish();
}

/** Open, decode and measure a file, within the configured bounds. */
export async function measureFile(
  input: string,
  options: OpenOptions,
  limits: AnalyzeLimits,
  cancel?: AbortSignal,
  measure: MeasureOptions = {},
): Promise<FileMeasurement> {
  const timeout = AbortSignal.timeout(limits.timeoutMs);
  const signal = cancel ? AbortSignal.any([cancel, timeout]) : timeout;

  try {
    const { source, path, bytes } = await openAudio(input, options, signal);
    try {
      const measurement = await drain(source, limits, signal, measure);
      return { path, bytes, format: source.format, measurement, notes: source.notes };
    } finally {
      await source.close();
    }
  } catch (error) {
    if (timeout.aborted) {
      throw new UserError(
        'timeout',
        `Measuring took longer than ${Math.round(limits.timeoutMs / 1000)} s and was stopped ` +
          '(TOO_LOUD_TIMEOUT_S).',
      );
    }
    throw error;
  }
}
