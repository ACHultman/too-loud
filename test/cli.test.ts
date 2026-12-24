/**
 * The built server as a command: what it does before it speaks any protocol.
 * `npm test` builds first.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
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

test('an argument it does not know exits 2 with a pointer to --help, and does not start the server', () => {
  for (const args of [['--verison'], ['serve'], ['--port', '8080'], ['-V'], ['']]) {
    const result = run(args);
    assert.equal(result.status, 2, `${JSON.stringify(args)} exited ${result.status}`);
    assert.equal(result.stdout, '');
    assert.equal(
      result.stderr,
      `too-loud: unknown argument ${JSON.stringify(args[0])}. Try --help.\n`,
    );
  }
});

test('--version and --help print to stdout, exit 0 and start nothing', () => {
  const pkg = JSON.parse(
    readFileSync(path.join(import.meta.dirname, '..', 'package.json'), 'utf8'),
  ) as { version: string };
  for (const flag of ['--version', '-v']) {
    const result = run([flag]);
    assert.deepEqual(
      { status: result.status, stdout: result.stdout, stderr: result.stderr },
      { status: 0, stdout: `${pkg.version}\n`, stderr: '' },
    );
  }
  for (const flag of ['--help', '-h']) {
    const result = run([flag]);
    assert.equal(result.status, 0);
    assert.equal(result.stderr, '');
    assert.match(result.stdout, new RegExp(`^too-loud ${pkg.version.replaceAll('.', '\\.')}\n`));
    assert.match(result.stdout, /Usage: too-loud \[--version \| --help\]/);
    for (const variable of [
      'TOO_LOUD_ALLOWED_DIRS',
      'TOO_LOUD_MAX_FILE_MB',
      'TOO_LOUD_TIMEOUT_S',
      'TOO_LOUD_FFMPEG',
      'TOO_LOUD_DATA_DIR',
    ]) {
      assert.match(result.stdout, new RegExp(variable));
    }
    assert.match(result.stdout, /have to be absolute, or start with ~\//);
    assert.ok(result.stdout.endsWith('\n'));
  }
});

test('--version and --help answer even when a setting is bad, so a broken config can be diagnosed', () => {
  assert.equal(run(['--version'], { TOO_LOUD_DATA_DIR: 'rel' }).status, 0);
  assert.equal(run(['--help'], { TOO_LOUD_DATA_DIR: 'rel' }).status, 0);
});

test('nothing in the entry point calls process.exit() on a path that has just written output', () => {
  const source = readFileSync(path.join(import.meta.dirname, '..', 'src', 'index.ts'), 'utf8')
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n');
  // v0.1.0 called it straight after console.log, which can cut off output still in a pipe.
  // The one call left is in the signal handler, after the transport has closed.
  const calls = [...source.matchAll(/process\.exit\(/g)];
  assert.equal(calls.length, 1);
  assert.match(source, /handle\.close\(\)\.finally\(\(\) => process\.exit\(0\)\)/);
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  // Windows has no signals to deliver: kill() there ends the process outright.
  test(
    `${signal} closes the transport and exits 0`,
    { skip: process.platform === 'win32' },
    async () => {
      const child = spawn(process.execPath, [entry], {
        cwd,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, TOO_LOUD_DATA_DIR: path.join(cwd, 'data') },
      });
      let stderr = '';
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
      while (!stderr.includes('listening on stdio')) await once(child.stderr, 'data');
      child.kill(signal);
      const [code, by] = (await once(child, 'exit')) as [number | null, string | null];
      assert.deepEqual({ code, by }, { code: 0, by: null });
    },
  );
}
