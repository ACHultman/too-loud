import { BiquadChain } from './biquad.ts';
import { kWeighting } from './kweighting.ts';

/** BS.1770-5 equation (2): the constant that cancels the K-weighting gain at 997 Hz. */
const LOUDNESS_OFFSET = -0.691;
/** BS.1770-5 equation (6): absolute gating threshold, LKFS. */
const ABSOLUTE_GATE = -70;
/** BS.1770-5 equation (6): relative gate, LU below the absolute-gated level. */
const RELATIVE_GATE = -10;
/** EBU Tech 3342 section 3.1: relative gate for loudness range. */
const LRA_RELATIVE_GATE = -20;
const LRA_LOW_PERCENTILE = 10;
const LRA_HIGH_PERCENTILE = 95;

/** Gating blocks overlap by 75%, so a new one starts every quarter block. */
const HOPS_PER_MOMENTARY = 4;
/** 3 s short-term window over the same 100 ms hop. */
const HOPS_PER_SHORT_TERM = 30;

export function energyToLufs(meanSquare: number): number {
  return meanSquare > 0 ? LOUDNESS_OFFSET + 10 * Math.log10(meanSquare) : -Infinity;
}

export interface LoudnessResult {
  /** Gated programme loudness, LUFS. Null when nothing clears the -70 LUFS gate. */
  integrated: number | null;
  /** The relative gate that was applied, LUFS. */
  relativeThreshold: number | null;
  /** EBU Tech 3342 loudness range, LU. Null when shorter than one 3 s window. */
  loudnessRange: number | null;
  /** Highest 400 ms loudness, LUFS. Null when shorter than 400 ms. */
  maxMomentary: number | null;
  /** Highest 3 s loudness, LUFS. Null when shorter than 3 s. */
  maxShortTerm: number | null;
  /** Number of 400 ms gating blocks measured, and how many survived both gates. */
  gatingBlocks: number;
  gatingBlocksUsed: number;
}

/**
 * Streaming BS.1770-5 / EBU R 128 loudness meter.
 *
 * Feed it planar blocks of any size. Integrated loudness and loudness range
 * are computed on the standard 100 ms grid of overlapping blocks. The two
 * maxima are tracked with windows that slide one sample at a time, which is
 * what "sliding rectangular time window" means in EBU Tech 3341 and is what
 * the file-based conformance cases 10 and 13 actually test.
 */
export class LoudnessMeter {
  readonly sampleRate: number;
  private readonly weights: Float64Array;
  private readonly filters: BiquadChain[];

  /** Samples per 100 ms hop: a 400 ms gating block "to the nearest sample", quartered. */
  private readonly hop: number;
  private readonly momentaryLength: number;
  private readonly shortTermLength: number;

  /** Channel-weighted energy summed over each completed hop. */
  private bins = new Float64Array(1024);
  private binCount = 0;
  private binSum = 0;
  private binFill = 0;

  /** Last 3 s of per-sample weighted energy, for the sliding windows. */
  private readonly ring: Float64Array;
  private ringPos = 0;
  private samples = 0;
  private momentarySum = 0;
  private shortTermSum = 0;
  private momentaryPeak = 0;
  private shortTermPeak = 0;

  private scratch = new Float64Array(0);
  private energy = new Float64Array(0);

  constructor(sampleRate: number, channelWeights: readonly number[]) {
    this.sampleRate = sampleRate;
    this.weights = Float64Array.from(channelWeights);
    const sections = kWeighting(sampleRate);
    this.filters = channelWeights.map(() => new BiquadChain(sections));
    this.hop = Math.round(sampleRate / 10);
    this.momentaryLength = this.hop * HOPS_PER_MOMENTARY;
    this.shortTermLength = this.hop * HOPS_PER_SHORT_TERM;
    this.ring = new Float64Array(this.shortTermLength);
  }

  /** `channels[c][0..frames)` are samples with full scale at +/-1.0. */
  process(channels: readonly ArrayLike<number>[], frames: number): void {
    if (channels.length !== this.weights.length) {
      throw new RangeError(`expected ${this.weights.length} channels, got ${channels.length}`);
    }
    if (this.scratch.length < frames) {
      this.scratch = new Float64Array(frames);
      this.energy = new Float64Array(frames);
    }
    const { scratch, energy } = this;
    energy.fill(0, 0, frames);

    for (let c = 0; c < channels.length; c++) {
      const g = this.weights[c]!;
      if (g === 0) continue; // LFE: not part of the measurement.
      this.filters[c]!.process(channels[c]!, scratch, frames);
      for (let i = 0; i < frames; i++) {
        const y = scratch[i]!;
        energy[i]! += g * y * y;
      }
    }

    const { ring, hop } = this;
    const ringLength = ring.length;
    const momentaryLag = ringLength - this.momentaryLength;
    let { ringPos, samples, momentarySum, shortTermSum, momentaryPeak, shortTermPeak } = this;
    let { binSum, binFill } = this;

    for (let i = 0; i < frames; i++) {
      const e = energy[i]!;
      let lagPos = ringPos + momentaryLag;
      if (lagPos >= ringLength) lagPos -= ringLength;
      shortTermSum += e - ring[ringPos]!;
      momentarySum += e - ring[lagPos]!;
      ring[ringPos] = e;
      if (++ringPos === ringLength) ringPos = 0;
      samples++;

      if (samples >= this.momentaryLength && momentarySum > momentaryPeak) {
        momentaryPeak = momentarySum;
      }
      if (samples >= ringLength && shortTermSum > shortTermPeak) shortTermPeak = shortTermSum;

      binSum += e;
      if (++binFill === hop) {
        this.pushBin(binSum);
        binSum = 0;
        binFill = 0;
        // Running sums drift by a few ulps per sample. Every hop boundary the
        // windows line up with whole bins, so restate them exactly.
        momentarySum = this.tailSum(HOPS_PER_MOMENTARY, momentarySum);
        shortTermSum = this.tailSum(HOPS_PER_SHORT_TERM, shortTermSum);
      }
    }

    this.ringPos = ringPos;
    this.samples = samples;
    this.momentarySum = momentarySum;
    this.shortTermSum = shortTermSum;
    this.momentaryPeak = momentaryPeak;
    this.shortTermPeak = shortTermPeak;
    this.binSum = binSum;
    this.binFill = binFill;
  }

