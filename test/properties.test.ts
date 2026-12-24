/**
 * Properties that must hold for any input, checked on generated ones.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as fc from 'fast-check';
import {
  dailyDose,
  NIOSH,
  OSHA,
  permittedMinutes,
  timeWeightedAverage,
  weeklyDose,
  weeklyPermittedMinutes,
} from '../src/exposure.ts';
import { energyToLufs, gatedLoudness } from '../src/dsp/loudness.ts';
import { outcome, TARGETS } from '../src/targets.ts';
import { analyze } from './conformance-cases.ts';
import { noise, scale, type Signal } from './signals.ts';

const RUNS = { numRuns: 25 };

/** Two seconds of stereo noise with a slow swell, seeded: loud enough to clear the gates. */
function programme(seed: number, seconds = 2): Signal {
  const length = 48_000 * seconds;
  const shape = (i: number): number => 0.05 + 0.2 * Math.abs(Math.sin((Math.PI * i) / length));
  return [noise(length, seed), noise(length, seed + 1)].map((channel) =>
    channel.map((v, i) => v * shape(i)),
  );
}

const seed = fc.integer({ min: 1, max: 1_000_000 });
const level = fc.double({ min: 80, max: 130, noNaN: true });
const duration = fc.double({ min: 0.5, max: 600, noNaN: true });

test('a gain change of X dB moves every loudness figure by X LU', () => {
  return fc.assert(
    fc.property(seed, fc.double({ min: -30, max: 12, noNaN: true }), (s, gain) => {
      const signal = programme(s);
      const before = analyze(signal).finish();
      const after = analyze(scale(signal, gain)).finish();
      const moved = (a: number | null, b: number | null): boolean =>
        a !== null && b !== null && Math.abs(b - a - gain) < 1e-6;
      assert.ok(moved(before.integrated, after.integrated));
      assert.ok(moved(before.maxMomentary, after.maxMomentary));
      assert.ok(moved(before.truePeak, after.truePeak));
      assert.ok(moved(before.samplePeak, after.samplePeak));
      assert.ok(moved(before.aWeightedLevels[0]!, after.aWeightedLevels[0]!));
    }),
    RUNS,
  );
});

test('gain does not change loudness range', () => {
  return fc.assert(
    fc.property(seed, fc.double({ min: -20, max: 6, noNaN: true }), (s, gain) => {
      const signal = programme(s, 8);
      const before = analyze(signal).finish().loudnessRange;
      const after = analyze(scale(signal, gain)).finish().loudnessRange;
      assert.ok(before !== null && after !== null && Math.abs(before - after) < 1e-6);
    }),
    { numRuns: 8 },
  );
});

test('the measurement does not depend on how the audio is chopped into blocks', () => {
  return fc.assert(
    fc.property(seed, fc.integer({ min: 1, max: 20_000 }), (s, blockSize) => {
      const signal = programme(s);
      const reference = analyze(signal, 48_000, signal[0]!.length).finish();
      const chopped = analyze(signal, 48_000, blockSize).finish();
      for (const key of ['integrated', 'maxMomentary', 'truePeak', 'samplePeak'] as const) {
        assert.ok(Math.abs(chopped[key]! - reference[key]!) < 1e-9, `${key} at ${blockSize}`);
      }
    }),
    RUNS,
  );
});

test('swapping left and right changes nothing', () => {
  return fc.assert(
    fc.property(seed, (s) => {
      const [left, right] = programme(s);
      const a = analyze([left!, right!]).finish();
      const b = analyze([right!, left!]).finish();
      assert.ok(Math.abs(a.integrated! - b.integrated!) < 1e-9);
      assert.ok(Math.abs(a.truePeak! - b.truePeak!) < 1e-12);
    }),
    RUNS,
  );
});

test('blocks under the absolute gate, silence included, do not change integrated loudness', () => {
  const absoluteGate = 10 ** ((-70 + 0.691) / 10);
  const energy = fc.double({ min: 1e-4, max: 1, noNaN: true });
  return fc.assert(
    fc.property(
      fc.array(energy, { minLength: 1, maxLength: 200 }),
      fc.array(fc.double({ min: 0, max: 1, noNaN: true }), { maxLength: 200 }),
      (blocks, quiet) => {
        const before = gatedLoudness(Float64Array.from(blocks));
        const padded = [...quiet.map((q) => q * absoluteGate), ...blocks, 0, 0];
        const after = gatedLoudness(Float64Array.from(padded));
        assert.ok(before.loudness !== null && after.loudness !== null);
        assert.ok(Math.abs(after.loudness - before.loudness) < 1e-9);
        assert.equal(after.relativeThreshold, before.relativeThreshold);
        assert.equal(after.used, before.used);
      },
    ),
  );
});

test('a block just under the relative gate is left out, one just over is counted', () => {
  // Ten blocks at one level put the relative gate exactly 10 LU below them.
  const steady = new Array<number>(10).fill(0.01);
  const reference = gatedLoudness(Float64Array.from(steady));
  assert.ok(reference.loudness !== null);
  // With the extra block in the absolute-gated mean, the gate sits a little lower.
  const gate = (extra: number): number => ((0.1 + extra) / 11) * 0.1;
  const under = 0.0009;
  const over = 0.00093;
  assert.ok(under < gate(under) && over > gate(over));
  assert.equal(gatedLoudness(Float64Array.from([...steady, under])).used, 10);
  assert.equal(gatedLoudness(Float64Array.from([...steady, over])).used, 11);
});

