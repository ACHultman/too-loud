import { createHash } from 'node:crypto';
import type { FileHandle } from 'node:fs/promises';
import { type AudioBlock, type AudioFormat, type AudioSource, UserError } from './types.ts';

/**
 * A FLAC decoder, written against the format specification (RFC 9639).
 *
 * It decodes constant, verbatim, fixed and LPC subframes, both Rice codings
 * with escapes, wasted bits and all four stereo decorrelation modes, at 4 to
 * 32 bits per sample, in fixed or variable block sizes.
 *
 * The file is read through a sliding window, so memory use does not grow with
 * the length of the file. Every frame's CRC-8 and CRC-16 are checked as it is
 * decoded, and the MD5 of the original PCM that FLAC keeps in its header is
 * checked at the end: if this decoder gets a single sample wrong, it says so.
 */

/** Where the bytes come from: a file in production, a buffer in tests. */
export interface ByteReader {
  /** Read up to `length` bytes at `position` into `target[offset..]`; 0 at the end. */
  read(target: Buffer, offset: number, length: number, position: number): Promise<number>;
  close(): Promise<void>;
}

export function fileReader(file: FileHandle): ByteReader {
  return {
    read: async (target, offset, length, position) =>
      (await file.read(target, offset, length, position)).bytesRead,
    close: () => file.close(),
  };
}

export function bufferReader(data: Uint8Array): ByteReader {
  return {
    read: (target, offset, length, position) => {
      const end = Math.min(data.length, position + length);
      if (end <= position) return Promise.resolve(0);
      target.set(data.subarray(position, end), offset);
      return Promise.resolve(end - position);
    },
    close: () => Promise.resolve(),
  };
}

/** Bytes of file held in memory at a time, to start with. */
const WINDOW_BYTES = 1 << 20;
/**
 * A frame that does not fit the window makes the window grow, up to this. The
 * largest frame the format can describe honestly (65 535 samples, 8 channels,
 * 32 bits, stored verbatim) is about 2 MiB.
 */
const MAX_WINDOW_BYTES = 1 << 26;

/** CRC-8, polynomial x^8 + x^2 + x + 1, over the frame header (RFC 9639 9.1.8). */
const CRC8 = new Uint8Array(256);
/** CRC-16, polynomial x^16 + x^15 + x^2 + 1, over the whole frame (RFC 9639 9.3). */
const CRC16 = new Uint16Array(256);
for (let i = 0; i < 256; i++) {
  let c8 = i;
  let c16 = i << 8;
  for (let bit = 0; bit < 8; bit++) {
    c8 = c8 & 0x80 ? ((c8 << 1) ^ 0x07) & 0xff : (c8 << 1) & 0xff;
    c16 = c16 & 0x8000 ? ((c16 << 1) ^ 0x8005) & 0xffff : (c16 << 1) & 0xffff;
  }
  CRC8[i] = c8;
  CRC16[i] = c16;
}

function crc8(data: Uint8Array, start: number, end: number): number {
  let crc = 0;
  for (let i = start; i < end; i++) crc = CRC8[crc ^ data[i]!]!;
  return crc;
}

function crc16(data: Uint8Array, start: number, end: number): number {
  let crc = 0;
  for (let i = start; i < end; i++) crc = ((crc << 8) & 0xffff) ^ CRC16[(crc >> 8) ^ data[i]!]!;
  return crc;
}

/** 32-bit streams need 33 bits for a side channel, so they decode into doubles. */
type Samples = Int32Array | Float64Array;

function corrupt(detail: string): UserError {
  return new UserError('corrupt_file', `This FLAC file is damaged or not valid FLAC: ${detail}.`);
}

class TruncatedError extends UserError {
  constructor() {
    super('corrupt_file', 'This FLAC file ends in the middle of a frame.');
  }
}

class BitReader {
  data: Uint8Array = new Uint8Array(0);
  private pos = 0;
  private end = 0;
  private cache = 0;
  private bits = 0;

