/**
 * Second-order IIR sections.
 *
 * Coefficients follow the convention of ITU-R BS.1770 Figure 3:
 *   y[n] = b0 x[n] + b1 x[n-1] + b2 x[n-2] - a1 y[n-1] - a2 y[n-2]
 */
export interface BiquadCoefficients {
  readonly b0: number;
  readonly b1: number;
  readonly b2: number;
  readonly a1: number;
  readonly a2: number;
}

/**
 * Re-derive a biquad for a different sample rate so that it keeps the response
 * it has at `fromRate`.
 *
 * BS.1770 publishes its filters as coefficients at 48 kHz only and says that
 * other rates "require different coefficient values, which should be chosen to
 * provide the same frequency response". This does that without any constants
 * of its own: undo the bilinear transform to recover the analogue prototype,
 * find the pole frequency, and redo the transform at the new rate with the
 * pole frequency pre-warped to land in the same place.
 *
 * With p = (1 - z^-1) / (1 + z^-1), which is j*tan(pi f / fs) on the unit
 * circle, any biquad is a ratio of quadratics in p:
 *
 *   N(p) = n0 + n1 p + n2 p^2,   D(p) = d0 + d1 p + d2 p^2
 *
 * The pole pair sits at |p| = K = sqrt(d0 / d2), i.e. f0 = fs/pi * atan(K).
 * Changing rate replaces K by K' = tan(pi f0 / fs'), which scales p by K'/K.
 */
export function retune(
  c: BiquadCoefficients,
  fromRate: number,
  toRate: number,
): BiquadCoefficients {
  if (fromRate === toRate) return c;

  const n0 = (c.b0 + c.b1 + c.b2) / 4;
  const n1 = (c.b0 - c.b2) / 2;
  const n2 = (c.b0 - c.b1 + c.b2) / 4;
  const d0 = (1 + c.a1 + c.a2) / 4;
  const d1 = (1 - c.a2) / 2;
  const d2 = (1 - c.a1 + c.a2) / 4;

  const k = Math.sqrt(d0 / d2);
  const f0 = (fromRate / Math.PI) * Math.atan(k);
  if (f0 >= toRate / 2) {
    throw new RangeError(`sample rate ${toRate} Hz is too low for a filter centred at ${f0} Hz`);
  }
  const r = Math.tan((Math.PI * f0) / toRate) / k;

  const n1r = n1 / r;
  const n2r = n2 / (r * r);
  const d1r = d1 / r;
  const d2r = d2 / (r * r);

  const a0 = d0 + d1r + d2r;
  return {
    b0: (n0 + n1r + n2r) / a0,
    b1: (2 * (n0 - n2r)) / a0,
    b2: (n0 - n1r + n2r) / a0,
    a1: (2 * (d0 - d2r)) / a0,
    a2: (d0 - d1r + d2r) / a0,
  };
}

/** Pole frequency in Hz of a biquad designed at `sampleRate`. */
export function poleFrequency(c: BiquadCoefficients, sampleRate: number): number {
  const k = Math.sqrt((1 + c.a1 + c.a2) / (1 - c.a1 + c.a2));
  return (sampleRate / Math.PI) * Math.atan(k);
}

/** Magnitude response in dB at `frequency` Hz. */
export function magnitudeDb(c: BiquadCoefficients, frequency: number, sampleRate: number): number {
  const w = (2 * Math.PI * frequency) / sampleRate;
  const c1 = Math.cos(w);
  const c2 = Math.cos(2 * w);
  const s1 = Math.sin(w);
  const s2 = Math.sin(2 * w);
  const numRe = c.b0 + c.b1 * c1 + c.b2 * c2;
  const numIm = -(c.b1 * s1 + c.b2 * s2);
  const denRe = 1 + c.a1 * c1 + c.a2 * c2;
  const denIm = -(c.a1 * s1 + c.a2 * s2);
  return 10 * Math.log10((numRe * numRe + numIm * numIm) / (denRe * denRe + denIm * denIm));
}

