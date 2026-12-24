import { readFileSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { type AnalyzeLimits, type FileMeasurement, measureFile } from './analyze.ts';
import type { OpenOptions } from './audio/open.ts';
import { UserError } from './audio/types.ts';
import {
  CALIBRATED_ASSUMPTIONS,
  type Calibration,
  resolveCalibration,
  UNCALIBRATED_NOTE,
} from './calibration.ts';
import { DoseLog, localDay, type LogEntry, recentDays } from './doselog.ts';
import {
  dailyDose,
  equivalentLevel,
  EXPLAIN_DIFFERENCE,
  formatMinutes,
  NIOSH,
  OSHA,
  permittedMinutes,
  remainingMinutes,
  type Segment,
  timeWeightedAverage,
  weeklyDose,
  weeklyPermittedMinutes,
} from './exposure.ts';
import { CHECKED, type Outcome, outcomes, TARGETS } from './targets.ts';

export const SERVER_NAME = 'too-loud';
/** Read from package.json, one directory up from both src/ and dist/, so there is one place to bump. */
export const SERVER_VERSION = (
  JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
    version: string;
  }
).version;

export interface ServerConfig {
  open: OpenOptions;
  limits: AnalyzeLimits;
  dataDir: string;
  /** Injected so tests can pin the date. */
  now?: () => Date;
  /** Injected so tests can watch a measurement being cancelled. */
  measure?: typeof measureFile;
}

const NOT_MEDICAL =
  'This is arithmetic from published exposure limits, not a medical device and not advice ' +
  'about your hearing.';

const INSTRUCTIONS =
  'Measures the loudness of local audio files (ITU-R BS.1770 / EBU R 128) and does ' +
  'noise-exposure arithmetic (NIOSH, OSHA, WHO-ITU). A file\u2019s LUFS is a digital level, ' +
  'not sound pressure at an ear: only quote dB SPL or a dose for a file when the user has ' +
  `supplied a calibration, and say it is an estimate. ${NOT_MEDICAL}`;

// ---------------------------------------------------------------------------
// Formatting

const MINUS = '\u2212';
const num = (value: number, digits = 1): string =>
  `${value < 0 ? MINUS : ''}${Math.abs(value).toFixed(digits)}`;
const orDash = (value: number | null, unit: string, digits = 1): string =>
  value === null ? 'n/a' : `${num(value, digits)} ${unit}`;
/** Peaks carry an explicit sign: over full scale is the case worth noticing. */
const peakText = (value: number | null, unit: string): string =>
  value === null ? 'n/a' : `${value > 0 ? '+' : ''}${num(value, 2)} ${unit}`;
const round = (value: number, digits = 2): number => {
  const f = 10 ** digits;
  const r = Math.round(value * f) / f;
  return Object.is(r, -0) ? 0 : r;
};
const roundOrNull = (value: number | null, digits = 2): number | null =>
  value === null ? null : round(value, digits);
const percent = (value: number): string =>
  value >= 1000
    ? `${Math.round(value).toLocaleString('en-US')}%`
    : `${num(value, value < 10 ? 1 : 0)}%`;

function clock(seconds: number): string {
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number): string => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

/** What the model is told when the server itself is at fault. The exception goes to stderr. */
export const INTERNAL_ERROR_TEXT =
  'Something went wrong inside the server. The details are in its log (stderr), not here. ' +
  'Trying again with the same arguments is unlikely to help. [internal_error]';

type Failure = { content: { type: 'text'; text: string }[]; isError: true };

const CANCELLED: Failure = { content: [{ type: 'text', text: 'Cancelled.' }], isError: true };

/** Whether the request this handler context belongs to has been cancelled by the client. */
function requestCancelled(context: unknown): boolean {
  const signal = (context as { mcpReq?: { signal?: AbortSignal } } | undefined)?.mcpReq?.signal;
  return signal?.aborted === true;
}

/**
 * Two kinds of failure. A UserError is one the user can do something about
 * (no such file, not audio, a log that cannot be written): its sentence was
 * written for them and passes through with its code. Anything else is a bug or
 * the machine misbehaving. Its message is whatever the exception said,
 * `EACCES: permission denied, open '/Users/...'` or `Cannot read properties of
 * undefined`: no use to the model and not something to put in a transcript. It
 * is logged in full to stderr, and the model is told only that the server failed.
 */