  /** Start reading `data[start..end)`. */
  reset(data: Uint8Array, start: number, end: number): void {
    this.data = data;
    this.pos = start;
    this.end = end;
    this.cache = 0;
    this.bits = 0;
  }

  /** Byte position of the next unread bit; only meaningful when aligned. */
  get bytePosition(): number {
    return this.pos - (this.bits >> 3);
  }

  alignToByte(): void {
    this.bits -= this.bits & 7;
  }

  /** Unsigned read of up to 24 bits. */
  private readSmall(n: number): number {
    while (this.bits < n) {
      if (this.pos >= this.end) throw new TruncatedError();
      this.cache = (this.cache << 8) | this.data[this.pos++]!;
      this.bits += 8;
    }
    this.bits -= n;
    return (this.cache >>> this.bits) & ((1 << n) - 1);
  }

  readBits(n: number): number {
    if (n === 0) return 0;
    if (n <= 24) return this.readSmall(n);
    const high = this.readSmall(n - 16);
    return high * 65536 + this.readSmall(16);
  }

  readSigned(n: number): number {
    const value = this.readBits(n);
    const half = 2 ** (n - 1);
    return value >= half ? value - 2 * half : value;
  }

  /** Count zero bits up to and including the terminating one bit. */
  readUnary(): number {
    let count = 0;
    for (;;) {
      if (this.bits === 0) {
        if (this.pos >= this.end) throw new TruncatedError();
        this.cache = this.data[this.pos++]!;
        this.bits = 8;
      }
      const pending = this.cache & ((1 << this.bits) - 1);
      if (pending === 0) {
        count += this.bits;
        this.bits = 0;
        continue;
      }
      const zeros = Math.clz32(pending) - (32 - this.bits);
      this.bits -= zeros + 1;
      return count + zeros;
    }
  }

  /**
   * Decode `count` Rice-coded residuals with parameter `k` into `out[index..]`.
   *
   * The same reads as `readUnary` then `readBits(k)`, once per sample, but with
   * the reader's state held in locals for the length of the partition. This
   * loop is half the cost of decoding a FLAC file.
   */
  readRice(out: Samples, index: number, count: number, k: number): void {
    const { data, end } = this;
    let { pos, cache, bits } = this;
    const scale = 2 ** k;
    const lowBits = Math.min(k, 16);
    const lowMask = (1 << lowBits) - 1;
    const highBits = k - lowBits;
    const highMask = (1 << highBits) - 1;

    for (let i = 0; i < count; i++) {
      // Top up while a whole byte fits, so most codes need no further reads.
      while (bits <= 23 && pos < end) {
        cache = (cache << 8) | data[pos++]!;
        bits += 8;
      }

      let quotient = 0;
      for (;;) {
        if (bits === 0) {
          if (pos >= end) throw new TruncatedError();
          cache = data[pos++]!;
          bits = 8;
        }
        const pending = cache & ((1 << bits) - 1);
        if (pending === 0) {
          quotient += bits;
          bits = 0;
          continue;
        }
        const zeros = Math.clz32(pending) - (32 - bits);
        quotient += zeros;
        bits -= zeros + 1;
        break;
      }

      let remainder = 0;
      if (highBits > 0) {
        while (bits < highBits) {
          if (pos >= end) throw new TruncatedError();
          cache = (cache << 8) | data[pos++]!;
          bits += 8;
        }
        bits -= highBits;
        remainder = ((cache >>> bits) & highMask) * 65536;
      }
      if (lowBits > 0) {
        while (bits < lowBits) {
          if (pos >= end) throw new TruncatedError();
          cache = (cache << 8) | data[pos++]!;
          bits += 8;
        }
        bits -= lowBits;
        remainder += (cache >>> bits) & lowMask;
      }

      // Undo the zigzag fold: even values are positive, odd ones negative.
      const folded = quotient * scale + remainder;
      out[index + i] = (folded & 1) === 0 ? folded / 2 : -(folded + 1) / 2;
    }

    this.pos = pos;
    this.cache = cache;
    this.bits = bits;
  }
}

interface StreamInfo {
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  totalSamples: number;
  maxBlockSize: number;
  md5: Buffer;
}