test('integrated loudness lies between the quietest and loudest gated block', () => {
  return fc.assert(
    fc.property(
      fc.array(fc.double({ min: 1e-6, max: 4, noNaN: true }), { minLength: 1, maxLength: 300 }),
      (blocks) => {
        const { loudness } = gatedLoudness(Float64Array.from(blocks));
        assert.ok(loudness !== null);
        assert.ok(loudness <= energyToLufs(Math.max(...blocks)) + 1e-9);
        assert.ok(loudness >= energyToLufs(Math.min(...blocks)) - 1e-9);
      },
    ),
  );
});

test('a mono signal played on both channels is 3.01 LU louder than on one', () => {
  return fc.assert(
    fc.property(seed, (s) => {
      const [mono] = programme(s);
      const one = analyze([mono!, new Float64Array(mono!.length)]).finish().integrated!;
      const both = analyze([mono!, mono!]).finish().integrated!;
      assert.ok(Math.abs(both - one - 10 * Math.log10(2)) < 1e-6);
    }),
    RUNS,
  );
});

test('true peak is never below sample peak', () => {
  return fc.assert(
    fc.property(seed, (s) => {
      const m = analyze(programme(s, 1)).finish();
      assert.ok(m.truePeak! >= m.samplePeak!);
    }),
    RUNS,
  );
});

test('NIOSH: 3 dB more halves the permitted time', () => {
  return fc.assert(
    fc.property(level, (l) => {
      const ratio = permittedMinutes(NIOSH, l) / permittedMinutes(NIOSH, l + 3);
      assert.ok(Math.abs(ratio - 2) < 1e-9);
    }),
  );
});

test('OSHA: 5 dB more halves the permitted time', () => {
  return fc.assert(
    fc.property(level, (l) => {
      const ratio = permittedMinutes(OSHA, l) / permittedMinutes(OSHA, l + 5);
      assert.ok(Math.abs(ratio - 2) < 1e-9);
    }),
  );
});

test('WHO-ITU: 10 dB more is a tenth of the time, because it is ten times the energy', () => {
  return fc.assert(
    fc.property(level, (l) => {
      const ratio = weeklyPermittedMinutes(l) / weeklyPermittedMinutes(l + 10);
      assert.ok(Math.abs(ratio - 10) < 1e-6);
    }),
  );
});

test('listening for exactly the permitted time is exactly a 100% dose', () => {
  return fc.assert(
    fc.property(level, (l) => {
      for (const standard of [NIOSH, OSHA]) {
        const dose = dailyDose(standard, [{ levelDba: l, minutes: permittedMinutes(standard, l) }]);
        assert.ok(Math.abs(dose - 100) < 1e-9);
      }
      assert.ok(
        Math.abs(weeklyDose([{ levelDba: l, minutes: weeklyPermittedMinutes(l) }]) - 100) < 1e-9,
      );
    }),
  );
});

test('dose adds up: splitting a session, or reordering it, changes nothing', () => {
  const segment = fc.record({ levelDba: level, minutes: duration });
  return fc.assert(
    fc.property(fc.array(segment, { minLength: 1, maxLength: 8 }), (segments) => {
      for (const standard of [NIOSH, OSHA]) {
        const whole = dailyDose(standard, segments);
        const parts = segments.reduce((sum, s) => sum + dailyDose(standard, [s]), 0);
        const halves = dailyDose(
          standard,
          segments.flatMap((s) => [
            { ...s, minutes: s.minutes / 2 },
            { ...s, minutes: s.minutes / 2 },
          ]),
        );
        const reversed = dailyDose(standard, segments.toReversed());
        assert.ok(Math.abs(whole - parts) < 1e-6 * whole);
        assert.ok(Math.abs(whole - halves) < 1e-6 * whole);
        assert.ok(Math.abs(whole - reversed) < 1e-6 * whole);
      }
    }),
  );
});

test('at or above 90 dBA the NIOSH dose is at least the OSHA dose', () => {
  // Below 90 dBA OSHA's 5 dB rule is the stricter slope; the two cross only
  // because OSHA starts 5 dB higher. NIOSH is ahead everywhere above 77.5 dBA.
  return fc.assert(
    fc.property(level, duration, (l, minutes) => {
      const segments = [{ levelDba: l, minutes }];
      assert.ok(dailyDose(NIOSH, segments) >= dailyDose(OSHA, segments));
    }),
  );
});

test('a steady level for 8 hours has that level as its TWA', () => {
  return fc.assert(
    fc.property(level, (l) => {
      for (const standard of [NIOSH, OSHA]) {
        const twa = timeWeightedAverage(
          standard,
          dailyDose(standard, [{ levelDba: l, minutes: 480 }]),
        );
        // NIOSH prints 10.0 and OSHA 16.61 where the exact factors are 9.966 and 16.610.
        assert.ok(twa !== null && Math.abs(twa - l) < 0.2);
      }
    }),
  );
});

test('normalisation never turns a track up past its target or down below it', () => {
  return fc.assert(
    fc.property(
      fc.double({ min: -40, max: 0, noNaN: true }),
      fc.double({ min: -20, max: 3, noNaN: true }),
      (integrated, truePeak) => {
        for (const target of TARGETS) {
          const result = outcome(target, integrated, truePeak);
          if (target.kind !== 'normalization' || result.gainDb === null) continue;
          const after = integrated + result.gainDb;
          if (integrated > target.targetLufs) assert.ok(Math.abs(after - target.targetLufs) < 1e-9);
          else assert.ok(after <= target.targetLufs + 1e-9 && result.gainDb >= 0);
        }
      },
    ),
  );
});
