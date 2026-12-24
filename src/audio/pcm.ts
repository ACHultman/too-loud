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

/** Decode interleaved PCM bytes into planar doubles. Returns frames decoded. */
export function decodePcm(
  bytes: Buffer,
  layout: PcmLayout,
  channels: Float64Array[],
  frames: number,
): void {
  const { kind, bytesPerSample: size, littleEndian: le } = layout;
  const count = channels.length;
  let offset = 0;
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < count; c++) {
      let v: number;
      if (kind === 'float') {
        v =
          size === 4
            ? le
              ? bytes.readFloatLE(offset)
              : bytes.readFloatBE(offset)
            : le
              ? bytes.readDoubleLE(offset)
              : bytes.readDoubleBE(offset);
        // A NaN or infinity in a float file is corruption, not signal.
        if (!Number.isFinite(v)) v = 0;
      } else if (kind === 'uint') {
        v = (bytes[offset]! - 128) / 128;
      } else {
        const raw = le ? bytes.readIntLE(offset, size) : bytes.readIntBE(offset, size);
        v = raw / 2 ** (size * 8 - 1);
      }
      channels[c]![i] = v;
      offset += size;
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
