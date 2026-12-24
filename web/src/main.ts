/**
 * The page: take a file, decode it here, hand the samples to the worker, and
 * write up what comes back. Nothing about the file is sent anywhere or put in
 * the URL, and the page makes no request after it has loaded.
 */
import { loudMaster } from '../../scripts/demo-signal.ts';
import type { LoudnessSeries, Measurement } from '../../src/dsp/analyzer.ts';
import {
  clock,
  type DescribedFormat,
  measurementLines,
  measurementNotes,
  num,
  orDash,
  outcomeLines,
  oversamplingText,
  peakText,
} from '../../src/report.ts';
import { CHECKED, type Outcome, outcomes } from '../../src/targets.ts';
import { renderChart } from './chart.ts';
import { summarise } from './curve.ts';
import { checkFileSize, decode, DecodeError, FALLBACK_RATE } from './decode.ts';
import { byId, el, external } from './dom.ts';
import { explain } from './explain.ts';
import { CHUNK_FRAMES, CHUNKS_IN_FLIGHT, type FromWorker, type ToWorker } from './protocol.ts';

declare const __WORKER_URL__: string;

/** Samples ready to measure, wherever they came from. */
interface Source {
  name: string;
  format: DescribedFormat;
  sampleRate: number;
  channels: number;
  frames: number;
  /** Copy `frames` frames starting at `start` into fresh arrays, one per channel. */
  read(start: number, frames: number): Float32Array[];
  notes: string[];
}

const fileInput = byId<HTMLInputElement>('file');
const demoButton = byId<HTMLButtonElement>('demo');
const cancelButton = byId<HTMLButtonElement>('cancel');
const statusBox = byId('status');
const statusText = byId('status-text');
const progress = byId<HTMLProgressElement>('progress');
const result = byId('result');
const announce = byId('announce');

/**
 * One worker, started with the page so that its script is fetched then and
 * never again. Jobs are numbered; the worker drops what belongs to an old one.
 */
const worker = new Worker(__WORKER_URL__);
let job = 0;

function setStatus(text: string, fraction: number | null, busy: boolean): void {
  statusBox.hidden = false;
  statusText.textContent = text;
  progress.hidden = !busy;
  cancelButton.hidden = !busy;
  if (fraction === null) progress.removeAttribute('value');
  else progress.value = fraction;
  document.body.classList.toggle('busy', busy);
}

function fail(message: string): void {
  setStatus(message, null, false);
  statusBox.classList.add('error');
  result.hidden = true;
  announce.textContent = message;
}

/** Feed the source to the worker a piece at a time, never more than a few pieces ahead. */
function measure(
  source: Source,
  mine: number,
): Promise<{ measurement: Measurement; series: LoudnessSeries }> {
  return new Promise((resolve, reject) => {
    const send = (message: ToWorker, transfer: Transferable[] = []): void => {
      worker.postMessage(message, transfer);
    };
    let sent = 0;
    let finished = false;
    const pump = (done: number): void => {
      while (sent < source.frames && sent - done < CHUNK_FRAMES * CHUNKS_IN_FLIGHT) {
        const frames = Math.min(CHUNK_FRAMES, source.frames - sent);
        const channels = source.read(sent, frames);
        send(
          { type: 'chunk', job: mine, channels, frames },
          channels.map((channel) => channel.buffer),
        );
        sent += frames;
      }
      if (sent >= source.frames && !finished) {
        finished = true;
        send({ type: 'finish', job: mine });
      }
    };
    worker.onmessage = (event: MessageEvent<FromWorker>) => {
      const message = event.data;
      if (mine !== job || message.job !== mine) return;
      if (message.type === 'progress') {
        setStatus('Measuring.', message.frames / source.frames, true);
        pump(message.frames);
      } else if (message.type === 'done') {
        resolve(message);
      } else {
        reject(new DecodeError(message.code, message.message));
      }
    };
    worker.onerror = (event) => {
      reject(new Error(event.message || 'The measuring worker failed to start.'));
    };
    send({ type: 'start', job: mine, sampleRate: source.sampleRate, channels: source.channels });
    pump(0);
  });
}

