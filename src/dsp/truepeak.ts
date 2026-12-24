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

const CHUNK = 64;

/**
 * `bs1770` is the Annex 2 interpolator above and the default. `precise` is an
 * alternative of this project's own: 8x oversampling through a 48-tap-per-phase
 * Kaiser-windowed sinc. It is not what BS.1770 prints; docs/true-peak.md has
 * the measurements that say when the difference matters.
 */
export type TruePeakMode = 'bs1770' | 'precise';

/**
 * Annex 2 asks for an oversampled rate of at least 192 kHz and says signals
 * already at a high rate "require proportionately less over-sampling". Two of
 * the four phases are a 2x interpolator; above 176.4 kHz the samples are dense
 * enough to read directly.
 */
export function oversamplingFactor(sampleRate: number, mode: TruePeakMode = 'bs1770'): number {
  if (mode === 'precise') {
    // The same rule one octave up: reach at least 384 kHz.
    if (sampleRate < 88_200) return 8;
    if (sampleRate < 176_400) return 4;
    if (sampleRate < 352_800) return 2;
    return 1;
  }
  if (sampleRate < 88_200) return 4;
  if (sampleRate < 176_400) return 2;
  return 1;
}

function annex2Phases(factor: number): Float64Array[] {
  const pick = factor === 4 ? [0, 1, 2, 3] : factor === 2 ? [0, 2] : [];
  return pick.map((p) => Float64Array.from(PHASES[p]!));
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

const PRECISE_TAPS = 48;
const PRECISE_BETA = 10;

/**
 * The fractional phases of a Kaiser-windowed sinc interpolator. Phase zero is
 * left out: for this design it returns the input samples, and the meter reads
 * those anyway. Each phase is normalised to unity gain at DC.
 *
 * `phases[p - 1][k]` multiplies the sample `k` back from the newest, for the
 * output `p / factor` of a sample period after the one `taps / 2` back.
 */
export function kaiserPhases(factor: number, taps: number, beta: number): Float64Array[] {
  const half = taps / 2;
  const reach = half * factor;
  const phases: Float64Array[] = [];
  for (let p = 1; p < factor; p++) {
    const h = new Float64Array(taps);
    let sum = 0;
    for (let k = 0; k < taps; k++) {
      const m = (k - half) * factor + p;
      const t = m / factor;
      const sinc = Math.sin(Math.PI * t) / (Math.PI * t);
      const window = besselI0(beta * Math.sqrt(1 - (m / reach) ** 2)) / besselI0(beta);
      h[k] = sinc * window;
      sum += h[k]!;
    }
    phases.push(h.map((v) => v / sum));
  }
  return phases;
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
  readonly factor: number;
  readonly mode: TruePeakMode;
  /** Zero samples to feed at the end so the last real ones clear the filter. */
  readonly tail: number;
  private readonly phases: Float64Array[];
  private readonly taps: number;
  private readonly bound: number;
  private work: Float64Array;
  private samplePeakValue = 0;
  private interpolatedPeak = 0;

  constructor(sampleRate: number, mode: TruePeakMode = 'bs1770') {
    this.mode = mode;
    this.factor = oversamplingFactor(sampleRate, mode);
    this.phases =
      mode === 'precise'
        ? kaiserPhases(this.factor, PRECISE_TAPS, PRECISE_BETA)
        : annex2Phases(this.factor);
    this.taps = this.phases[0]?.length ?? 1;
    this.tail = this.taps;
    this.work = new Float64Array(this.taps - 1 + 4096);
    this.bound = Math.max(
      1,
      ...this.phases.map((phase) => phase.reduce((sum, h) => sum + Math.abs(h), 0)),
    );
  }

  process(samples: ArrayLike<number>, frames: number): void {
    const { phases, bound, taps } = this;
    const history = taps - 1;
    if (this.work.length < history + frames) {
      const grown = new Float64Array(history + frames);
      grown.set(this.work.subarray(0, history));
      this.work = grown;
    }
    const { work } = this;
    let samplePeak = this.samplePeakValue;
    let peak = Math.max(this.interpolatedPeak, samplePeak);

    for (let i = 0; i < frames; i++) work[history + i] = samples[i]!;

    for (let start = 0; start < frames; start += CHUNK) {
      const end = Math.min(frames, start + CHUNK);

      let chunkMax = 0;
      for (let i = start; i < end + history; i++) {
        const a = Math.abs(work[i]!);
        if (a > chunkMax) chunkMax = a;
      }
      // Only the chunk's own samples count towards the sample peak; the
      // leading history was counted when it arrived.
      for (let i = start + history; i < end + history; i++) {
        const a = Math.abs(work[i]!);
        if (a > samplePeak) samplePeak = a;
      }
      if (samplePeak > peak) peak = samplePeak;
      if (chunkMax * bound <= peak) continue;

      for (const h of phases) {
        for (let n = start + history; n < end + history; n++) {
          let acc = 0;
          for (let k = 0; k < taps; k++) acc += h[k]! * work[n - k]!;
          const a = Math.abs(acc);
          if (a > peak) peak = a;
        }
      }
    }

    work.copyWithin(0, frames, frames + history);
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