// RFC 9639 Table 14. Codes 6 and 7 read the size from the end of the header.
const BLOCK_SIZES = [
  0, 192, 576, 1152, 2304, 4608, 0, 0, 256, 512, 1024, 2048, 4096, 8192, 16384, 32768,
];
const SAMPLE_SIZES = [0, 8, 12, 0, 16, 20, 24, 32];

async function readAt(bytes: ByteReader, position: number, length: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length);
  let got = 0;
  while (got < length) {
    const n = await bytes.read(buffer, got, length - got, position + got);
    if (n === 0) throw corrupt('its metadata is truncated');
    got += n;
  }
  return buffer;
}

/**
 * Walk the metadata blocks without loading them: a FLAC can carry megabytes
 * of cover art before the first frame.
 */
async function parseHeader(bytes: ByteReader): Promise<{ info: StreamInfo; audioStart: number }> {
  let pos = 0;
  let head = await readAt(bytes, 0, 10);
  // FLAC files are sometimes prefixed with an ID3v2 tag; look past it.
  if (head.toString('latin1', 0, 3) === 'ID3') {
    const size = (head[6]! << 21) | (head[7]! << 14) | (head[8]! << 7) | head[9]!;
    // Bit 4 of the flags says a 10-byte footer follows the tag.
    pos = 10 + size + (head[5]! & 0x10 ? 10 : 0);
    head = await readAt(bytes, pos, 4);
  }
  if (head.toString('latin1', 0, 4) !== 'fLaC') throw corrupt('no fLaC marker');
  pos += 4;

  let info: StreamInfo | null = null;
  for (;;) {
    const block = await readAt(bytes, pos, 4);
    const last = (block[0]! & 0x80) !== 0;
    const type = block[0]! & 0x7f;
    const length = block.readUIntBE(1, 3);
    pos += 4;
    if (type === 0) {
      if (length < 34) throw corrupt('bad STREAMINFO block');
      const data = await readAt(bytes, pos, 34);
      const packed = data.readBigUInt64BE(10);
      info = {
        maxBlockSize: data.readUInt16BE(2),
        sampleRate: Number(packed >> 44n),
        channels: Number((packed >> 41n) & 7n) + 1,
        bitsPerSample: Number((packed >> 36n) & 31n) + 1,
        totalSamples: Number(packed & 0xfffffffffn),
        md5: Buffer.from(data.subarray(18, 34)),
      };
    }
    pos += length;
    if (last) break;
  }
  if (!info) throw corrupt('no STREAMINFO block');
  if (info.sampleRate === 0) throw corrupt('sample rate of zero');
  if (info.bitsPerSample < 4) throw corrupt('fewer than 4 bits per sample');
  return { info, audioStart: pos };
}

/** Decode the Rice-coded residual of one subframe into `out[order..blockSize)`. */
function readResidual(bits: BitReader, out: Samples, order: number, blockSize: number): void {
  const method = bits.readBits(2);
  if (method > 1) throw corrupt('reserved residual coding');
  const parameterBits = method === 0 ? 4 : 5;
  const escape = method === 0 ? 15 : 31;
  const partitionOrder = bits.readBits(4);
  const partitions = 1 << partitionOrder;
  if (blockSize % partitions !== 0 || blockSize >> partitionOrder < order) {
    throw corrupt('residual partitions do not fit the block');
  }

  let index = order;
  for (let p = 0; p < partitions; p++) {
    const count = (blockSize >> partitionOrder) - (p === 0 ? order : 0);
    const parameter = bits.readBits(parameterBits);
    if (parameter === escape) {
      const width = bits.readBits(5);
      for (let i = 0; i < count; i++) out[index++] = width === 0 ? 0 : bits.readSigned(width);
    } else {
      bits.readRice(out, index, count, parameter);
      index += count;
    }
  }
}

