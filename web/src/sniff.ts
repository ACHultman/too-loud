/**
 * Read enough of a file's header to say what it is and, above all, what
 * sample rate it was made at.
 *
 * The Web Audio decoder does not report that. It resamples everything to the
 * rate of the context it is called on, without saying so. Knowing the file's
 * own rate lets the page ask for a context at that rate, so the samples that
 * get measured are the ones in the file.
 */
export interface Sniffed {
  /** "wav", "flac", "mp3", "m4a", "ogg" ... */
  container: string;
  /** "pcm_s16le", "flac", "mp3", "aac", "vorbis", "opus" ... */
  encoding: string;
  /** The rate the audio was encoded at, Hz. Null when the header did not give it up. */
  sampleRate: number | null;
  channels: number | null;
  lossless: boolean;
  /** Frames per channel, where the header states or implies it. `estimated` says which. */
  frames: number | null;
  framesEstimated: boolean;
}

const ascii = (b: Uint8Array, at: number, length: number): string => {
  let out = '';
  for (let i = at; i < at + length && i < b.length; i++) out += String.fromCharCode(b[i]!);
  return out;
};
const u16le = (b: Uint8Array, at: number): number => b[at]! | (b[at + 1]! << 8);
const u16be = (b: Uint8Array, at: number): number => (b[at]! << 8) | b[at + 1]!;
const u32le = (b: Uint8Array, at: number): number =>
  (b[at]! | (b[at + 1]! << 8) | (b[at + 2]! << 16) | (b[at + 3]! << 24)) >>> 0;
const u32be = (b: Uint8Array, at: number): number =>
  ((b[at]! << 24) | (b[at + 1]! << 16) | (b[at + 2]! << 8) | b[at + 3]!) >>> 0;
const u64be = (b: Uint8Array, at: number): number => u32be(b, at) * 2 ** 32 + u32be(b, at + 4);
const view = (b: Uint8Array): DataView => new DataView(b.buffer, b.byteOffset, b.byteLength);

const plausible = (rate: number): number | null =>
  Number.isFinite(rate) && rate >= 1000 && rate <= 768_000 ? rate : null;

function pcmName(kind: 'int' | 'uint' | 'float', bits: number, littleEndian: boolean): string {
  const prefix = kind === 'float' ? 'f' : kind === 'uint' ? 'u' : 's';
  return `pcm_${prefix}${bits}${bits <= 8 ? '' : littleEndian ? 'le' : 'be'}`;
}

function wav(b: Uint8Array): Sniffed | null {
  let at = 12;
  let found: Sniffed | null = null;
  let blockAlign = 0;
  for (let i = 0; i < 4096 && at + 8 <= b.length; i++) {
    const id = ascii(b, at, 4);
    const size = u32le(b, at + 4);
    const body = at + 8;
    if (id === 'fmt ' && size >= 16 && body + 16 <= b.length) {
      let tag = u16le(b, body);
      const channels = u16le(b, body + 2);
      const bits = u16le(b, body + 14);
      blockAlign = u16le(b, body + 12);
      if (tag === 0xfffe && size >= 26 && body + 26 <= b.length) tag = u16le(b, body + 24);
      const pcm = tag === 1 || tag === 3;
      found = {
        container: 'wav',
        encoding: pcm
          ? pcmName(tag === 3 ? 'float' : bits <= 8 ? 'uint' : 'int', bits, true)
          : `compressed, format tag 0x${tag.toString(16)}`,
        sampleRate: plausible(u32le(b, body + 4)),
        channels,
        lossless: pcm,
        frames: null,
        framesEstimated: false,
      };
    } else if (id === 'data') {
      if (found?.lossless && blockAlign > 0) {
        const bytes = size === 0 || size === 0xffffffff ? b.length - body : size;
        found.frames = Math.floor(Math.min(bytes, b.length - body) / blockAlign);
      }
      break;
    }
    at = body + size + (size % 2);
  }
  return found;
}

