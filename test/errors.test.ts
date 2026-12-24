/**
 * Two kinds of failure, kept apart. One the user can fix (no such file, a
 * log they cannot write to) is a UserError and reaches the model word for
 * word. Anything else is a fault in the server: the model gets one sentence,
 * and the exception goes to stderr in full.
 */
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, mock, test } from 'node:test';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { UserError } from '../src/audio/types.ts';
import { createServer, INTERNAL_ERROR_TEXT } from '../src/server.ts';
import { LIMITS, OPEN, scratchDir } from './helpers.ts';

const dir = scratchDir();
const RAW = "EACCES: permission denied, open '/Users/someone/.config/secret/internal.db'";
let thrown: unknown = new Error(RAW);

// A data directory that cannot exist: its parent is a regular file.
const blocker = path.join(dir, 'a-file');
writeFileSync(blocker, 'not a directory');

const connect = async (
  dataDir: string,
): Promise<{ client: Client; close: () => Promise<void> }> => {
  const server = createServer({
    open: OPEN,
    limits: LIMITS,
    dataDir,
    measure: () => Promise.reject(thrown as Error),
  });
  const client = new Client({ name: 'too-loud-errors', version: '0.0.0' });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
};

interface Result {
  isError?: boolean;
  content: { type: string; text?: string }[];
}
const text = (result: Result): string => result.content.map((c) => c.text ?? '').join('\n');

let good: Awaited<ReturnType<typeof connect>>;
let blocked: Awaited<ReturnType<typeof connect>>;
before(async () => {
  mkdirSync(path.join(dir, 'data'));
  good = await connect(path.join(dir, 'data'));
  blocked = await connect(path.join(blocker, 'data'));
});
after(async () => {
  await good.close();
  await blocked.close();
});

test('an unexpected exception reaches the model as one generic sentence, and stderr in full', async () => {
  const logged = mock.method(console, 'error', () => undefined);
  try {
    thrown = new Error(RAW);
    const result = (await good.client.callTool({
      name: 'measure_loudness',
      arguments: { path: '/anything.wav' },
    })) as Result;
    assert.equal(result.isError, true);
    assert.equal(text(result), INTERNAL_ERROR_TEXT);
    assert.doesNotMatch(text(result), /EACCES|someone|internal\.db|Unexpected failure/);
    assert.match(INTERNAL_ERROR_TEXT, /Something went wrong inside the server/);

    // The whole error, stack included, is in the server's own log.
    assert.equal(logged.mock.callCount(), 1);
    const [prefix, error] = logged.mock.calls[0]!.arguments as [string, Error];
    assert.match(prefix, /too-loud: unexpected error in measure_loudness/);
    assert.equal(error.message, RAW);
  } finally {
    logged.mock.restore();
  }
});

test('something thrown that is not an Error is treated the same way', async () => {
  const logged = mock.method(console, 'error', () => undefined);
  try {
    thrown = '/private/var/secret/path exploded';
    const result = (await good.client.callTool({
      name: 'measure_loudness',
      arguments: { path: '/anything.wav' },
    })) as Result;
    assert.equal(text(result), INTERNAL_ERROR_TEXT);
    assert.equal(logged.mock.callCount(), 1);
  } finally {
    logged.mock.restore();
  }
});

test('a failure the user can fix keeps its own words and its code, and is not logged as a fault', async () => {
  const logged = mock.method(console, 'error', () => undefined);
  try {
    thrown = new UserError('file_not_found', 'No file at /music/missing.wav.');
    const result = (await good.client.callTool({
      name: 'measure_loudness',
      arguments: { path: '/music/missing.wav' },
    })) as Result;
    assert.equal(result.isError, true);
    assert.equal(text(result), 'No file at /music/missing.wav. [file_not_found]');
    assert.equal(logged.mock.callCount(), 0);
  } finally {
    logged.mock.restore();
  }
});

test('a cancelled measurement still says so', async () => {
  thrown = Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });
  const result = (await good.client.callTool({
    name: 'measure_loudness',
    arguments: { path: '/anything.wav' },
  })) as Result;
  assert.equal(text(result), 'Cancelled.');
});

test('a dose log that cannot be written is the user\u2019s to fix: it names the directory and the reason', async () => {
  const logged = mock.method(console, 'error', () => undefined);
  try {
    for (const [name, args] of [
      ['log_exposure', { level_dba: 94, minutes: 30 }],
      ['clear_dose_log', { scope: 'all' }],
    ] as const) {
      const result = (await blocked.client.callTool({ name, arguments: args })) as Result;
      assert.equal(result.isError, true);
      const message = text(result);
      assert.match(message, /Could not write the dose log in /);
      assert.ok(message.includes(path.join(blocker, 'data')), message);
      assert.match(message, /(ENOTDIR|EEXIST|ENOENT)/);
      assert.match(message, /TOO_LOUD_DATA_DIR/);
      assert.match(message, /\[log_unwritable\]$/);
      // The errno's own sentence, with its syscall, is not passed on.
      assert.doesNotMatch(message, /mkdir '|not a directory,/);
    }
    assert.equal(logged.mock.callCount(), 0);
  } finally {
    logged.mock.restore();
  }
});
