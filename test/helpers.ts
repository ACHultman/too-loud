import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after } from 'node:test';
import type { AnalyzeLimits } from '../src/analyze.ts';
import type { OpenOptions } from '../src/audio/open.ts';
import type { Signal } from './signals.ts';

/**
 * The two protocol eras a server has to serve today. The SDK client defaults
 * to the 2025 handshake, so a suite that does not ask for 2026-07-28 never
 * sends a single request of it, and passes.
 */
export const ERAS = [
  { era: '2026-07-28', mode: { pin: '2026-07-28' }, negotiated: '2026-07-28' },
  { era: 'the 2025 handshake', mode: 'legacy', negotiated: '2025-11-25' },
] as const;

export const FIXTURES = path.join(import.meta.dirname, 'fixtures');

export const OPEN: OpenOptions = { maxBytes: 64 * 1024 ** 2, allowedDirs: [], env: {} };
export const LIMITS: AnalyzeLimits = { timeoutMs: 60_000, maxHours: 12 };

/** A scratch directory that is removed when the test file finishes. */
export function scratchDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'too-loud-test-'));
  after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

/** Big-endian AIFF, or little-endian AIFF-C ('sowt'), 16-bit. */
export function encodeAiff(signal: Signal, sampleRate: number, sowt = false): Buffer {
  const channels = signal.length;
  const frames = signal[0]!.length;
  const data = Buffer.alloc(frames * channels * 2);
  let offset = 0;
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < channels; c++) {
      const q = Math.max(-32768, Math.min(32767, Math.round(signal[c]![i]! * 32768)));
      if (sowt) data.writeInt16LE(q, offset);
      else data.writeInt16BE(q, offset);
      offset += 2;
    }
  }

  const comm = Buffer.alloc(sowt ? 24 : 18);
  comm.writeUInt16BE(channels, 0);
  comm.writeUInt32BE(frames, 2);
  comm.writeUInt16BE(16, 6);
  // 80-bit extended: exponent, then a 64-bit mantissa with an explicit leading one.
  const exponent = Math.floor(Math.log2(sampleRate));
  comm.writeUInt16BE(16383 + exponent, 8);
  comm.writeBigUInt64BE(BigInt(Math.round(sampleRate * 2 ** (63 - exponent))), 10);
  if (sowt) {
    comm.write('sowt', 18, 'latin1');
    comm.writeUInt16BE(0, 22); // empty Pascal string, padded
  }

  const chunk = (id: string, body: Buffer): Buffer => {
    const header = Buffer.alloc(8);
    header.write(id, 0, 'latin1');
    header.writeUInt32BE(body.length, 4);
    return Buffer.concat([header, body, Buffer.alloc(body.length % 2)]);
  };
  const body = Buffer.concat([
    Buffer.from(sowt ? 'AIFC' : 'AIFF', 'latin1'),
    chunk('COMM', comm),
    chunk('SSND', Buffer.concat([Buffer.alloc(8), data])),
  ]);
  const form = Buffer.alloc(8);
  form.write('FORM', 0, 'latin1');
  form.writeUInt32BE(body.length, 4);
  return Buffer.concat([form, body]);
}

export function close(actual: number | null, expected: number, tolerance: number): boolean {
  return actual !== null && Math.abs(actual - expected) <= tolerance;
}
