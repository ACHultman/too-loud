/**
 * Several server processes, one dose log. Two MCP clients on one machine is
 * all it takes. v0.1.0 lost most of the entries here and reported no error:
 * six processes logging one entry each for five rounds kept as few as 5 of 30.
 * `npm test` builds first.
 */
import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { ERAS, scratchDir } from './helpers.ts';

const entry = path.join(import.meta.dirname, '..', 'dist', 'index.js');
const dataDir = path.join(scratchDir(), 'data');
const PROCESSES = 6;
const ROUNDS = 5;
const clients: Client[] = [];

interface Result {
  isError?: boolean;
  content: { type: string; text?: string }[];
  structuredContent?: Record<string, unknown>;
}

before(async () => {
  assert.ok(existsSync(entry), 'dist/index.js is missing: run `npm run build` first');
  for (let i = 0; i < PROCESSES; i++) {
    // Half the writers speak each protocol era, as a mix of old and new clients would.
    const { mode } = ERAS[i % ERAS.length]!;
    const client = new Client(
      { name: `too-loud-writer-${i}`, version: '0.0.0' },
      { versionNegotiation: { mode } },
    );
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [entry],
        env: {
          ...(process.env as Record<string, string>),
          TOO_LOUD_DATA_DIR: dataDir,
          TOO_LOUD_FFMPEG: 'off',
        },
        stderr: 'ignore',
      }),
    );
    clients.push(client);
  }
});
after(async () => {
  await Promise.all(clients.map((client) => client.close()));
});

test('six server processes logging at the same moment lose nothing', async () => {
  const labels: string[] = [];
  for (let round = 0; round < ROUNDS; round++) {
    const results = await Promise.all(
      clients.map((client, i) => {
        const label = `round ${round} process ${i}`;
        labels.push(label);
        // 94 dBA for 2 minutes is 1/30 of a NIOSH day, so thirty of them are exactly 100%.
        return client.callTool({
          name: 'log_exposure',
          arguments: { level_dba: 94, minutes: 2, label, basis: 'measured' },
        }) as Promise<Result>;
      }),
    );
    assert.deepEqual(
      results.filter((result) => result.isError === true).map((result) => result.content),
      [],
      'no writer reported an error',
    );
  }

  // Every process reads the same log back, and all of it.
  for (const client of clients) {
    const read = (await client.callTool({ name: 'todays_dose', arguments: {} })) as Result;
    const out = read.structuredContent as {
      entries: { label: string | null; minutes: number }[];
      total_minutes: number;
      exposure: { niosh: { dose_percent: number } };
    };
    assert.equal(out.entries.length, PROCESSES * ROUNDS);
    assert.deepEqual(out.entries.map((e) => e.label).sort(), [...labels].sort());
    assert.equal(out.total_minutes, PROCESSES * ROUNDS * 2);
    assert.equal(out.exposure.niosh.dose_percent, 100);
  }
  assert.deepEqual(readdirSync(dataDir), ['dose-log.json'], 'no lock or temp file left behind');
});
