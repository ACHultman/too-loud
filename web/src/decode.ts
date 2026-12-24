/**
 * Decoding, which is the one part of this page the MCP server does differently.
 *
 * The server reads WAV, AIFF and FLAC itself and hands the rest to ffmpeg. A
 * browser has one decoder that a page can call on a whole file:
 * `decodeAudioData`. It returns 32-bit floats, all at once, resampled to the
 * rate of the context it was called on. So the page reads the file's own rate
 * out of its header and makes an offline context at that rate. Then nothing
 * is resampled and the samples are the file's.
 */
import { MAX_SAMPLE_RATE, MIN_SAMPLE_RATE } from '../../src/dsp/kweighting.ts';
import { decodeTimeoutMs, plainlyNotAudio } from './not-audio.ts';
import { sniff, type Sniffed } from './sniff.ts';

/** The rate used when the file's own cannot be had. */
export const FALLBACK_RATE = 48_000;

/**
 * The file as bytes is held while it decodes, and the decoded audio is four
 * bytes a sample. These two bounds are where I stop instead of letting the tab
 * run out of memory. docs/web.md has the measurements behind them.
 */
export const MAX_FILE_BYTES = 1536 * 1024 ** 2;
export const MAX_DECODED_BYTES = 2048 * 1024 ** 2;

export class DecodeError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'DecodeError';
    this.code = code;
  }
}

export interface Decoded {
  buffer: AudioBuffer;
  /** What the header said. Null when it was not recognised and the browser decoded it anyway. */
  sniffed: Sniffed | null;
  /** Set when the browser resampled: the file's own rate, or null when that is unknown. */
  resampledFrom: number | null | undefined;
}

type OfflineContextConstructor = new (
  channels: number,
  length: number,
  sampleRate: number,
) => OfflineAudioContext;

function offlineContext(sampleRate: number): OfflineAudioContext | null {
  const scope = globalThis as unknown as {
    OfflineAudioContext?: OfflineContextConstructor;
    webkitOfflineAudioContext?: OfflineContextConstructor;
  };
  const Constructor = scope.OfflineAudioContext ?? scope.webkitOfflineAudioContext;
  if (!Constructor) {
    throw new DecodeError('no_web_audio', 'This browser has no Web Audio API, so I cannot decode.');
  }
  try {
    return new Constructor(1, 1, sampleRate);
  } catch {
    return null;
  }
}

const megabytes = (bytes: number): string => `${Math.round(bytes / 1024 ** 2)} MB`;

export function describe(sniffed: Sniffed | null): string {
  if (!sniffed) return 'file';
  return sniffed.container === sniffed.encoding
    ? `${sniffed.container.toUpperCase()} file`
    : `${sniffed.container.toUpperCase()} file (${sniffed.encoding})`;
}

/** Refuse what would not fit, before reading it. */
export function checkFileSize(bytes: number): void {
  if (bytes === 0) throw new DecodeError('empty_file', 'That file is empty.');
  if (bytes > MAX_FILE_BYTES) {
    throw new DecodeError(
      'file_too_large',
      `That file is ${megabytes(bytes)}. A browser has to hold the whole file in memory to ` +
        `decode it, and I stop at ${megabytes(MAX_FILE_BYTES)}. The too-loud MCP server reads ` +
        'files in a stream and has no such limit.',
    );
  }
}

const NOT_AUDIO = 'That does not look like an audio file, and the browser could not decode it.';

class DecoderSilent extends Error {}

export async function decode(bytes: ArrayBuffer): Promise<Decoded> {
  const view = new Uint8Array(bytes);
  const sniffed = sniff(view);
  if (!sniffed && plainlyNotAudio(view)) throw new DecodeError('not_decoded', NOT_AUDIO);
  const patience = decodeTimeoutMs(bytes.byteLength);

  if (sniffed?.frames != null && sniffed.channels) {
    const decodedBytes = sniffed.frames * sniffed.channels * 4;
    if (decodedBytes > MAX_DECODED_BYTES) {
      const hours = sniffed.sampleRate ? sniffed.frames / sniffed.sampleRate / 3600 : 0;
      throw new DecodeError(
        'file_too_long',
        `Decoded, this is about ${megabytes(decodedBytes)} of samples` +
          (hours > 0 ? ` (${hours.toFixed(1)} hours)` : '') +
          `. A browser decodes a file all at once, and I stop at ${megabytes(MAX_DECODED_BYTES)} ` +
          'so the tab does not run out of memory. The too-loud MCP server reads files in a ' +
          'stream and has no such limit.',
      );
    }
  }

  const native = sniffed?.sampleRate ?? null;
  const measurable = native !== null && native >= MIN_SAMPLE_RATE && native <= MAX_SAMPLE_RATE;
  let context = measurable ? offlineContext(native) : null;
  let resampledFrom: number | null | undefined;
  if (context === null) {
    context = offlineContext(FALLBACK_RATE);
    resampledFrom = native;
  }
  if (context === null) {
    throw new DecodeError('no_web_audio', 'This browser would not give me an audio context.');
  }

  let buffer: AudioBuffer;
  try {
    // The callback form: older Safari has no promise form.
    buffer = await new Promise<AudioBuffer>((resolve, reject) => {
      const promise = context.decodeAudioData(bytes, resolve, reject) as
        Promise<unknown> | undefined;
      promise?.catch(reject);
      setTimeout(() => {
        reject(new DecoderSilent());
      }, patience);
    });
  } catch (error) {
    if (error instanceof DecoderSilent) {
      throw new DecodeError(
        'decoder_silent',
        `The browser's decoder has not answered in ${Math.round(patience / 1000)} seconds, so I ` +
          'have stopped waiting. It may not be an audio file, or it may be more than this ' +
          'machine can decode.',
      );
    }
    if (error instanceof RangeError) {
      throw new DecodeError('out_of_memory', 'The browser ran out of memory decoding that.');
    }
    throw new DecodeError(
      'not_decoded',
      sniffed
        ? `This browser could not decode that ${describe(sniffed)}. Either the file is damaged ` +
            'or this browser does not play the format. Browsers differ; the list is below.'
        : NOT_AUDIO,
    );
  }
  if (buffer.length === 0) {
    throw new DecodeError('empty_file', 'The file contains no audio samples.');
  }
  return { buffer, sniffed, resampledFrom };
}
