/**
 * The listening-time calculator: a level and a duration in, a dose out. The
 * arithmetic is src/exposure.ts, the file the MCP server's noise_dose and
 * listening_time tools use.
 */
import {
  dailyDose,
  type DailyStandard,
  EXPLAIN_DIFFERENCE,
  formatMinutes,
  NIOSH,
  OSHA,
  permittedMinutes,
  timeWeightedAverage,
  weeklyDose,
  weeklyPermittedMinutes,
} from '../../src/exposure.ts';
import { ceilingNotes, NOT_MEDICAL, num, percent } from '../../src/report.ts';
import { byId, el } from './dom.ts';

const form = byId<HTMLFormElement>('dose-form');
const level = byId<HTMLInputElement>('level');
const hours = byId<HTMLInputElement>('hours');
const minutes = byId<HTMLInputElement>('minutes');
const levelError = byId('level-error');
const durationError = byId('duration-error');
const result = byId('dose-result');

byId('why-differ').textContent = EXPLAIN_DIFFERENCE;

function complain(box: HTMLElement, inputs: HTMLInputElement[], message: string): void {
  box.textContent = message;
  box.hidden = message === '';
  for (const input of inputs) {
    if (message) input.setAttribute('aria-invalid', 'true');
    else input.removeAttribute('aria-invalid');
  }
}

function card(
  title: string,
  rule: string,
  dose: string,
  doseExact: number,
  lines: string[],
): HTMLElement {
  const item = el('div', 'figure');
  const data = el('data', 'figure-value', dose);
  data.value = String(doseExact);
  item.append(el('dt', '', title), el('dd', '', data), el('dd', 'hint', rule));
  for (const line of lines) item.append(el('dd', 'hint', line));
  return item;
}

function daily(standard: DailyStandard, levelDba: number, total: number): HTMLElement {
  const dose = dailyDose(standard, [{ levelDba, minutes: total }]);
  const twa = timeWeightedAverage(standard, dose);
  const counts = levelDba >= standard.thresholdLevel;
  const over = levelDba > standard.ceilingLevel;
  const allowed = counts
    ? over
      ? standard.id === 'niosh'
        ? 'Not permitted for any duration.'
        : 'Above 115 dBA, where OSHA\u2019s table stops.'
      : `${formatMinutes(permittedMinutes(standard, levelDba))} a day allowed at this level.`
    : 'Under 80 dBA: not counted.';
  return card(
    standard.id === 'niosh' ? 'NIOSH daily dose' : 'OSHA daily dose',
    standard.id === 'niosh'
      ? '85 dBA for 8 hours, halved every 3 dB. A recommendation.'
      : '90 dBA for 8 hours, halved every 5 dB. The US legal limit.',
    percent(dose),
    dose,
    [allowed, ...(twa === null ? [] : [`Same as 8 hours at ${num(twa)} dBA.`])],
  );
}

function update(): void {
  const levelDba = level.valueAsNumber;
  const h = hours.value === '' ? 0 : hours.valueAsNumber;
  const m = minutes.value === '' ? 0 : minutes.valueAsNumber;
  const total = h * 60 + m;

  const levelOk = Number.isFinite(levelDba) && levelDba >= 40 && levelDba <= 150;
  complain(levelError, [level], levelOk ? '' : 'Give a level between 40 and 150 dBA.');
  const durationOk = Number.isFinite(total) && h >= 0 && m >= 0 && total > 0 && total <= 10_080;
  complain(
    durationError,
    [hours, minutes],
    durationOk ? '' : 'Give a duration longer than nothing and no longer than a week.',
  );
  if (!levelOk || !durationOk) {
    result.replaceChildren();
    return;
  }

  const segment = [{ levelDba, minutes: total }];
  const niosh = dailyDose(NIOSH, segment);
  const osha = dailyDose(OSHA, segment);
  const who = weeklyDose(segment);

  let headline: string;
  if (levelDba < NIOSH.thresholdLevel) {
    headline = 'Under 80 dBA, neither daily limit counts it.';
  } else if (niosh > 100 && osha <= 100) {
    headline = 'Over the NIOSH limit and legal under OSHA. Both statements are true.';
  } else if (niosh > 100) {
    headline = 'Over both daily limits.';
  } else {
    headline = 'Inside both daily limits.';
  }
  const heading = el('h2', 'headline', headline);
  heading.id = 'dose-heading';

  const figures = el('dl', 'figures');
  figures.append(
    daily(NIOSH, levelDba, total),
    daily(OSHA, levelDba, total),
    card(
      'WHO-ITU weekly allowance',
      '80 dBA for 40 hours a week. Written for personal audio.',
      percent(who),
      who,
      [`${formatMinutes(weeklyPermittedMinutes(levelDba))} a week allowed at this level.`],
    ),
  );

  const said = el(
    'p',
    'file-line',
    `${num(levelDba, levelDba % 1 === 0 ? 0 : 1)} dBA for ${formatMinutes(total)}.`,
  );
  const notes = el('ul', 'dose-notes');
  for (const note of [...ceilingNotes([levelDba]), NOT_MEDICAL]) notes.append(el('li', '', note));
  result.replaceChildren(heading, said, figures, notes);
}

form.addEventListener('input', update);
form.addEventListener('submit', (event) => {
  event.preventDefault();
});
update();
