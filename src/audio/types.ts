/** An error the user can do something about; reported as an `isError` tool result. */
export class UserError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'UserError';
    this.code = code;
  }
}

/**
 * The container is one this server reads, but the audio inside is a codec it
 * does not decode. The opener hands these to ffmpeg when ffmpeg is there.
 */
export class UnsupportedCodecError extends UserError {
  constructor(message: string) {
    super('unsupported_format', message);
  }
}

export interface AudioFormat {
  /** Container the audio was found in, e.g. "wav", "aiff", "flac", "mp3 (via ffmpeg)". */
  container: string;
  /** Sample encoding, e.g. "pcm_s24le", "flac". */
  encoding: string;
  sampleRate: number;
  channels: number;
  /** Bits per sample where that is meaningful. */
  bitsPerSample: number | null;
  /** Whether the audio was decoded natively or through ffmpeg. */
  decoder: 'native' | 'ffmpeg';
  /** False for lossy codecs: decoded levels differ from the pre-encode master. */
  lossless: boolean;
}

/** Planar audio, full scale +/-1.0. Buffers are reused between blocks. */
export interface AudioBlock {
  channels: Float64Array[];
  frames: number;
}

export interface AudioSource {
  readonly format: AudioFormat;
  /** Yields decoded blocks until the end of the stream. */
  blocks(signal?: AbortSignal): AsyncGenerator<AudioBlock, void, void>;
  /** Notes about the decode worth showing the user, filled in as it runs. */
  readonly notes: string[];
  close(): Promise<void>;
}

export const BLOCK_FRAMES = 16_384;
