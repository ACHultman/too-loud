import assert from 'node:assert/strict';
import { test } from 'node:test';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  analyze,
  AUTHENTIC,
  CASES,
  ebuDirectory,
  passes,
  runAuthentic,
} from './conformance-cases.ts';
import { scratchDir } from './helpers.ts';
import { encodeWav, interSampleBurst, tones } from './signals.ts';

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

const ebu = ebuDirectory();

test(
  'EBU authentic-programme cases (Tech 3341 #7, #8; Tech 3342 #5, #6)',
  { skip: ebu === null && 'set TOO_LOUD_EBU_DIR to the unpacked EBU loudness test set to run' },
  async () => {
    const results = await runAuthentic(ebu!);
    assert.equal(results.length, AUTHENTIC.length);
    for (const result of results) {
      assert.ok(
        passes(result),
        `${result.doc} #${result.id}: expected ${result.expected} ${result.unit}, ` +
          `measured ${result.measured[0]?.toFixed(3)}`,
      );
    }
  },
);

test('the authentic-programme runner finds its files and reports what it measured', async () => {
  // Stand-ins named the way the EBU names its recordings: a tone at -23 LUFS
  // passes the two loudness cases and, having no range, fails the two LRA ones.
  const dir = scratchDir();
  const tone = encodeWav(tones([{ seconds: 30, dbfs: -23 }]), 48_000, 'pcm24');
  writeFileSync(path.join(dir, 'seq-3341-7_seq-3342-5-24bit.wav'), tone);
  writeFileSync(path.join(dir, 'seq-3341-2011-8_seq-3342-6-24bit-v02.wav'), tone);
  const results = await runAuthentic(dir);
  assert.deepEqual(
    results.map((r) => `${r.doc} #${r.id} ${passes(r) ? 'pass' : 'fail'}`),
    ['Tech 3341 #7 pass', 'Tech 3341 #8 pass', 'Tech 3342 #5 fail', 'Tech 3342 #6 fail'],
  );
  await assert.rejects(runAuthentic(scratchDir()), /No file matching/);
});