/** AIFF stores its sample rate as an 80-bit IEEE 754 extended float. */
function extended80(b: Uint8Array, at: number): number {
  const exponent = u16be(b, at) & 0x7fff;
  const mantissa = u64be(b, at + 2);
  return exponent === 0 && mantissa === 0 ? 0 : mantissa * 2 ** (exponent - 16383 - 63);
}

function aiff(b: Uint8Array): Sniffed | null {
  const aifc = ascii(b, 8, 4) === 'AIFC';
  let at = 12;
  for (let i = 0; i < 4096 && at + 8 <= b.length; i++) {
    const id = ascii(b, at, 4);
    const size = u32be(b, at + 4);
    const body = at + 8;
    if (id === 'COMM' && size >= 18 && body + 18 <= b.length) {
      const bits = u16be(b, body + 6);
      const compression = aifc && size >= 22 ? ascii(b, body + 18, 4) : 'NONE';
      const float = /^fl(32|64)$/i.test(compression);
      const pcm = float || ['NONE', 'twos', 'sowt', 'in24', 'in32'].includes(compression);
      return {
        container: 'aiff',
        encoding: pcm
          ? pcmName(float ? 'float' : 'int', bits, compression === 'sowt')
          : `"${compression}" compression`,
        sampleRate: plausible(Math.round(extended80(b, body + 8))),
        channels: u16be(b, body),
        lossless: pcm,
        frames: u32be(b, body + 2),
        framesEstimated: false,
      };
    }
    at = body + size + (size % 2);
  }
  return null;
}

/** A FLAC STREAMINFO block body, wherever it was found. */
function streamInfo(b: Uint8Array, at: number, container: string): Sniffed | null {
  if (at + 18 > b.length) return null;
  const rate = (b[at + 10]! << 12) | (b[at + 11]! << 4) | (b[at + 12]! >> 4);
  const total = (b[at + 13]! & 0x0f) * 2 ** 32 + u32be(b, at + 14);
  return {
    container,
    encoding: 'flac',
    sampleRate: plausible(rate),
    channels: ((b[at + 12]! >> 1) & 0x07) + 1,
    lossless: true,
    frames: total > 0 ? total : null,
    framesEstimated: false,
  };
}

function ogg(b: Uint8Array): Sniffed | null {
  const segments = b[26] ?? 0;
  const at = 27 + segments;
  const base = { container: 'ogg', frames: null, framesEstimated: false };
  if (ascii(b, at, 7) === '\x01vorbis' && at + 16 <= b.length) {
    return {
      ...base,
      encoding: 'vorbis',
      sampleRate: plausible(u32le(b, at + 12)),
      channels: b[at + 11]!,
      lossless: false,
    };
  }
  if (ascii(b, at, 8) === 'OpusHead' && at + 10 <= b.length) {
    // Opus always decodes at 48 kHz, whatever rate went into the encoder.
    return { ...base, encoding: 'opus', sampleRate: 48_000, channels: b[at + 9]!, lossless: false };
  }
  if (ascii(b, at, 5) === '\x7fFLAC') return streamInfo(b, at + 17, 'ogg');
  return null;
}

const AAC_RATES = [
  96_000, 88_200, 64_000, 48_000, 44_100, 32_000, 24_000, 22_050, 16_000, 12_000, 11_025, 8000,
  7350,
];

/** An MPEG-4 AudioSpecificConfig: the rate the decoder will put out, and the channel count. */
function audioSpecificConfig(b: Uint8Array, at: number, end: number) {
  let bit = at * 8;
  const read = (count: number): number => {
    let value = 0;
    for (let i = 0; i < count; i++, bit++) {
      const byte = bit >> 3 < end ? b[bit >> 3]! : 0;
      value = value * 2 + ((byte >> (7 - (bit & 7))) & 1);
    }
    return value;
  };
  const objectType = (): number => {
    const type = read(5);
    return type === 31 ? 32 + read(6) : type;
  };
  const frequency = (): number | null => {
    const index = read(4);
    return index === 15 ? read(24) : (AAC_RATES[index] ?? null);
  };
  const type = objectType();
  let rate = frequency();
  const channels = read(4);
  // Explicitly signalled SBR (HE-AAC): the decoder puts out the extension rate.
  if (type === 5 || type === 29) rate = frequency();
  return { rate, channels: channels >= 1 && channels <= 6 ? channels : channels === 7 ? 8 : null };
}

