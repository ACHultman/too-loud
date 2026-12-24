/**
 * How results are worded. The MCP server and the web page both print from
 * here, so a figure reads the same in a terminal and in a browser. Nothing in
 * this file needs Node.
 */
import type { Measurement } from './dsp/analyzer.ts';
import { NIOSH, OSHA } from './exposure.ts';
import type { Outcome } from './targets.ts';

export const NOT_MEDICAL =
  'This is arithmetic from published exposure limits, not a medical device and not advice ' +
  'about your hearing.';

const MINUS = '\u2212';
export const num = (value: number, digits = 1): string =>
  `${value < 0 ? MINUS : ''}${Math.abs(value).toFixed(digits)}`;
export const orDash = (value: number | null, unit: string, digits = 1): string =>
  value === null ? 'n/a' : `${num(value, digits)} ${unit}`;
/** Peaks carry an explicit sign: over full scale is the case worth noticing. */
export const peakText = (value: number | null, unit: string): string =>
  value === null ? 'n/a' : `${value > 0 ? '+' : ''}${num(value, 2)} ${unit}`;
export const percent = (value: number): string =>
  value >= 1000
    ? `${Math.round(value).toLocaleString('en-US')}%`
    : `${num(value, value < 10 ? 1 : 0)}%`;

export function clock(seconds: number): string {
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number): string => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

/** What the decoder said about the audio, as far as the wording needs it. */
export interface DescribedFormat {
  container: string;
  encoding: string;
  sampleRate: number;
  lossless: boolean;
}

/** Things about a measurement a reader should be told, in the order they matter. */
export function measurementNotes(m: Measurement, format: DescribedFormat): string[] {
  const notes: string[] = [];
  if (m.integrated === null) {
    notes.push(
      m.gatingBlocks === 0
        ? 'Shorter than one 400 ms gating block, so there is no integrated loudness to report.'
        : 'Nothing rises above the \u221270 LUFS absolute gate: this is silence, as far as BS.1770 is concerned.',
    );
  }
  if (m.loudnessRange !== null && m.durationSeconds < 60) {
    notes.push(
      'EBU R 128 does not recommend loudness range for programmes under a minute; treat the ' +
        'LRA as indicative.',
    );
  }
  if (!format.lossless) {
    notes.push(
      `Decoded from ${format.encoding}, a lossy codec: peaks differ from the master it was made from.`,
    );
  }
  if (m.channelLayoutAssumed) {
    notes.push(`Channel layout assumed from the channel count: ${m.channelLayout}.`);
  }
  if (m.truePeak !== null && m.truePeak > 0) {
    notes.push(
      `True peak is over full scale by ${num(m.truePeak, 2)} dB: this will clip a converter ` +
        'or codec with no headroom.',
    );
  }
  return notes;
}

export function oversamplingText(m: Measurement): string {
  return (
    (m.truePeakOversampling === 1
      ? 'sample peak; no oversampling at this rate'
      : `${m.truePeakOversampling}x oversampled`) +
    (m.truePeakMode === 'precise' ? '; "precise" filter, not the one in BS.1770 Annex 2' : '')
  );
}

/** The block of figures under the file name, one per line. */
export function measurementLines(m: Measurement, format: DescribedFormat): string[] {
  return [
    `  ${format.container}, ${format.encoding}, ${format.sampleRate} Hz, ${m.channelLayout}, ${clock(m.durationSeconds)}`,
    '',
    `  Integrated loudness   ${orDash(m.integrated, 'LUFS')}`,
    `  Loudness range        ${orDash(m.loudnessRange, 'LU')}`,
    `  Max short-term (3 s)  ${orDash(m.maxShortTerm, 'LUFS')}`,
    `  Max momentary (0.4 s) ${orDash(m.maxMomentary, 'LUFS')}`,
    `  True peak             ${peakText(m.truePeak, 'dBTP')}  (${oversamplingText(m)})`,
    `  Sample peak           ${peakText(m.samplePeak, 'dBFS')}`,
  ];
}

export function outcomeLines(list: readonly Outcome[]): string[] {
  const width = Math.max(...list.map((o) => o.name.length));
  return list.map((o) => `  ${o.name.padEnd(width)}  ${o.verdict}`);
}

/** Remarks on levels at the edges of what the daily standards cover. */
export function ceilingNotes(levels: readonly number[]): string[] {
  const top = Math.max(...levels);
  const notes: string[] = [];
  if (top > NIOSH.ceilingLevel) {
    notes.push(`${num(top, 0)} dBA is above the NIOSH ceiling of 140 dBA: not permitted at all.`);
  } else if (top > OSHA.ceilingLevel) {
    notes.push(
      `${num(top, 0)} dBA is above 115 dBA, where OSHA\u2019s table of permissible exposures stops.`,
    );
  }
  if (levels.some((level) => level < NIOSH.thresholdLevel)) {
    notes.push(
      'Levels under 80 dBA are below the range NIOSH and OSHA integrate, so they add nothing ' +
        'to either daily dose. They still count towards the WHO-ITU weekly figure.',
    );
  }
  return notes;
}
