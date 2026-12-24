/**
 * The measurement itself, with nothing in it that needs Node: the MCP server
 * and the web page both run this file. Decoding is somebody else's job.
 */
import { UserError } from '../audio/types.ts';
import { aWeighting } from './aweighting.ts';
import { BiquadChain } from './biquad.ts';
import { channelLayout, MAX_SAMPLE_RATE, MIN_SAMPLE_RATE } from './kweighting.ts';
import { energyToLufs, LoudnessMeter, type LoudnessResult } from './loudness.ts';
import { toDecibels, TruePeakMeter, type TruePeakMode } from './truepeak.ts';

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

/** Loudness over time on the 100 ms grid the gating uses, for drawing. */
export interface LoudnessSeries {
  /** Seconds between consecutive values. */
  hopSeconds: number;
  /** 400 ms loudness, LUFS. Value `i` covers the 0.4 s ending at `(i + 4) * hopSeconds`. */
  momentary: Float32Array;
  /** 3 s loudness, LUFS. Value `i` covers the 3 s ending at `(i + 30) * hopSeconds`. */
  shortTerm: Float32Array;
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

  /** The two loudness curves, as far as the signal has got. Digital silence is -Infinity. */
  series(): LoudnessSeries {
    return {
      hopSeconds: this.loudness.hopSeconds,
      momentary: Float32Array.from(this.loudness.momentaryEnergies(), energyToLufs),
      shortTerm: Float32Array.from(this.loudness.shortTermEnergies(), energyToLufs),
    };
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