/** Walk the descriptors in an `esds` box to the decoder-specific info. */
function esds(b: Uint8Array, at: number, end: number) {
  let p = at + 4; // version and flags
  let objectTypeIndication = 0;
  while (p + 2 <= end) {
    const tag = b[p++]!;
    let size = 0;
    for (let i = 0; i < 4 && p < end; i++) {
      const byte = b[p++]!;
      size = (size << 7) | (byte & 0x7f);
      if (!(byte & 0x80)) break;
    }
    if (tag === 0x03) {
      const flags = b[p + 2] ?? 0;
      p += 3 + (flags & 0x80 ? 2 : 0) + (flags & 0x20 ? 2 : 0);
      if (flags & 0x40) p += 1 + (b[p] ?? 0);
    } else if (tag === 0x04) {
      objectTypeIndication = b[p] ?? 0;
      p += 13;
    } else if (tag === 0x05) {
      return { objectTypeIndication, config: audioSpecificConfig(b, p, Math.min(end, p + size)) };
    } else {
      p += size;
    }
  }
  return { objectTypeIndication, config: null };
}

interface Box {
  type: string;
  start: number;
  end: number;
}

function* boxes(b: Uint8Array, from: number, to: number): Generator<Box> {
  let at = from;
  for (let i = 0; i < 100_000 && at + 8 <= to; i++) {
    let size = u32be(b, at);
    let header = 8;
    if (size === 1 && at + 16 <= to) {
      size = u64be(b, at + 8);
      header = 16;
    } else if (size === 0) {
      size = to - at;
    }
    if (size < header) return;
    yield { type: ascii(b, at + 4, 4), start: at + header, end: Math.min(to, at + size) };
    at += size;
  }
}

function child(b: Uint8Array, parent: Box, type: string): Box | null {
  for (const box of boxes(b, parent.start, parent.end)) if (box.type === type) return box;
  return null;
}

const MP4_PCM = new Set(['sowt', 'twos', 'lpcm', 'in24', 'in32', 'fl32', 'fl64', 'ipcm', 'fpcm']);

function mp4(b: Uint8Array): Sniffed | null {
  const all: Box = { type: '', start: 0, end: b.length };
  const moov = child(b, all, 'moov');
  const base = { container: 'mp4', frames: null, framesEstimated: false };
  if (!moov)
    return { ...base, encoding: 'unknown', sampleRate: null, channels: null, lossless: false };
  for (const trak of boxes(b, moov.start, moov.end)) {
    if (trak.type !== 'trak') continue;
    const mdia = child(b, trak, 'mdia');
    const hdlr = mdia && child(b, mdia, 'hdlr');
    if (!mdia || !hdlr || ascii(b, hdlr.start + 8, 4) !== 'soun') continue;
    const minf = child(b, mdia, 'minf');
    const stbl = minf && child(b, minf, 'stbl');
    const stsd = stbl && child(b, stbl, 'stsd');
    if (!stsd) continue;
    // The sample description: a version word, a count, then one entry per codec.
    const [entry] = boxes(b, stsd.start + 8, stsd.end);
    if (!entry || entry.start + 28 > b.length) continue;
    const version = u16be(b, entry.start + 8);
    let channels: number | null = u16be(b, entry.start + 16);
    let rate = u16be(b, entry.start + 24);
    let extras = entry.start + 28;
    if (version === 1) extras += 16;
    if (version === 2 && entry.start + 64 <= b.length) {
      rate = view(b).getFloat64(entry.start + 32);
      channels = u32be(b, entry.start + 40);
      extras = entry.start + 64;
    }
    const kids: Box = { type: '', start: extras, end: entry.end };
    let encoding = entry.type.trim().toLowerCase();
    let lossless = false;
    if (entry.type === 'mp4a') {
      const wave = child(b, kids, 'wave');
      const box = child(b, kids, 'esds') ?? (wave && child(b, wave, 'esds'));
      const parsed = box ? esds(b, box.start, box.end) : null;
      const mp3 = parsed?.objectTypeIndication === 0x6b || parsed?.objectTypeIndication === 0x69;
      encoding = mp3 ? 'mp3' : 'aac';
      if (parsed?.config && !mp3) {
        rate = parsed.config.rate ?? rate;
        channels = parsed.config.channels ?? channels;
      }
    } else if (entry.type === 'alac') {
      const cookie = child(b, kids, 'alac');
      if (cookie && cookie.start + 28 <= b.length) {
        channels = b[cookie.start + 13]!;
        rate = u32be(b, cookie.start + 24);
      }
      lossless = true;
    } else if (entry.type === 'fLaC') {
      const cookie = child(b, kids, 'dfLa');
      const info = cookie ? streamInfo(b, cookie.start + 8, 'mp4') : null;
      if (info) return info;
      encoding = 'flac';
      lossless = true;
    } else if (entry.type === 'Opus') {
      rate = 48_000;
    } else if (MP4_PCM.has(entry.type)) {
      encoding = `pcm (${entry.type})`;
      lossless = true;
    }
    return {
      ...base,
      encoding,
      sampleRate: plausible(rate),
      channels,
      lossless,
    };
  }
  return { ...base, encoding: 'no audio track', sampleRate: null, channels: null, lossless: false };
}

