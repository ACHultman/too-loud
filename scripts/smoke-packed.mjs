#!/usr/bin/env node
// Pack the project the way npm would ship it, install the tarball somewhere
// clean, and use what got installed: --version through the bin shim, then a
// real session in both protocol eras, with one write to the dose log read
// back. This is the test that notices a file missing from "files" in
// package.json, which passes every other test and breaks every install.
// In Node, not bash, so it runs on Windows.
//
//   npm run smoke
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const root = fileURLToPath(new URL('..', import.meta.url));
const windows = process.platform === 'win32';
// npm and the bin shims are .cmd files on Windows, which need a shell to start.
const run = (command, args, options = {}) =>
  execFileSync(command, args, { encoding: 'utf8', shell: windows, ...options });
const { name, version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

const work = mkdtempSync(join(tmpdir(), `${name}-smoke-`));
try {
  // `npm pack` runs the prepare script, so the tarball is built from this source.
  const tarball = run('npm', ['pack', '--silent', '--pack-destination', work], { cwd: root })
    .trim()
    .split(/\r?\n/)
    .at(-1);
  writeFileSync(join(work, 'package.json'), JSON.stringify({ name: 'smoke', private: true }));
  run('npm', ['install', '--silent', '--no-audit', '--no-fund', `./${tarball}`], { cwd: work });

  const shim = join(work, 'node_modules', '.bin', windows ? `${name}.cmd` : name);
  const reported = run(windows ? `"${shim}"` : shim, ['--version']).trim();
  assert.equal(reported, version, '--version from the installed bin');

  const entry = join(work, 'node_modules', name, 'dist', 'index.js');
  const dataDir = join(work, 'data');
  const env = { ...process.env, TOO_LOUD_DATA_DIR: dataDir, TOO_LOUD_FFMPEG: 'off' };
  let logged = 0;
  for (const mode of [{ pin: '2026-07-28' }, 'legacy']) {
    const client = new Client({ name: 'smoke', version: '0' }, { versionNegotiation: { mode } });
    await client.connect(
      new StdioClientTransport({ command: process.execPath, args: [entry], env, stderr: 'ignore' }),
    );
    try {
      assert.equal(client.getServerVersion()?.version, version);
      assert.equal((await client.listTools()).tools.length, 7);
      const added = await client.callTool({
        name: 'log_exposure',
        arguments: { level_dba: 94, minutes: 30, label: 'from the tarball' },
      });
      assert.notEqual(added.isError, true, JSON.stringify(added.content));
      logged += 1;
      const read = await client.callTool({ name: 'todays_dose', arguments: {} });
      assert.notEqual(read.isError, true, JSON.stringify(read.content));
      assert.equal(read.structuredContent.entries.length, logged);
      assert.equal(read.structuredContent.exposure.niosh.dose_percent, 50 * logged);
      console.log(
        `ok: ${client.getNegotiatedProtocolVersion()} session against the installed package`,
      );
    } finally {
      await client.close();
    }
  }
  assert.deepEqual(readdirSync(dataDir), ['dose-log.json'], 'the log, and no lock or temp file');
  console.log(`ok: ${tarball} installs, reports ${reported}, and serves both protocol eras`);
} finally {
  rmSync(work, { recursive: true, force: true, maxRetries: 3 });
}
