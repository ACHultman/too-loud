import { type ChildProcess, execFile, spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { absolutePathSetting } from '../config.ts';
import { type AudioBlock, type AudioFormat, type AudioSource, UserError } from './types.ts';

/**
 * Optional decoding through a locally installed ffmpeg, for everything the
 * native decoders do not read (MP3, AAC, Ogg, Opus, ALAC and so on).
 *
 * ffmpeg will happily treat an innocent-looking file as a playlist or a
 * concat script and go and open whatever that names, including URLs. Two
 * whitelists close that off: only the `file` and `pipe` protocols, and only
 * single-file audio demuxers. The path is passed with an explicit `file:`
 * prefix so nothing in it can be read as a protocol or an option.
 */
const PROTOCOLS = 'file,pipe';
const DEMUXERS = [
  'mp3',
  'mov',
  'mp4',
  'm4a',
  'aac',
  'ogg',
  'matroska',
  'webm',
  'asf',
  'caf',
  'wv',
  'ape',
  'tta',
  'ac3',
  'eac3',
  'wav',
  'w64',
  'aiff',
  'flac',
  'au',
].join(',');

const LOSSLESS_CODECS = /^(pcm_|alac$|flac$|wavpack$|ape$|tta$|mlp$|truehd$)/;
const MAX_CHANNELS = 64;
const FRAMES_PER_BLOCK = 16_384;

export interface FfmpegTools {
  ffmpeg: string;
  ffprobe: string;
}

/**
 * Where to find ffmpeg, or null when the user has switched it off. A bare
 * command name is looked up on the PATH. Anything with a directory in it is a
 * path, and follows the rule for paths from the environment: absolute, or ~/.
 */
export function ffmpegTools(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = os.homedir(),
): FfmpegTools | null {
  const rules = platform === 'win32' ? path.win32 : path.posix;
  const configured = env.TOO_LOUD_FFMPEG?.trim();
  if (configured === 'off' || configured === '0' || configured === 'false') return null;
  const named = configured !== undefined && configured !== '' ? configured : 'ffmpeg';
  const bare = rules.basename(named) === named && named !== '~';
  const ffmpeg = bare
    ? named
    : absolutePathSetting('TOO_LOUD_FFMPEG', named, platform, home, 'TOO_LOUD_FFMPEG is');
  const probeName = rules.basename(ffmpeg).replace(/ffmpeg/i, 'ffprobe');
  return { ffmpeg, ffprobe: bare ? probeName : rules.join(rules.dirname(ffmpeg), probeName) };
}

interface ProbeResult {
  streams?: {
    codec_name?: string;
    sample_rate?: string;
    channels?: number;
    bits_per_raw_sample?: string;
  }[];
  format?: { format_name?: string };
}

function probe(tools: FfmpegTools, file: string, signal?: AbortSignal): Promise<ProbeResult> {
  return new Promise((resolve, reject) => {
    execFile(
      tools.ffprobe,
      [
        '-v',
        'error',
        '-protocol_whitelist',
        PROTOCOLS,
        '-format_whitelist',
        DEMUXERS,
        '-select_streams',
        'a:0',
        '-show_entries',
        'stream=codec_name,sample_rate,channels,bits_per_raw_sample:format=format_name',
        '-of',
        'json',
        `file:${file}`,
      ],
      { signal, timeout: 30_000, maxBuffer: 1 << 20, windowsHide: true },
      (error, stdout, stderr) => {
        if (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            reject(new UserError('ffmpeg_missing', 'ffprobe was not found next to ffmpeg.'));
          } else if (signal?.aborted) {
            reject(signal.reason as Error);
          } else {
            reject(
              new UserError(
                'unsupported_format',
                `Not a supported audio file. ffprobe said: ${lastLine(stderr) || 'nothing useful'}`,
              ),
            );
          }
          return;
        }
        try {
          resolve(JSON.parse(stdout) as ProbeResult);
        } catch {
          reject(new UserError('unsupported_format', 'ffprobe returned output I could not read.'));
        }
      },
    );
  });
}

/** ffmpeg's complaint, without its per-instance pointer noise, on one line. */
function lastLine(text: string): string {
  return text
    .trim()
    .split(/\r?\n/)
    .map((line) => line.replace(/^\[[^\]]*\]\s*/, '').trim())
    .filter((line) => line !== '')
    .slice(-2)
    .join('; ')
    .slice(0, 300);
}

