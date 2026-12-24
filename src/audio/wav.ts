import type { FileHandle } from 'node:fs/promises';
import { PcmFileSource, type PcmLayout, pcmEncodingName, validatePcmLayout } from './pcm.ts';
import { type AudioSource, UnsupportedCodecError, UserError } from './types.ts';

const WAVE_FORMAT_PCM = 0x0001;
const WAVE_FORMAT_IEEE_FLOAT = 0x0003;
const WAVE_FORMAT_EXTENSIBLE = 0xfffe;
/** A header that walks more chunks than this is malformed or hostile. */
const MAX_CHUNKS = 4096;

async function readExact(file: FileHandle, position: number, length: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await file.read(buffer, 0, length, position);
  if (bytesRead < length) throw new UserError('corrupt_file', 'The WAV header is truncated.');
  return buffer;
}

/** RIFF/WAVE, RF64 and BW64, PCM integer or IEEE float. */
export async function openWav(file: FileHandle, fileSize: number): Promise<AudioSource> {
  const riff = await readExact(file, 0, 12);
  const magic = riff.toString('latin1', 0, 4);
  const isRf64 = magic === 'RF64' || magic === 'BW64';

  let position = 12;
  let fmt: Buffer | null = null;
  let dataOffset = -1;
  let dataBytes = 0;
  let rf64DataBytes: number | null = null;
  let cutShort = false;

  for (let i = 0; i < MAX_CHUNKS && position + 8 <= fileSize; i++) {
    const header = await readExact(file, position, 8);
    const id = header.toString('latin1', 0, 4);
    const size = header.readUInt32LE(4);
    const body = position + 8;

    if (id === 'ds64' && size >= 24) {
      const ds64 = await readExact(file, body, 24);
      const bytes = ds64.readBigUInt64LE(8);
      if (bytes <= BigInt(Number.MAX_SAFE_INTEGER)) rf64DataBytes = Number(bytes);
    } else if (id === 'fmt ') {
      if (size < 16 || size > 1024) throw new UserError('corrupt_file', 'Bad WAV fmt chunk.');
      fmt = await readExact(file, body, size);
    } else if (id === 'data' && dataOffset < 0) {
      dataOffset = body;
      // 0xFFFFFFFF marks an RF64 size held in ds64. In a plain RIFF it, and 0,
      // are what streaming encoders write when they never seek back to fill
      // the length in. Either way, read to the end.
      const streamed = size === 0 || size === 0xffffffff;
      const declared = isRf64 && size === 0xffffffff ? (rf64DataBytes ?? 0) : streamed ? 0 : size;
      const available = fileSize - body;
      cutShort = declared > available;
      dataBytes = declared === 0 || cutShort ? available : declared;
      // The format chunk nearly always comes first. Where it does not, it is
      // after the audio, so keep walking.
      if (fmt) break;
      position = body + dataBytes + (dataBytes % 2);
      continue;
    }
    if (fmt && dataOffset >= 0) break;
    position = body + size + (size % 2);
  }

  if (!fmt) throw new UserError('corrupt_file', 'This WAV file has no fmt chunk.');
  if (dataOffset < 0) throw new UserError('corrupt_file', 'This WAV file has no data chunk.');

  let tag = fmt.readUInt16LE(0);
  const channels = fmt.readUInt16LE(2);
  const sampleRate = fmt.readUInt32LE(4);
  const blockAlign = fmt.readUInt16LE(12);
  const bitsPerSample = fmt.readUInt16LE(14);
  let validBits = bitsPerSample;
  if (tag === WAVE_FORMAT_EXTENSIBLE && fmt.length >= 26) {
    validBits = fmt.readUInt16LE(18) || bitsPerSample;
    // The sub-format GUID starts with the ordinary format tag.
    tag = fmt.readUInt16LE(24);
  }

  if (tag !== WAVE_FORMAT_PCM && tag !== WAVE_FORMAT_IEEE_FLOAT) {
    throw new UnsupportedCodecError(
      `This WAV holds compressed audio (format tag 0x${tag.toString(16)}), not PCM.`,
    );
  }
  if (channels < 1 || channels > 64) {
    throw new UserError('unsupported_format', `Unsupported channel count: ${channels}.`);
  }
  const bytesPerSample = Math.ceil(bitsPerSample / 8);
  if (blockAlign !== 0 && blockAlign !== bytesPerSample * channels) {
    throw new UserError('corrupt_file', 'The WAV block alignment contradicts its sample format.');
  }

  const layout: PcmLayout = {
    kind: tag === WAVE_FORMAT_IEEE_FLOAT ? 'float' : bytesPerSample === 1 ? 'uint' : 'int',
    bytesPerSample,
    littleEndian: true,
  };
  validatePcmLayout(layout);

  const source = new PcmFileSource(
    file,
    {
      container: isRf64 ? 'wav (RF64)' : 'wav',
      encoding: pcmEncodingName(layout),
      sampleRate,
      channels,
      bitsPerSample: validBits,
      decoder: 'native',
      lossless: true,
    },
    layout,
    dataOffset,
    dataBytes,
  );
  if (cutShort) {
    source.notes.push('The file ends before its header says it should; measured what is there.');
  }
  return source;
}
