/**
 * A real session against the built server, over stdio, printed as it happens.
 * The README's transcript is this script's output. `npm run demo`.
 *
 * The "master" it measures is synthesised below: a four-on-the-floor loop
 * pushed hard into a clipper, which is roughly what a loud master is.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { encodeWav, noise, type Signal } from '../test/signals.ts';

function loudMaster(seconds: number, sampleRate = 44_100): Signal {
  const length = seconds * sampleRate;
  const beat = (60 / 124) * sampleRate;
  const hiss = [noise(length, 11), noise(length, 12)];
  const chord = [110, 164.81, 220, 261.63, 329.63];
  return [0, 1].map((c) => {
    const x = new Float64Array(length);
    for (let i = 0; i < length; i++) {
      const t = i / sampleRate;
      const inBeat = (i % beat) / sampleRate;
      const bar = Math.floor(i / (beat * 4));
      const section = bar % 32 < 8 ? 0.45 : 1; // a breakdown every 32 bars
      const kick =
        Math.sin(2 * Math.PI * (45 * inBeat + (30 * (1 - Math.exp(-inBeat * 30))) / 30)) *
        Math.exp(-inBeat * 7);
      const offbeat = ((i + beat / 2) % beat) / sampleRate;
      const hat = hiss[c]![i]! * Math.exp(-offbeat * 60) * 0.35;
      const bass = Math.sign(Math.sin(2 * Math.PI * 55 * t)) * 0.25 * (1 - Math.exp(-inBeat * 12));
      let pad = 0;
      for (const [n, f] of chord.entries())
        pad += Math.sin(2 * Math.PI * f * (1 + 0.002 * (c ? 1 : -1) * n) * t);
      const mix = section * (1.1 * kick + bass + 0.12 * pad + hat);
      x[i] = Math.tanh(1.5 * mix) * 0.97;
    }
    return x;
  });
}

const real = mkdtempSync(path.join(os.tmpdir(), 'too-loud-demo-'));
const shown = '/demo';
mkdirSync(path.join(real, 'data'));
const master = path.join(real, 'night-drive-master.wav');
writeFileSync(master, encodeWav(loudMaster(212), 44_100, 'pcm24'));

const client = new Client({ name: 'demo', version: '0.0.0' });
await client.connect(
  new StdioClientTransport({
    command: process.execPath,
    args: [path.join(import.meta.dirname, '..', 'dist', 'index.js')],
    env: {
      ...(process.env as Record<string, string>),
      TOO_LOUD_DATA_DIR: path.join(real, 'data'),
    },
    stderr: 'ignore',
  }),
);

/** Paths are printed with the temporary directory shortened to /demo. */
const tidy = (text: string): string =>
  text.replaceAll(real, shown).replaceAll(`/private${shown}`, shown);

async function call(name: string, args: Record<string, unknown>): Promise<void> {
  console.log(tidy(`> ${name} ${JSON.stringify(args)}`));
  const result = (await client.callTool({ name, arguments: args })) as {
    isError?: boolean;
    content: { text?: string }[];
  };
  const text = result.content.map((c) => c.text ?? '').join('\n');
  console.log(tidy(result.isError ? `(isError) ${text}` : text));
  console.log();
}

const targets = ['spotify', 'apple_music', 'youtube', 'bandcamp'];
await call('measure_loudness', { path: master, targets });
await call('measure_loudness', {
  path: master,
  targets: ['spotify'],
  calibration: {
    sensitivity_db_spl_per_mw: 100,
    impedance_ohms: 32,
    source_vrms_at_full_scale: 1,
    volume_db: -6,
  },
});
await call('listening_time', { level_dba: 100 });
await call('noise_dose', {
  segments: [
    { level_dba: 97, minutes: 60, label: 'rehearsal' },
    { level_dba: 85, minutes: 90, label: 'train, earbuds' },
  ],
  then_level_dba: 80,
});
await call('measure_loudness', { path: path.join(real, 'final-FINAL-v7.wav') });

await client.close();
rmSync(real, { recursive: true, force: true });
