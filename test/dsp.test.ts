import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Analyzer } from '../src/analyze.ts';
import {
  A_WEIGHTING_POLES,
  aWeighting,
  aWeightingDb,
  aWeightingFilterDb,
} from '../src/dsp/aweighting.ts';
import {
  type BiquadCoefficients,
  BiquadChain,
  magnitudeDb,
  poleFrequency,
  retune,
} from '../src/dsp/biquad.ts';
import { channelLayout, K_STAGE_1, K_STAGE_2, kWeighting } from '../src/dsp/kweighting.ts';
import {
  kaiserPhases,
  oversamplingFactor,
  toDecibels,
  TruePeakMeter,
} from '../src/dsp/truepeak.ts';
import { analyze } from './conformance-cases.ts';
import { interSampleBurst, interSampleSine, noise, tones } from './signals.ts';

const RATES = [16_000, 22_050, 32_000, 44_100, 48_000, 88_200, 96_000, 176_400, 192_000];

test('BS.1770: a 0 dBFS 997 Hz sine in one channel reads -3.01 LKFS', () => {
  const [left] = tones([{ seconds: 10, dbfs: 0 }], { frequency: 997, channels: 1 });
  const silent = new Float64Array(left!.length);
  const measured = analyze([left!, silent]).finish().integrated;
  assert.ok(measured !== null && Math.abs(measured - -3.01) < 0.01, `measured ${measured}`);
});

test('BS.1770: the same sine reads -3.01 LKFS at every sample rate, within 0.05 dB', () => {
  for (const sampleRate of RATES) {
    const signal = tones([{ seconds: 5, dbfs: 0 }], { frequency: 997, channels: 1, sampleRate });
    const measured = analyze(signal, sampleRate).finish().integrated;
    assert.ok(
      measured !== null && Math.abs(measured - -3.01) < 0.05,
      `${sampleRate} Hz: measured ${measured}`,
    );
  }
});

test('EBU Tech 3341 alignment: a -18 dBFS 1 kHz stereo sine reads -18.0 LUFS', () => {
  const measured = analyze(tones([{ seconds: 10, dbfs: -18 }])).finish().integrated;
  assert.ok(measured !== null && Math.abs(measured - -18) < 0.05, `measured ${measured}`);
});

test('K-weighting at 48 kHz is the published table, untouched', () => {
  assert.deepEqual(kWeighting(48_000), [K_STAGE_1, K_STAGE_2]);
});

test('retuning to another rate and back recovers the published coefficients', () => {
  for (const stage of [K_STAGE_1, K_STAGE_2]) {
    for (const rate of RATES) {
      const back = retune(retune(stage, 48_000, rate), rate, 48_000);
      for (const key of ['b0', 'b1', 'b2', 'a1', 'a2'] as const) {
        assert.ok(Math.abs(back[key] - stage[key]) < 1e-9, `${key} via ${rate} Hz`);
      }
    }
  }
});

test('retuning keeps the pole frequency where the standard put it', () => {
  for (const stage of [K_STAGE_1, K_STAGE_2]) {
    const reference = poleFrequency(stage, 48_000);
    for (const rate of RATES) {
      const moved = poleFrequency(retune(stage, 48_000, rate), rate);
      assert.ok(Math.abs(moved - reference) < 1e-6, `${rate} Hz: ${moved} vs ${reference}`);
    }
  }
});

test('K-weighting has the same response at every rate, within 0.1 dB up to 10 kHz', () => {
  const response = (rate: number, f: number): number =>
    kWeighting(rate).reduce((sum, section) => sum + magnitudeDb(section, f, rate), 0);
  for (const rate of RATES) {
    for (let f = 20; f <= Math.min(10_000, rate * 0.4); f *= 1.25) {
      const difference = response(rate, f) - response(48_000, f);
      assert.ok(Math.abs(difference) < 0.1, `${rate} Hz at ${f.toFixed(0)} Hz: ${difference}`);
    }
  }
});

test('A-weighting poles come out at the standard frequencies', () => {
  assert.ok(Math.abs(A_WEIGHTING_POLES.f1 - 20.6) < 0.01);
  assert.ok(Math.abs(A_WEIGHTING_POLES.f2 - 107.7) < 0.05);
  assert.ok(Math.abs(A_WEIGHTING_POLES.f3 - 737.9) < 0.05);
  assert.ok(Math.abs(A_WEIGHTING_POLES.f4 - 12_194) < 0.5);
  assert.ok(Math.abs(aWeightingDb(1000)) < 1e-12);
});

