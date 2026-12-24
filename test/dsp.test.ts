import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Analyzer } from '../src/analyze.ts';
import { A_WEIGHTING_POLES, aWeightingDb, aWeightingFilterDb } from '../src/dsp/aweighting.ts';
import { magnitudeDb, poleFrequency, retune } from '../src/dsp/biquad.ts';
import {
  channelLayout,
  K_STAGE_1,
  K_STAGE_2,
  kWeighting,
} from '../src/dsp/kweighting.ts';
import { oversamplingFactor } from '../src/dsp/truepeak.ts';
import { analyze } from './conformance-cases.ts';
import { tones } from './signals.ts';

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