function decodeSubframe(
  bits: BitReader,
  out: Samples,
  blockSize: number,
  sampleBits: number,
): void {
  if (bits.readBits(1) !== 0) throw corrupt('bad subframe padding');
  const type = bits.readBits(6);
  let wasted = 0;
  if (bits.readBits(1) === 1) wasted = bits.readUnary() + 1;
  const width = sampleBits - wasted;
  if (width < 1) throw corrupt('bad wasted-bits count');

  if (type === 0) {
    out.fill(bits.readSigned(width), 0, blockSize);
  } else if (type === 1) {
    for (let i = 0; i < blockSize; i++) out[i] = bits.readSigned(width);
  } else if (type >= 8 && type <= 12) {
    const order = type - 8;
    if (order > blockSize) throw corrupt('predictor longer than block');
    for (let i = 0; i < order; i++) out[i] = bits.readSigned(width);
    readResidual(bits, out, order, blockSize);
    // The four fixed polynomial predictors.
    for (let i = order; i < blockSize; i++) {
      switch (order) {
        case 1:
          out[i]! += out[i - 1]!;
          break;
        case 2:
          out[i]! += 2 * out[i - 1]! - out[i - 2]!;
          break;
        case 3:
          out[i]! += 3 * out[i - 1]! - 3 * out[i - 2]! + out[i - 3]!;
          break;
        case 4:
          out[i]! += 4 * out[i - 1]! - 6 * out[i - 2]! + 4 * out[i - 3]! - out[i - 4]!;
          break;
      }
    }
  } else if (type >= 32) {
    const order = type - 31;
    if (order > blockSize) throw corrupt('predictor longer than block');
    for (let i = 0; i < order; i++) out[i] = bits.readSigned(width);
    const precision = bits.readBits(4) + 1;
    if (precision === 16) throw corrupt('reserved LPC precision');
    const shift = bits.readSigned(5);
    if (shift < 0) throw corrupt('negative LPC shift');
    const coefficients = new Float64Array(order);
    for (let i = 0; i < order; i++) coefficients[i] = bits.readSigned(precision);
    readResidual(bits, out, order, blockSize);
    // The prediction sum needs up to 45 bits at 24-bit depth and 52 at 32-bit:
    // too wide for 32-bit integer maths, still exact in a double.
    const divisor = 2 ** shift;
    for (let i = order; i < blockSize; i++) {
      let sum = 0;
      for (let j = 0; j < order; j++) sum += coefficients[j]! * out[i - 1 - j]!;
      out[i]! += Math.floor(sum / divisor);
    }
  } else {
    throw corrupt('reserved subframe type');
  }

  if (wasted > 0) {
    const scale = 2 ** wasted;
    for (let i = 0; i < blockSize; i++) out[i]! *= scale;
  }
}

/** Skip the UTF-8-style coded frame or sample number in a frame header. */
function skipCodedNumber(bits: BitReader): void {
  const first = bits.readBits(8);
  let extra = 0;
  if (first >= 0xfe) extra = 6;
  else if (first >= 0xfc) extra = 5;
  else if (first >= 0xf8) extra = 4;
  else if (first >= 0xf0) extra = 3;
  else if (first >= 0xe0) extra = 2;
  else if (first >= 0xc0) extra = 1;
  else if (first >= 0x80) throw corrupt('bad frame number');
  for (let i = 0; i < extra; i++) bits.readBits(8);
}

/**
 * Decode one frame into `decoded`. Returns null where the audio has ended and
 * something that is not a frame follows.
 */
