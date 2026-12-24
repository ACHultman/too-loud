/**
 * A small FLAC writer, for the corners of RFC 9639 that ffmpeg's encoder never
 * visits: variable block sizes, escape-coded residuals, 5-bit Rice
 * parameters, odd bit depths, streams of unknown length with no MD5.
 *
 * It is a test tool, not a compressor. Where ffmpeg is installed the suite
 * also has ffmpeg decode what this writes, so the writer is checked by
 * something other than the decoder it exists to test.
 */
import { createHash } from 'node:crypto';

export type Assignment = 'independent' | 'left-side' | 'side-right' | 'mid-side';

export interface FrameOptions {
  /** Samples in this frame. */
  size: number;
  subframe?: 'constant' | 'verbatim' | 'fixed';
  /** Fixed predictor order, 0 to 4. */
  order?: number;
  /** log2 of the number of residual partitions. */
  partitionOrder?: number;
  /** 4-bit or 5-bit Rice parameters. */
  riceBits?: 4 | 5;
  /** Partitions (by index) to store as escaped, unencoded residuals. */
  escape?: readonly number[];
  /** Force this Rice parameter instead of choosing one. */
  parameter?: number;
  assignment?: Assignment;
  /** Shift out this many trailing zero bits and flag them as wasted. */
  wasted?: number;
}

export interface FlacOptions {
  sampleRate: number;
  bitsPerSample: number;
  /** One entry per frame; the last is repeated if the audio runs longer. */
  frames: readonly FrameOptions[];
  /** Number frames by first sample instead of by index (RFC 9639 9.1.5). */
  variableBlockSize?: boolean;
  /** Write a total sample count of zero, as a streaming encoder would. */
  unknownLength?: boolean;
  /** Write an MD5 of all zeros, meaning "not computed". */
  noMd5?: boolean;
  /** Extra metadata blocks, as [type, body] pairs, after STREAMINFO. */
  metadata?: readonly (readonly [number, Buffer])[];
}

class BitWriter {
  private readonly bytes: number[] = [];
  private current = 0;
  private filled = 0;

  /** Write the low `count` bits of `value`; negative values in two's complement. */
  write(value: number, count: number): void {
    let v = value < 0 ? value + 2 ** count : value;
    // Split so no step handles more than 16 bits: 33-bit values pass through here.
    const parts: [number, number][] = [];
    for (let left = count; left > 0; left -= 16) {
      const take = Math.min(16, left);
      parts.unshift([v % 2 ** take, take]);
      v = Math.floor(v / 2 ** take);
    }
    for (const [part, bits] of parts) {
      for (let i = bits - 1; i >= 0; i--) {
        this.current = (this.current << 1) | ((part >> i) & 1);
        if (++this.filled === 8) {
          this.bytes.push(this.current);
          this.current = 0;
          this.filled = 0;
        }
      }
    }
  }

  unary(zeros: number): void {
    for (let i = 0; i < zeros; i++) this.write(0, 1);
    this.write(1, 1);
  }

  align(): void {
    if (this.filled > 0) this.write(0, 8 - this.filled);
  }

  get length(): number {
    return this.bytes.length;
  }

  toBuffer(): Buffer {
    return Buffer.from(this.bytes);
  }
}

function crc(data: Uint8Array, polynomial: number, width: 8 | 16): number {
  const top = 1 << (width - 1);
  const mask = 2 ** width - 1;
  let value = 0;
  for (const byte of data) {
    value ^= byte << (width - 8);
    for (let bit = 0; bit < 8; bit++) {
      value = value & top ? ((value << 1) ^ polynomial) & mask : (value << 1) & mask;
    }
  }
  return value;
}

/** The "UTF-8-like" variable-length number of a frame header, up to 36 bits. */
function codedNumber(value: number): number[] {
  if (value < 0x80) return [value];
  const tail: number[] = [];
  let rest = value;
  for (let length = 2; length <= 7; length++) {
    tail.unshift(0x80 | (rest % 64));
    rest = Math.floor(rest / 64);
    const room = 2 ** (7 - length);
    if (rest < room) return [((0xff << (8 - length)) & 0xff) | rest, ...tail];
  }
  throw new RangeError('number too large for a frame header');
}

const ASSIGNMENT_CODE: Record<Assignment, number> = {
  independent: -1,
  'left-side': 8,
  'side-right': 9,
  'mid-side': 10,
};

function residualOf(samples: readonly number[], order: number): number[] {
  let current = [...samples];
  for (let pass = 0; pass < order; pass++) {
    current = current.map((v, i) => (i === 0 ? v : v - current[i - 1]!));
  }
  // After `order` differences the first `order` values are warm-up, not residual.
  return current.slice(order);
}

