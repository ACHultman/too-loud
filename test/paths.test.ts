import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { measureFile } from '../src/analyze.ts';
import { pathToFileURL } from 'node:url';
import { localPath, openOptionsFromEnv, resolveAudioPath } from '../src/audio/open.ts';
import { UserError } from '../src/audio/types.ts';
import { encodeFlac } from './flac-writer.ts';
import { LIMITS, OPEN, scratchDir } from './helpers.ts';
import { encodeWav, tones } from './signals.ts';

const dir = scratchDir();
const inside = path.join(dir, 'music');
const outside = path.join(dir, 'elsewhere');
mkdirSync(inside);
mkdirSync(outside);
const wav = encodeWav(tones([{ seconds: 1, dbfs: -20 }]), 48_000, 'pcm16');
const track = path.join(inside, 'track.wav');
const secret = path.join(outside, 'secret.wav');
writeFileSync(track, wav);
writeFileSync(secret, wav);

const windows = process.platform === 'win32';

async function code(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof UserError, `expected a UserError, got ${String(error)}`);
    return error.code;
  }
  return 'resolved';
}

test('an absolute path to a regular file resolves', async () => {
  const resolved = await resolveAudioPath(track, OPEN);
  assert.equal(path.basename(resolved), 'track.wav');
});

test('relative paths are refused: there is no telling what they are relative to', async () => {
  assert.equal(await code(resolveAudioPath('track.wav', OPEN)), 'bad_path');
  assert.equal(await code(resolveAudioPath('../track.wav', OPEN)), 'bad_path');
  assert.equal(await code(resolveAudioPath('', OPEN)), 'bad_path');
});

test('URLs and network paths are refused', async () => {
  for (const input of [
    'https://example.com/a.wav',
    'file://server/share/a.wav',
    'file:relative.wav',
    'concat:/a.wav|/b.wav',
    '//server/share/a.wav',
    '\\\\server\\share\\a.wav',
  ]) {
    assert.equal(await code(resolveAudioPath(input, OPEN)), 'bad_path', input);
  }
});

test('a file: URI for a local file is read as the path it names', async () => {
  const uri = pathToFileURL(track).href;
  assert.ok(uri.startsWith('file:///'));
  assert.equal(await resolveAudioPath(uri, OPEN), await resolveAudioPath(track, OPEN));
  // Percent-encoding is undone, and the allowed-directory check still applies afterwards.
  const spaced = path.join(inside, 'a b#c.wav');
  writeFileSync(spaced, wav);
  assert.equal(
    path.basename(await resolveAudioPath(pathToFileURL(spaced).href, OPEN)),
    'a b#c.wav',
  );
  assert.equal(
    await code(resolveAudioPath(pathToFileURL(secret).href, { ...OPEN, allowedDirs: [inside] })),
    'outside_allowed_dirs',
  );
});

// The path rules are pure, so Windows' are tested on every platform.
const win = (input: string): string => localPath(input, 'C:\\Users\\me', path.win32);
const winCode = (input: string): string => {
  try {
    win(input);
  } catch (error) {
    assert.ok(error instanceof UserError, String(error));
    return error.code;
  }
  return 'accepted';
};

test('Windows: drive letters, either slash, and file: URIs', () => {
  assert.equal(win('C:\\Music\\a.wav'), 'C:\\Music\\a.wav');
  assert.equal(win('c:/Music/a.wav'), 'c:/Music/a.wav');
  // A drive letter followed by two slashes is a path, not a URL scheme.
  assert.equal(win('C://Music/a.wav'), 'C://Music/a.wav');
  assert.equal(win('file:///C:/Music/a%20b.wav'), 'C:\\Music\\a b.wav');
  assert.equal(win('file://localhost/C:/Music/a.wav'), 'C:\\Music\\a.wav');
  assert.equal(win('~\\Music\\a.wav'), 'C:\\Users\\me\\Music\\a.wav');
  assert.equal(win('~/Music/a.wav'), 'C:\\Users\\me\\Music\\a.wav');
  // The long-path spelling of a local drive is still a local drive.
  assert.equal(win('\\\\?\\C:\\Music\\a.wav'), '\\\\?\\C:\\Music\\a.wav');
});

test('Windows: relative, drive-relative, network and device paths are refused', () => {
  for (const input of [
    'Music\\a.wav',
    'C:a.wav', // relative to the current directory of drive C
    '\\Music\\a.wav', // relative to the current drive
    '\\\\server\\share\\a.wav',
    '//server/share/a.wav',
    '\\\\?\\UNC\\server\\share\\a.wav',
    '\\\\.\\pipe\\a',
    '\\\\.\\PhysicalDrive0',
    'file://server/share/a.wav',
    'file:////server/share/a.wav',
    'https://example.com/a.wav',
  ]) {
    assert.equal(winCode(input), 'bad_path', input);
  }
});

test('POSIX: a backslash is a character in a name, not a separator', () => {
  assert.equal(localPath('/music/a\\b.wav', '/home/me', path.posix), '/music/a\\b.wav');
  assert.equal(localPath('file:///music/a%5Cb.wav', '/home/me', path.posix), '/music/a\\b.wav');
  assert.equal(localPath('~/a.wav', '/home/me', path.posix), '/home/me/a.wav');
});

test('a NUL byte in the path is refused', async () => {
  assert.equal(await code(resolveAudioPath(`${track}\0.txt`, OPEN)), 'bad_path');
});