  private pushBin(sum: number): void {
    if (this.binCount === this.bins.length) {
      const grown = new Float64Array(this.bins.length * 2);
      grown.set(this.bins);
      this.bins = grown;
    }
    this.bins[this.binCount++] = sum;
  }

  private tailSum(count: number, fallback: number): number {
    if (this.binCount < count) return fallback;
    let sum = 0;
    for (let i = this.binCount - count; i < this.binCount; i++) sum += this.bins[i]!;
    return sum;
  }

  /** Length of one hop in seconds: 100 ms to the nearest sample. */
  get hopSeconds(): number {
    return this.hop / this.sampleRate;
  }

  /** Highest momentary loudness so far, LUFS; -Infinity before 400 ms. */
  get maxMomentary(): number {
    return energyToLufs(this.momentaryPeak / this.momentaryLength);
  }

  /** Highest short-term loudness so far, LUFS; -Infinity before 3 s. */
  get maxShortTerm(): number {
    return energyToLufs(this.shortTermPeak / this.shortTermLength);
  }

  /** Loudness of every complete window of `hops` hops, one value per 100 ms. */
  private series(hops: number): Float64Array {
    const count = Math.max(0, this.binCount - hops + 1);
    const out = new Float64Array(count);
    let sum = 0;
    for (let i = 0; i < this.binCount; i++) {
      sum += this.bins[i]!;
      if (i >= hops) sum -= this.bins[i - hops]!;
      if (i >= hops - 1) {
        // Recompute now and then; subtracting a loud passage leaves residue.
        if ((i & 0xff) === 0) {
          sum = 0;
          for (let j = i - hops + 1; j <= i; j++) sum += this.bins[j]!;
        }
        out[i - hops + 1] = Math.max(0, sum) / (hops * this.hop);
      }
    }
    return out;
  }

  /** Mean-square energy of each 400 ms gating block. */
  momentaryEnergies(): Float64Array {
    return this.series(HOPS_PER_MOMENTARY);
  }

  /** Mean-square energy of each 3 s window, sampled at 10 Hz. */
  shortTermEnergies(): Float64Array {
    return this.series(HOPS_PER_SHORT_TERM);
  }

  result(): LoudnessResult {
    const blocks = this.momentaryEnergies();
    const gated = gatedLoudness(blocks);
    const peakM = this.maxMomentary;
    const peakS = this.maxShortTerm;
    return {
      integrated: gated.loudness,
      relativeThreshold: gated.relativeThreshold,
      loudnessRange: loudnessRange(this.shortTermEnergies()),
      maxMomentary: Number.isFinite(peakM) ? peakM : null,
      maxShortTerm: Number.isFinite(peakS) ? peakS : null,
      gatingBlocks: blocks.length,
      gatingBlocksUsed: gated.used,
    };
  }
}

/**
 * BS.1770-5 equations (5) to (7): two-stage gating over 400 ms block energies.
 */
export function gatedLoudness(blockEnergies: Float64Array): {
  loudness: number | null;
  relativeThreshold: number | null;
  used: number;
} {
  const absoluteEnergy = 10 ** ((ABSOLUTE_GATE - LOUDNESS_OFFSET) / 10);

  let sum = 0;
  let count = 0;
  for (const z of blockEnergies) {
    if (z > absoluteEnergy) {
      sum += z;
      count++;
    }
  }
  if (count === 0) return { loudness: null, relativeThreshold: null, used: 0 };

  const relativeThreshold = energyToLufs(sum / count) + RELATIVE_GATE;
  const relativeEnergy = 10 ** ((relativeThreshold - LOUDNESS_OFFSET) / 10);

  sum = 0;
  count = 0;
  for (const z of blockEnergies) {
    if (z > relativeEnergy && z > absoluteEnergy) {
      sum += z;
      count++;
    }
  }
  if (count === 0) return { loudness: null, relativeThreshold, used: 0 };
  return { loudness: energyToLufs(sum / count), relativeThreshold, used: count };
}

/**
 * EBU Tech 3342 loudness range, following the reference MATLAB listing in
 * section 5: absolute gate at -70 LUFS, relative gate 20 LU under the
 * absolute-gated level, then the spread between the 10th and 95th percentiles.
 */
export function loudnessRange(shortTermEnergies: Float64Array): number | null {
  const absoluteEnergy = 10 ** ((ABSOLUTE_GATE - LOUDNESS_OFFSET) / 10);

  let sum = 0;
  let count = 0;
  for (const z of shortTermEnergies) {
    if (z >= absoluteEnergy) {
      sum += z;
      count++;
    }
  }
  if (count === 0) return null;

  const relativeEnergy = (sum / count) * 10 ** (LRA_RELATIVE_GATE / 10);
  const kept = shortTermEnergies.filter((z) => z >= absoluteEnergy && z >= relativeEnergy);
  if (kept.length === 0) return null;
  kept.sort();

  const at = (percentile: number): number =>
    kept[Math.round(((kept.length - 1) * percentile) / 100)]!;
  return 10 * Math.log10(at(LRA_HIGH_PERCENTILE) / at(LRA_LOW_PERCENTILE));
}