/** True when an ffmpeg binary can actually be started. */
export function ffmpegAvailable(tools: FfmpegTools | null): Promise<boolean> {
  if (!tools) return Promise.resolve(false);
  return new Promise((resolve) => {
    execFile(tools.ffmpeg, ['-version'], { timeout: 10_000, windowsHide: true }, (error) => {
      resolve(!error);
    });
  });
}

class FfmpegSource implements AudioSource {
  readonly notes: string[] = [];
  readonly format: AudioFormat;
  private readonly tools: FfmpegTools;
  private readonly file: string;
  private child: ChildProcess | null = null;

  constructor(tools: FfmpegTools, file: string, format: AudioFormat) {
    this.tools = tools;
    this.file = file;
    this.format = format;
  }

  async *blocks(signal?: AbortSignal): AsyncGenerator<AudioBlock, void, void> {
    const channelCount = this.format.channels;
    const frameBytes = channelCount * 8;
    const child = spawn(
      this.tools.ffmpeg,
      [
        '-nostdin',
        '-hide_banner',
        '-v',
        'error',
        '-protocol_whitelist',
        PROTOCOLS,
        '-format_whitelist',
        DEMUXERS,
        '-i',
        `file:${this.file}`,
        '-map',
        '0:a:0',
        '-vn',
        '-sn',
        '-dn',
        '-f',
        'f64le',
        '-c:a',
        'pcm_f64le',
        'pipe:1',
      ],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    );
    this.child = child;

    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      if (stderr.length < 4096) stderr += chunk;
    });
    const exited = new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    // The read loop below may throw first; do not leave this one unhandled.
    exited.catch(() => undefined);

    const onAbort = (): void => void child.kill();
    signal?.addEventListener('abort', onAbort, { once: true });

    const channels = Array.from({ length: channelCount }, () => new Float64Array(FRAMES_PER_BLOCK));
    let carry: Buffer = Buffer.alloc(0);
    try {
      for await (const chunk of child.stdout as AsyncIterable<Buffer>) {
        signal?.throwIfAborted();
        const data = carry.length > 0 ? Buffer.concat([carry, chunk]) : chunk;
        const total = Math.floor(data.length / frameBytes);
        for (let done = 0; done < total;) {
          const frames = Math.min(FRAMES_PER_BLOCK, total - done);
          let offset = done * frameBytes;
          for (let i = 0; i < frames; i++) {
            for (let c = 0; c < channelCount; c++) {
              const v = data.readDoubleLE(offset);
              channels[c]![i] = Number.isFinite(v) ? v : 0;
              offset += 8;
            }
          }
          yield { channels, frames };
          done += frames;
        }
        carry = Buffer.from(data.subarray(total * frameBytes));
      }
      signal?.throwIfAborted();
      const code = await exited;
      if (code !== 0) {
        throw new UserError(
          'decode_failed',
          `ffmpeg could not decode this file: ${lastLine(stderr) || `exit code ${code}`}`,
        );
      }
    } finally {
      signal?.removeEventListener('abort', onAbort);
      if (child.exitCode === null) child.kill();
    }
  }

  close(): Promise<void> {
    if (this.child && this.child.exitCode === null) this.child.kill();
    return Promise.resolve();
  }
}

export async function openWithFfmpeg(
  tools: FfmpegTools,
  file: string,
  signal?: AbortSignal,
): Promise<AudioSource> {
  const info = await probe(tools, file, signal);
  const stream = info.streams?.[0];
  const sampleRate = Number(stream?.sample_rate);
  const channels = stream?.channels ?? 0;
  if (!stream || !Number.isFinite(sampleRate) || sampleRate <= 0 || channels < 1) {
    throw new UserError('unsupported_format', 'ffmpeg found no audio stream in this file.');
  }
  if (channels > MAX_CHANNELS) {
    throw new UserError('unsupported_format', `Unsupported channel count: ${channels}.`);
  }
  const codec = stream.codec_name ?? 'unknown';
  const bits = Number(stream.bits_per_raw_sample);
  const container = (info.format?.format_name ?? 'unknown').split(',')[0]!;
  return new FfmpegSource(tools, file, {
    container: `${container} (via ffmpeg)`,
    encoding: codec,
    sampleRate,
    channels,
    bitsPerSample: Number.isFinite(bits) && bits > 0 ? bits : null,
    decoder: 'ffmpeg',
    lossless: LOSSLESS_CODECS.test(codec),
  });
}