function readFrame(
  bits: BitReader,
  start: number,
  info: StreamInfo,
  decoded: Samples[],
  capacity: number,
  produced: number,
): { blockSize: number; assignment: number } | null {
  const lostSync = (): null => {
    // Encoders pad and taggers append; anything else is damage.
    if (info.totalSamples === 0 && produced > 0) return null;
    throw corrupt(`lost frame sync after ${produced} samples`);
  };
  if (bits.readBits(15) !== 0x7ffc) return lostSync();
  bits.readBits(1); // blocking strategy: only changes what the coded number counts
  const blockSizeCode = bits.readBits(4);
  const sampleRateCode = bits.readBits(4);
  const assignment = bits.readBits(4);
  const sampleSizeCode = bits.readBits(3);
  const reserved = bits.readBits(1);
  skipCodedNumber(bits);

  let blockSize = BLOCK_SIZES[blockSizeCode] ?? 0;
  if (blockSizeCode === 6) blockSize = bits.readBits(8) + 1;
  else if (blockSizeCode === 7) blockSize = bits.readBits(16) + 1;
  if (sampleRateCode === 12) bits.readBits(8);
  else if (sampleRateCode === 13 || sampleRateCode === 14) bits.readBits(16);
  const headerEnd = bits.bytePosition;
  // Check the header's CRC before believing anything it said.
  if (bits.readBits(8) !== crc8(bits.data, start, headerEnd)) return lostSync();

  if (reserved !== 0) throw corrupt('reserved header bit set');
  if (blockSize === 0 || blockSize > capacity) throw corrupt('bad block size');
  if (sampleRateCode === 15) throw corrupt('bad sample rate code');
  const frameBits = sampleSizeCode === 0 ? info.bitsPerSample : SAMPLE_SIZES[sampleSizeCode]!;
  if (frameBits !== info.bitsPerSample) throw corrupt('sample size changes mid-stream');
  const frameChannels = assignment < 8 ? assignment + 1 : 2;
  if (assignment > 10 || frameChannels !== info.channels) {
    throw corrupt('channel layout changes mid-stream');
  }

  for (let c = 0; c < frameChannels; c++) {
    // The side channel of a decorrelated pair carries one extra bit.
    const isSide =
      (assignment === 8 && c === 1) ||
      (assignment === 9 && c === 0) ||
      (assignment === 10 && c === 1);
    decodeSubframe(bits, decoded[c]!, blockSize, frameBits + (isSide ? 1 : 0));
  }
  bits.alignToByte();
  const bodyEnd = bits.bytePosition;
  if (bits.readBits(16) !== crc16(bits.data, start, bodyEnd)) {
    throw corrupt(`a frame fails its CRC after ${produced} samples`);
  }
  return { blockSize, assignment };
}

export class FlacSource implements AudioSource {
  readonly notes: string[] = [];
  readonly format: AudioFormat;
  private readonly bytes: ByteReader;
  private readonly info: StreamInfo;
  private readonly audioStart: number;

  constructor(bytes: ByteReader, info: StreamInfo, audioStart: number) {
    this.bytes = bytes;
    this.info = info;
    this.audioStart = audioStart;
    this.format = {
      container: 'flac',
      encoding: 'flac',
      sampleRate: info.sampleRate,
      channels: info.channels,
      bitsPerSample: info.bitsPerSample,
      decoder: 'native',
      lossless: true,
    };
  }

