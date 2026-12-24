import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CASES, passes } from './conformance-cases.ts';
import { analyze } from './conformance-cases.ts';
import { interSampleBurst } from './signals.ts';

for (const run of CASES) {
  const results = [run()].flat();
  for (const result of results) {
    test(`EBU ${result.doc} case ${result.id}: ${result.quantity}`, () => {
      const [below, above] = result.tolerance;
      assert.ok(
        passes(result),
        `expected ${result.expected} +${above}/-${below} ${result.unit}, ` +
          `measured ${result.measured.map((m) => m.toFixed(3)).join(' to ')}`,
      );
    });
  }
}

test('cases 20 to 23 agree with the peak of the 4 fs signal they were decimated from', () => {
  for (const offset of [0, 1, 2, 3] as const) {
    const { signal, oversampledPeak } = interSampleBurst(offset);
    const reference = 20 * Math.log10(oversampledPeak);
    const measured = analyze(signal).finish().truePeak;
    assert.ok(measured !== null);
    // Same window EBU allows around the nominal value.
    assert.ok(
      measured - reference <= 0.2 && measured - reference >= -0.4,
      `offset ${offset}: measured ${measured.toFixed(3)} dBTP against ${reference.toFixed(3)}`,
    );
  }
});