async function fromFile(file: File): Promise<Source> {
  checkFileSize(file.size);
  setStatus('Reading the file.', null, true);
  let bytes: ArrayBuffer;
  try {
    bytes = await file.arrayBuffer();
  } catch {
    throw new DecodeError(
      'unreadable',
      'The browser could not read that file. It may be too large to hold in memory, or it ' +
        'may have been moved since you chose it.',
    );
  }
  setStatus(
    'Decoding. The browser does this in one go and does not say how far along it is.',
    null,
    true,
  );
  const { buffer, sniffed, resampledFrom } = await decode(bytes);

  const notes: string[] = [];
  if (resampledFrom !== undefined) {
    notes.push(
      (resampledFrom === null
        ? 'I could not read a sample rate from this file\u2019s header, so the browser decoded ' +
          `it at ${FALLBACK_RATE} Hz. If the file is at another rate, the browser resampled it first. `
        : `The file is at ${resampledFrom} Hz, which this page cannot measure directly in this ` +
          `browser, so the browser resampled it to ${FALLBACK_RATE} Hz first. `) +
        'Loudness is barely affected by that. True peak can move by a few tenths of a dB.',
    );
  }
  if (!sniffed) {
    notes.push('I did not recognise the container; the browser decoded it anyway.');
  }
  // A lossless header states its length. A browser handed a damaged file tends
  // to return whatever it managed to decode and say nothing.
  if (sniffed?.frames && !sniffed.framesEstimated && sniffed.sampleRate) {
    const promised = sniffed.frames / sniffed.sampleRate;
    const got = buffer.duration;
    if (got < promised / 2) {
      throw new DecodeError(
        'corrupt_file',
        `The header says this file holds ${clock(promised)} of audio, and the browser could ` +
          `decode ${got < 1 ? 'almost none' : `only ${clock(got)}`} of it. It is damaged or cut ` +
          'short, so I have not measured it.',
      );
    }
    if (got < promised * 0.98) {
      notes.push(
        `The header promises ${clock(promised)} of audio and the browser decoded ${clock(got)}. ` +
          'The file is cut short or damaged; this is a measurement of what decoded.',
      );
    }
  }
  return {
    name: file.name,
    format: {
      container: sniffed?.container ?? 'unrecognised container',
      encoding: sniffed?.encoding ?? 'unknown codec',
      sampleRate: buffer.sampleRate,
      // Unknown is not the same as lossy; only say "lossy" when the header says so.
      lossless: sniffed?.lossless ?? true,
    },
    sampleRate: buffer.sampleRate,
    channels: buffer.numberOfChannels,
    frames: buffer.length,
    read: (start, frames) =>
      Array.from({ length: buffer.numberOfChannels }, (_, c) => {
        const out = new Float32Array(frames);
        buffer.copyFromChannel(out, c, start);
        return out;
      }),
    notes,
  };
}

/** 24 seconds of the same synthetic master the README measures: a quiet intro, then loud. */
function demoSource(): Source {
  const sampleRate = 44_100;
  const signal = loudMaster(24, sampleRate).map((channel) => Float32Array.from(channel));
  return {
    name: 'Synthetic demo',
    format: {
      container: 'synthesised in this tab',
      encoding: '32-bit float',
      sampleRate,
      lossless: true,
    },
    sampleRate,
    channels: signal.length,
    frames: signal[0]!.length,
    read: (start, frames) => signal.map((channel) => channel.slice(start, start + frames)),
    notes: [
      'This is not a recording: a drum loop, a bass and a pad, generated by this page and ' +
        'pushed into a clipper. It is quiet for 15 seconds and then loud.',
    ],
  };
}

function figureItem(
  label: string,
  value: string,
  unit: string,
  exact: number | null,
  hint: string,
) {
  const item = el('div', 'figure');
  const data = el('data', 'figure-value', value);
  data.value = exact === null ? '' : String(exact);
  item.append(
    el('dt', '', label),
    el('dd', '', data, unit ? el('span', 'unit', ` ${unit}`) : ''),
    el('dd', 'hint', hint),
  );
  return item;
}

