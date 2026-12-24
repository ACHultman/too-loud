/**
 * The dose log as a file several writers share. v0.1.0 serialised writers
 * inside one process only; two server processes could each read the file, add
 * an entry and write it back, and the later write erased the earlier entry.
 */
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { UserError } from '../src/audio/types.ts';
import { DoseLog, LOCK_STALE_MS, LOCK_WAIT_MS, localDay } from '../src/doselog.ts';
import { scratchDir } from './helpers.ts';

const now = new Date(2026, 11, 24, 10, 0, 0);
const entry = (label: string) => ({ levelDba: 94, minutes: 2, basis: 'measured' as const, label });
let n = 0;
const freshDir = (root: string): string => path.join(root, `case-${n++}`);
const root = scratchDir();

test('two stores interleaving on one file keep every entry, and leave no lock or temp file', async () => {
  const dir = freshDir(root);
  // Two instances, as two processes would have: each has its own in-process queue.
  const one = new DoseLog(dir);
  const other = new DoseLog(dir);
  const added = await Promise.all(
    Array.from({ length: 40 }, (_, i) => (i % 2 === 0 ? one : other).add(entry(`e${i}`), now)),
  );
  const entries = await new DoseLog(dir).read();
  assert.equal(entries.length, 40);
  assert.deepEqual(entries.map((e) => e.id).sort(), added.map((e) => e.id).sort());
  assert.deepEqual(new Set(entries.map((e) => e.label)).size, 40);
  assert.deepEqual(readdirSync(dir), ['dose-log.json']);
});

test('clearing and adding from two stores at once never resurrects or half-writes', async () => {
  const dir = freshDir(root);
  const one = new DoseLog(dir);
  const other = new DoseLog(dir);
  for (let i = 0; i < 5; i++) await one.add(entry(`before${i}`), now);
  const [removed] = await Promise.all([other.clear('all', now), one.add(entry('during'), now)]);
  const left = await one.read();
  // Whichever went first, the file is one of the two consistent outcomes.
  assert.ok(
    (removed === 5 && left.length === 1) || (removed === 6 && left.length === 0),
    `removed ${removed}, left ${left.length}`,
  );
  assert.deepEqual(readdirSync(dir), ['dose-log.json']);
});

test('a lock left behind by a process that died is taken over', async () => {
  const dir = freshDir(root);
  const log = new DoseLog(dir);
  mkdirSync(dir, { recursive: true });
  writeFileSync(log.lockFile, '99999 someone-else');
  const longAgo = new Date(Date.now() - LOCK_STALE_MS - 60_000);
  utimesSync(log.lockFile, longAgo, longAgo);
  const added = await log.add(entry('after the crash'), now);
  assert.deepEqual(
    (await log.read()).map((e) => e.id),
    [added.id],
  );
  assert.deepEqual(readdirSync(dir), ['dose-log.json']);
});

test('a live lock gives a sentence after waiting, writes nothing, and is left alone', async () => {
  const dir = freshDir(root);
  mkdirSync(dir, { recursive: true });
  const log = new DoseLog(dir, { lockWaitMs: 300 });
  writeFileSync(log.lockFile, '99999 someone-else');
  const started = Date.now();
  await assert.rejects(
    log.add(entry('refused'), now),
    (error: unknown) =>
      error instanceof UserError &&
      error.code === 'log_busy' &&
      /busy: another too-loud process is writing to it\. Nothing was changed\. Try again/.test(
        error.message,
      ),
  );
  assert.ok(Date.now() - started >= 300, 'it waited before giving up');
  assert.equal(existsSync(log.file), false);
  // Not ours, and not stale: it stays.
  assert.equal(readFileSync(log.lockFile, 'utf8'), '99999 someone-else');
  assert.deepEqual(readdirSync(dir), ['dose-log.json.lock']);
});

test('a writer waits longer than a dead lock lasts', () => {
  assert.ok(LOCK_WAIT_MS > LOCK_STALE_MS);
});

test('a holder whose lock was taken over does not write, and does not remove the new lock', async () => {
  const dir = freshDir(root);
  const log = new DoseLog(dir);
  await log.add(entry('kept'), now);
  const before = readFileSync(log.file, 'utf8');
  // Reach into the cycle: once the read has happened, pretend another process
  // judged this lock stale and replaced it.
  const read = log.read.bind(log);
  log.read = async () => {
    const entries = await read();
    writeFileSync(log.lockFile, '99999 usurper');
    return entries;
  };
  await assert.rejects(
    log.add(entry('must not land'), now),
    (error: unknown) => error instanceof UserError && error.code === 'log_busy',
  );
  assert.equal(readFileSync(log.file, 'utf8'), before);
  assert.equal(readFileSync(log.lockFile, 'utf8'), '99999 usurper');
  assert.deepEqual(readdirSync(dir).sort(), ['dose-log.json', 'dose-log.json.lock']);
});

test('a log written by v0.1.0 still loads, and is added to', async () => {
  const dir = freshDir(root);
  mkdirSync(dir, { recursive: true });
  const old = {
    version: 1,
    entries: [
      {
        id: '0b0e9d0c-6f0e-4d57-9a5b-3f2f5f3d7b11',
        loggedAt: now.toISOString(),
        day: localDay(now),
        levelDba: 94,
        minutes: 30,
        basis: 'estimated',
      },
      {
        id: '5f1d2c9e-0a0b-4c3d-8e7f-112233445566',
        loggedAt: now.toISOString(),
        day: localDay(now),
        levelDba: 100,
        minutes: 5,
        label: 'rehearsal',
        basis: 'measured',
      },
    ],
  };
  writeFileSync(path.join(dir, 'dose-log.json'), `${JSON.stringify(old, null, 2)}\n`);
  const log = new DoseLog(dir);
  assert.deepEqual(await log.read(), old.entries);
  await log.add(entry('new'), now);
  const after = await log.read();
  assert.equal(after.length, 3);
  assert.deepEqual(after.slice(0, 2), old.entries);
});

test('a file that is not a dose log this version can read is refused, never treated as empty and overwritten', async () => {
  const valid = {
    id: 'a',
    loggedAt: now.toISOString(),
    day: localDay(now),
    levelDba: 94,
    minutes: 30,
    basis: 'measured',
  };
  const cases: [string, unknown][] = [
    ['an object with no entries', {}],
    ['entries that are not a list', { version: 1, entries: 'none' }],
    ['a newer format', { version: 2, entries: [valid] }],
    ['an entry with no level', { version: 1, entries: [valid, { ...valid, levelDba: undefined }] }],
    ['an entry that is not an object', { version: 1, entries: [valid, null] }],
    ['a list at the top', [valid]],
    ['null', null],
  ];
  for (const [what, content] of cases) {
    const dir = freshDir(root);
    mkdirSync(dir, { recursive: true });
    const log = new DoseLog(dir);
    const body = JSON.stringify(content);
    writeFileSync(log.file, body);
    const unreadable = (error: unknown): boolean =>
      error instanceof UserError &&
      error.code === 'log_unreadable' &&
      error.message.includes(log.file) &&
      /Move it aside/.test(error.message);
    await assert.rejects(log.read(), unreadable, what);
    await assert.rejects(log.add(entry('must not replace it'), now), unreadable, what);
    await assert.rejects(log.clear('today', now), unreadable, what);
    assert.equal(readFileSync(log.file, 'utf8'), body, `${what}: the file is untouched`);
    assert.deepEqual(readdirSync(dir), ['dose-log.json'], what);
  }
});
