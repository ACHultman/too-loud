// Redraws the picture at the top of the README from a real session.
//
//   npm run build && npm run hero
//   npm run hero -- --check     fail if the committed picture is out of date
//
// It runs scripts/demo.ts, the session the README quotes, and draws two of the
// exchanges it prints: the first measurement and the noise dose. The text is
// what the server returned. What is cut is marked with a "..." line: the
// paragraph on sound pressure and the true-peak note, both of which are in the
// README in full. Long lines are wrapped to the width of the picture. The
// colours are added here, since an MCP tool result has none: the call is bold,
// a true peak over full scale is amber, and a dose is red at 100% or more and
// green under it.
//
// The demo is synthesised and has no dates in it, so the output is the same
// every time and CI runs the check.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { BLANK, ELLIPSIS, blocks, prompt, styled, writeHero } from './lib/terminal-svg.mjs';

const run = spawnSync(process.execPath, [fileURLToPath(new URL('demo.ts', import.meta.url))], {
  encoding: 'utf8',
});
if (run.status !== 0) {
  console.error(run.stdout, run.stderr);
  process.exit(1);
}
const session = blocks(run.stdout);
const find = (start) => {
  const block = session.find(({ head }) => head.startsWith(`> ${start}`));
  if (!block) throw new Error(`demo.ts printed no "${start}" exchange`);
  return block;
};
const call = ({ head }) => {
  const [, name, args] = /^> (\S+) (.*)$/.exec(head);
  return prompt('>', name, args);
};

const DOSE = /^ +(?:NIOSH dose|OSHA dose|WHO-ITU) +(\d+)%/;
function body(lines) {
  return lines.map((line) => {
    const dose = DOSE.exec(line);
    if (dose)
      return styled(line, [{ re: /\d+%/, color: Number(dose[1]) >= 100 ? 'red' : 'green' }]);
    return styled(line, [{ re: /^ +True peak +(\+[\d.]+ dBTP)/, color: 'yellow' }]);
  });
}

const measured = find('measure_loudness');
const dose = find('noise_dose');
// The measurement up to the end of "On delivery": the next blank line after that heading.
const delivery = measured.body.indexOf('On delivery:');
const end = measured.body.indexOf('', delivery);
if (delivery === -1 || end === -1) throw new Error('the measurement has no "On delivery" section');

const ok = await writeHero({
  dir: fileURLToPath(new URL('../.github/readme', import.meta.url)),
  title: 'too-loud',
  label:
    'A session with the too-loud MCP server. First it measures an audio file: integrated loudness, loudness range, short-term and momentary maxima, true peak and sample peak, then what Spotify, Apple Music, YouTube and Bandcamp will do with it on delivery. Then it works out a noise dose for an hour of rehearsal and ninety minutes on a train: the NIOSH, OSHA and WHO-ITU figures, and how long is left today.',
  build: () => [
    call(measured),
    ...body(measured.body.slice(0, end)),
    ELLIPSIS,
    BLANK,
    call(dose),
    ...body(dose.body),
  ],
  check: process.argv.includes('--check'),
});
process.exit(ok ? 0 : 1);