/** Multiply two first-order sections (b0 + b1 z^-1) / (1 + a1 z^-1) into a biquad. */
export function cascadeFirstOrder(
  x: { b0: number; b1: number; a1: number },
  y: { b0: number; b1: number; a1: number },
): BiquadCoefficients {
  return {
    b0: x.b0 * y.b0,
    b1: x.b0 * y.b1 + x.b1 * y.b0,
    b2: x.b1 * y.b1,
    a1: x.a1 + y.a1,
    a2: x.a1 * y.a1,
  };
}

/**
 * A chain of biquads with its own state, run in place over a block.
 * Transposed direct form II: two state variables per section, good numerical
 * behaviour in double precision for the low corner frequencies used here.
 */
export class BiquadChain {
  private readonly coeffs: Float64Array;
  private readonly state: Float64Array;
  private readonly sections: number;

  constructor(sections: readonly BiquadCoefficients[]) {
    this.sections = sections.length;
    this.coeffs = new Float64Array(sections.length * 5);
    this.state = new Float64Array(sections.length * 2);
    sections.forEach((s, i) => {
      this.coeffs.set([s.b0, s.b1, s.b2, s.a1, s.a2], i * 5);
    });
  }

  /** Filter `input[0..frames)` into `output[0..frames)`. The two may alias. */
  process(input: ArrayLike<number>, output: Float64Array, frames: number): void {
    const { coeffs, state } = this;
    // Sections are run two at a time in one pass over the block. Each sample
    // sees the same operations in the same order as it would one section at a
    // time, so the output is identical; it just touches the block less often.
    let s = 0;
    for (; s + 1 < this.sections; s += 2) {
      const c = s * 5;
      const b0 = coeffs[c]!;
      const b1 = coeffs[c + 1]!;
      const b2 = coeffs[c + 2]!;
      const a1 = coeffs[c + 3]!;
      const a2 = coeffs[c + 4]!;
      const d0 = coeffs[c + 5]!;
      const d1 = coeffs[c + 6]!;
      const d2 = coeffs[c + 7]!;
      const e1 = coeffs[c + 8]!;
      const e2 = coeffs[c + 9]!;
      let z1 = state[s * 2]!;
      let z2 = state[s * 2 + 1]!;
      let w1 = state[s * 2 + 2]!;
      let w2 = state[s * 2 + 3]!;
      const src = s === 0 ? input : output;
      for (let i = 0; i < frames; i++) {
        const x = src[i]!;
        const y = b0 * x + z1;
        z1 = b1 * x - a1 * y + z2;
        z2 = b2 * x - a2 * y;
        const v = d0 * y + w1;
        w1 = d1 * y - e1 * v + w2;
        w2 = d2 * y - e2 * v;
        output[i] = v;
      }
      state[s * 2] = flush(z1);
      state[s * 2 + 1] = flush(z2);
      state[s * 2 + 2] = flush(w1);
      state[s * 2 + 3] = flush(w2);
    }
    if (s < this.sections) {
      const c = s * 5;
      const b0 = coeffs[c]!;
      const b1 = coeffs[c + 1]!;
      const b2 = coeffs[c + 2]!;
      const a1 = coeffs[c + 3]!;
      const a2 = coeffs[c + 4]!;
      let z1 = state[s * 2]!;
      let z2 = state[s * 2 + 1]!;
      const src = s === 0 ? input : output;
      for (let i = 0; i < frames; i++) {
        const x = src[i]!;
        const y = b0 * x + z1;
        z1 = b1 * x - a1 * y + z2;
        z2 = b2 * x - a2 * y;
        output[i] = y;
      }
      state[s * 2] = flush(z1);
      state[s * 2 + 1] = flush(z2);
    }
  }
}

/** Flush denormals so a long digital silence does not slow the loop down. */
function flush(value: number): number {
  return Math.abs(value) < 1e-300 ? 0 : value;
}
