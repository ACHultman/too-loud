/** Kept apart from signals.ts so the web page's demo can use it: nothing here needs Node. */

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
