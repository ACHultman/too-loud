import { noise } from '../test/noise.ts';

/**
 * A synthetic "loud master": a four-on-the-floor loop pushed hard into a
 * clipper. Nobody's record, and the same samples every time. The web page's
 * demo button plays the same thing, so this file must not need Node.
 */
export function loudMaster(seconds: number, sampleRate = 44_100): Float64Array[] {
  const length = seconds * sampleRate;
  const beat = (60 / 124) * sampleRate;
  const hiss = [noise(length, 11), noise(length, 12)];
  const chord = [110, 164.81, 220, 261.63, 329.63];
  return [0, 1].map((c) => {
    const x = new Float64Array(length);
    for (let i = 0; i < length; i++) {
      const t = i / sampleRate;
      const inBeat = (i % beat) / sampleRate;
      const bar = Math.floor(i / (beat * 4));
      const section = bar % 32 < 8 ? 0.45 : 1; // a breakdown every 32 bars
      const kick =
        Math.sin(2 * Math.PI * (45 * inBeat + (30 * (1 - Math.exp(-inBeat * 30))) / 30)) *
        Math.exp(-inBeat * 7);
      const offbeat = ((i + beat / 2) % beat) / sampleRate;
      const hat = hiss[c]![i]! * Math.exp(-offbeat * 60) * 0.35;
      const bass = Math.sign(Math.sin(2 * Math.PI * 55 * t)) * 0.25 * (1 - Math.exp(-inBeat * 12));
      let pad = 0;
      for (const [n, f] of chord.entries())
        pad += Math.sin(2 * Math.PI * f * (1 + 0.002 * (c ? 1 : -1) * n) * t);
      const mix = section * (1.1 * kick + bass + 0.12 * pad + hat);
      x[i] = Math.tanh(1.5 * mix) * 0.97;
    }
    return x;
  });
}
