/**
 * Paths from the environment. v0.1.0 took a relative one from the working
 * directory, which for a server started by an MCP client is not a place
 * anyone chose.
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { ffmpegTools } from '../src/audio/ffmpeg.ts';
import { openOptionsFromEnv } from '../src/audio/open.ts';
import { absolutePathSetting, ConfigError } from '../src/config.ts';
import { dataDirFromEnv } from '../src/doselog.ts';

const home = '/home/ada';
const winHome = 'C:\\Users\\ada';
const refused = (variable: string, value: string) => (error: unknown) =>
  error instanceof ConfigError &&
  error.message.includes(variable) &&
  error.message.includes(JSON.stringify(value)) &&
  error.message.includes('has to be an absolute path, or start with ~/');

test('TOO_LOUD_DATA_DIR: an absolute path is used as it is', () => {
  assert.equal(dataDirFromEnv({ TOO_LOUD_DATA_DIR: '/srv/dose' }, 'linux', home), '/srv/dose');
  assert.equal(dataDirFromEnv({ TOO_LOUD_DATA_DIR: 'D:\\dose' }, 'win32', winHome), 'D:\\dose');
});

test('TOO_LOUD_DATA_DIR: ~ is expanded, because client configs do not go through a shell', () => {
  assert.equal(dataDirFromEnv({ TOO_LOUD_DATA_DIR: '~/dose' }, 'linux', home), '/home/ada/dose');
  assert.equal(dataDirFromEnv({ TOO_LOUD_DATA_DIR: '~' }, 'linux', home), home);
  assert.equal(
    dataDirFromEnv({ TOO_LOUD_DATA_DIR: '~\\dose' }, 'win32', winHome),
    'C:\\Users\\ada\\dose',
  );
  assert.equal(
    dataDirFromEnv({ TOO_LOUD_DATA_DIR: '~/dose' }, 'win32', winHome),
    'C:\\Users\\ada\\dose',
  );
});

test('TOO_LOUD_DATA_DIR: a relative path is refused, not taken from the working directory', () => {
  for (const value of ['rel', './rel', '../rel', 'dose/log', '~ada/dose']) {
    assert.throws(
      () => dataDirFromEnv({ TOO_LOUD_DATA_DIR: value }, 'linux', home),
      refused('TOO_LOUD_DATA_DIR', value),
    );
  }
  // A Windows path is not absolute on Linux, and a drive-relative one is not absolute anywhere.
  assert.throws(
    () => dataDirFromEnv({ TOO_LOUD_DATA_DIR: 'C:\\dose' }, 'linux', home),
    ConfigError,
  );
  assert.throws(
    () => dataDirFromEnv({ TOO_LOUD_DATA_DIR: 'C:dose' }, 'win32', winHome),
    refused('TOO_LOUD_DATA_DIR', 'C:dose'),
  );
});

test('TOO_LOUD_DATA_DIR: unset or blank means ~/.too-loud', () => {
  assert.equal(dataDirFromEnv({}, 'linux', home), '/home/ada/.too-loud');
  assert.equal(dataDirFromEnv({ TOO_LOUD_DATA_DIR: '  ' }, 'linux', home), '/home/ada/.too-loud');
  assert.equal(dataDirFromEnv({}, 'win32', winHome), 'C:\\Users\\ada\\.too-loud');
  // XDG variables are not consulted, relative or otherwise.
  assert.equal(
    dataDirFromEnv({ XDG_DATA_HOME: 'relative', XDG_CACHE_HOME: '/x' }, 'linux', home),
    '/home/ada/.too-loud',
  );
});

test('TOO_LOUD_ALLOWED_DIRS: each entry follows the same rule', () => {
  const list = ['/music', '~/Music', ' /with space '].join(path.posix.delimiter);
  assert.deepEqual(openOptionsFromEnv({ TOO_LOUD_ALLOWED_DIRS: list }, 'linux', home).allowedDirs, [
    '/music',
    '/home/ada/Music',
    '/with space',
  ]);
  assert.deepEqual(
    openOptionsFromEnv({ TOO_LOUD_ALLOWED_DIRS: 'C:\\Music;~\\Music' }, 'win32', winHome)
      .allowedDirs,
    ['C:\\Music', 'C:\\Users\\ada\\Music'],
  );
  assert.throws(
    () => openOptionsFromEnv({ TOO_LOUD_ALLOWED_DIRS: '/music:music' }, 'linux', home),
    refused('TOO_LOUD_ALLOWED_DIRS', 'music'),
  );
  assert.deepEqual(openOptionsFromEnv({}, 'linux', home).allowedDirs, []);
});

test('TOO_LOUD_FFMPEG: off, a bare command for the PATH, or a path that follows the rule', () => {
  assert.equal(ffmpegTools({ TOO_LOUD_FFMPEG: 'off' }, 'linux', home), null);
  assert.deepEqual(ffmpegTools({}, 'linux', home), { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' });
  assert.deepEqual(ffmpegTools({ TOO_LOUD_FFMPEG: 'ffmpeg7' }, 'linux', home), {
    ffmpeg: 'ffmpeg7',
    ffprobe: 'ffprobe7',
  });
  assert.deepEqual(ffmpegTools({ TOO_LOUD_FFMPEG: '/opt/ff/ffmpeg' }, 'linux', home), {
    ffmpeg: '/opt/ff/ffmpeg',
    ffprobe: '/opt/ff/ffprobe',
  });
  assert.deepEqual(ffmpegTools({ TOO_LOUD_FFMPEG: '~/bin/ffmpeg' }, 'linux', home), {
    ffmpeg: '/home/ada/bin/ffmpeg',
    ffprobe: '/home/ada/bin/ffprobe',
  });
  assert.deepEqual(ffmpegTools({ TOO_LOUD_FFMPEG: 'C:\\ff\\ffmpeg.exe' }, 'win32', winHome), {
    ffmpeg: 'C:\\ff\\ffmpeg.exe',
    ffprobe: 'C:\\ff\\ffprobe.exe',
  });
  for (const value of ['bin/ffmpeg', './ffmpeg', '../ffmpeg']) {
    assert.throws(
      () => ffmpegTools({ TOO_LOUD_FFMPEG: value }, 'linux', home),
      refused('TOO_LOUD_FFMPEG', value),
    );
  }
  assert.throws(
    () => ffmpegTools({ TOO_LOUD_FFMPEG: 'bin\\ffmpeg.exe' }, 'win32', winHome),
    refused('TOO_LOUD_FFMPEG', 'bin\\ffmpeg.exe'),
  );
});

test('the rule itself, with the words a person reads', () => {
  assert.throws(() => absolutePathSetting('SOME_DIR', 'rel', 'linux', home), {
    name: 'ConfigError',
    message:
      'SOME_DIR is "rel". It has to be an absolute path, or start with ~/. ' +
      'A relative path would depend on the directory the MCP client started the server in.',
  });
});
