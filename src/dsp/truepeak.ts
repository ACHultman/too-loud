/**
 * True-peak estimation, ITU-R BS.1770-5 Annex 2.
 *
 * The interpolator is the order-48, four-phase FIR printed in the Annex,
 * transcribed here phase by phase. Annex 2 opens with a 12.04 dB attenuation
 * to leave headroom for integer arithmetic and notes it "is not necessary if
 * the calculations are performed in floating point", so it is omitted.
 */
const PHASES: readonly (readonly number[])[] = [
  [
    0.001708984375, 0.010986328125, -0.0196533203125, 0.033203125, -0.0594482421875,
    0.1373291015625, 0.97216796875, -0.102294921875, 0.047607421875, -0.026611328125,
    0.014892578125, -0.00830078125,
  ],
  [
    -0.0291748046875, 0.029296875, -0.0517578125, 0.089111328125, -0.16650390625, 0.465087890625,
    0.77978515625, -0.2003173828125, 0.1015625, -0.0582275390625, 0.0330810546875, -0.0189208984375,
  ],
  [
    -0.0189208984375, 0.0330810546875, -0.0582275390625, 0.1015625, -0.2003173828125, 0.77978515625,
    0.465087890625, -0.16650390625, 0.089111328125, -0.0517578125, 0.029296875, -0.0291748046875,
  ],
  [
    -0.00830078125, 0.014892578125, -0.026611328125, 0.047607421875, -0.102294921875, 0.97216796875,
    0.1373291015625, -0.0594482421875, 0.033203125, -0.0196533203125, 0.010986328125,
    0.001708984375,
  ],
];

const TAPS = 12;
const HISTORY = TAPS - 1;
const CHUNK = 64;

/**
 * Annex 2 asks for an oversampled rate of at least 192 kHz and says signals
 * already at a high rate "require proportionately less over-sampling". Two of
 * the four phases are a 2x interpolator; above 176.4 kHz the samples are dense
 * enough to read directly.
 */
export function oversamplingFactor(sampleRate: number): 1 | 2 | 4 {
  if (sampleRate < 88_200) return 4;
  if (sampleRate < 176_400) return 2;
  return 1;
}

function phasesFor(factor: 1 | 2 | 4): Float64Array[] {
  const pick = factor === 4 ? [0, 1, 2, 3] : factor === 2 ? [0, 2] : [];
  return pick.map((p) => Float64Array.from(PHASES[p]!));
}

/**
 * Streaming true-peak meter for one channel.
 *
 * The interpolated value can never exceed the largest input in the filter's
 * window times the filter's absolute coefficient sum. Chunks that cannot beat
 * the running peak by that bound are skipped, which leaves the answer
 * unchanged and skips most of the work on real programme material.
 */
export class TruePeakMeter {
  readonly factor: 1 | 2 | 4;
  private readonly phases: Float64Array[];
  private readonly bound: number;
  private work = new Float64Array(HISTORY + 4096);
  private samplePeakValue = 0;
  private interpolatedPeak = 0;

  constructor(sampleRate: number) {
    this.factor = oversamplingFactor(sampleRate);
    this.phases = phasesFor(this.factor);
    this.bound = Math.max(
      1,
      ...this.phases.map((phase) => phase.reduce((sum, h) => sum + Math.abs(h), 0)),
    );
  }

  process(samples: ArrayLike<number>, frames: number): void {
    if (this.work.length < HISTORY + frames) {
      const grown = new Float64Array(HISTORY + frames);
      grown.set(this.work.subarray(0, HISTORY));
      this.work = grown;
    }
    const { work, phases, bound } = this;
    let samplePeak = this.samplePeakValue;
    let peak = Math.max(this.interpolatedPeak, samplePeak);

    for (let i = 0; i < frames; i++) work[HISTORY + i] = samples[i]!;

    for (let start = 0; start < frames; start += CHUNK) {
      const end = Math.min(frames, start + CHUNK);

      let chunkMax = 0;
      for (let i = start; i < end + HISTORY; i++) {
        const a = Math.abs(work[i]!);
        if (a > chunkMax) chunkMax = a;
      }
      // Only the chunk's own samples count towards the sample peak; the
      // leading history was counted when it arrived.
      for (let i = start + HISTORY; i < end + HISTORY; i++) {
        const a = Math.abs(work[i]!);
        if (a > samplePeak) samplePeak = a;
      }
      if (samplePeak > peak) peak = samplePeak;
      if (chunkMax * bound <= peak) continue;

      for (const h of phases) {
        for (let n = start + HISTORY; n < end + HISTORY; n++) {
          let acc = 0;
          for (let k = 0; k < TAPS; k++) acc += h[k]! * work[n - k]!;
          const a = Math.abs(acc);
          if (a > peak) peak = a;
        }
      }
    }

    work.copyWithin(0, frames, frames + HISTORY);
    this.samplePeakValue = samplePeak;
    this.interpolatedPeak = peak;
  }

  /** Largest sample magnitude, linear, full scale = 1. */
  get samplePeak(): number {
    return this.samplePeakValue;
  }

  /**
   * True-peak estimate, linear. The continuous waveform passes through every
   * sample, so the estimate is never reported below the sample peak.
   */
  get truePeak(): number {
    return Math.max(this.interpolatedPeak, this.samplePeakValue);
  }
}

export function toDecibels(linear: number): number {
  return linear > 0 ? 20 * Math.log10(linear) : -Infinity;
}
