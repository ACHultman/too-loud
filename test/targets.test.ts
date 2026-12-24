import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CHECKED, findTarget, outcome, outcomes, TARGETS } from '../src/targets.ts';

const target = (id: string) => {
  const found = findTarget(id);
  assert.ok(found, id);
  return found;
};

test("Spotify's own worked example: -20 LUFS with a -5 dBTP peak is lifted to -16", () => {
  // "If a track loudness level is -20 dB LUFS, and its True Peak maximum is
  // -5 dB FS, we only lift the track up to -16 dB LUFS."
  const result = outcome(target('spotify'), -20, -5);
  assert.equal(result.gainDb, 4);
  assert.equal(result.resultingLufs, -16);
  assert.match(result.verdict, /Turned up 4\.0 dB/);
});

test('Spotify: louder masters come down to -14, quieter ones with room come up to it', () => {
  const loud = outcome(target('spotify'), -8.3, -0.2);
  assert.ok(Math.abs(loud.gainDb! - -5.7) < 1e-9);
  assert.ok(Math.abs(loud.resultingLufs! - -14) < 1e-9);
  // Louder than -14, so the stricter -2 dBTP recommendation applies.
  assert.equal(loud.truePeakOk, false);

  const quiet = outcome(target('spotify'), -18, -9);
  assert.equal(quiet.gainDb, 4);
  assert.equal(quiet.truePeakOk, true);

  const noRoom = outcome(target('spotify'), -18, -0.5);
  assert.equal(noRoom.gainDb, 0);
  assert.equal(noRoom.resultingLufs, -18);
  assert.equal(noRoom.truePeakOk, false);
});

test('Spotify Loud raises regardless of peak, and says a limiter is involved', () => {
  const result = outcome(target('spotify_loud'), -20, -5);
  assert.equal(result.gainDb, 9);
  assert.equal(result.resultingLufs, -11);
  assert.match(result.verdict, /limiter/);
});

test('without a true peak, a lift into headroom is given as an upper bound', () => {
  const result = outcome(target('spotify'), -20, null);
  assert.match(result.verdict, /at most 6\.0 dB/);
  assert.equal(result.truePeakOk, null);
});

test('where upward gain is undocumented, none is invented', () => {
  for (const id of ['apple_music', 'soundcloud']) {
    const result = outcome(target(id), -20, -5);
    assert.equal(result.gainDb, null, id);
    assert.equal(result.resultingLufs, null, id);
    assert.match(result.verdict, /not documented/, id);
    // Turning down is documented, so that is computed.
    assert.ok(outcome(target(id), -9, -1).gainDb! < 0, id);
  }
});

test('platforms with no published figure compute nothing', () => {
  const unpublished = TARGETS.filter((t) => t.kind === 'unpublished');
  assert.deepEqual(
    unpublished.map((t) => t.id),
    ['youtube', 'tidal', 'amazon_music', 'deezer', 'bandcamp'],
  );
  for (const t of unpublished) {
    const result = outcome(t, -9, 0.3);
    assert.equal(result.targetLufs, null);
    assert.equal(result.gainDb, null);
    assert.equal(result.truePeakOk, null);
  }
});

test('EBU R 128: -23.0 LUFS, +/-1.0 LU, -1 dBTP', () => {
  const r128 = target('ebu_r128');
  assert.equal(outcome(r128, -23, -3).withinTolerance, true);
  assert.equal(outcome(r128, -22.1, -3).withinTolerance, true);
  assert.equal(outcome(r128, -24.1, -3).withinTolerance, false);
  assert.equal(outcome(r128, -23, -1).truePeakOk, true);
  assert.equal(outcome(r128, -23, -0.9).truePeakOk, false);
  assert.match(outcome(r128, -23, -3).verdict, /^On target/);
});

test('ATSC A/85 and Apple Podcasts', () => {
  assert.equal(outcome(target('atsc_a85'), -24, -2).truePeakOk, true);
  assert.equal(outcome(target('atsc_a85'), -24, -1.5).truePeakOk, false);
  assert.equal(outcome(target('atsc_a85'), -27, -6).withinTolerance, false);
  assert.equal(outcome(target('apple_podcasts'), -16.8, -1.5).withinTolerance, true);
  assert.equal(outcome(target('apple_podcasts'), -14.5, -1.5).withinTolerance, false);
});

test('AES TD1008: -16 LUFS with +0.2 LU above and a floor at -20', () => {
  const aes = target('aes_td1008_track');
  assert.equal(outcome(aes, -16.1, -1.2).withinTolerance, true);
  assert.equal(outcome(aes, -15.7, -1.2).withinTolerance, false);
  assert.equal(outcome(aes, -19.9, -1.2).withinTolerance, true);
  assert.equal(outcome(aes, -20.5, -1.2).withinTolerance, false);
});

test('every target cites at least one https source and says what the publisher says', () => {
  assert.match(CHECKED, /^\d{4}-\d{2}-\d{2}$/);
  const ids = new Set<string>();
  for (const t of TARGETS) {
    assert.ok(!ids.has(t.id), `duplicate id ${t.id}`);
    ids.add(t.id);
    assert.match(t.id, /^[a-z0-9_]+$/);
    assert.ok(t.says.length > 40, t.id);
    assert.ok(t.sources.length > 0, t.id);
    for (const source of t.sources) assert.match(source.url, /^https:\/\//, t.id);
  }
});

test('outcomes can be narrowed to chosen targets', () => {
  assert.equal(outcomes(-14, -1).length, TARGETS.length);
  assert.deepEqual(
    outcomes(-14, -1, ['ebu_r128', 'spotify']).map((o) => o.id),
    ['spotify', 'ebu_r128'],
  );
  assert.deepEqual(outcomes(-14, -1, ['nope']), []);
});