function platformList(title: string, list: readonly Outcome[]): HTMLElement {
  const section = el('section', 'platforms');
  section.append(el('h3', '', title));
  const ul = el('ul', 'platform-list');
  for (const o of list) {
    const item = el('li', 'platform');
    item.dataset.target = o.id;
    const details = el('details');
    const sources = el('p', 'sources', 'Source: ');
    o.sources.forEach((source, index) => {
      if (index > 0) sources.append('; ');
      sources.append(external(source.url, source.title));
    });
    sources.append(`. Read on ${CHECKED}.`);
    details.append(el('summary', '', `What ${o.name} says`), el('p', '', o.says), sources);
    item.append(el('h4', '', o.name), el('p', 'verdict', o.verdict), details);
    ul.append(item);
  }
  section.append(ul);
  return section;
}

function reportText(
  source: Source,
  m: Measurement,
  list: readonly Outcome[],
  notes: readonly string[],
  series: LoudnessSeries,
): string {
  return [
    source.name,
    ...measurementLines(m, source.format),
    ...(list.length === 0
      ? []
      : ['', `On delivery (targets read on ${CHECKED}):`, ...outcomeLines(list)]),
    '',
    `Over time: ${summarise(series, m)}`,
    ...(notes.length === 0 ? [] : ['', ...notes.map((note) => `Note: ${note}`)]),
    '',
    'Measured in a browser by too-loud. Levels in the file, not sound pressure at an ear.',
  ].join('\n');
}

function show(source: Source, m: Measurement, series: LoudnessSeries): void {
  const list = m.integrated === null ? [] : outcomes(m.integrated, m.truePeak);
  const notes = [...source.notes, ...measurementNotes(m, source.format)];
  const told = explain(m, list);

  const heading = el('h2', 'headline', told.headline);
  heading.id = 'result-heading';
  heading.tabIndex = -1;
  const file = el(
    'p',
    'file-line',
    el('span', 'file-name', source.name),
    ` \u00b7 ${source.format.container}, ${source.format.encoding}, ${source.format.sampleRate} Hz, ` +
      `${m.channelLayout}, ${clock(m.durationSeconds)}`,
  );

  const figures = el('dl', 'figures');
  figures.append(
    figureItem(
      'Integrated loudness',
      m.integrated === null ? 'n/a' : num(m.integrated),
      m.integrated === null ? '' : 'LUFS',
      m.integrated,
      'The whole file, quiet passages gated out.',
    ),
    figureItem(
      'Loudness range',
      m.loudnessRange === null ? 'n/a' : num(m.loudnessRange),
      m.loudnessRange === null ? '' : 'LU',
      m.loudnessRange,
      'How far apart its quiet and loud parts are.',
    ),
    figureItem(
      'True peak',
      m.truePeak === null ? 'n/a' : peakText(m.truePeak, '').trim(),
      m.truePeak === null ? '' : 'dBTP',
      m.truePeak,
      `Highest level between samples, ${oversamplingText(m)}.`,
    ),
    figureItem(
      'Sample peak',
      m.samplePeak === null ? 'n/a' : peakText(m.samplePeak, '').trim(),
      m.samplePeak === null ? '' : 'dBFS',
      m.samplePeak,
      'Highest sample in the file.',
    ),
  );
  const lesser = el(
    'p',
    'lesser',
    `Loudest 3 seconds ${orDash(m.maxShortTerm, 'LUFS')}. Loudest 0.4 seconds ${orDash(m.maxMomentary, 'LUFS')}.`,
  );

  const meaning = el('section', 'meaning');
  meaning.append(el('h3', '', 'What this means'), ...told.paragraphs.map((p) => el('p', '', p)));

  const chartHost = el('div', 'chart-host');
  const over = el('section', 'over-time');
  over.append(el('h3', '', 'Over time'), chartHost);

  const parts: HTMLElement[] = [heading, file, figures, lesser, meaning];
  if (list.length > 0) {
    const delivery = el('section', 'delivery');
    delivery.append(
      el('h3', 'section-title', 'What each service does with it'),
      platformList(
        'Streaming',
        list.filter((o) => o.kind !== 'spec'),
      ),
      platformList(
        'Delivery specifications',
        list.filter((o) => o.kind === 'spec'),
      ),
    );
    parts.push(delivery);
  }
  parts.push(over);
  if (notes.length > 0) {
    const section = el('section', 'notes');
    const ul = el('ul');
    for (const note of notes) ul.append(el('li', '', note));
    section.append(el('h3', '', 'Notes'), ul);
    parts.push(section);
  }

  const copy = el('button', 'button', 'Copy as text');
  copy.type = 'button';
  copy.id = 'copy';
  const copied = el('span', 'copied');
  copied.setAttribute('role', 'status');
  const text = reportText(source, m, list, notes, series);
  const plain = el('textarea', 'report-text');
  plain.readOnly = true;
  plain.value = text;
  plain.rows = Math.min(30, text.split('\n').length + 1);
  plain.setAttribute('aria-label', 'The result as plain text');
  plain.hidden = true;
  copy.addEventListener('click', () => {
    const done = (): void => {
      copied.textContent = 'Copied.';
    };
    // Without clipboard access (an insecure origin, an old browser), show the text to select.
    const fallback = (): void => {
      plain.hidden = false;
      plain.focus();
      plain.select();
      copied.textContent = 'Could not reach the clipboard. The text is selected below.';
    };
    // The types say the clipboard is always there. On an insecure origin it is not.
    const clipboard = navigator.clipboard as Clipboard | undefined;
    if (clipboard) clipboard.writeText(text).then(done, fallback);
    else fallback();
  });
  const actions = el('div', 'actions', copy, copied);
  parts.push(actions, plain);

  result.replaceChildren(...parts);
  result.hidden = false;
  if (m.integrated !== null) {
    renderChart(chartHost, series, m, list.find((o) => o.id === 'spotify')?.targetLufs ?? -14);
  } else {
    over.hidden = true;
  }
  statusBox.hidden = true;
  announce.textContent = `Measured. ${told.headline}`;
  heading.focus();
}

