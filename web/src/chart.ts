/**
 * Loudness over time, drawn as SVG by hand. Two lines on one axis: short-term
 * (3 s) and momentary (0.4 s), with the integrated figure ruled across.
 *
 * The picture is not the only way in. A sentence under it says what it shows,
 * a slider moves a reading along it from the keyboard, and the same values
 * are in a table.
 */
import type { LoudnessSeries, Measurement } from '../../src/dsp/analyzer.ts';
import { clock, num } from '../../src/report.ts';
import {
  audible,
  endOf,
  extremes,
  lufs,
  MOMENTARY_HOPS,
  peakIn,
  SHORT_TERM_HOPS,
  summarise,
  tabulate,
} from './curve.ts';

const SVG = 'http://www.w3.org/2000/svg';

function svg(name: string, attributes: Record<string, string | number> = {}): SVGElement {
  const node = document.createElementNS(SVG, name);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, String(value));
  return node;
}

function html<K extends keyof HTMLElementTagNameMap>(
  name: K,
  className = '',
  text = '',
): HTMLElementTagNameMap[K] {
  const node = document.createElement(name);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

interface Scale {
  width: number;
  height: number;
  left: number;
  right: number;
  top: number;
  bottom: number;
  seconds: number;
  high: number;
  low: number;
}

const x = (s: Scale, t: number): number => s.left + (t / s.seconds) * (s.width - s.left - s.right);
const y = (s: Scale, v: number): number =>
  s.top +
  ((s.high - Math.max(s.low, Math.min(s.high, v))) / (s.high - s.low)) *
    (s.height - s.top - s.bottom);

/** One point per pixel column, the loudest in it; a gap where there is only silence. */
function path(values: Float32Array, hops: number, hop: number, s: Scale): string {
  const columns = Math.max(1, Math.floor(s.width - s.left - s.right));
  const perColumn = Math.max(1, (s.seconds / hop / columns) | 0);
  let d = '';
  let pen = false;
  for (let i = 0; i < values.length; i += perColumn) {
    const v = peakIn(values, i, i + perColumn);
    if (v === null) {
      pen = false;
      continue;
    }
    const at = endOf(i + (perColumn - 1) / 2, hops, hop);
    d += `${pen ? 'L' : 'M'}${x(s, at).toFixed(1)} ${y(s, v).toFixed(1)}`;
    pen = true;
  }
  return d;
}

function timeTicks(seconds: number, width: number): number[] {
  const steps = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200];
  const want = Math.max(2, Math.floor(width / 90));
  const step = steps.find((s) => seconds / s <= want) ?? 14_400;
  const ticks = [];
  for (let t = 0; t <= seconds + 1e-9; t += step) ticks.push(t);
  return ticks;
}

