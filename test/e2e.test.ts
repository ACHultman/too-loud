/**
 * End to end: the built server, started as a child process, driven over
 * stdio by the SDK's own client. `npm test` builds first.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { ERAS, FIXTURES, scratchDir } from './helpers.ts';
import { encodeWav, tones } from './signals.ts';

const entry = path.join(import.meta.dirname, '..', 'dist', 'index.js');

// The same session twice: once speaking 2026-07-28, once the 2025 handshake.
for (const { era, mode, negotiated } of ERAS) {
  describe(`the built server over stdio, ${era}`, () => {
    const dir = scratchDir();
    const music = path.join(dir, 'music');
    const client = new Client(
      { name: 'too-loud-e2e', version: '0.0.0' },
      { versionNegotiation: { mode } },
    );

    interface Result {
      isError?: boolean;
      content: { type: string; text?: string }[];
      structuredContent?: Record<string, unknown>;
    }
    const call = async (name: string, args: Record<string, unknown>): Promise<Result> =>
      (await client.callTool({ name, arguments: args })) as Result;

    before(async () => {
      assert.ok(existsSync(entry), 'dist/index.js is missing: run `npm run build` first');
      mkdirSync(music);
      writeFileSync(
        path.join(music, 'tone.wav'),
        encodeWav(tones([{ seconds: 10, dbfs: -23 }]), 48_000, 'pcm24'),
      );
      writeFileSync(
        path.join(dir, 'outside.wav'),
        encodeWav(tones([{ seconds: 1, dbfs: -23 }]), 48_000),
      );
      await client.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: [entry],
          env: {
            ...(process.env as Record<string, string>),
            TOO_LOUD_ALLOWED_DIRS: [music, FIXTURES].join(path.delimiter),
            TOO_LOUD_DATA_DIR: path.join(dir, 'data'),
            TOO_LOUD_FFMPEG: 'off',
          },
          stderr: 'pipe',
        }),
      );
    });
    after(async () => {
      await client.close();
    });

    test('handshake and tool list over stdio', async () => {
      assert.equal(client.getNegotiatedProtocolVersion(), negotiated);
      assert.equal(client.getServerVersion()?.name, 'too-loud');
      const { tools } = await client.listTools();
      assert.equal(tools.length, 7);
      assert.ok(tools.every((tool) => tool.outputSchema !== undefined));
    });

    test('a WAV is measured: EBU Tech 3341 case 1, through the whole stack', async () => {
      const result = await call('measure_loudness', {
        path: path.join(music, 'tone.wav'),
        targets: ['ebu_r128'],
      });
      assert.notEqual(result.isError, true);
      const out = result.structuredContent as {
        loudness: { integrated_lufs: number };
        targets: { within_tolerance: boolean }[];
      };
      assert.ok(Math.abs(out.loudness.integrated_lufs - -23) <= 0.1);
      assert.equal(out.targets[0]?.within_tolerance, true);
    });

    test('a FLAC is decoded natively, with ffmpeg switched off', async () => {
      const result = await call('measure_loudness', {
        path: path.join(FIXTURES, 's24-stereo-48k-lpc.flac'),
      });
      assert.notEqual(result.isError, true);
      const out = result.structuredContent as { file: { container: string; decoder: string } };
      assert.equal(out.file.container, 'flac');
      assert.equal(out.file.decoder, 'native');
    });

    test('a file outside the allowed directories is refused', async () => {
      const result = await call('measure_loudness', { path: path.join(dir, 'outside.wav') });
      assert.equal(result.isError, true);
      assert.match(result.content[0]?.text ?? '', /\[outside_allowed_dirs\]/);
    });

    test('exposure tools answer, and the log lands in the configured directory', async () => {
      const time = await call('listening_time', { level_dba: 94 });
      assert.equal(time.structuredContent?.niosh_minutes_per_day, 60);

      const logged = await call('log_exposure', { level_dba: 94, minutes: 30 });
      const out = logged.structuredContent as {
        log_file: string;
        exposure: { niosh: { dose_percent: number } };
      };
      assert.equal(out.exposure.niosh.dose_percent, 50);
      assert.ok(existsSync(out.log_file));
      assert.ok(out.log_file.startsWith(path.join(dir, 'data')));
    });

    test('--version prints the version in package.json; --help prints and exits too', () => {
      const manifest = JSON.parse(
        readFileSync(path.join(import.meta.dirname, '..', 'package.json'), 'utf8'),
      ) as { version: string };
      assert.match(manifest.version, /^\d+\.\d+\.\d+/);
      for (const flag of ['--version', '-v']) {
        const version = spawnSync(process.execPath, [entry, flag], { encoding: 'utf8' });
        assert.equal(version.status, 0);
        assert.equal(version.stdout, `${manifest.version}\n`);
        assert.equal(version.stderr, '');
      }
      // The MCP handshake reports the same number.
      assert.equal(client.getServerVersion()?.version, manifest.version);
      const help = spawnSync(process.execPath, [entry, '--help'], { encoding: 'utf8' });
      assert.match(help.stdout, /TOO_LOUD_ALLOWED_DIRS/);
    });
  });
}

test('nothing but protocol goes to stdout, and the process exits 0 when stdin closes', () => {
  const init = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'raw', version: '0' },
    },
  });
  const run = spawnSync(process.execPath, [entry], {
    input: `${init}\n`,
    encoding: 'utf8',
    timeout: 20_000,
  });
  const lines = run.stdout.split('\n').filter((line) => line.trim() !== '');
  assert.equal(run.status, 0);
  assert.ok(lines.length >= 1);
  for (const line of lines) assert.equal((JSON.parse(line) as { jsonrpc: string }).jsonrpc, '2.0');
  assert.match(run.stderr, /listening on stdio/);
});
