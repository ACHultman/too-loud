/**
 * The loudness curves as numbers and words: where they peak, what they do,
 * and a table of them. No DOM in this file, so Node can test it.
 */
import type { LoudnessSeries, Measurement } from '../../src/dsp/analyzer.ts';
import { clock, num } from '../../src/report.ts';

/** BS.1770's absolute gate. Under this the standard calls it silence, and so does the chart. */
export const FLOOR = -70;
export const MOMENTARY_HOPS = 4;
export const SHORT_TERM_HOPS = 30;

export const audible = (value: number | undefined): value is number =>
  value !== undefined && Number.isFinite(value) && value > FLOOR;
export const lufs = (value: number | null): string =>
  value === null ? 'n/a' : `${num(value)} LUFS`;

/** Time in seconds at which window `index` of a series ends. */
export const endOf = (index: number, hops: number, hop: number): number => (index + hops) * hop;

export interface Extremes {
  low: number;
  lowAt: number;
  high: number;
  highAt: number;
  hasSilence: boolean;
}

export function extremes(values: Float32Array, hops: number, hop: number): Extremes | null {
  let low = Infinity;
  let high = -Infinity;
  let lowAt = 0;
  let highAt = 0;
  let hasSilence = false;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (!audible(v)) {
      hasSilence = true;
      continue;
    }
    if (v < low) [low, lowAt] = [v, endOf(i, hops, hop)];
    if (v > high) [high, highAt] = [v, endOf(i, hops, hop)];
  }
  return high === -Infinity ? null : { low, lowAt, high, highAt, hasSilence };
}

/** The chart in one or two sentences, for people who will not see it. */
export function summarise(series: LoudnessSeries, m: Measurement): string {
  const shortTerm = extremes(series.shortTerm, SHORT_TERM_HOPS, series.hopSeconds);
  if (!shortTerm) {
    const momentary = extremes(series.momentary, MOMENTARY_HOPS, series.hopSeconds);
    return momentary
      ? `Too short for a 3-second reading. Momentary loudness runs from ${num(momentary.low)} ` +
          `to ${lufs(momentary.high)}.`
      : 'There is nothing above \u221270 LUFS to draw.';
  }
  const spread = shortTerm.high - shortTerm.low;
  return (
    (spread < 0.5
      ? `Short-term loudness holds at about ${lufs(shortTerm.high)} throughout. `
      : `Short-term loudness runs from ${num(shortTerm.low)} to ${lufs(shortTerm.high)}. ` +
        `The loudest three seconds end at ${clock(shortTerm.highAt)}, the quietest at ` +
        `${clock(shortTerm.lowAt)}. `) +
    (m.integrated === null ? '' : `The whole file integrates to ${lufs(m.integrated)}.`) +
    (shortTerm.hasSilence
      ? ' Stretches under \u221270 LUFS, which the standard treats as silence, are left out.'
      : '')
  );
}

/** The highest audible value in `values[from, to)`, or null. */
export function peakIn(values: Float32Array, from: number, to: number): number | null {
  let best: number | null = null;
  for (let i = Math.max(0, from); i < Math.min(values.length, to); i++) {
    const v = values[i];
    if (audible(v) && (best === null || v > best)) best = v;
  }
  return best;
}

/** One table row per stretch of the file: at most `rows` of them. */
export function tabulate(
  series: LoudnessSeries,
  rows = 24,
): { from: number; to: number; shortTerm: number | null; momentary: number | null }[] {
  const hop = series.hopSeconds;
  const hops = series.momentary.length + MOMENTARY_HOPS - 1;
  const count = Math.max(1, Math.min(rows, Math.ceil((hops * hop) / 3)));
  const out = [];
  for (let r = 0; r < count; r++) {
    const a = Math.floor((r * hops) / count);
    const b = Math.floor(((r + 1) * hops) / count);
    out.push({
      from: a * hop,
      to: b * hop,
      // A window belongs to the stretch it ends in.
      shortTerm: peakIn(series.shortTerm, a - SHORT_TERM_HOPS + 1, b - SHORT_TERM_HOPS + 1),
      momentary: peakIn(series.momentary, a - MOMENTARY_HOPS + 1, b - MOMENTARY_HOPS + 1),
    });
  }
  return out;
}