async function run(make: () => Promise<Source> | Source): Promise<void> {
  const mine = ++job;
  statusBox.classList.remove('error');
  result.hidden = true;
  announce.textContent = '';
  try {
    const source = await make();
    if (mine !== job) return;
    setStatus('Measuring.', 0, true);
    const { measurement, series } = await measure(source, mine);
    if (mine !== job) return;
    show(source, measurement, series);
  } catch (error) {
    if (mine !== job) return;
    // What went wrong is for the console; what to do about it is for the page.
    if (!(error instanceof DecodeError)) console.error(error);
    fail(
      error instanceof DecodeError
        ? error.message
        : 'Something went wrong on this page, not in your file. Reloading may help.',
    );
  } finally {
    if (mine === job) document.body.classList.remove('busy');
  }
}

fileInput.addEventListener('change', () => {
  const file = fileInput.files?.[0];
  if (file) void run(() => fromFile(file));
  // So that choosing the same file again still fires a change.
  fileInput.value = '';
});

demoButton.addEventListener('click', () => {
  setStatus('Generating 24 seconds of audio.', null, true);
  // Let the status paint before the synthesis holds the thread for a moment.
  setTimeout(() => void run(demoSource), 30);
});

cancelButton.addEventListener('click', () => {
  job++;
  setStatus('Stopped.', null, false);
  announce.textContent = 'Stopped.';
});

// A file dropped anywhere on the page counts.
let depth = 0;
const hasFiles = (event: DragEvent): boolean =>
  Array.from(event.dataTransfer?.types ?? []).includes('Files');
window.addEventListener('dragenter', (event) => {
  if (!hasFiles(event)) return;
  depth++;
  document.body.classList.add('dragging');
});
window.addEventListener('dragleave', () => {
  depth = Math.max(0, depth - 1);
  if (depth === 0) document.body.classList.remove('dragging');
});
window.addEventListener('dragover', (event) => {
  if (hasFiles(event)) event.preventDefault();
});
window.addEventListener('drop', (event) => {
  if (!hasFiles(event)) return;
  event.preventDefault();
  depth = 0;
  document.body.classList.remove('dragging');
  const file = event.dataTransfer?.files[0];
  if (file) void run(() => fromFile(file));
});
