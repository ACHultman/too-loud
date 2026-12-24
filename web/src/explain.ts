/**
 * The plain-words reading of a measurement: one line that answers the question
 * the visitor came with, and a short paragraph under it. Every figure comes
 * from the same target table the MCP server uses. Nothing here needs a browser.
 */
import type { Measurement } from '../../src/dsp/analyzer.ts';
import { num, peakText } from '../../src/report.ts';
import type { Outcome } from '../../src/targets.ts';

export interface Explanation {
  headline: string;
  paragraphs: string[];
}

const db = (value: number): string => `${Math.abs(value).toFixed(1)} dB`;

export function explain(m: Measurement, list: readonly Outcome[]): Explanation {
  const spotify = list.find((o) => o.id === 'spotify');
  const apple = list.find((o) => o.id === 'apple_music');
  const integrated = m.integrated;
  if (integrated === null || !spotify?.targetLufs || !apple?.targetLufs) {
    return {
      headline: 'There is nothing here to measure.',
      paragraphs: [
        m.gatingBlocks === 0
          ? 'The audio is shorter than 0.4 seconds, which is the shortest stretch the standard measures.'
          : 'Nothing in the file rises above \u221270 LUFS, which the standard treats as silence.',
      ],
    };
  }

  const reference = spotify.targetLufs;
  const appleReference = apple.targetLufs;
  const wanted = reference - integrated;
  const gain = spotify.gainDb ?? 0;
  const level = `${num(integrated)} LUFS`;
  const ref = num(reference, 0);
  const appleRef = num(appleReference, 0);

  let headline: string;
  if (Math.abs(wanted) < 0.05) headline = 'Spotify will play this as it is.';
  else if (wanted < 0) headline = `Spotify will turn this down ${db(wanted)}.`;
  else if (gain >= wanted - 0.05) headline = `Spotify will turn this up ${db(wanted)}.`;
  else if (gain >= 0.05) {
    headline = `Spotify will turn this up ${db(gain)}, which is as far as its peaks allow.`;
  } else headline = 'Spotify will not turn this up: its peaks leave no room.';

  const paragraphs: string[] = [];
  const raised = gain >= 0.05 ? `by ${db(gain)}` : 'not at all';
  const appleDown = `Apple turns it down ${db(integrated - appleReference)}`;
  if (wanted < -0.05) {
    paragraphs.push(
      `At ${level} this is louder than the ${ref} LUFS Spotify plays at by default, and louder ` +
        `than the ${appleRef} that Apple\u2019s Sound Check appears to use (${appleDown}). ` +
        'With normalisation on it ends up about as loud as whatever plays before and after it. ' +
        'With normalisation off, and on Bandcamp, which does not normalise, it plays as mastered.',
    );
  } else if (integrated > appleReference + 0.05) {
    paragraphs.push(
      (Math.abs(wanted) < 0.05
        ? `At ${level} this is at Spotify\u2019s default of ${ref} LUFS, so Spotify leaves it alone. `
        : `At ${level} this sits between Spotify\u2019s default of ${ref} LUFS and the ${appleRef} ` +
          'that Apple\u2019s Sound Check appears to use. Spotify raises a quieter track only ' +
          `while its true peak stays under \u22121 dBTP: here, ${raised}. `) + `${appleDown}.`,
    );
  } else {
    paragraphs.push(
      `At ${level} this is quieter than Spotify\u2019s default of ${ref} LUFS and no louder than ` +
        `the ${appleRef} that Apple\u2019s Sound Check appears to use. Spotify raises a quiet ` +
        `track only while its true peak stays under \u22121 dBTP: here, ${raised}` +
        (gain >= 0.05 && gain < wanted - 0.05
          ? `, which leaves it ${db(wanted - gain)} short`
          : '') +
        '. Apple does not document how far it raises one.',
    );
  }

  if (m.truePeak !== null) {
    const peak = peakText(m.truePeak, 'dBTP');
    const asked = 'the \u22121 dBTP that Spotify, Apple and SoundCloud ask for';
    const stricter =
      wanted < -0.05
        ? ` Spotify and SoundCloud ask for \u22122 from a master louder than ${ref} LUFS.`
        : '';
    if (m.truePeak > 0) {
      paragraphs.push(
        `The true peak is ${peak}, which is over full scale: between samples the waveform ` +
          'goes higher than the samples do, and a converter or an encoder with no headroom ' +
          `will clip it. It is also over ${asked}.${stricter}`,
      );
    } else if (m.truePeak > -1) {
      paragraphs.push(
        `The true peak is ${peak}: under full scale, but over ${asked}. The margin they ask ` +
          `for is there because lossy encoding moves peaks.${stricter}`,
      );
    } else if (wanted < -0.05 && m.truePeak > -2) {
      paragraphs.push(
        `The true peak is ${peak}: inside the usual \u22121 dBTP, but Spotify and SoundCloud ` +
          `ask for \u22122 from a master louder than ${ref} LUFS.`,
      );
    } else {
      paragraphs.push(`The true peak is ${peak}, inside ${asked}.`);
    }
  }

  paragraphs.push(
    'These are levels in the file. How loud it is in a room depends on the volume control, ' +
      'and whether it is a good master is not something a meter knows.',
  );
  return { headline, paragraphs };
}