  async *blocks(signal?: AbortSignal): AsyncGenerator<AudioBlock, void, void> {
    const { info, bytes } = this;
    const bits = new BitReader();
    const capacity = Math.max(info.maxBlockSize, 65_536);
    const wide = info.bitsPerSample > 31;
    const decoded: Samples[] = Array.from({ length: info.channels }, () =>
      wide ? new Float64Array(capacity) : new Int32Array(capacity),
    );
    const channels = decoded.map(() => new Float64Array(capacity));
    const scale = 1 / 2 ** (info.bitsPerSample - 1);

    const md5 = createHash('md5');
    const bytesPerSample = Math.ceil(info.bitsPerSample / 8);
    const pcm = Buffer.allocUnsafe(capacity * info.channels * bytesPerSample);

    // The window: `window[at..filled)` is undecoded file, refilled from `filePosition`.
    let window = Buffer.allocUnsafe(WINDOW_BYTES);
    let filled = 0;
    let at = 0;
    let filePosition = this.audioStart;
    let ended = false;
    /** Drop what has been decoded, then read until the window is full or the file ends. */
    const refill = async (): Promise<void> => {
      if (at === 0 && filled === window.length) {
        if (window.length >= MAX_WINDOW_BYTES) throw corrupt('a frame is implausibly large');
        const grown = Buffer.allocUnsafe(window.length * 2);
        window.copy(grown, 0, 0, filled);
        window = grown;
      } else {
        window.copyWithin(0, at, filled);
        filled -= at;
        at = 0;
      }
      while (filled < window.length && !ended) {
        const n = await bytes.read(window, filled, window.length - filled, filePosition);
        if (n === 0) ended = true;
        filePosition += n;
        filled += n;
      }
    };

    // Asked through a function because `refill` sets the flag behind the compiler's back.
    const atEnd = (): boolean => ended;

    let produced = 0;
    let cutShort = false;
    while (info.totalSamples === 0 || produced < info.totalSamples) {
      signal?.throwIfAborted();
      if (at >= filled) {
        if (atEnd()) break;
        await refill();
        continue;
      }

      let frame: { blockSize: number; assignment: number } | null;
      bits.reset(window, at, filled);
      try {
        frame = readFrame(bits, at, info, decoded, capacity, produced);
      } catch (error) {
        if (error instanceof TruncatedError) {
          // The frame runs off the window: fetch more of the file and decode it again.
          if (!atEnd()) {
            await refill();
            continue;
          }
          // A download that stopped half way is still worth measuring.
          if (produced > 0) {
            cutShort = true;
            break;
          }
        }
        throw error;
      }
      if (frame === null) break;
      at = bits.bytePosition;
      const { blockSize, assignment } = frame;
      const frameChannels = info.channels;

      const left = decoded[0]!;
      const right = decoded[1];
      if (right && assignment === 8) {
        for (let i = 0; i < blockSize; i++) right[i] = left[i]! - right[i]!;
      } else if (right && assignment === 9) {
        for (let i = 0; i < blockSize; i++) left[i]! += right[i]!;
      } else if (right && assignment === 10 && wide) {
        // Mid and side share their low bit, so both halvings are exact.
        for (let i = 0; i < blockSize; i++) {
          const side = right[i]!;
          const mid = left[i]! * 2 + (side & 1);
          left[i] = (mid + side) / 2;
          right[i] = (mid - side) / 2;
        }
      } else if (right && assignment === 10) {
        for (let i = 0; i < blockSize; i++) {
          const side = right[i]!;
          const mid = left[i]! * 2 + (side & 1);
          left[i] = (mid + side) >> 1;
          right[i] = (mid - side) >> 1;
        }
      }

      // The last frame may be padded past the declared length.
      const frames =
        info.totalSamples > 0 ? Math.min(blockSize, info.totalSamples - produced) : blockSize;

      let offset = 0;
      for (let i = 0; i < frames; i++) {
        for (let c = 0; c < frameChannels; c++) {
          const sample = decoded[c]![i]!;
          channels[c]![i] = sample * scale;
          pcm[offset++] = sample & 0xff;
          if (bytesPerSample > 1) pcm[offset++] = (sample >> 8) & 0xff;
          if (bytesPerSample > 2) pcm[offset++] = (sample >> 16) & 0xff;
          if (bytesPerSample > 3) pcm[offset++] = (sample >> 24) & 0xff;
        }
      }
      md5.update(pcm.subarray(0, offset));

      produced += frames;
      yield { channels, frames };
    }

    if (info.totalSamples > 0 && produced < info.totalSamples) {
      this.notes.push(
        `The file ends after ${produced} of ${info.totalSamples} samples; measured what is there.`,
      );
    } else if (cutShort) {
      this.notes.push('The file ends in the middle of a frame; measured what is there.');
    } else if (info.md5.every((byte) => byte === 0)) {
      this.notes.push(
        'The FLAC header carries no MD5 of the audio, so the decode was checked against ' +
          'each frame\u2019s CRC only.',
      );
    } else if (!md5.digest().equals(info.md5)) {
      throw corrupt('decoded audio does not match the MD5 in its header');
    }
  }

  close(): Promise<void> {
    return this.bytes.close();
  }
}

/** Read the header of a FLAC stream and get ready to decode it. */
export async function openFlac(bytes: ByteReader): Promise<FlacSource> {
  const { info, audioStart } = await parseHeader(bytes);
  return new FlacSource(bytes, info, audioStart);
}
