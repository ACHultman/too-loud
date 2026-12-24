import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { inflateRawSync } from 'node:zlib';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { zip } from '../scripts/mcpb.ts';
import { CSP } from '../scripts/web-csp.ts';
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

// -- release plumbing ---------------------------------------------------------

const text = (name: string): string => readFileSync(path.join(root, name), 'utf8');

test('the lockfile carries the version in package.json', () => {
  const lock = json('package-lock.json') as { name: string; version: string };
  assert.deepEqual({ name: lock.name, version: lock.version }, { name: 'too-loud', version });
});

test('every install command in the README pins this version\u2019s tag', () => {
  const specs = [...text('README.md').matchAll(/github:ACHultman\/too-loud(#[\w.-]+)?/g)];
  assert.ok(specs.length > 0);
  // Not one left unpinned, and not a 40-character SHA: npm 10 cannot install those.
  assert.deepEqual([...new Set(specs.map((match) => match[1]))], [`#v${version}`]);
});

test('CI and `npm run pedant` audit with the same mcp-pedant release, writes probed', () => {
  // Dependabot moves the pin in the workflow. It cannot see the one in a script string.
  const ci = text('.github/workflows/ci.yml');
  const inCi = /ACHultman\/mcp-pedant@[0-9a-f]{40} # (v[\d.]+)/.exec(ci)?.[1];
  const script = (json('package.json') as { scripts: Record<string, string> }).scripts.pedant ?? '';
  const inScript = /ACHultman\/mcp-pedant#(v[\d.]+)/.exec(script)?.[1];
  assert.ok(inCi, 'the workflow pins mcp-pedant to a commit with its tag in a comment');
  assert.equal(inScript, inCi);
  // The server has write tools, so both audits probe them.
  assert.match(ci, /args: --probe-writes/);
  assert.match(script, /--probe-writes/);
  assert.match(script, /--fail-on low/);
  assert.match(ci, /fail-on: low/);
});

test('every workflow job has a time limit', () => {
  for (const file of ['.github/workflows/ci.yml', '.github/workflows/release.yml']) {
    const jobs = text(file).split(/\njobs:\n/)[1] ?? '';
    const names = [...jobs.matchAll(/^ {2}([\w-]+):$/gm)].map((match) => match[1]);
    assert.ok(names.length > 0, file);
    assert.equal([...jobs.matchAll(/^ {4}timeout-minutes: \d+$/gm)].length, names.length, file);
  }
});

test('CI installs from git on npm 10, 11 and 12, validates server.json and smoke-tests the tarball', () => {
  const ci = text('.github/workflows/ci.yml');
  assert.match(ci, /npm: \[10, 11, 12\]/);
  assert.match(ci, /--allow-git=root/);
  assert.match(ci, /npm run validate:server-json/);
  assert.match(ci, /npm run smoke/);
});

test('the release workflow refuses a tag that is not the version, and publishes to no registry', () => {
  const release = text('.github/workflows/release.yml');
  assert.match(release, /types: \[published\]/);
  assert.match(
    release,
    /test "v\$\(node -p "require\('\.\/package\.json'\)\.version"\)" = "\$TAG"/,
  );
  assert.match(release, /gh release upload "\$TAG" build\/\*\.mcpb build\/server\.json/);
  assert.doesNotMatch(release, /npm publish|mcp-publisher/);
});

test('server.json is valid against the registry schema it names', () => {
  const run = spawnSync(
    process.execPath,
    [path.join(root, 'scripts', 'validate-server-json.mjs')],
    {
      encoding: 'utf8',
    },
  );
  assert.equal(run.status, 0, run.stderr);
  const schema = json('schemas/server.schema.json') as { $id: string };
  assert.equal((json('server.json') as { $schema: string }).$schema, schema.$id);
});

test('the validator refuses a server.json the registry would', () => {
  const bad = path.join(scratchDir(), 'server.json');
  writeFileSync(bad, JSON.stringify({ ...(json('server.json') as object), name: 'no namespace' }));
  const run = spawnSync(
    process.execPath,
    [path.join(root, 'scripts', 'validate-server-json.mjs'), bad],
    { encoding: 'utf8' },
  );
  assert.equal(run.status, 1);
  assert.match(run.stderr, /\/name must match pattern/);
});

test('Dependabot watches the actions and the npm dependencies', () => {
  const config = text('.github/dependabot.yml');
  assert.match(config, /package-ecosystem: github-actions/);
  assert.match(config, /package-ecosystem: npm/);
  assert.match(config, /dependency-type: development/);
});

// -- the web page ----------------------------------------------------------------

test('the README offers the web page on its first screen, above the picture, with the privacy sentence', () => {
  const readme = text('README.md');
  const link = readme.indexOf('[Use it in your browser](https://achultman.github.io/too-loud/)');
  const picture = readme.indexOf('<picture>');
  assert.ok(link > 0 && picture > link, 'the link comes before the hero picture');
  assert.ok(link < 800, 'and within the first few lines');
  assert.match(readme.slice(link, picture), /The file never leaves your machine/);
  assert.match(readme, /hero-light\.svg/);
});

test('the page\u2019s policy allows no connection, nothing inline and nothing from elsewhere', () => {
  const policy = Object.fromEntries(
    CSP.split('; ').map((directive) => {
      const [name = '', ...values] = directive.split(' ');
      return [name, values.join(' ')];
    }),
  );
  assert.equal(policy['default-src'], "'none'");
  assert.equal(policy['connect-src'], "'none'");
  assert.equal(policy['script-src'], "'self'");
  assert.equal(policy['style-src'], "'self'");
  assert.doesNotMatch(CSP, /unsafe|https?:|\*/);
  for (const page of ['web/index.html', 'web/dose.html']) {
    const html = text(page);
    assert.match(html, /http-equiv="Content-Security-Policy" content="\{\{csp\}\}"/, page);
    assert.doesNotMatch(html, /<script(?![^>]*\ssrc=)|<style|\sstyle=|\son\w+=/, page);
    // Every address in the page is a link for a person to follow, never something loaded.
    assert.doesNotMatch(html, /(src|srcset)="https?:|<link[^>]*href="https?:/, page);
  }
});

test('CI publishes the page only from main, after every other job, and then tests what it published', () => {
  const ci = text('.github/workflows/ci.yml');
  const deploy = /\n {2}deploy:\n([\s\S]*?)\n {2}live:\n/.exec(ci)?.[1] ?? '';
  assert.match(deploy, /needs: \[test, audit, install, web\]/);
  assert.match(deploy, /if: github\.event_name == 'push' && github\.ref == 'refs\/heads\/main'/);
  assert.match(deploy, /pages: write/);
  // Only the deploy job may write anything; the workflow as a whole reads.
  assert.match(ci, /\npermissions:\n {2}contents: read\n/);
  assert.equal([...ci.matchAll(/: write$/gm)].length, 2);
  assert.match(ci, /TOO_LOUD_SITE_URL: \$\{\{ needs\.deploy\.outputs\.url \}\}/);
});
