import { createHash } from 'node:crypto';
import { type AudioBlock, type AudioFormat, type AudioSource, UserError } from './types.ts';

/**
 * A FLAC decoder, written against the format specification (RFC 9639).
 *
 * It decodes the whole subset real encoders produce: constant, verbatim,
 * fixed and LPC subframes, both Rice codings with escapes, wasted bits and
 * all four stereo decorrelation modes, at up to 24 bits per sample. FLAC
 * stores an MD5 of the original PCM in its header, so every decode is checked
 * against it: if this decoder gets a single sample wrong, it says so.
 */

function corrupt(detail: string): UserError {
  return new UserError('corrupt_file', `This FLAC file is damaged or not valid FLAC: ${detail}.`);
}

class TruncatedError extends UserError {
  constructor() {
    super('corrupt_file', 'This FLAC file ends in the middle of a frame.');
  }
}

class BitReader {
  private readonly data: Uint8Array;
  private pos: number;
  private cache = 0;
  private bits = 0;

  constructor(data: Uint8Array, start: number) {
    this.data = data;
    this.pos = start;
  }

  /** Byte position of the next unread bit; only meaningful when aligned. */
  get bytePosition(): number {
    return this.pos - (this.bits >> 3);
  }

  get atEnd(): boolean {
    return this.bytePosition >= this.data.length;
  }

  alignToByte(): void {
    this.bits -= this.bits & 7;
  }

  /** Unsigned read of up to 24 bits. */
  private readSmall(n: number): number {
    while (this.bits < n) {
      if (this.pos >= this.data.length) throw new TruncatedError();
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
        if (this.pos >= this.data.length) throw new TruncatedError();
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

function skipId3(data: Uint8Array): number {
  if (data.length > 10 && data[0] === 0x49 && data[1] === 0x44 && data[2] === 0x33) {
    const size = (data[6]! << 21) | (data[7]! << 14) | (data[8]! << 7) | data[9]!;
    return 10 + size;
  }
  return 0;
}

function parseHeader(data: Buffer): { info: StreamInfo; audioStart: number } {
  let pos = skipId3(data);
  if (data.toString('latin1', pos, pos + 4) !== 'fLaC') throw corrupt('no fLaC marker');
  pos += 4;

  let info: StreamInfo | null = null;
  for (;;) {
    if (pos + 4 > data.length) throw corrupt('its metadata is truncated');
    const last = (data[pos]! & 0x80) !== 0;
    const type = data[pos]! & 0x7f;
    const length = data.readUIntBE(pos + 1, 3);
    pos += 4;
    if (pos + length > data.length) throw corrupt('its metadata is truncated');
    if (type === 0) {
      if (length < 34) throw corrupt('bad STREAMINFO block');
      const packed = data.readBigUInt64BE(pos + 10);
      info = {
        maxBlockSize: data.readUInt16BE(pos + 2),
        sampleRate: Number(packed >> 44n),
        channels: Number((packed >> 41n) & 7n) + 1,
        bitsPerSample: Number((packed >> 36n) & 31n) + 1,
        totalSamples: Number(packed & 0xfffffffffn),
        md5: Buffer.from(data.subarray(pos + 18, pos + 34)),
      };
    }
    pos += length;
    if (last) break;
  }
  if (!info) throw corrupt('no STREAMINFO block');
  if (info.sampleRate === 0) throw corrupt('sample rate of zero');
  return { info, audioStart: pos };
}

/** Decode the Rice-coded residual of one subframe into `out[order..blockSize)`. */
function readResidual(bits: BitReader, out: Int32Array, order: number, blockSize: number): void {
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
      const scale = 2 ** parameter;
      for (let i = 0; i < count; i++) {
        const quotient = bits.readUnary();
        const folded = quotient * scale + bits.readBits(parameter);
        out[index++] = folded % 2 === 0 ? folded / 2 : -(folded + 1) / 2;
      }
    }
  }
}

function decodeSubframe(
  bits: BitReader,
  out: Int32Array,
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
    // The prediction sum needs up to 45 bits at 24-bit depth: too wide for
    // 32-bit integer maths, comfortably exact in a double.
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
  info: StreamInfo,
  decoded: Int32Array[],
  capacity: number,
  produced: number,
): { blockSize: number; assignment: number } | null {
  const sync = bits.readBits(15);
  if (sync !== 0x7ffc) {
    // Encoders pad and taggers append; anything else is damage.
    if (info.totalSamples === 0 && produced > 0) return null;
    throw corrupt(`lost frame sync after ${produced} samples`);
  }
  bits.readBits(1); // blocking strategy
  const blockSizeCode = bits.readBits(4);
  const sampleRateCode = bits.readBits(4);
  const assignment = bits.readBits(4);
  const sampleSizeCode = bits.readBits(3);
  if (bits.readBits(1) !== 0) throw corrupt('reserved header bit set');
  skipCodedNumber(bits);

  let blockSize = BLOCK_SIZES[blockSizeCode] ?? 0;
  if (blockSizeCode === 6) blockSize = bits.readBits(8) + 1;
  else if (blockSizeCode === 7) blockSize = bits.readBits(16) + 1;
  if (blockSize === 0 || blockSize > capacity) throw corrupt('bad block size');
  if (sampleRateCode === 12) bits.readBits(8);
  else if (sampleRateCode === 13 || sampleRateCode === 14) bits.readBits(16);
  else if (sampleRateCode === 15) throw corrupt('bad sample rate code');
  bits.readBits(8); // header CRC-8; the stream MD5 is the check that matters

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
  bits.readBits(16); // frame CRC-16
  return { blockSize, assignment };
}
export class FlacSource implements AudioSource {
  readonly notes: string[] = [];
  readonly format: AudioFormat;
  private readonly data: Buffer;
  private readonly info: StreamInfo;
  private readonly audioStart: number;

