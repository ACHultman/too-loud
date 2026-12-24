import { type BiquadCoefficients, cascadeFirstOrder } from './biquad.ts';

/**
 * A-weighting, IEC 61672-1.
 *
 * The standard defines the curve by an analogue transfer function with four
 * zeros at the origin, double poles at f1 and f4 and single poles at f2 and
 * f3, normalised to 0 dB at 1 kHz. The pole frequencies are not free
 * constants: they follow from the reference values below, and working them
 * out here gives the familiar 20.6 Hz, 107.7 Hz, 737.9 Hz and 12 194 Hz.
 */
const F_R = 1000;
const F_L = 10 ** 1.5;
const F_H = 10 ** 3.9;
const F_A = 10 ** 2.45;
const D_SQUARED = 0.5;

function polePair(): [number, number] {
  const c = F_L ** 2 * F_H ** 2;
  const b =
    (F_R ** 2 + (F_L ** 2 * F_H ** 2) / F_R ** 2 - D_SQUARED ** 0.5 * (F_L ** 2 + F_H ** 2)) /
    (1 - D_SQUARED ** 0.5);
  const root = Math.sqrt(b * b - 4 * c);
  return [Math.sqrt((-b - root) / 2), Math.sqrt((-b + root) / 2)];
}

const [F1, F4] = polePair();
const F2 = ((3 - Math.sqrt(5)) / 2) * F_A;
const F3 = ((3 + Math.sqrt(5)) / 2) * F_A;

export const A_WEIGHTING_POLES = { f1: F1, f2: F2, f3: F3, f4: F4 } as const;

function analogueGain(f: number): number {
  const f2 = f * f;
  return (
    (F4 ** 2 * f2 * f2) /
    ((f2 + F1 ** 2) * Math.sqrt(f2 + F2 ** 2) * Math.sqrt(f2 + F3 ** 2) * (f2 + F4 ** 2))
  );
}

const GAIN_AT_1K = analogueGain(1000);

/** The analogue A-weighting curve in dB at `frequency` Hz: the target to hit. */
export function aWeightingDb(frequency: number): number {
  return 20 * Math.log10(analogueGain(frequency) / GAIN_AT_1K);
}

interface FirstOrder {
  b0: number;
  b1: number;
  a1: number;
}

/** s / (s + w): bilinear transform with the corner pre-warped. */
function highPass(corner: number, sampleRate: number): FirstOrder {
  const k = Math.tan((Math.PI * corner) / sampleRate);
  return { b0: 1 / (1 + k), b1: -1 / (1 + k), a1: -(1 - k) / (1 + k) };
}

/**
 * w / (s + w) for the 12.2 kHz poles.
 *
 * A bilinear transform puts a zero at Nyquist, which at 44.1 or 48 kHz drags
 * the top octave down well before the analogue curve does. A first-order
 * digital section has a squared magnitude of the form (A + B c) / (1 + D c)
 * with c = cos(w): three free numbers. So instead it is fitted to the
 * analogue response exactly at DC and at two frequencies near the top of the
 * audio band. The test suite measures how far the result strays in between.
 */
function lowPassMagnitudeMatched(corner: number, sampleRate: number): FirstOrder {
  const target = (f: number): number => 1 / (1 + (f / corner) ** 2);
  const fa = Math.min(10_000, 0.23 * sampleRate);
  const fb = Math.min(20_000, 0.45 * sampleRate);
  const ca = Math.cos((2 * Math.PI * fa) / sampleRate);
  const cb = Math.cos((2 * Math.PI * fb) / sampleRate);
  const ga = target(fa);
  const gb = target(fb);

  // Three equations A + B c - g D c = g, at c = 1 (g = 1), ca and cb.
  // Subtracting the first from the other two leaves a 2x2 system in B and D.
  const m11 = ca - 1;
  const m12 = 1 - ga * ca;
  const m21 = cb - 1;
  const m22 = 1 - gb * cb;
  const det = m11 * m22 - m12 * m21;
  const b = ((ga - 1) * m22 - m12 * (gb - 1)) / det;
  const d = (m11 * (gb - 1) - (ga - 1) * m21) / det;
  const a = 1 + d - b;

  // Spectral factorisation back to a minimum-phase section.
  const a1 = d === 0 ? 0 : (1 - Math.sqrt(1 - d * d)) / d;
  const scale = 1 + a1 * a1;
  const plus = Math.sqrt((a + b) * scale);
  const minus = Math.sqrt(Math.max(0, (a - b) * scale));
  return { b0: (plus + minus) / 2, b1: (plus - minus) / 2, a1 };
}

function sectionResponse(s: BiquadCoefficients, frequency: number, sampleRate: number): number {
  const w = (2 * Math.PI * frequency) / sampleRate;
  const re = (k: number): number => Math.cos(k * w);
  const im = (k: number): number => -Math.sin(k * w);
  const nr = s.b0 + s.b1 * re(1) + s.b2 * re(2);
  const ni = s.b1 * im(1) + s.b2 * im(2);
  const dr = 1 + s.a1 * re(1) + s.a2 * re(2);
  const di = s.a1 * im(1) + s.a2 * im(2);
  return Math.sqrt((nr * nr + ni * ni) / (dr * dr + di * di));
}

/** Three biquads implementing A-weighting at `sampleRate`, 0 dB at 1 kHz. */
export function aWeighting(sampleRate: number): BiquadCoefficients[] {
  const hp1 = highPass(F1, sampleRate);
  const lp4 = lowPassMagnitudeMatched(F4, sampleRate);
  const sections = [
    cascadeFirstOrder(hp1, hp1),
    cascadeFirstOrder(highPass(F2, sampleRate), highPass(F3, sampleRate)),
    cascadeFirstOrder(lp4, lp4),
  ];
  const gain = sections.reduce((g, s) => g * sectionResponse(s, 1000, sampleRate), 1);
  const first = sections[0]!;
  sections[0] = { ...first, b0: first.b0 / gain, b1: first.b1 / gain, b2: first.b2 / gain };
  return sections;
}

/** Response of the digital filter in dB, for checking it against the curve. */
export function aWeightingFilterDb(frequency: number, sampleRate: number): number {
  return (
    20 *
    Math.log10(
      aWeighting(sampleRate).reduce((g, s) => g * sectionResponse(s, frequency, sampleRate), 1),
    )
  );
}
