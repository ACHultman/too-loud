import type { FileHandle } from 'node:fs/promises';
import { PcmFileSource, type PcmLayout, pcmEncodingName, validatePcmLayout } from './pcm.ts';
import { type AudioSource, UnsupportedCodecError, UserError } from './types.ts';

const MAX_CHUNKS = 4096;

async function readExact(file: FileHandle, position: number, length: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await file.read(buffer, 0, length, position);
  if (bytesRead < length) throw new UserError('corrupt_file', 'The AIFF header is truncated.');
  return buffer;
}

/** AIFF stores its sample rate as an 80-bit IEEE 754 extended float. */
export function readExtended80(buffer: Buffer, offset: number): number {
  const exponent = buffer.readUInt16BE(offset) & 0x7fff;
  const mantissa = Number(buffer.readBigUInt64BE(offset + 2));
  if (exponent === 0 && mantissa === 0) return 0;
  return mantissa * 2 ** (exponent - 16383 - 63);
}

/** AIFF, and the uncompressed flavours of AIFF-C. */
export async function openAiff(file: FileHandle, fileSize: number): Promise<AudioSource> {
  const form = await readExact(file, 0, 12);
  const isAifc = form.toString('latin1', 8, 12) === 'AIFC';

  let position = 12;
  let comm: Buffer | null = null;
  let dataOffset = -1;
  let dataBytes = 0;

  for (let i = 0; i < MAX_CHUNKS && position + 8 <= fileSize; i++) {
    const header = await readExact(file, position, 8);
    const id = header.toString('latin1', 0, 4);
    const size = header.readUInt32BE(4);
    const body = position + 8;

    if (id === 'COMM') {
      if (size < 18 || size > 1024) throw new UserError('corrupt_file', 'Bad AIFF COMM chunk.');
      comm = await readExact(file, body, size);
    } else if (id === 'SSND' && size >= 8) {
      const ssnd = await readExact(file, body, 8);
      const skip = ssnd.readUInt32BE(0);
      dataOffset = body + 8 + skip;
      dataBytes = Math.max(0, Math.min(size - 8 - skip, fileSize - dataOffset));
    }
    if (comm && dataOffset >= 0) break;
    position = body + size + (size % 2);
  }

  if (!comm) throw new UserError('corrupt_file', 'This AIFF file has no COMM chunk.');
  if (dataOffset < 0) throw new UserError('corrupt_file', 'This AIFF file has no SSND chunk.');

  const channels = comm.readUInt16BE(0);
  const frames = comm.readUInt32BE(2);
  const bitsPerSample = comm.readUInt16BE(6);
  const sampleRate = Math.round(readExtended80(comm, 8));
  const compression = isAifc && comm.length >= 22 ? comm.toString('latin1', 18, 22) : 'NONE';

  let layout: PcmLayout;
  switch (compression) {
    case 'NONE':
    case 'twos':
    case 'in24':
    case 'in32':
      layout = { kind: 'int', bytesPerSample: Math.ceil(bitsPerSample / 8), littleEndian: false };
      break;
    case 'sowt':
      layout = { kind: 'int', bytesPerSample: Math.ceil(bitsPerSample / 8), littleEndian: true };
      break;
    case 'fl32':
    case 'FL32':
      layout = { kind: 'float', bytesPerSample: 4, littleEndian: false };
      break;
    case 'fl64':
    case 'FL64':
      layout = { kind: 'float', bytesPerSample: 8, littleEndian: false };
      break;
    default:
      throw new UnsupportedCodecError(
        `This AIFF-C file uses "${compression}" compression, not PCM.`,
      );
  }
  if (channels < 1 || channels > 64) {
    throw new UserError('unsupported_format', `Unsupported channel count: ${channels}.`);
  }
  validatePcmLayout(layout);

  const declaredBytes = frames * channels * layout.bytesPerSample;
  return new PcmFileSource(
    file,
    {
      container: isAifc ? 'aiff (AIFF-C)' : 'aiff',
      encoding: pcmEncodingName(layout),
      sampleRate,
      channels,
      bitsPerSample,
      decoder: 'native',
      lossless: true,
    },
    layout,
    dataOffset,
    declaredBytes > 0 ? Math.min(declaredBytes, dataBytes) : dataBytes,
  );
}