  constructor(data: Buffer) {
    this.data = data;
    const { info, audioStart } = parseHeader(data);
    this.info = info;
    this.audioStart = audioStart;
    if (info.bitsPerSample > 24) {
      throw new UserError(
        'unsupported_format',
        `${info.bitsPerSample}-bit FLAC is not supported; 24-bit and below is.`,
      );
    }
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

  // The interface is asynchronous because files are; this decoder already holds its bytes.
  // eslint-disable-next-line @typescript-eslint/require-await
  async *blocks(signal?: AbortSignal): AsyncGenerator<AudioBlock, void, void> {
    const { info, data } = this;
    const bits = new BitReader(data, this.audioStart);
    const capacity = Math.max(info.maxBlockSize, 65_536);
    const decoded = Array.from({ length: info.channels }, () => new Int32Array(capacity));
    const channels = decoded.map(() => new Float64Array(capacity));
    const scale = 1 / 2 ** (info.bitsPerSample - 1);

    const md5 = createHash('md5');
    const bytesPerSample = Math.ceil(info.bitsPerSample / 8);
    const pcm = Buffer.allocUnsafe(capacity * info.channels * bytesPerSample);

    let produced = 0;
    while (!bits.atEnd && (info.totalSamples === 0 || produced < info.totalSamples)) {
      signal?.throwIfAborted();

      let frame: { blockSize: number; assignment: number } | null;
      try {
        frame = readFrame(bits, info, decoded, capacity, produced);
      } catch (error) {
        // A download that stopped half way is still worth measuring.
        if (error instanceof TruncatedError && produced > 0) break;
        throw error;
      }
      if (frame === null) break;
      const { blockSize, assignment } = frame;
      const frameChannels = info.channels;

      const left = decoded[0]!;
      const right = decoded[1];
      if (right && assignment === 8) {
        for (let i = 0; i < blockSize; i++) right[i] = left[i]! - right[i]!;
      } else if (right && assignment === 9) {
        for (let i = 0; i < blockSize; i++) left[i]! += right[i]!;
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
    } else if (info.md5.every((byte) => byte === 0)) {
      this.notes.push('The FLAC header carries no MD5, so the decode could not be verified.');
    } else if (!md5.digest().equals(info.md5)) {
      throw corrupt('decoded audio does not match the MD5 in its header');
    }
  }

  close(): Promise<void> {
    return Promise.resolve();
  }
}