function failure(tool: string, error: unknown): Failure {
  if (error instanceof UserError) {
    return { content: [{ type: 'text', text: `${error.message} [${error.code}]` }], isError: true };
  }
  if (error instanceof Error && error.name === 'AbortError') return CANCELLED;
  console.error(`${SERVER_NAME}: unexpected error in ${tool}:`, error);
  return { content: [{ type: 'text', text: INTERNAL_ERROR_TEXT }], isError: true };
}

/**
 * Wraps a tool handler so nothing it throws reaches the SDK, which would hand
 * the exception's message to the model as it stands.
 */
function guarded<A extends unknown[], R>(
  tool: string,
  handler: (...args: A) => R | Promise<R>,
): (...args: A) => Promise<R | Failure> {
  return async (...args) => {
    try {
      return await handler(...args);
    } catch (error) {
      // A cancelled request is not a fault. The SDK aborts with a reason that
      // is not always an AbortError (it has been a plain string), so ask the
      // request's own signal instead of judging by what was thrown.
      if (requestCancelled(args[1])) return CANCELLED;
      return failure(tool, error);
    }
  };
}

// ---------------------------------------------------------------------------
// Schemas
//
// Every input is a strict object, nested ones too. With z.object a parameter
// the schema does not know is dropped in silence: `lable` for `label` logged an
// unlabelled entry and reported success. A strict object publishes
// `additionalProperties: false`, and the SDK refuses the call with an isError
// result that names the key, before any handler runs.

const levelDba = z
  .number()
  .min(0)
  .max(194)
  .describe('A-weighted sound level at the ear, dBA. A measured or estimated SPL, not LUFS.');
const minutes = z.number().positive().max(10_080).describe('Duration in minutes.');

const targetIds = z
  .array(z.string())
  .max(TARGETS.length)
  .optional()
  .describe(
    `Limit the comparison to these targets. Known ids: ${TARGETS.map((t) => t.id).join(', ')}. ` +
      'Omit for all of them.',
  );

const calibrationInput = z
  .strictObject({
    spl_at_full_scale_db: z
      .number()
      .optional()
      .describe(
        'dB SPL at the ear produced by a 0 dBFS 1 kHz sine at the volume setting in use. ' +
          'The one number that ties digital level to sound pressure.',
      ),
    sensitivity_db_spl_per_volt: z
      .number()
      .optional()
      .describe('Headphone sensitivity in dB SPL per volt RMS at 1 kHz.'),
    sensitivity_db_spl_per_mw: z
      .number()
      .optional()
      .describe('Headphone sensitivity in dB SPL per milliwatt; needs impedance_ohms.'),
    impedance_ohms: z.number().positive().optional().describe('Headphone impedance in ohms.'),
    source_vrms_at_full_scale: z
      .number()
      .positive()
      .optional()
      .describe('Output of the source in volts RMS for a 0 dBFS sine at full volume.'),
    volume_db: z
      .number()
      .max(24)
      .optional()
      .describe('Volume setting relative to the above, in dB. Negative means turned down.'),
  })
  .describe(
    'How loud full scale is on the playback chain. Supply spl_at_full_scale_db, or a ' +
      'sensitivity plus source_vrms_at_full_scale. Without it no sound pressure is estimated.',
  );

const sourceOut = z.object({ title: z.string(), url: z.string() });

const outcomeOut = z.object({
  id: z.string(),
  name: z.string(),
  kind: z.enum(['normalization', 'spec', 'unpublished']),
  target_lufs: z.number().nullable(),
  gain_db: z.number().nullable(),
  resulting_lufs: z.number().nullable(),
  within_tolerance: z.boolean().nullable(),
  true_peak_ok: z.boolean().nullable(),
  verdict: z.string(),
  publisher_says: z.string(),
  sources: z.array(sourceOut),
});

const dailyOut = z.object({
  dose_percent: z.number().describe('Share of the daily limit used; 100 is the limit.'),
  twa_dba: z.number().nullable().describe('Equivalent steady 8-hour level, dBA.'),
  permitted: z.string().nullable(),
});

const exposureOut = z.object({
  niosh: dailyOut,
  osha: dailyOut,
  who_weekly_percent: z
    .number()
    .describe('Share of the WHO-ITU weekly allowance (80 dBA for 40 h) this represents.'),
});

function toOutcome(o: Outcome): z.infer<typeof outcomeOut> {
  return {
    id: o.id,
    name: o.name,
    kind: o.kind,
    target_lufs: o.targetLufs,
    gain_db: roundOrNull(o.gainDb),
    resulting_lufs: roundOrNull(o.resultingLufs),
    within_tolerance: o.withinTolerance,
    true_peak_ok: o.truePeakOk,
    verdict: o.verdict,
    publisher_says: o.says,
    sources: o.sources,
  };
}

