/**
 * Throughput benchmark: seconds of audio measured per second of wall clock.
 *
 *   npm run bench                    # 60 minutes of stereo and 5.1, WAV and FLAC
 *   npm run bench -- --minutes 10
 *   npm run bench -- --keep          # leave the generated files in place
 *
 * The audio is synthesised here: a chord under low-passed noise, with a level
 * that wanders over about 20 dB and a loud hit every few seconds. It is not
 * music, but like music its peaks are rare and its level moves, and both
 * matter to how much work the true-peak meter can skip. Full-scale white
 * noise is measured as well, as the worst case.
 *
 * WAV is written directly. FLAC needs ffmpeg to encode it; without ffmpeg
 * those rows are skipped.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, rmSync, statSync, writeSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { measureFile } from '../src/analyze.ts';

const args = process.argv.slice(2);
const option = (name: string, fallback: number): number => {
  const at = args.indexOf(`--${name}`);
  return at >= 0 ? Number(args[at + 1]) : fallback;
};
const minutes = option('minutes', 60);
const runs = option('runs', 3);
const keep = args.includes('--keep');
const SAMPLE_RATE = 48_000;

/** A small, fast generator; quality does not matter here, repeatability does. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 31 - 1;
  };
}

/** Write `seconds` of 16-bit PCM in a WAV header, one second at a time. */
function writeWav(file: string, channels: number, seconds: number, kind: 'programme' | 'noise') {
  const frames = seconds * SAMPLE_RATE;
  const dataBytes = frames * channels * 2;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'latin1');
  header.writeUInt32LE(36 + dataBytes, 4);
  header.write('WAVEfmt ', 8, 'latin1');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(SAMPLE_RATE, 24);
  header.writeUInt32LE(SAMPLE_RATE * channels * 2, 28);
  header.writeUInt16LE(channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'latin1');
  header.writeUInt32LE(dataBytes, 40);

  const out = openSync(file, 'w');
  writeSync(out, header);
  const next = random(channels * 7919 + (kind === 'noise' ? 1 : 0));
  const block = Buffer.alloc(SAMPLE_RATE * channels * 2);
  const lowPass = new Float64Array(channels);
  for (let second = 0; second < seconds; second++) {
    // Level wanders between about -26 and -6 dBFS over a couple of minutes.
    const level = 10 ** ((-16 + 10 * Math.sin(second / 19) * Math.cos(second / 7)) / 20);
    let offset = 0;
    for (let i = 0; i < SAMPLE_RATE; i++) {
      const t = second + i / SAMPLE_RATE;
      // A hit every 2.5 s, decaying over 50 ms.
      const sinceHit = t % 2.5;
      const hit = sinceHit < 0.2 ? 0.9 * Math.exp(-sinceHit * 60) : 0;
      for (let c = 0; c < channels; c++) {
        let v: number;
        if (kind === 'noise') {
          v = next() * 0.999;
        } else {
          lowPass[c] = 0.9 * lowPass[c]! + 0.1 * next();
          const chord =
            0.3 * Math.sin(2 * Math.PI * (110 + c) * t) +
            0.2 * Math.sin(2 * Math.PI * 277.2 * t) +
            0.15 * Math.sin(2 * Math.PI * (1318.5 + 3 * c) * t);
          v = level * (chord + 1.5 * lowPass[c]!) + hit * next();
        }
        block.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(v * 32768))), offset);
        offset += 2;
      }
    }
    writeSync(out, block);
  }
  closeSync(out);
}

async function time(file: string): Promise<{ seconds: number; best: number; median: number }> {
  const open = { maxBytes: 64 * 1024 ** 3, allowedDirs: [], env: { TOO_LOUD_FFMPEG: 'off' } };
  const limits = { timeoutMs: 3_600_000, maxHours: 24 };
  const walls: number[] = [];
  let seconds = 0;
  for (let run = 0; run < runs; run++) {
    const started = performance.now();
    const { measurement } = await measureFile(file, open, limits);
    walls.push((performance.now() - started) / 1000);
    seconds = measurement.durationSeconds;
  }
  walls.sort((a, b) => a - b);
  return { seconds, best: walls[0]!, median: walls[Math.floor(walls.length / 2)]! };
}

const dir = mkdtempSync(path.join(os.tmpdir(), 'too-loud-bench-'));
const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;

const cases = [
  { name: 'stereo programme', channels: 2, kind: 'programme' },
  { name: '5.1 programme', channels: 6, kind: 'programme' },
  { name: 'stereo white noise at full scale', channels: 2, kind: 'noise' },
] as const;

console.log(`${os.cpus()[0]?.model ?? 'unknown CPU'}, Node ${process.version}, ${os.platform()}`);
console.log(`${minutes} min of 16-bit ${SAMPLE_RATE} Hz audio per file, best of ${runs} runs\n`);
console.log('| Signal | Format | File | Wall time | Times real time |');
console.log('| --- | --- | --- | --- | --- |');

try {
  for (const { name, channels, kind } of cases) {
    const wav = path.join(dir, `${kind}-${channels}.wav`);
    writeWav(wav, channels, minutes * 60, kind);
    const files = [['WAV', wav]];
    if (hasFfmpeg) {
      const flac = path.join(dir, `${kind}-${channels}.flac`);
      execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-y', '-i', wav, '-c:a', 'flac', flac]);
      files.push(['FLAC', flac]);
    }
    for (const [format, file] of files as [string, string][]) {
      const megabytes = (statSync(file).size / 1024 ** 2).toFixed(0);
      try {
        const { seconds, best } = await time(file);
        console.log(
          `| ${name} | ${format} | ${megabytes} MiB | ${best.toFixed(2)} s | ${Math.round(seconds / best)}x |`,
        );
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        console.log(`| ${name} | ${format} | ${megabytes} MiB | refused: ${reason} | |`);
      }
    }
    if (!keep) rmSync(wav, { force: true });
  }
  if (!hasFfmpeg) console.log('\nffmpeg not found: FLAC rows skipped.');
} finally {
  if (keep) console.log(`\nFiles left in ${dir}`);
  else rmSync(dir, { recursive: true, force: true });
}