test('the digital A-weighting filter tracks the analogue curve within 0.5 dB', () => {
  for (const rate of RATES) {
    let worst = 0;
    for (let f = 20; f <= Math.min(20_000, rate * 0.45); f *= 1.05) {
      worst = Math.max(worst, Math.abs(aWeightingFilterDb(f, rate) - aWeightingDb(f)));
    }
    assert.ok(worst < 0.5, `${rate} Hz: worst error ${worst.toFixed(3)} dB`);
  }
});

test('a full-scale 1 kHz sine has an A-weighted level of 0 dBFS', () => {
  for (const sampleRate of [44_100, 48_000, 96_000]) {
    const signal = tones([{ seconds: 5, dbfs: 0 }], { channels: 1, sampleRate });
    const [level] = analyze(signal, sampleRate).finish().aWeightedLevels;
    assert.ok(level != null && Math.abs(level) < 0.02, `${sampleRate} Hz: ${level}`);
  }
});

test('a 100 Hz sine is attenuated by the A-weighting curve value', () => {
  const signal = tones([{ seconds: 5, dbfs: -6 }], { channels: 1, frequency: 100 });
  const [level] = analyze(signal).finish().aWeightedLevels;
  const expected = -6 + aWeightingDb(100);
  assert.ok(level != null && Math.abs(level - expected) < 0.05, `${level} vs ${expected}`);
});

test('true-peak oversampling follows the sample rate', () => {
  assert.equal(oversamplingFactor(44_100), 4);
  assert.equal(oversamplingFactor(48_000), 4);
  assert.equal(oversamplingFactor(96_000), 2);
  assert.equal(oversamplingFactor(192_000), 1);
});

test('the "precise" true-peak mode oversamples twice as far', () => {
  assert.equal(oversamplingFactor(44_100, 'precise'), 8);
  assert.equal(oversamplingFactor(48_000, 'precise'), 8);
  assert.equal(oversamplingFactor(96_000, 'precise'), 4);
  assert.equal(oversamplingFactor(192_000, 'precise'), 2);
  assert.equal(oversamplingFactor(384_000, 'precise'), 1);
});

test('the "precise" interpolator has unity gain at DC in every phase', () => {
  for (const factor of [2, 4, 8]) {
    const phases = kaiserPhases(factor, 48, 10);
    assert.equal(phases.length, factor - 1);
    for (const phase of phases) {
      const sum = phase.reduce((a, b) => a + b, 0);
      assert.ok(Math.abs(sum - 1) < 1e-12, String(sum));
    }
  }
});

test('"precise" reads the EBU inter-sample sines within 0.02 dB of their amplitude', () => {
  const cases = [
    { rateDivisor: 4, amplitude: 0.5, phaseDegrees: 0 },
    { rateDivisor: 4, amplitude: 0.5, phaseDegrees: 45 },
    { rateDivisor: 6, amplitude: 0.5, phaseDegrees: 60 },
    { rateDivisor: 8, amplitude: 0.5, phaseDegrees: 67.5 },
    { rateDivisor: 4, amplitude: 1.41, phaseDegrees: 45 },
  ];
  for (const options of cases) {
    const signal = interSampleSine(options);
    const expected = toDecibels(options.amplitude);
    const precise = new Analyzer(48_000, 2, 'precise');
    precise.process(signal, signal[0]!.length);
    const result = precise.finish();
    assert.equal(result.truePeakMode, 'precise');
    assert.equal(result.truePeakOversampling, 8);
    assert.ok(
      Math.abs(result.truePeak! - expected) < 0.02,
      `fs/${options.rateDivisor}: ${result.truePeak} against ${expected}`,
    );
  }
  // Annex 2, for contrast, is 0.3 dB low on the fs/6 case. That is the default all the same.
  const annex = analyze(interSampleSine(cases[2]!)).finish();
  assert.equal(annex.truePeakMode, 'bs1770');
  assert.ok(Math.abs(annex.truePeak! - -6.32) < 0.01, String(annex.truePeak));
});