function writeSubframe(
  out: BitWriter,
  input: readonly number[],
  width: number,
  options: FrameOptions,
): void {
  const wasted = options.wasted ?? 0;
  const samples = wasted > 0 ? input.map((v) => v / 2 ** wasted) : input;
  const bits = width - wasted;
  const kind = options.subframe ?? 'fixed';
  const order = kind === 'fixed' ? (options.order ?? 2) : 0;

  out.write(0, 1);
  out.write(kind === 'constant' ? 0 : kind === 'verbatim' ? 1 : 8 + order, 6);
  if (wasted > 0) {
    out.write(1, 1);
    out.unary(wasted - 1);
  } else {
    out.write(0, 1);
  }

  if (kind === 'constant') {
    out.write(samples[0]!, bits);
    return;
  }
  if (kind === 'verbatim') {
    for (const v of samples) out.write(v, bits);
    return;
  }

  for (let i = 0; i < order; i++) out.write(samples[i]!, bits);
  const residual = residualOf(samples, order);
  const riceBits = options.riceBits ?? 4;
  const partitionOrder = options.partitionOrder ?? 0;
  const partitions = 1 << partitionOrder;
  out.write(riceBits === 4 ? 0 : 1, 2);
  out.write(partitionOrder, 4);

  let index = 0;
  for (let p = 0; p < partitions; p++) {
    const count = samples.length / partitions - (p === 0 ? order : 0);
    const part = residual.slice(index, index + count);
    index += count;
    if (options.escape?.includes(p)) {
      const largest = part.reduce((m, v) => Math.max(m, v < 0 ? -v - 1 : v), 0);
      const raw = part.every((v) => v === 0) ? 0 : Math.floor(Math.log2(largest || 1)) + 2;
      out.write(2 ** riceBits - 1, riceBits);
      out.write(raw, 5);
      if (raw > 0) for (const v of part) out.write(v, raw);
      continue;
    }
    const mean = part.reduce((sum, v) => sum + Math.abs(v), 0) / Math.max(1, part.length);
    const parameter =
      options.parameter ?? Math.min(2 ** riceBits - 2, Math.ceil(Math.log2(mean + 1)));
    out.write(parameter, riceBits);
    for (const v of part) {
      const folded = v >= 0 ? 2 * v : -2 * v - 1;
      out.unary(Math.floor(folded / 2 ** parameter));
      if (parameter > 0) out.write(folded % 2 ** parameter, parameter);
    }
  }
}

/** Encode planar integer PCM (`pcm[channel][sample]`) as a FLAC file. */
export function encodeFlac(pcm: readonly (readonly number[])[], options: FlacOptions): Buffer {
  const channels = pcm.length;
  const total = pcm[0]!.length;
  const { bitsPerSample, sampleRate } = options;

  const frames: Buffer[] = [];
  let position = 0;
  let largest = 0;
  for (let index = 0; position < total; index++) {
    const frame = options.frames[Math.min(index, options.frames.length - 1)]!;
    const size = Math.min(frame.size, total - position);
    largest = Math.max(largest, size);
    const assignment = frame.assignment ?? 'independent';
    const block = pcm.map((channel) => channel.slice(position, position + size));

    const out = new BitWriter();
    out.write(0x3ffe, 14);
    out.write(0, 1);
    out.write(options.variableBlockSize ? 1 : 0, 1);
    out.write(size <= 256 ? 6 : 7, 4);
    out.write(0, 4); // sample rate: as STREAMINFO
    out.write(assignment === 'independent' ? channels - 1 : ASSIGNMENT_CODE[assignment], 4);
    out.write(0, 3); // sample size: as STREAMINFO
    out.write(0, 1);
    for (const byte of codedNumber(options.variableBlockSize ? position : index)) {
      out.write(byte, 8);
    }
    out.write(size - 1, size <= 256 ? 8 : 16);
    out.write(crc(out.toBuffer(), 0x07, 8), 8);

    if (assignment === 'independent') {
      for (const channel of block) writeSubframe(out, channel, bitsPerSample, frame);
    } else {
      const [left, right] = block as [number[], number[]];
      const side = left.map((v, i) => v - right[i]!);
      const mid = left.map((v, i) => Math.floor((v + right[i]!) / 2));
      const pair =
        assignment === 'left-side'
          ? [left, side]
          : assignment === 'side-right'
            ? [side, right]
            : [mid, side];
      pair.forEach((channel, c) => {
        const isSide = (assignment === 'side-right') === (c === 0);
        writeSubframe(out, channel, bitsPerSample + (isSide ? 1 : 0), frame);
      });
    }
    out.align();
    out.write(crc(out.toBuffer(), 0x8005, 16), 16);
    frames.push(out.toBuffer());
    position += size;
  }

  const bytesPerSample = Math.ceil(bitsPerSample / 8);
  const interleaved = Buffer.alloc(total * channels * bytesPerSample);
  let offset = 0;
  for (let i = 0; i < total; i++) {
    for (let c = 0; c < channels; c++) {
      const v = pcm[c]![i]!;
      // Sign-extended to whole bytes, little-endian: what the MD5 is defined over.
      for (let b = 0; b < bytesPerSample; b++) {
        interleaved[offset++] = Math.floor(v / 2 ** (8 * b)) & 0xff;
      }
    }
  }

  const info = Buffer.alloc(34);
  info.writeUInt16BE(Math.min(largest, 65_535), 0);
  info.writeUInt16BE(Math.min(largest, 65_535), 2);
  const packed =
    (BigInt(sampleRate) << 44n) |
    (BigInt(channels - 1) << 41n) |
    (BigInt(bitsPerSample - 1) << 36n) |
    BigInt(options.unknownLength ? 0 : total);
  info.writeBigUInt64BE(packed, 10);
  if (!options.noMd5) createHash('md5').update(interleaved).digest().copy(info, 18);

  const blocks: (readonly [number, Buffer])[] = [[0, info], ...(options.metadata ?? [])];
  const metadata = blocks.map(([type, body], i) => {
    const header = Buffer.alloc(4);
    header[0] = (i === blocks.length - 1 ? 0x80 : 0) | type;
    header.writeUIntBE(body.length, 1, 3);
    return Buffer.concat([header, body]);
  });
  return Buffer.concat([Buffer.from('fLaC', 'latin1'), ...metadata, ...frames]);
}
