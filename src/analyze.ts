import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { type OpenOptions, openAudio } from './audio/open.ts';
import { type AudioFormat, type AudioSource, UserError } from './audio/types.ts';
import { Analyzer, type Measurement } from './dsp/analyzer.ts';
import type { TruePeakMode } from './dsp/truepeak.ts';

export { Analyzer, type Measurement };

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