function adts(b: Uint8Array, at: number): Sniffed | null {
  const rate = AAC_RATES[(b[at + 2]! >> 2) & 0x0f];
  if (rate === undefined) return null;
  const channels = ((b[at + 2]! & 1) << 2) | (b[at + 3]! >> 6);
  return {
    container: 'aac (ADTS)',
    encoding: 'aac',
    sampleRate: rate,
    channels: channels || null,
    lossless: false,
    frames: null,
    framesEstimated: false,
  };
}

const MP3_RATES = [
  [11_025, 12_000, 8000], // MPEG 2.5
  [],
  [22_050, 24_000, 16_000], // MPEG 2
  [44_100, 48_000, 32_000], // MPEG 1
];
// Bit rates in kbit/s by index, for [MPEG 1, MPEG 2 and 2.5] x [layer I, II, III].
const MP3_BITRATES: Record<string, number[]> = {
  '1-1': [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448],
  '1-2': [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384],
  '1-3': [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  '2-1': [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256],
  '2-2': [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
  '2-3': [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
};

interface Mp3Frame {
  rate: number;
  channels: number;
  layer: number;
  bitrate: number;
  length: number;
}

function mp3Frame(b: Uint8Array, at: number): Mp3Frame | null {
  if (at + 4 > b.length || b[at] !== 0xff || (b[at + 1]! & 0xe0) !== 0xe0) return null;
  const version = (b[at + 1]! >> 3) & 3;
  const layer = 4 - ((b[at + 1]! >> 1) & 3);
  const rate = MP3_RATES[version]?.[(b[at + 2]! >> 2) & 3];
  const bitrate = MP3_BITRATES[`${version === 3 ? 1 : 2}-${layer}`]?.[b[at + 2]! >> 4];
  if (layer === 4 || rate === undefined || !bitrate) return null;
  const padding = (b[at + 2]! >> 1) & 1;
  const length =
    layer === 1
      ? (Math.floor((12_000 * bitrate) / rate) + padding) * 4
      : Math.floor(((layer === 3 && version !== 3 ? 72_000 : 144_000) * bitrate) / rate) + padding;
  return { rate, channels: b[at + 3]! >> 6 === 3 ? 1 : 2, layer, bitrate, length };
}

/** MPEG audio with no container: find a frame header that is followed by another. */
function mpegAudio(b: Uint8Array, from: number): Sniffed | null {
  const limit = Math.min(b.length - 4, from + 65_536);
  for (let at = from; at < limit; at++) {
    if (b[at] !== 0xff) continue;
    if ((b[at + 1]! & 0xf6) === 0xf0 && at === from) {
      const found = adts(b, at);
      if (found) return found;
    }
    const frame = mp3Frame(b, at);
    if (!frame) continue;
    const next = at + frame.length;
    if (next + 4 <= b.length && !mp3Frame(b, next)) continue;
    return {
      container: 'mp3',
      encoding: frame.layer === 3 ? 'mp3' : `mpeg layer ${frame.layer}`,
      sampleRate: frame.rate,
      channels: frame.channels,
      lossless: false,
      // Right for constant bit rate, rough for variable. Only used to warn about size.
      frames: Math.round((((b.length - at) * 8) / (frame.bitrate * 1000)) * frame.rate),
      framesEstimated: true,
    };
  }
  return null;
}

function matroska(b: Uint8Array): Sniffed {
  const head = ascii(b, 0, Math.min(b.length, 65_536));
  const base = { container: 'webm', channels: null, frames: null, framesEstimated: false };
  if (head.includes('A_OPUS')) {
    return { ...base, encoding: 'opus', sampleRate: 48_000, lossless: false };
  }
  // SamplingFrequency is element 0xB5, a 4- or 8-byte float.
  let rate: number | null = null;
  for (let at = 0; at + 10 < Math.min(b.length, 65_536) && rate === null; at++) {
    if (b[at] !== 0xb5) continue;
    const value =
      b[at + 1] === 0x84
        ? view(b).getFloat32(at + 2)
        : b[at + 1] === 0x88
          ? view(b).getFloat64(at + 2)
          : Number.NaN;
    if (Number.isInteger(value) && value >= 8000 && value <= 192_000) rate = value;
  }
  const codec = /A_([A-Z0-9]+)/.exec(head)?.[1]?.toLowerCase() ?? 'unknown';
  return { ...base, encoding: codec, sampleRate: rate, lossless: codec === 'flac' };
}

function caf(b: Uint8Array): Sniffed | null {
  if (ascii(b, 8, 4) !== 'desc' || b.length < 52) return null;
  const format = ascii(b, 28, 4).trim();
  return {
    container: 'caf',
    encoding: format === 'lpcm' ? 'pcm' : format,
    sampleRate: plausible(view(b).getFloat64(20)),
    channels: u32be(b, 44),
    lossless: format === 'lpcm' || format === 'alac',
    frames: null,
    framesEstimated: false,
  };
}

/** What the file says it is, or null when it does not look like audio at all. */
export function sniff(bytes: Uint8Array): Sniffed | null {
  if (bytes.length < 12) return null;
  const magic = ascii(bytes, 0, 4);
  if (magic === 'RIFF' || magic === 'RF64' || magic === 'BW64') {
    return ascii(bytes, 8, 4) === 'WAVE' ? wav(bytes) : null;
  }
  if (magic === 'FORM') return aiff(bytes);
  if (magic === 'fLaC') return streamInfo(bytes, 8, 'flac');
  if (magic === 'OggS') return ogg(bytes);
  if (magic === 'caff') return caf(bytes);
  if (magic === '\x1a\x45\xdf\xa3') return matroska(bytes);
  if (['ftyp', 'moov', 'mdat', 'free', 'wide', 'styp'].includes(ascii(bytes, 4, 4))) {
    return mp4(bytes);
  }
  if (magic.startsWith('ID3')) {
    const size =
      ((bytes[6]! & 0x7f) << 21) |
      ((bytes[7]! & 0x7f) << 14) |
      ((bytes[8]! & 0x7f) << 7) |
      (bytes[9]! & 0x7f);
    const after = 10 + size + (bytes[5]! & 0x10 ? 10 : 0);
    if (ascii(bytes, after, 4) === 'fLaC') return streamInfo(bytes, after + 8, 'flac');
    return mpegAudio(bytes, after);
  }
  return mpegAudio(bytes, 0);
}
