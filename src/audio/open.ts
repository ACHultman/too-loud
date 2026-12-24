import { constants } from 'node:fs';
import { type FileHandle, open, realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { absolutePathSetting } from '../config.ts';
import { openAiff } from './aiff.ts';
import { ffmpegAvailable, ffmpegTools, openWithFfmpeg } from './ffmpeg.ts';
import { fileReader, openFlac } from './flac.ts';
import { type AudioSource, UnsupportedCodecError, UserError } from './types.ts';
import { openWav } from './wav.ts';

export interface OpenOptions {
  /** Largest file that will be opened, in bytes. */
  maxBytes: number;
  /** When non-empty, files must live under one of these directories. */
  allowedDirs: readonly string[];
  env?: NodeJS.ProcessEnv;
}

const GIB = 1024 ** 3;
const DEFAULT_MAX_BYTES = 2 * GIB;

export function openOptionsFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = os.homedir(),
): OpenOptions {
  const megabytes = Number(env.TOO_LOUD_MAX_FILE_MB);
  const delimiter = (platform === 'win32' ? path.win32 : path.posix).delimiter;
  const dirs = (env.TOO_LOUD_ALLOWED_DIRS ?? '')
    .split(delimiter)
    .map((dir) => dir.trim())
    .filter((dir) => dir !== '')
    // A relative entry would allow a directory nobody named: whatever it means
    // from wherever the client started the server.
    .map((dir) =>
      absolutePathSetting(
        'TOO_LOUD_ALLOWED_DIRS',
        dir,
        platform,
        home,
        'TOO_LOUD_ALLOWED_DIRS contains',
      ),
    );
  return {
    maxBytes:
      Number.isFinite(megabytes) && megabytes > 0 ? megabytes * 1024 ** 2 : DEFAULT_MAX_BYTES,
    allowedDirs: dirs,
    env,
  };
}

function formatBytes(bytes: number): string {
  return bytes >= GIB ? `${(bytes / GIB).toFixed(1)} GiB` : `${Math.ceil(bytes / 1024 ** 2)} MiB`;
}

function isInside(dir: string, file: string): boolean {
  const relative = path.relative(dir, file);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

/** `\\?\C:\...`: Windows' long-path spelling of an ordinary local path. */
const EXTENDED_DRIVE_PATH = /^\\\\\?\\[a-z]:\\/i;

/**
 * What the caller typed, as an absolute local path, before the file system is
 * consulted. `rules` is the platform's path module; passing `path.win32` or
 * `path.posix` lets either set of rules be tested anywhere.
 */
export function localPath(
  input: string,
  home: string = os.homedir(),
  rules: path.PlatformPath = path,
): string {
  if (input.includes('\0')) throw new UserError('bad_path', 'The path contains a NUL byte.');
  const windows = rules === path.win32;
  let candidate = input.trim();

  // MCP clients deal in file: URIs. One that names a local file is a local path.
  if (/^file:/i.test(candidate)) {
    if (!/^file:\/\//i.test(candidate)) {
      throw new UserError('bad_path', 'A file: URI must be absolute: file:///path/to/file.');
    }
    let url: URL;
    try {
      url = new URL(candidate);
    } catch {
      throw new UserError('bad_path', 'That file: URI is malformed.');
    }
    if (url.hostname !== '' && url.hostname !== 'localhost') {
      throw new UserError('bad_path', 'Network paths are not read. Copy the file locally.');
    }
    url.hostname = '';
    try {
      candidate = fileURLToPath(url, { windows });
    } catch {
      throw new UserError('bad_path', 'That file: URI does not name a local path.');
    }
  }

  if (candidate === '~' || candidate.startsWith('~/') || candidate.startsWith('~\\')) {
    candidate = rules.join(home, candidate.slice(1));
  }
  // Two letters or more: a single letter before a colon is a Windows drive.
  if (/^[a-z][a-z0-9+.-]+:\/\//i.test(candidate)) {
    throw new UserError('bad_path', 'That is a URL. I only read local files.');
  }
  if (/^[\\/]{2}/.test(candidate) && !(windows && EXTENDED_DRIVE_PATH.test(candidate))) {
    throw new UserError(
      'bad_path',
      'Network (UNC) and device paths are not read. Copy the file locally.',
    );
  }
  // On Windows \music\a.wav counts as absolute but is relative to whichever
  // drive is current, so there a drive letter is required too.
  const rooted = windows
    ? /^[a-z]:[\\/]/i.test(candidate) || EXTENDED_DRIVE_PATH.test(candidate)
    : rules.isAbsolute(candidate);
  if (!rooted) {
    throw new UserError(
      'bad_path',
      `Give an absolute path. "${input}" is relative, and I cannot know what it is relative to.`,
    );
  }
  return candidate;
}

/**
 * Turn what the caller typed into the one real file it names.
 *
 * The rules are the ones a careful local file tool would apply: an absolute
 * path (or ~/, or a file: URI for one), no network locations, symlinks
 * resolved before any check, and only a regular file at the end of it.
 * Nothing is read from the file except to decode audio, and nothing but
 * numbers comes back out.
 */
export async function resolveAudioPath(input: string, options: OpenOptions): Promise<string> {
  const candidate = localPath(input);

  let resolved: string;
  try {
    resolved = await realpath(candidate);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new UserError('file_not_found', `No file at ${candidate}.`);
    }
    if (code === 'EACCES' || code === 'EPERM') {
      throw new UserError('permission_denied', `Not allowed to read ${candidate}.`);
    }
    throw new UserError('bad_path', `Could not resolve ${candidate}: ${code ?? 'unknown error'}.`);
  }

  // On Windows a link can point at a share. Where it led is what counts.
  if (/^[\\/]{2}/.test(resolved) && !EXTENDED_DRIVE_PATH.test(resolved)) {
    throw new UserError('bad_path', 'That path leads to a network location, which is not read.');
  }

  if (options.allowedDirs.length > 0) {
    const roots = await Promise.all(
      options.allowedDirs.map((dir) => realpath(dir).catch(() => null)),
    );
    if (!roots.some((root) => root !== null && isInside(root, resolved))) {
      throw new UserError(
        'outside_allowed_dirs',
        'That file is outside the directories this server is allowed to read ' +
          '(TOO_LOUD_ALLOWED_DIRS).',
      );
    }
  }

  const info = await stat(resolved);
  if (info.isDirectory()) throw new UserError('not_a_file', `${resolved} is a directory.`);
  if (!info.isFile()) {
    throw new UserError('not_a_file', `${resolved} is not a regular file.`);
  }
  return resolved;
}

