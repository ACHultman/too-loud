import type { FileHandle } from 'node:fs/promises';
import {
  type AudioBlock,
  type AudioFormat,
  type AudioSource,
  BLOCK_FRAMES,
  UserError,
} from './types.ts';

export interface PcmLayout {
  kind: 'int' | 'uint' | 'float';
  /** Bytes each sample occupies in the file. */
  bytesPerSample: number;
  littleEndian: boolean;
}

export function pcmEncodingName(layout: PcmLayout): string {
  const bits = layout.bytesPerSample * 8;
  const prefix = layout.kind === 'float' ? 'f' : layout.kind === 'uint' ? 'u' : 's';
  const endian = layout.bytesPerSample === 1 ? '' : layout.littleEndian ? 'le' : 'be';
  return `pcm_${prefix}${bits}${endian}`;
}

export function validatePcmLayout(layout: PcmLayout): void {
  const { kind, bytesPerSample } = layout;
  const ok =
    (kind === 'float' && (bytesPerSample === 4 || bytesPerSample === 8)) ||
    (kind === 'uint' && bytesPerSample === 1) ||
    (kind === 'int' && bytesPerSample >= 1 && bytesPerSample <= 4);
  if (!ok) {
    throw new UserError(
      'unsupported_format',
      `Unsupported PCM sample format: ${bytesPerSample * 8}-bit ${kind}.`,
    );
  }
}

/**
 * Decode interleaved PCM bytes into planar doubles.
 *
 * One loop per sample format, each over one channel at a time: the general
 * `readIntLE(offset, size)` costs several times as much per sample, and this
 * is where a WAV spends a quarter of its measuring time.
 */
export function decodePcm(
  bytes: Buffer,
  layout: PcmLayout,
  channels: Float64Array[],
  frames: number,
): void {
  const { kind, bytesPerSample: size, littleEndian: le } = layout;
  const stride = size * channels.length;

  for (let c = 0; c < channels.length; c++) {
    const out = channels[c]!;
    let o = c * size;

    if (kind === 'float') {
      for (let i = 0; i < frames; i++, o += stride) {
        const v =
          size === 4
            ? le
              ? bytes.readFloatLE(o)
              : bytes.readFloatBE(o)
            : le
              ? bytes.readDoubleLE(o)
              : bytes.readDoubleBE(o);
        // A NaN or infinity in a float file is corruption, not signal.
        out[i] = Number.isFinite(v) ? v : 0;
      }
    } else if (kind === 'uint') {
      for (let i = 0; i < frames; i++, o += stride) out[i] = (bytes[o]! - 128) / 128;
    } else if (size === 2 && le) {
      // `<< 16 >> 16` sign-extends 16 bits; likewise `<< 8 >> 8` for 24.
      for (let i = 0; i < frames; i++, o += stride) {
        out[i] = (((bytes[o]! | (bytes[o + 1]! << 8)) << 16) >> 16) / 32768;
      }
    } else if (size === 2) {
      for (let i = 0; i < frames; i++, o += stride) {
        out[i] = ((((bytes[o]! << 8) | bytes[o + 1]!) << 16) >> 16) / 32768;
      }
    } else if (size === 3 && le) {
      for (let i = 0; i < frames; i++, o += stride) {
        out[i] = (((bytes[o]! | (bytes[o + 1]! << 8) | (bytes[o + 2]! << 16)) << 8) >> 8) / 8388608;
      }
    } else if (size === 3) {
      for (let i = 0; i < frames; i++, o += stride) {
        out[i] = ((((bytes[o]! << 16) | (bytes[o + 1]! << 8) | bytes[o + 2]!) << 8) >> 8) / 8388608;
      }
    } else {
      // 8-bit signed (AIFF) and 32-bit: rare enough for the general reader.
      const scale = 2 ** (size * 8 - 1);
      for (let i = 0; i < frames; i++, o += stride) {
        out[i] = (le ? bytes.readIntLE(o, size) : bytes.readIntBE(o, size)) / scale;
      }
    }
  }
}

/** Streams a run of interleaved PCM from an open file. */
export class PcmFileSource implements AudioSource {
  readonly notes: string[] = [];
  readonly format: AudioFormat;
  private readonly file: FileHandle;
  private readonly layout: PcmLayout;
  private readonly dataOffset: number;
  private readonly dataBytes: number;

  constructor(
    file: FileHandle,
    format: AudioFormat,
    layout: PcmLayout,
    dataOffset: number,
    dataBytes: number,
  ) {
    this.file = file;
    this.format = format;
    this.layout = layout;
    this.dataOffset = dataOffset;
    this.dataBytes = dataBytes;
  }

  async *blocks(signal?: AbortSignal): AsyncGenerator<AudioBlock, void, void> {
    const frameBytes = this.layout.bytesPerSample * this.format.channels;
    const buffer = Buffer.allocUnsafe(BLOCK_FRAMES * frameBytes);
    const channels = Array.from(
      { length: this.format.channels },
      () => new Float64Array(BLOCK_FRAMES),
    );
    let position = this.dataOffset;
    let remaining = this.dataBytes;

    while (remaining >= frameBytes) {
      signal?.throwIfAborted();
      const want = Math.min(buffer.length, remaining - (remaining % frameBytes));
      const { bytesRead } = await this.file.read(buffer, 0, want, position);
      const frames = Math.floor(bytesRead / frameBytes);
      if (frames === 0) {
        this.notes.push('The file ends before its header says it should; measured what is there.');
        return;
      }
      decodePcm(buffer, this.layout, channels, frames);
      yield { channels, frames };
      position += frames * frameBytes;
      remaining -= frames * frameBytes;
    }
  }

  async close(): Promise<void> {
    await this.file.close();
  }
}
