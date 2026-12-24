import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { inflateRawSync } from 'node:zlib';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { zip } from '../scripts/mcpb.ts';
import { createServer } from '../src/server.ts';
import { LIMITS, OPEN, scratchDir } from './helpers.ts';

const root = path.join(import.meta.dirname, '..');
const json = (name: string): unknown => JSON.parse(readFileSync(path.join(root, name), 'utf8'));
const version = (json('package.json') as { version: string }).version;

test('manifest.json and server.json carry the version in package.json', () => {
  const manifest = json('manifest.json') as { version: string };
  const server = json('server.json') as {
    version: string;
    description: string;
    name: string;
    packages: { identifier: string; version: string; registryType: string }[];
  };
  assert.equal(manifest.version, version);
  assert.equal(server.version, version);
  const [bundle] = server.packages;
  assert.equal(bundle?.registryType, 'mcpb');
  assert.equal(bundle.version, version);
  // What the MCP Registry asks of an MCPB entry: a GitHub release URL with "mcp" in it,
  // a description of at most 100 characters, a name in the GitHub namespace.
  assert.equal(
    bundle.identifier,
    `https://github.com/ACHultman/too-loud/releases/download/v${version}/too-loud-${version}.mcpb`,
  );
  assert.ok(server.description.length <= 100, String(server.description.length));
  assert.match(server.name, /^io\.github\.ACHultman\//);
});

test('the changelog has an entry for the version in package.json', () => {
  const changelog = readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8');
  assert.match(changelog, new RegExp(`^## \\[${version.replaceAll('.', '\\.')}\\]`, 'm'));
});

test('manifest.json lists exactly the tools the server has', async () => {
  const manifest = json('manifest.json') as { tools: { name: string }[] };
  const server = createServer({ open: OPEN, limits: LIMITS, dataDir: scratchDir() });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '0' });
  await Promise.all([server.connect(a), client.connect(b)]);
  const { tools } = await client.listTools();
  assert.deepEqual(manifest.tools.map((t) => t.name).sort(), tools.map((t) => t.name).sort());
  await client.close();
});

test('the bundle writer produces a zip that reads back', () => {
  const text = Buffer.from('measured what is there. '.repeat(200));
  const random = Buffer.from(Array.from({ length: 64 }, (_, i) => (i * 197 + 13) % 256));
  const archive = zip([
    { name: 'dist/index.js', data: text, executable: true },
    { name: 'r\u00e9sum\u00e9.bin', data: random },
  ]);
  assert.deepEqual(zip([{ name: 'a', data: text }]), zip([{ name: 'a', data: text }]));

  const end = archive.length - 22;
  assert.equal(archive.readUInt32LE(end), 0x06054b50);
  assert.equal(archive.readUInt16LE(end + 10), 2);
  let at = archive.readUInt32LE(end + 16);
  assert.equal(at + archive.readUInt32LE(end + 12), end);
  const seen: Record<string, Buffer> = {};
  const modes: number[] = [];
  for (let i = 0; i < 2; i++) {
    assert.equal(archive.readUInt32LE(at), 0x02014b50);
    const method = archive.readUInt16LE(at + 10);
    const packedSize = archive.readUInt32LE(at + 20);
    const nameLength = archive.readUInt16LE(at + 28);
    modes.push(archive.readUInt32LE(at + 38) >>> 16);
    const local = archive.readUInt32LE(at + 42);
    const name = archive.toString('utf8', at + 46, at + 46 + nameLength);
    assert.equal(archive.readUInt32LE(local), 0x04034b50);
    const start = local + 30 + archive.readUInt16LE(local + 26) + archive.readUInt16LE(local + 28);
    const body = archive.subarray(start, start + packedSize);
    seen[name] = method === 8 ? inflateRawSync(body) : Buffer.from(body);
    at += 46 + nameLength;
  }
  assert.deepEqual(seen['dist/index.js'], text);
  assert.deepEqual(seen['r\u00e9sum\u00e9.bin'], random);
  assert.deepEqual(modes, [0o100755, 0o100644]);
});
