/**
 * Build an MCP Bundle (.mcpb) of the server: a zip holding manifest.json, the
 * compiled server and its two runtime dependencies. `npm run mcpb`.
 *
 * The bundle is what the MCP Registry can point at for a project that is not on
 * npm: it accepts .mcpb files attached to GitHub releases and wants their
 * SHA-256. So this also writes build/server.json, which is the committed
 * server.json with that hash filled in.
 *
 * It publishes nothing. Publishing a GitHub Release runs
 * .github/workflows/release.yml, which builds this on the tagged commit and
 * attaches both files. Running `mcp-publisher publish` stays a decision made
 * by hand; see the README.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';

const root = path.join(import.meta.dirname, '..');
const out = path.join(root, 'build');
const stage = path.join(out, 'bundle');

interface ServerJson {
  version: string;
  packages: { identifier: string; version: string; fileSha256?: string }[];
}

/** A zip archive of `files`, with fixed timestamps so the same input gives the same bytes. */
export function zip(files: readonly { name: string; data: Buffer; executable?: boolean }[]) {
  const parts: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const { name, data, executable } of files) {
    const packed = deflateRawSync(data, { level: 9 });
    const stored = packed.length >= data.length;
    const body = stored ? data : packed;
    const encoded = Buffer.from(name, 'utf8');

    // Fields the local header and the central directory entry share.
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0); // version needed: 2.0
    common.writeUInt16LE(0x0800, 2); // names are UTF-8
    common.writeUInt16LE(stored ? 0 : 8, 4);
    common.writeUInt16LE(0, 6); // time 00:00:00
    common.writeUInt16LE(0x0021, 8); // date 1980-01-01
    common.writeUInt32LE(crc32(data), 10);
    common.writeUInt32LE(body.length, 14);
    common.writeUInt32LE(data.length, 18);
    common.writeUInt16LE(encoded.length, 22);
    common.writeUInt16LE(0, 24); // no extra field

    const local = Buffer.alloc(4);
    local.writeUInt32LE(0x04034b50, 0);
    parts.push(local, common, encoded, body);

    const head = Buffer.alloc(6);
    head.writeUInt32LE(0x02014b50, 0);
    head.writeUInt16LE((3 << 8) | 20, 4); // made on Unix, so the mode below counts
    // Comment length, disk number, internal attributes, then mode and offset.
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(((executable === true ? 0o100755 : 0o100644) << 16) >>> 0, 6);
    tail.writeUInt32LE(offset, 10);
    directory.push(head, common, tail, encoded);

    offset += 4 + common.length + encoded.length + body.length;
  }

  const directoryBytes = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directoryBytes.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, directoryBytes, end]);
}

/** Every file under `dir`, as forward-slash paths relative to it, in a fixed order. */
function walk(dir: string, prefix = ''): string[] {
  return readdirSync(path.join(dir, prefix), { withFileTypes: true })
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .flatMap((entry) => {
      const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) return walk(dir, relative);
      return entry.isFile() ? [relative] : [];
    });
}

function main(): void {
  const manifest = JSON.parse(readFileSync(path.join(root, 'manifest.json'), 'utf8')) as {
    version: string;
  };
  const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as {
    version: string;
  };
  const server = JSON.parse(readFileSync(path.join(root, 'server.json'), 'utf8')) as ServerJson;
  const entry = server.packages[0];
  const name = `too-loud-${pkg.version}.mcpb`;
  if (manifest.version !== pkg.version || server.version !== pkg.version) {
    throw new Error('manifest.json, server.json and package.json disagree about the version.');
  }
  if (entry === undefined || !entry.identifier.endsWith(`/v${pkg.version}/${name}`)) {
    throw new Error(`server.json should point at the v${pkg.version} release file ${name}.`);
  }

  rmSync(out, { recursive: true, force: true });
  mkdirSync(stage, { recursive: true });
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const shell = process.platform === 'win32';
  execFileSync(npm, ['run', 'build'], { cwd: root, stdio: 'inherit', shell });
  for (const file of [
    'manifest.json',
    'package.json',
    'package-lock.json',
    'LICENSE',
    'README.md',
  ]) {
    cpSync(path.join(root, file), path.join(stage, file));
  }
  cpSync(path.join(root, 'dist'), path.join(stage, 'dist'), { recursive: true });
  // Runtime dependencies only, exactly as locked, and without running their scripts.
  execFileSync(npm, ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], {
    cwd: stage,
    stdio: 'inherit',
    shell,
  });
  rmSync(path.join(stage, 'node_modules', '.package-lock.json'), { force: true });

  const files = walk(stage).map((file) => ({
    name: file,
    data: readFileSync(path.join(stage, file)),
    executable: file === 'dist/index.js',
  }));
  const bundle = zip(files);
  const sha256 = createHash('sha256').update(bundle).digest('hex');
  writeFileSync(path.join(out, name), bundle);
  entry.fileSha256 = sha256;
  writeFileSync(path.join(out, 'server.json'), `${JSON.stringify(server, null, 2)}\n`);
  rmSync(stage, { recursive: true });

  console.log(`build/${name}  ${files.length} files, ${(bundle.length / 1024).toFixed(0)} KiB`);
  console.log(`sha256 ${sha256}`);
  console.log('build/server.json has that hash filled in. Nothing was published.');
}

if (import.meta.main) main();
