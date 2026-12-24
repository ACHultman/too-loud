/**
 * The built server as a command: what it does before it speaks any protocol.
 * `npm test` builds first.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { scratchDir } from './helpers.ts';

const entry = path.join(import.meta.dirname, '..', 'dist', 'index.js');
const cwd = scratchDir();

/** Runs the server with stdin already closed, so one that starts serving exits 0 at once. */
const run = (args: string[], env: Record<string, string> = {}) =>
  spawnSync(process.execPath, [entry, ...args], {
    cwd,
    input: '',
    encoding: 'utf8',
    timeout: 20_000,
    env: {
      ...(process.env as Record<string, string>),
      TOO_LOUD_DATA_DIR: path.join(cwd, 'data'),
      ...env,
    },
  });

test('the built server is there to test', () => {
  assert.ok(existsSync(entry), 'dist/index.js is missing: run `npm run build` first');
});

test('a relative path in the environment is refused at startup, in words, and nothing is created', () => {
  const cases: [string, string][] = [
    ['TOO_LOUD_DATA_DIR', 'rel'],
    ['TOO_LOUD_ALLOWED_DIRS', ['music', cwd].join(path.delimiter)],
    ['TOO_LOUD_FFMPEG', path.join('bin', 'ffmpeg')],
  ];
  for (const [variable, value] of cases) {
    const result = run([], { [variable]: value });
    assert.equal(result.status, 1, `${variable}=${value} exited ${result.status}`);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, new RegExp(`^too-loud: ${variable} `));
    assert.match(result.stderr, /has to be an absolute path, or start with ~\//);
    assert.doesNotMatch(result.stderr, /listening on stdio/);
    assert.doesNotMatch(result.stderr, /\n\s+at /, 'no stack trace');
  }
  assert.deepEqual(readdirSync(cwd), []);
});

test('an absolute or ~/ path in the environment starts the server', () => {
  for (const value of [path.join(cwd, 'data'), '~/.too-loud-test-never-written']) {
    const result = run([], { TOO_LOUD_DATA_DIR: value });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /listening on stdio/);
  }
  // Starting creates nothing: the directory is made on the first write.
  assert.deepEqual(readdirSync(cwd), []);
});