test('"precise" lands on the 4 fs peak of the EBU burst at every sampling offset', () => {
  for (const offset of [0, 1, 2, 3] as const) {
    const { signal, oversampledPeak } = interSampleBurst(offset);
    const meter = new TruePeakMeter(48_000, 'precise');
    meter.process(signal[0]!, signal[0]!.length);
    const error = toDecibels(meter.truePeak) - toDecibels(oversampledPeak);
    assert.ok(Math.abs(error) < 0.02, `offset ${offset}: ${error}`);
  }
});

test('neither true-peak mode depends on how the signal is cut into blocks', () => {
  const x = noise(20_000, 17).map((v, i) => v * (i % 5000 < 300 ? 0.9 : 0.1));
  for (const mode of ['bs1770', 'precise'] as const) {
    const whole = new TruePeakMeter(48_000, mode);
    whole.process(x, x.length);
    const pieces = new TruePeakMeter(48_000, mode);
    for (let start = 0; start < x.length; start += 777) {
      const part = x.subarray(start, start + 777);
      pieces.process(part, part.length);
    }
    assert.equal(pieces.truePeak, whole.truePeak, mode);
    assert.ok(whole.truePeak >= whole.samplePeak);
  }
});

test('a peak in the very last samples is still seen', () => {
  const x = new Float64Array(4800);
  // Alternating +/-0.7 at fs/4 with a 45 degree phase: the crest is between samples.
  for (let i = x.length - 64; i < x.length; i++) x[i] = Math.sin((Math.PI * i) / 2 + Math.PI / 4);
  const truePeak = analyze([x]).finish().truePeak;
  assert.ok(truePeak !== null && truePeak > -0.5, `true peak ${truePeak}`);
});

test('the LFE channel of a 5.1 file is left out of the loudness', () => {
  const tone = tones([{ seconds: 5, dbfs: -20 }], { channels: 1 })[0]!;
  const silent = new Float64Array(tone.length);
  const lfeOnly = analyze([silent, silent, silent, tone, silent, silent]).finish();
  assert.equal(lfeOnly.integrated, null);
  assert.deepEqual(channelLayout(6).weights, [1, 1, 1, 0, 1.41, 1.41]);
});

test('silence and very short input yield nulls, not numbers', () => {
  const silence = analyze([new Float64Array(96_000)]).finish();
  assert.equal(silence.integrated, null);
  assert.equal(silence.truePeak, null);
  assert.equal(silence.loudnessRange, null);
  assert.deepEqual(silence.aWeightedLevels, [null]);

  const blip = analyze(tones([{ seconds: 0.1, dbfs: -6 }])).finish();
  assert.equal(blip.integrated, null);
  assert.equal(blip.maxMomentary, null);
  assert.equal(blip.gatingBlocks, 0);
  assert.ok(blip.truePeak !== null);
});

test('unsupported sample rates are refused', () => {
  assert.throws(() => new Analyzer(4000, 1), /outside what this meter supports/);
});

/** The textbook loop: one section at a time, one pass over the block each. */
function referenceCascade(sections: readonly BiquadCoefficients[], input: Float64Array) {
  let signal = input;
  for (const { b0, b1, b2, a1, a2 } of sections) {
    const out = new Float64Array(signal.length);
    let z1 = 0;
    let z2 = 0;
    for (let i = 0; i < signal.length; i++) {
      const x = signal[i]!;
      const y = b0 * x + z1;
      z1 = b1 * x - a1 * y + z2;
      z2 = b2 * x - a2 * y;
      out[i] = y;
    }
    signal = out;
  }
  return signal;
}

test('the biquad chain is bit-for-bit the one-section-at-a-time filter, however it is fed', () => {
  const input = noise(30_000, 23);
  const a = aWeighting(44_100);
  const k = kWeighting(44_100);
  // One, two, three, four and five sections: both the paired loop and the odd one out.
  for (const sections of [[k[0]], k, a, [...a, k[0]], [...a, ...k]]) {
    const expected = referenceCascade(sections, input);
    const chain = new BiquadChain(sections);
    const actual = new Float64Array(input.length);
    for (let start = 0; start < input.length; start += 4099) {
      const frames = Math.min(4099, input.length - start);
      const part = new Float64Array(frames);
      chain.process(input.subarray(start, start + frames), part, frames);
      actual.set(part, start);
    }
    for (let i = 0; i < input.length; i++) {
      assert.ok(Object.is(actual[i], expected[i]), `${sections.length} sections, sample ${i}`);
    }
  }
});