type Kind = 'wav' | 'aiff' | 'flac' | 'unknown';

function sniff(head: Buffer): Kind {
  const tag = (start: number): string => head.toString('latin1', start, start + 4);
  // BW64 (ITU-R BS.2088) is RF64 under another name.
  if (['RIFF', 'RF64', 'BW64'].includes(tag(0)) && tag(8) === 'WAVE') return 'wav';
  if (tag(0) === 'FORM' && (tag(8) === 'AIFF' || tag(8) === 'AIFC')) return 'aiff';
  if (tag(0) === 'fLaC') return 'flac';
  return 'unknown';
}

/** FLAC files are sometimes prefixed with an ID3v2 tag; look past it. */
async function isTaggedFlac(file: FileHandle, head: Buffer): Promise<boolean> {
  if (head.toString('latin1', 0, 3) !== 'ID3' || head.length < 10) return false;
  const size = (head[6]! << 21) | (head[7]! << 14) | (head[8]! << 7) | head[9]!;
  const footer = head[5]! & 0x10 ? 10 : 0;
  const marker = Buffer.alloc(4);
  await file.read(marker, 0, 4, 10 + size + footer);
  return marker.toString('latin1') === 'fLaC';
}

function openNative(kind: Kind, file: FileHandle, size: number): Promise<AudioSource> | null {
  if (kind === 'wav') return openWav(file, size);
  if (kind === 'aiff') return openAiff(file, size);
  if (kind === 'flac') return openFlac(fileReader(file));
  return null;
}

/** Open a local audio file for decoding. The caller must `close()` the result. */
export async function openAudio(
  input: string,
  options: OpenOptions,
  signal?: AbortSignal,
): Promise<{ source: AudioSource; path: string; bytes: number }> {
  const resolved = await resolveAudioPath(input, options);

  // Typed as always present, but absent on Windows.
  const nonBlocking = (constants as Partial<typeof constants>).O_NONBLOCK ?? 0;
  let file: FileHandle;
  try {
    // O_NONBLOCK: if the path was swapped for a FIFO since the check, fail
    // the regular-file test below instead of hanging on open.
    file = await open(resolved, constants.O_RDONLY | nonBlocking);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EACCES' || code === 'EPERM') {
      throw new UserError('permission_denied', `Not allowed to read ${resolved}.`);
    }
    throw new UserError('file_not_found', `Could not open ${resolved}: ${code ?? 'unknown'}.`);
  }

  try {
    const info = await file.stat();
    if (!info.isFile()) throw new UserError('not_a_file', `${resolved} is not a regular file.`);
    if (info.size === 0) throw new UserError('empty_file', `${resolved} is empty.`);
    if (info.size > options.maxBytes) {
      throw new UserError(
        'file_too_large',
        `${resolved} is ${formatBytes(info.size)}; the limit is ${formatBytes(options.maxBytes)} ` +
          '(TOO_LOUD_MAX_FILE_MB).',
      );
    }

    const head = Buffer.alloc(12);
    await file.read(head, 0, 12, 0);
    let kind = sniff(head);
    if (kind === 'unknown' && (await isTaggedFlac(file, head))) kind = 'flac';

    // A WAV or AIFF can wrap a codec the native readers do not decode (ADPCM,
    // mu-law, MP3). Say so by name unless ffmpeg is there to read it instead.
    let refusal: UnsupportedCodecError | null = null;
    try {
      const source = await openNative(kind, file, info.size);
      if (source) return { source, path: resolved, bytes: info.size };
    } catch (error) {
      if (!(error instanceof UnsupportedCodecError)) throw error;
      refusal = error;
    }

    await file.close();
    const tools = ffmpegTools(options.env);
    if (!(await ffmpegAvailable(tools)) || !tools) {
      if (refusal) throw refusal;
      throw new UserError(
        'unsupported_format',
        `${path.basename(resolved)} is not WAV, AIFF or FLAC, which are the formats read ` +
          'natively. Other formats need ffmpeg on the PATH, and none was found.',
      );
    }
    return {
      source: await openWithFfmpeg(tools, resolved, signal),
      path: resolved,
      bytes: info.size,
    };
  } catch (error) {
    await file.close().catch(() => undefined);
    throw error;
  }
}
