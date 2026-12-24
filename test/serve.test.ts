/**
 * The entry point's wiring to the SDK, in memory. v0.1.0 gave serveStdio no
 * `onerror`, so a factory that threw left no trace anywhere.
 */
import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { serve } from '../src/serve.ts';
import { createServer } from '../src/server.ts';
import { LIMITS, OPEN, scratchDir } from './helpers.ts';

const dataDir = scratchDir();

for (const mode of [{ pin: '2026-07-28' }, 'legacy'] as const) {
  const era = typeof mode === 'string' ? 'the 2025 handshake' : mode.pin;

  test(`a server factory that throws is reported on stderr (${era})`, async () => {
    const logged = mock.method(console, 'error', () => undefined);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const handle = serve(
      () => {
        throw new Error('the factory broke');
      },
      { transport: serverSide },
    );
    const client = new Client(
      { name: 'too-loud-serve', version: '0.0.0' },
      { versionNegotiation: { mode } },
    );
    try {
      await assert.rejects(client.connect(clientSide, { timeout: 2000 }));
      const said = logged.mock.calls.map((call) =>
        call.arguments
          .map((part) => (part instanceof Error ? part.message : String(part)))
          .join(' '),
      );
      assert.ok(
        said.some((line) => line.startsWith('too-loud:') && line.includes('the factory broke')),
        `stderr got: ${JSON.stringify(said)}`,
      );
    } finally {
      logged.mock.restore();
      await client.close().catch(() => undefined);
      await handle.close();
    }
  });

  test(`a working factory is served through the same entry (${era})`, async () => {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const handle = serve(() => createServer({ open: OPEN, limits: LIMITS, dataDir }), {
      transport: serverSide,
    });
    const client = new Client(
      { name: 'too-loud-serve', version: '0.0.0' },
      { versionNegotiation: { mode } },
    );
    await client.connect(clientSide);
    assert.equal(client.getServerVersion()?.name, 'too-loud');
    await client.close();
    await handle.close();
  });
}