test('a missing file, a directory and a file under a file are told apart', async () => {
  assert.equal(await code(resolveAudioPath(path.join(inside, 'nope.wav'), OPEN)), 'file_not_found');
  assert.equal(await code(resolveAudioPath(inside, OPEN)), 'not_a_file');
  assert.equal(await code(resolveAudioPath(path.join(track, 'x.wav'), OPEN)), 'file_not_found');
});

test('~ expands to the home directory', async () => {
  // Whatever is or is not there, it must be looked for under the home directory.
  try {
    await resolveAudioPath('~/no-such-file-too-loud.wav', OPEN);
    assert.fail('expected a missing file');
  } catch (error) {
    assert.ok(error instanceof UserError);
    assert.equal(error.code, 'file_not_found');
    assert.ok(error.message.includes(os.homedir()));
  }
});

test('with allowed directories set, files outside them are refused', async () => {
  const options = { ...OPEN, allowedDirs: [inside] };
  assert.equal(path.basename(await resolveAudioPath(track, options)), 'track.wav');
  assert.equal(await code(resolveAudioPath(secret, options)), 'outside_allowed_dirs');
  assert.equal(
    await code(resolveAudioPath(path.join(inside, '..', 'elsewhere', 'secret.wav'), options)),
    'outside_allowed_dirs',
  );
  // A sibling whose name merely starts the same way is not inside.
  mkdirSync(path.join(dir, 'music-backup'));
  writeFileSync(path.join(dir, 'music-backup', 'b.wav'), wav);
  assert.equal(
    await code(resolveAudioPath(path.join(dir, 'music-backup', 'b.wav'), options)),
    'outside_allowed_dirs',
  );
});

test(
  'a symlink out of an allowed directory does not get past the check',
  { skip: windows },
  async () => {
    const link = path.join(inside, 'innocent.wav');
    symlinkSync(secret, link);
    assert.equal(
      await code(resolveAudioPath(link, { ...OPEN, allowedDirs: [inside] })),
      'outside_allowed_dirs',
    );
    // Without a restriction it resolves, to the real file.
    assert.equal(path.basename(await resolveAudioPath(link, OPEN)), 'secret.wav');
  },
);

test('a FIFO is not opened', { skip: windows }, async () => {
  const fifo = path.join(dir, 'pipe.wav');
  execFileSync('mkfifo', [fifo]);
  assert.equal(await code(measureFile(fifo, OPEN, LIMITS)), 'not_a_file');
});

test('a device is not opened', { skip: windows }, async () => {
  assert.equal(await code(measureFile('/dev/zero', OPEN, LIMITS)), 'not_a_file');
});

test('files over the size limit are refused before any decoding', async () => {
  assert.equal(
    await code(measureFile(track, { ...OPEN, maxBytes: 1000 }, LIMITS)),
    'file_too_large',
  );
});

test('an empty file is refused', async () => {
  const empty = path.join(dir, 'empty.wav');
  writeFileSync(empty, '');
  assert.equal(await code(measureFile(empty, OPEN, LIMITS)), 'empty_file');
});

test('a measurement that runs out of time is stopped', async () => {
  const long = path.join(dir, 'long.wav');
  writeFileSync(long, encodeWav(tones([{ seconds: 60, dbfs: -20 }]), 48_000, 'pcm16'));
  assert.equal(await code(measureFile(long, OPEN, { ...LIMITS, timeoutMs: 1 })), 'timeout');
});

test('a measurement can be cancelled', async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(measureFile(track, OPEN, LIMITS, controller.signal), { name: 'AbortError' });
});

test('a measurement under way stops when it is cancelled, whatever the decoder', async () => {
  const signal = tones([{ seconds: 60, dbfs: -20 }]);
  const pcm = signal.map((channel) => Array.from(channel, (v) => Math.round(v * 32767) + 0));
  const flac = path.join(dir, 'long.flac');
  writeFileSync(
    flac,
    encodeFlac(pcm, { sampleRate: 48_000, bitsPerSample: 16, frames: [{ size: 4096, order: 2 }] }),
  );
  const wavFile = path.join(dir, 'long-to-cancel.wav');
  writeFileSync(wavFile, encodeWav(signal, 48_000, 'pcm16'));

  for (const file of [wavFile, flac]) {
    const controller = new AbortController();
    const started = performance.now();
    setTimeout(() => {
      controller.abort();
    }, 5);
    await assert.rejects(measureFile(file, OPEN, LIMITS, controller.signal), {
      name: 'AbortError',
    });
    assert.ok(performance.now() - started < 1000, file);
  }
});

test('a programme past the duration limit is refused', async () => {
  assert.equal(
    await code(measureFile(track, OPEN, { ...LIMITS, maxHours: 0.0001 })),
    'file_too_long',
  );
});

test('limits come from the environment, with sane defaults', () => {
  const defaults = openOptionsFromEnv({});
  assert.equal(defaults.maxBytes, 2 * 1024 ** 3);
  assert.deepEqual(defaults.allowedDirs, []);
  const set = openOptionsFromEnv({
    TOO_LOUD_MAX_FILE_MB: '10',
    TOO_LOUD_ALLOWED_DIRS: [inside, outside].join(path.delimiter),
  });
  assert.equal(set.maxBytes, 10 * 1024 ** 2);
  assert.deepEqual(set.allowedDirs, [inside, outside]);
  assert.equal(openOptionsFromEnv({ TOO_LOUD_MAX_FILE_MB: 'lots' }).maxBytes, 2 * 1024 ** 3);
});