export function renderChart(
  host: HTMLElement,
  series: LoudnessSeries,
  m: Measurement,
  referenceLufs: number,
): void {
  const hop = series.hopSeconds;
  const seconds = Math.max(m.durationSeconds, hop);
  const momentary = extremes(series.momentary, MOMENTARY_HOPS, hop);
  const shortTerm = extremes(series.shortTerm, SHORT_TERM_HOPS, hop);

  const figure = html('figure', 'chart');
  const caption = html('figcaption', 'chart-caption');
  const legend = html('ul', 'legend');
  for (const [key, label] of [
    ['short-term', 'Short-term, 3 s'],
    ['momentary', 'Momentary, 0.4 s'],
  ] as const) {
    const item = html('li');
    item.append(html('span', `key key-${key}`), label);
    legend.append(item);
  }
  caption.append(html('span', 'chart-title', 'Loudness over time, LUFS'), legend);
  figure.append(caption);

  const summary = summarise(series, m);
  const picture = svg('svg', {
    class: 'plot',
    role: 'img',
    'aria-label': 'Chart of loudness over time',
    'aria-describedby': 'chart-summary',
  });
  figure.append(picture);

  if (!momentary) {
    host.replaceChildren(html('p', 'chart-summary', summary));
    return;
  }

  // Top of the axis: the loudest moment, rounded up to a gridline. Bottom: the
  // quietest three seconds, but never more than 42 LU of paper.
  const step = 6;
  const high = Math.ceil(Math.max(momentary.high, referenceLufs) / step) * step;
  const floor = Math.floor(((shortTerm ?? momentary).low - 1) / step) * step;
  const low = Math.max(Math.min(floor, high - 3 * step), high - 7 * step);

  const crosshair = svg('g', { class: 'crosshair', visibility: 'hidden' });
  const hairline = svg('line');
  const dotS = svg('circle', { r: 4, class: 'dot dot-short-term' });
  const dotM = svg('circle', { r: 4, class: 'dot dot-momentary' });
  crosshair.append(hairline, dotM, dotS);

  let scale: Scale | null = null;
  const draw = (): void => {
    const width = Math.max(240, Math.floor(picture.getBoundingClientRect().width));
    const height = width < 480 ? 200 : 260;
    const s: Scale = { width, height, left: 40, right: 8, top: 14, bottom: 26, seconds, high, low };
    scale = s;
    picture.setAttribute('viewBox', `0 0 ${width} ${height}`);
    picture.setAttribute('height', String(height));
    const marks: SVGElement[] = [];

    for (let v = high; v >= low; v -= step) {
      marks.push(
        svg('line', { class: 'grid', x1: s.left, x2: width - s.right, y1: y(s, v), y2: y(s, v) }),
      );
      const label = svg('text', {
        class: 'tick',
        x: s.left - 6,
        y: y(s, v) + 4,
        'text-anchor': 'end',
      });
      label.textContent = num(v, 0);
      marks.push(label);
    }
    const ticks = timeTicks(seconds, width - s.left - s.right);
    for (const t of ticks) {
      const label = svg('text', {
        class: 'tick',
        x: x(s, t),
        y: height - 8,
        'text-anchor': t === 0 ? 'start' : 'middle',
      });
      label.textContent = clock(t);
      // The last tick may sit under the right edge; drop it instead of clipping it.
      if (x(s, t) < width - s.right - 16 || t === 0) marks.push(label);
    }

    // Both labels sit at the right-hand end. The upper line is labelled above itself and
    // the lower one below, so the two never land on each other however close the lines are.
    const rule = (value: number, className: string, text: string, above: boolean): void => {
      if (value < low || value > high) return;
      marks.push(
        svg('line', {
          class: className,
          x1: s.left,
          x2: width - s.right,
          y1: y(s, value),
          y2: y(s, value),
        }),
      );
      const label = svg('text', {
        class: `rule-label ${className}-label`,
        x: width - s.right - 4,
        y: y(s, value) + (above ? -5 : 13),
        'text-anchor': 'end',
      });
      label.textContent = text;
      marks.push(label);
    };
    const integratedOnTop = m.integrated !== null && m.integrated >= referenceLufs;
    rule(referenceLufs, 'reference', `Spotify plays at ${num(referenceLufs, 0)}`, !integratedOnTop);
    if (m.integrated !== null) {
      rule(m.integrated, 'integrated', `Integrated ${num(m.integrated)}`, integratedOnTop);
    }

    marks.push(
      svg('path', {
        class: 'line line-momentary',
        d: path(series.momentary, MOMENTARY_HOPS, hop, s),
      }),
      svg('path', {
        class: 'line line-short-term',
        d: path(series.shortTerm, SHORT_TERM_HOPS, hop, s),
      }),
    );
    picture.replaceChildren(...marks, crosshair);
    place();
  };

  // The reading under the chart: one position, both series.
  const steps = 200;
  const slider = html('input', 'chart-slider');
  slider.type = 'range';
  slider.min = '0';
  slider.max = String(steps);
  slider.step = '1';
  slider.id = 'chart-position';
  const sliderLabel = html('label', 'chart-slider-label', 'Read the curve at');
  sliderLabel.htmlFor = slider.id;
  const readout = html('output', 'chart-readout');
  readout.htmlFor.add(slider.id);

  const valueAt = (values: Float32Array, hops: number, t: number): number | null => {
    const v = values[Math.round(t / hop) - hops];
    return audible(v) ? v : null;
  };
  function place(): void {
    const t = (Number(slider.value) / steps) * seconds;
    const s = valueAt(series.shortTerm, SHORT_TERM_HOPS, t);
    const mo = valueAt(series.momentary, MOMENTARY_HOPS, t);
    const text = `${clock(t)}: short-term ${lufs(s)}, momentary ${lufs(mo)}`;
    readout.textContent = text;
    slider.setAttribute('aria-valuetext', text);
    if (!scale) return;
    const at = x(scale, t);
    crosshair.setAttribute('visibility', 'visible');
    for (const [name, value] of [
      ['x1', at],
      ['x2', at],
      ['y1', scale.top],
      ['y2', scale.height - scale.bottom],
    ] as const) {
      hairline.setAttribute(name, String(value));
    }
    for (const [dot, value] of [
      [dotS, s],
      [dotM, mo],
    ] as const) {
      dot.setAttribute('visibility', value === null ? 'hidden' : 'inherit');
      dot.setAttribute('cx', String(at));
      dot.setAttribute('cy', String(y(scale, value ?? low)));
    }
  }
  slider.value = String(Math.round(((shortTerm ?? momentary).highAt / seconds) * steps));
  slider.addEventListener('input', place);
  const follow = (event: PointerEvent): void => {
    if (!scale) return;
    const box = picture.getBoundingClientRect();
    const fraction =
      (event.clientX - box.left - scale.left) / (box.width - scale.left - scale.right);
    slider.value = String(Math.round(Math.max(0, Math.min(1, fraction)) * steps));
    place();
  };
  picture.addEventListener('pointermove', follow);
  picture.addEventListener('pointerdown', follow);

  const reading = html('div', 'chart-reading');
  reading.append(sliderLabel, slider, readout);
  const described = html('p', 'chart-summary', summary);
  described.id = 'chart-summary';
  figure.append(reading, described);

  const details = html('details', 'chart-table');
  details.append(html('summary', '', 'The same curve as a table'));
  const table = html('table');
  const head = html('tr');
  for (const title of ['Time', 'Short-term max, LUFS', 'Momentary max, LUFS']) {
    const cell = html('th', '', title);
    cell.scope = 'col';
    head.append(cell);
  }
  const thead = html('thead');
  thead.append(head);
  const tbody = html('tbody');
  for (const row of tabulate(series)) {
    const tr = html('tr');
    const time = html('th', '', `${clock(row.from)} to ${clock(row.to)}`);
    time.scope = 'row';
    tr.append(
      time,
      html('td', '', row.shortTerm === null ? 'n/a' : num(row.shortTerm)),
      html('td', '', row.momentary === null ? 'n/a' : num(row.momentary)),
    );
    tbody.append(tr);
  }
  table.append(thead, tbody);
  details.append(table);
  figure.append(details);

  host.replaceChildren(figure);
  draw();
  if ('ResizeObserver' in globalThis) {
    let last = 0;
    new ResizeObserver(() => {
      const width = Math.floor(picture.getBoundingClientRect().width);
      if (width !== last && width > 0) {
        last = width;
        draw();
      }
    }).observe(figure);
  }
}