function outcomeLines(list: Outcome[]): string[] {
  const width = Math.max(...list.map((o) => o.name.length));
  return list.map((o) => `  ${o.name.padEnd(width)}  ${o.verdict}`);
}

function exposureOf(segments: readonly Segment[]): z.infer<typeof exposureOut> {
  const daily = (standard: typeof NIOSH): z.infer<typeof dailyOut> => {
    const dose = dailyDose(standard, segments);
    return {
      dose_percent: round(dose, 1),
      twa_dba: roundOrNull(timeWeightedAverage(standard, dose), 1),
      permitted: null,
    };
  };
  return {
    niosh: daily(NIOSH),
    osha: daily(OSHA),
    who_weekly_percent: round(weeklyDose(segments), 1),
  };
}

function ceilingNotes(levels: readonly number[]): string[] {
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

// ---------------------------------------------------------------------------

export function createServer(config: ServerConfig): McpServer {
  const now = config.now ?? ((): Date => new Date());
  const measure = config.measure ?? measureFile;
  const log = new DoseLog(config.dataDir);
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { instructions: INSTRUCTIONS, maxToolInputElements: 2000 },
  );

  // -- measure_loudness -----------------------------------------------------

  server.registerTool(
    'measure_loudness',
    {
      title: 'Measure loudness of an audio file',
      description:
        'Measure a local audio file per ITU-R BS.1770-5 / EBU R 128: integrated loudness ' +
        '(LUFS), loudness range, maximum short-term and momentary loudness, true peak. ' +
        'Reports what each delivery target would do to it. WAV, AIFF and FLAC are decoded ' +
        'natively; other formats need ffmpeg installed. Results are digital levels. An ' +
        'estimate of sound pressure and noise dose is added only when a calibration is given.',
      inputSchema: z.strictObject({
        path: z.string().min(1).max(4096).describe('Absolute path to a local audio file.'),
        targets: targetIds,
        calibration: calibrationInput.optional(),
        true_peak: z
          .enum(['bs1770', 'precise'])
          .default('bs1770')
          .describe(
            'Which interpolator estimates true peak. "bs1770" is the filter printed in ' +
              'BS.1770-5 Annex 2 and the one to quote against a spec. "precise" is a longer ' +
              'filter at twice the oversampling: closer to the real peak, slower, and not ' +
              'the standard\u2019s. Use it when a file sits within a few tenths of a dB of a limit.',
          ),
      }),
      outputSchema: z.object({
        file: z.object({
          path: z.string(),
          container: z.string(),
          encoding: z.string(),
          decoder: z.enum(['native', 'ffmpeg']),
          lossless: z.boolean(),
          sample_rate_hz: z.number(),
          channels: z.number(),
          channel_layout: z.string(),
          bits_per_sample: z.number().nullable(),
          duration_seconds: z.number(),
        }),
        loudness: z.object({
          integrated_lufs: z.number().nullable(),
          loudness_range_lu: z.number().nullable(),
          max_short_term_lufs: z.number().nullable(),
          max_momentary_lufs: z.number().nullable(),
          true_peak_dbtp: z.number().nullable(),
          true_peak_method: z
            .enum(['bs1770', 'precise'])
            .describe(
              'The interpolator behind true_peak_dbtp: BS.1770-5 Annex 2, or the alternative.',
            ),
          true_peak_oversampling: z.number().describe('Oversampling factor the estimate used.'),
          sample_peak_dbfs: z.number().nullable(),
          peak_to_loudness_ratio_lu: z.number().nullable(),
        }),
        a_weighted_level_dbfs: z
          .array(z.number().nullable())
          .describe(
            'A-weighted RMS level of each channel over the whole file, in dB relative to a ' +
              'full-scale sine. Still a digital level.',
          ),
        targets: z.array(outcomeOut),
        sound_pressure: z.object({
          calibrated: z.boolean(),
          note: z.string(),
          spl_at_full_scale_db: z.number().nullable(),
          derivation: z.string().nullable(),
          estimated_level_dba: z
            .number()
            .nullable()
            .describe('Estimated A-weighted level at the louder ear, dBA.'),
          per_play: exposureOut.nullable(),
          assumptions: z.array(z.string()),
        }),
        notes: z.array(z.string()),
        remark: z.string().nullable(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    guarded('measure_loudness', async ({ path, targets, calibration, true_peak }, ctx) => {
      const unknown = (targets ?? []).filter((id) => !TARGETS.some((t) => t.id === id));
      if (unknown.length > 0) {
        throw new UserError(
          'unknown_target',
          `Unknown target id: ${unknown.join(', ')}. Known: ${TARGETS.map((t) => t.id).join(', ')}.`,
        );
      }
      // Resolve the calibration first: a bad one should fail before the decode, not after.
      const resolved = calibration ? resolveCalibration(calibration) : null;
      const measured = await measure(path, config.open, config.limits, ctx.mcpReq.signal, {
        truePeakMode: true_peak,
      });
      return measurementResult(measured, targets, resolved);
    }),
  );

  // -- compare_targets ------------------------------------------------------

  server.registerTool(
    'compare_targets',
    {
      title: 'Compare a loudness figure against delivery targets',
      description:
        'Given an integrated loudness (and optionally a true peak) you already have, report ' +
        'what each streaming platform or broadcast spec would do with it: gain applied, ' +
        'resulting level, tolerance and true-peak verdicts. Each entry quotes its publisher ' +
        'and links the source; platforms that publish no figure are listed as such. Use when ' +
        'there is a LUFS figure but no file to measure. For a file, call measure_loudness, ' +
        'which includes this comparison.',
      inputSchema: z.strictObject({
        integrated_lufs: z.number().min(-70).max(5).describe('Integrated loudness, LUFS.'),
        true_peak_dbtp: z.number().min(-70).max(12).optional().describe('Maximum true peak, dBTP.'),
        targets: targetIds,
      }),
      outputSchema: z.object({
        targets: z.array(outcomeOut),
        sources_checked: z.string().describe('Date the published figures were last read.'),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    guarded('compare_targets', ({ integrated_lufs, true_peak_dbtp, targets }) => {
      const list = outcomes(integrated_lufs, true_peak_dbtp ?? null, targets);
      if (list.length === 0) {
        throw new UserError(
          'unknown_target',
          `No such target. Known: ${TARGETS.map((t) => t.id).join(', ')}.`,
        );
      }
      const text = [
        `${num(integrated_lufs)} LUFS` +
          (true_peak_dbtp === undefined ? '' : `, true peak ${num(true_peak_dbtp)} dBTP`) +
          ':',
        ...outcomeLines(list),
        `Figures read from each publisher on ${CHECKED}.`,
      ].join('\n');
      return {
        content: [{ type: 'text', text }],
        structuredContent: { targets: list.map(toOutcome), sources_checked: CHECKED },
      };
    }),
  );

  // -- listening_time -------------------------------------------------------

  server.registerTool(
    'listening_time',
    {
      title: 'Permitted listening time at a level',
      description:
        'How long a steady A-weighted sound level may be listened to: per day under the ' +
        'NIOSH recommended limit (85 dBA for 8 h, 3 dB exchange) and the OSHA permissible ' +
        'limit (90 dBA for 8 h, 5 dB exchange), and per week under the WHO-ITU safe listening ' +
        'allowance. The level is sound pressure in dBA, not LUFS.',
      inputSchema: z.strictObject({ level_dba: levelDba }),
      outputSchema: z.object({
        level_dba: z.number(),
        niosh_minutes_per_day: z.number().nullable(),
        osha_minutes_per_day: z.number().nullable(),
        who_minutes_per_week: z.number(),
        who_sensitive_minutes_per_week: z.number(),
        why_they_differ: z.string(),
        notes: z.array(z.string()),
        remark: z.string().nullable(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    guarded('listening_time', ({ level_dba }) => {
      const counts = level_dba >= NIOSH.thresholdLevel;
      const niosh =
        counts && level_dba <= NIOSH.ceilingLevel ? permittedMinutes(NIOSH, level_dba) : null;
      const osha =
        counts && level_dba <= OSHA.ceilingLevel ? permittedMinutes(OSHA, level_dba) : null;
      const who = weeklyPermittedMinutes(level_dba, 'adult');
      const whoSensitive = weeklyPermittedMinutes(level_dba, 'sensitive');
      const notes = ceilingNotes([level_dba]);
      const remark =
        niosh !== null && osha !== null && level_dba >= 94
          ? `OSHA allows ${num(osha / niosh, 0)} times as long as NIOSH at this level.`
          : null;

      const text = [
        `At ${num(level_dba, level_dba % 1 === 0 ? 0 : 1)} dBA:`,
        `  NIOSH (85 dBA / 8 h, 3 dB)   ${niosh === null ? (counts ? 'not permitted' : 'no limit: under 80 dBA') : `${formatMinutes(niosh)} per day`}`,
        `  OSHA  (90 dBA / 8 h, 5 dB)   ${osha === null ? (counts ? 'off the table: above 115 dBA' : 'no limit: under 80 dBA') : `${formatMinutes(osha)} per day`}`,
        `  WHO-ITU (80 dBA / 40 h)      ${formatMinutes(who)} per week`,
        ...notes,
        ...(remark === null ? [] : [remark]),
        NOT_MEDICAL,
      ].join('\n');

      return {
        content: [{ type: 'text', text }],
        structuredContent: {
          level_dba,
          niosh_minutes_per_day: roundOrNull(niosh),
          osha_minutes_per_day: roundOrNull(osha),
          who_minutes_per_week: round(who),
          who_sensitive_minutes_per_week: round(whoSensitive),
          why_they_differ: EXPLAIN_DIFFERENCE,
          notes,
          remark,
        },
      };
    }),
  );

  // -- noise_dose -----------------------------------------------------------

  const segmentIn = z.strictObject({
    level_dba: levelDba,
    minutes,
    label: z.string().max(80).optional().describe('What this was, e.g. "rehearsal".'),
  });

  server.registerTool(
    'noise_dose',
    {
      title: 'Noise dose for a listening session',
      description:
        'Add up a session described as segments of level (dBA) and duration. Returns the ' +
        'NIOSH daily dose, the OSHA daily dose for the same exposure with the reason they ' +
        'differ, the equivalent 8-hour level under each, the share of the WHO-ITU weekly ' +
        'allowance, and optionally how long is left today at a given level. Use when the ' +
        'user describes an exposure and wants it worked out. It reads and writes nothing: ' +
        'to add a session to the running log, use log_exposure.',
      inputSchema: z.strictObject({
        segments: z
          .array(segmentIn)
          .min(1)
          .max(200)
          .describe(
            'The exposure, as one entry per stretch of steady level, e.g. ' +
              '[{"level_dba": 97, "minutes": 60, "label": "rehearsal"}]. Order does not matter.',
          ),
        then_level_dba: levelDba
          .optional()
          .describe('If given, also report how long is left today at this level.'),
      }),
      outputSchema: z.object({
        total_minutes: z.number(),
        equivalent_level_dba: z.number().nullable(),
        exposure: exposureOut,
        remaining: z
          .object({
            level_dba: z.number(),
            niosh_minutes: z.number().nullable(),
            osha_minutes: z.number().nullable(),
          })
          .nullable(),
        why_they_differ: z.string(),
        notes: z.array(z.string()),
        remark: z.string().nullable(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    guarded('noise_dose', ({ segments, then_level_dba }) => {
      const list: Segment[] = segments.map((s) => ({ levelDba: s.level_dba, minutes: s.minutes }));
      const report = doseReport(list, then_level_dba);
      return {
        content: [{ type: 'text', text: [...report.lines, NOT_MEDICAL].join('\n') }],
        structuredContent: { ...report.data, why_they_differ: EXPLAIN_DIFFERENCE },
      };
    }),
  );

  // -- dose log -------------------------------------------------------------

  const entryOut = z.object({
    id: z.string(),
    logged_at: z.string(),
    day: z.string(),
    level_dba: z.number(),
    minutes: z.number(),
    label: z.string().nullable(),
    basis: z.enum(['measured', 'estimated']),
  });
  const toEntry = (e: LogEntry): z.infer<typeof entryOut> => ({
    id: e.id,
    logged_at: e.loggedAt,
    day: e.day,
    level_dba: e.levelDba,
    minutes: e.minutes,
    label: e.label ?? null,
    basis: e.basis,
  });

  const todayOut = z.object({
    day: z.string(),
    entries: z.array(entryOut),
    total_minutes: z.number(),
    exposure: exposureOut,
    who_last_7_days_percent: z.number(),
    remaining: z
      .object({
        level_dba: z.number(),
        niosh_minutes: z.number().nullable(),
        osha_minutes: z.number().nullable(),
      })
      .nullable(),
    log_file: z.string(),
  });

  async function today(thenLevel: number | undefined): Promise<{
    data: z.infer<typeof todayOut>;
    lines: string[];
  }> {
    const all = await log.read();
    const date = now();
    const day = localDay(date);
    const entries = all.filter((e) => e.day === day);
    const week = new Set(recentDays(date, 7));
    const weekly = weeklyDose(all.filter((e) => week.has(e.day)));
    const report = doseReport(entries, thenLevel);
    const estimated = entries.filter((e) => e.basis === 'estimated').length;

    const lines =
      entries.length === 0
        ? [`Nothing logged for ${day}.`]
        : [
            `${day}: ${entries.length} ${entries.length === 1 ? 'entry' : 'entries'}`,
            ...entries.map(
              (e) =>
                `  ${num(e.levelDba, 0)} dBA for ${formatMinutes(e.minutes)}` +
                (e.label === undefined ? '' : `  ${e.label}`) +
                (e.basis === 'estimated' ? '  (estimated level)' : ''),
            ),
            ...report.lines,
          ];
    lines.push(`WHO-ITU weekly allowance, last 7 days: ${percent(weekly)}.`);
    if (estimated > 0) {
      lines.push(
        `${estimated} of today\u2019s levels ${estimated === 1 ? 'is an estimate' : 'are estimates'}, ` +
          'so the dose is one too.',
      );
    }
    return {
      data: {
        day,
        entries: entries.map(toEntry),
        total_minutes: report.data.total_minutes,
        exposure: report.data.exposure,
        who_last_7_days_percent: round(weekly, 1),
        remaining: report.data.remaining,
        log_file: log.file,
      },
      lines,
    };
  }

  server.registerTool(
    'log_exposure',
    {
      title: 'Log a listening session',
      description:
        'Append a period of listening (level in dBA, duration) to the local dose log, and ' +
        'return today\u2019s running total. The log is one JSON file on this machine. Use ' +
        'when the user wants a session remembered towards today\u2019s total. Do not use it ' +
        'for a what-if: noise_dose answers those without writing anything.',
      inputSchema: z.strictObject({
        level_dba: levelDba,
        minutes,
        label: z.string().max(80).optional().describe('What this was.'),
        basis: z
          .enum(['measured', 'estimated'])
          .default('estimated')
          .describe('Whether the level was read off a meter or estimated.'),
      }),
      outputSchema: todayOut,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    guarded('log_exposure', async ({ level_dba, minutes: duration, label, basis }) => {
      await log.add(
        {
          levelDba: level_dba,
          minutes: duration,
          basis,
          ...(label === undefined ? {} : { label }),
        },
        now(),
      );
      const { data, lines } = await today(undefined);
      return {
        content: [{ type: 'text', text: ['Logged.', ...lines].join('\n') }],
        structuredContent: data,
      };
    }),
  );

  server.registerTool(
    'todays_dose',
    {
      title: "Today's logged noise dose",
      description:
        'Read the local dose log: today\u2019s entries, NIOSH and OSHA dose so far, the share ' +
        'of the WHO-ITU weekly allowance used over the last 7 days, and optionally the time ' +
        'left today at a given level. Use when the user asks how much exposure they have ' +
        'had today or this week. It knows only what log_exposure has recorded.',
      inputSchema: z.strictObject({
        then_level_dba: levelDba
          .optional()
          .describe('If given, also report how long is left today at this level.'),
      }),
      outputSchema: todayOut,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    guarded('todays_dose', async ({ then_level_dba }) => {
      const { data, lines } = await today(then_level_dba);
      return {
        content: [{ type: 'text', text: [...lines, NOT_MEDICAL].join('\n') }],
        structuredContent: data,
      };
    }),
  );

  server.registerTool(
    'clear_dose_log',
    {
      title: 'Clear the dose log',
      description:
        'Delete entries from the local dose log: today\u2019s, or all of them. Use only when ' +
        'the user asks for their log to be cleared. The entries are gone for good.',
      inputSchema: z.strictObject({
        scope: z.enum(['today', 'all']).describe('Which entries to delete.'),
      }),
      outputSchema: z.object({ removed: z.number(), scope: z.enum(['today', 'all']) }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    guarded('clear_dose_log', async ({ scope }) => {
      const removed = await log.clear(scope, now());
      return {
        content: [
          {
            type: 'text',
            text: `Removed ${removed} ${removed === 1 ? 'entry' : 'entries'}. Your ears keep their own log.`,
          },
        ],
        structuredContent: { removed, scope },
      };
    }),
  );

  return server;
}

// ---------------------------------------------------------------------------

function doseReport(
  segments: readonly Segment[],
  thenLevel: number | undefined,
): {
  data: {
    total_minutes: number;
    equivalent_level_dba: number | null;
    exposure: z.infer<typeof exposureOut>;
    remaining: {
      level_dba: number;
      niosh_minutes: number | null;
      osha_minutes: number | null;
    } | null;
    notes: string[];
    remark: string | null;
  };
  lines: string[];
} {
  const total = segments.reduce((sum, s) => sum + s.minutes, 0);
  const exposure = exposureOf(segments);
  const leq = equivalentLevel(segments);
  const notes = segments.length > 0 ? ceilingNotes(segments.map((s) => s.levelDba)) : [];
  const nioshDose = dailyDose(NIOSH, segments);
  const oshaDose = dailyDose(OSHA, segments);

  const remaining =
    thenLevel === undefined
      ? null
      : {
          level_dba: thenLevel,
          niosh_minutes: roundOrNull(remainingMinutes(NIOSH, nioshDose, thenLevel)),
          osha_minutes: roundOrNull(remainingMinutes(OSHA, oshaDose, thenLevel)),
        };

  let remark: string | null = null;
  if (nioshDose >= 100 && oshaDose < 100) {
    remark = 'Over the NIOSH limit and legal under OSHA. Both statements are true.';
  } else if (nioshDose >= 1000) {
    remark = `That is ${num(nioshDose / 100, 0)} days of NIOSH budget in one.`;
  }

  const lines: string[] = [];
  if (segments.length > 0) {
    lines.push(
      `${formatMinutes(total)} in total` + (leq === null ? '' : `, averaging ${num(leq)} dBA.`),
      `  NIOSH dose  ${percent(nioshDose).padStart(7)}` +
        (exposure.niosh.twa_dba === null ? '' : `   8-hour TWA ${num(exposure.niosh.twa_dba)} dBA`),
      `  OSHA dose   ${percent(oshaDose).padStart(7)}` +
        (exposure.osha.twa_dba === null ? '' : `   8-hour TWA ${num(exposure.osha.twa_dba)} dBA`),
      `  WHO-ITU     ${percent(exposure.who_weekly_percent).padStart(7)}   of a week\u2019s allowance`,
    );
  }
  if (remaining !== null) {
    const left = (value: number | null): string =>
      value === null ? 'no limit (under 80 dBA)' : value <= 0 ? 'none' : formatMinutes(value);
    lines.push(
      `Left today at ${num(remaining.level_dba, 0)} dBA: NIOSH ${left(remaining.niosh_minutes)}, ` +
        `OSHA ${left(remaining.osha_minutes)}.`,
    );
  }
  lines.push(...notes);
  if (remark !== null) lines.push(remark);

  return {
    data: {
      total_minutes: round(total),
      equivalent_level_dba: roundOrNull(leq, 1),
      exposure,
      remaining,
      notes,
      remark,
    },
    lines,
  };
}

function measurementResult(
  measured: FileMeasurement,
  targetIdsWanted: readonly string[] | undefined,
  calibration: Calibration | null,
): { content: { type: 'text'; text: string }[]; structuredContent: Record<string, unknown> } {
  const { measurement: m, format } = measured;
  const notes = [...measured.notes];
  const minutesLong = m.durationSeconds / 60;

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

  const list = m.integrated === null ? [] : outcomes(m.integrated, m.truePeak, targetIdsWanted);
  const plr = m.integrated !== null && m.truePeak !== null ? m.truePeak - m.integrated : null;

  // Sound pressure: only ever from a calibration the caller supplied.
  const audible = m.aWeightedLevels.filter((level): level is number => level !== null);
  let soundPressure: Record<string, unknown> = {
    calibrated: false,
    note: UNCALIBRATED_NOTE,
    spl_at_full_scale_db: null,
    derivation: null,
    estimated_level_dba: null,
    per_play: null,
    assumptions: [],
  };
  let remark: string | null = null;
  const pressureLines: string[] = [];

  if (calibration === null) {
    pressureLines.push(`Sound pressure: not estimated. ${UNCALIBRATED_NOTE}`);
  } else if (format.channels > 2) {
    soundPressure = {
      ...soundPressure,
      note:
        'A calibration was supplied, but this file has more than two channels. How it folds ' +
        'down to two ears depends on the renderer, so no sound pressure is estimated.',
    };
    pressureLines.push(`Sound pressure: not estimated. ${String(soundPressure.note)}`);
  } else if (audible.length === 0) {
    soundPressure = {
      ...soundPressure,
      note: 'The file is silent; there is no level to estimate.',
    };
    pressureLines.push('Sound pressure: the file is silent.');
  } else {
    const level = calibration.splAtFullScale + Math.max(...audible);
    const segment: Segment = { levelDba: level, minutes: minutesLong };
    const perPlay = exposureOf([segment]);
    const counts = level >= NIOSH.thresholdLevel;
    const nioshAllowed = permittedMinutes(NIOSH, level);
    const oshaAllowed = permittedMinutes(OSHA, level);
    perPlay.niosh.permitted = counts ? `${formatMinutes(nioshAllowed)} per day` : null;
    perPlay.osha.permitted = counts ? `${formatMinutes(oshaAllowed)} per day` : null;

    soundPressure = {
      calibrated: true,
      note:
        'An estimate, only as good as the calibration figure and the assumptions listed. ' +
        NOT_MEDICAL,
      spl_at_full_scale_db: round(calibration.splAtFullScale, 1),
      derivation: calibration.derivation,
      estimated_level_dba: round(level, 1),
      per_play: perPlay,
      assumptions: [...CALIBRATED_ASSUMPTIONS],
    };

    pressureLines.push(
      `Sound pressure (estimate): about ${num(level, 0)} dBA at the ${format.channels === 2 ? 'louder ear' : 'ear'}, averaged over the file.`,
      `  Calibration: ${calibration.derivation}.`,
    );
    if (counts) {
      pressureLines.push(
        `  One play: ${percent(perPlay.niosh.dose_percent)} of the NIOSH daily dose, ` +
          `${percent(perPlay.osha.dose_percent)} of OSHA\u2019s, ` +
          `${percent(perPlay.who_weekly_percent)} of the WHO-ITU week.`,
        `  At that level NIOSH allows ${formatMinutes(nioshAllowed)} a day.`,
      );
      if (nioshAllowed < minutesLong) {
        remark = `That is ${formatMinutes(nioshAllowed)} of budget. The file is ${formatMinutes(minutesLong)}.`;
      }
    } else {
      pressureLines.push(
        '  Under 80 dBA: below the range NIOSH and OSHA count. ' +
          `${percent(perPlay.who_weekly_percent)} of the WHO-ITU week per play.`,
      );
    }
    pressureLines.push(
      '  An estimate: the calibration is taken on trust, the headphone is assumed flat, and ' +
        `no diffuse-field correction is applied. ${NOT_MEDICAL}`,
    );
  }

  const peakOversampling =
    (m.truePeakOversampling === 1
      ? 'sample peak; no oversampling at this rate'
      : `${m.truePeakOversampling}x oversampled`) +
    (m.truePeakMode === 'precise' ? '; "precise" filter, not the one in BS.1770 Annex 2' : '');
  const text = [
    measured.path,
    `  ${format.container}, ${format.encoding}, ${format.sampleRate} Hz, ${m.channelLayout}, ${clock(m.durationSeconds)}`,
    '',
    `  Integrated loudness   ${orDash(m.integrated, 'LUFS')}`,
    `  Loudness range        ${orDash(m.loudnessRange, 'LU')}`,
    `  Max short-term (3 s)  ${orDash(m.maxShortTerm, 'LUFS')}`,
    `  Max momentary (0.4 s) ${orDash(m.maxMomentary, 'LUFS')}`,
    `  True peak             ${peakText(m.truePeak, 'dBTP')}  (${peakOversampling})`,
    `  Sample peak           ${peakText(m.samplePeak, 'dBFS')}`,
    ...(list.length === 0 ? [] : ['', 'On delivery:', ...outcomeLines(list)]),
    '',
    ...pressureLines,
    ...(notes.length === 0 ? [] : ['', ...notes.map((note) => `Note: ${note}`)]),
    ...(remark === null ? [] : ['', remark]),
  ].join('\n');

  return {
    content: [{ type: 'text', text }],
    structuredContent: {
      file: {
        path: measured.path,
        container: format.container,
        encoding: format.encoding,
        decoder: format.decoder,
        lossless: format.lossless,
        sample_rate_hz: format.sampleRate,
        channels: format.channels,
        channel_layout: m.channelLayout,
        bits_per_sample: format.bitsPerSample,
        duration_seconds: round(m.durationSeconds, 3),
      },
      loudness: {
        integrated_lufs: roundOrNull(m.integrated),
        loudness_range_lu: roundOrNull(m.loudnessRange),
        max_short_term_lufs: roundOrNull(m.maxShortTerm),
        max_momentary_lufs: roundOrNull(m.maxMomentary),
        true_peak_dbtp: roundOrNull(m.truePeak),
        true_peak_method: m.truePeakMode,
        true_peak_oversampling: m.truePeakOversampling,
        sample_peak_dbfs: roundOrNull(m.samplePeak),
        peak_to_loudness_ratio_lu: roundOrNull(plr),
      },
      a_weighted_level_dbfs: m.aWeightedLevels.map((level) => roundOrNull(level)),
      targets: list.map(toOutcome),
      sound_pressure: soundPressure,
      notes,
      remark,
    },
  };
}
