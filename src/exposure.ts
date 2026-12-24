/**
 * Noise-exposure arithmetic under three schemes.
 *
 * NIOSH and OSHA are occupational: a daily limit for people at work. The
 * WHO-ITU scheme is the one actually written for headphones and it budgets
 * by the week. They disagree, on purpose, and the differences are the point.
 */

export interface DailyStandard {
  readonly id: 'niosh' | 'osha';
  readonly name: string;
  /** Level, dBA, permitted for the full criterion duration. */
  readonly criterionLevel: number;
  /** Decibels that halve the permitted time. */
  readonly exchangeRate: number;
  readonly criterionMinutes: number;
  /** Levels below this are not integrated into the dose. */
  readonly thresholdLevel: number;
  /** Level that is not to be exceeded for any duration. */
  readonly ceilingLevel: number;
  /** Multiplier in TWA = k * log10(D / 100) + criterion, as printed in the source. */
  readonly twaFactor: number;
}

/**
 * NIOSH Publication 98-126 (1998), sections 1.1.1 to 1.1.4:
 * REL 85 dBA as an 8-hour TWA, 3 dB exchange rate, T = 480 / 2^((L-85)/3),
 * TWA = 10.0 * log10(D/100) + 85, ceiling 140 dBA; section 1.3.3 integrates
 * "all sound levels from 80 to 140 dBA".
 */
export const NIOSH: DailyStandard = {
  id: 'niosh',
  name: 'NIOSH REL',
  criterionLevel: 85,
  exchangeRate: 3,
  criterionMinutes: 480,
  thresholdLevel: 80,
  ceilingLevel: 140,
  twaFactor: 10.0,
};

/**
 * OSHA 29 CFR 1910.95 with Appendix A: PEL 90 dBA for 8 hours, 5 dB exchange
 * rate, T = 8 / 2^((L-90)/5) hours, TWA = 16.61 * log10(D/100) + 90.
 * Paragraph (d)(2)(i) integrates levels "from 80 decibels to 130 decibels";
 * Table G-16 stops at 115 dBA for a quarter hour or less.
 */
export const OSHA: DailyStandard = {
  id: 'osha',
  name: 'OSHA PEL',
  criterionLevel: 90,
  exchangeRate: 5,
  criterionMinutes: 480,
  thresholdLevel: 80,
  ceilingLevel: 115,
  twaFactor: 16.61,
};

/**
 * WHO-ITU safe listening, Rec. ITU-T H.870 (03/2022) section 7.1: a weekly
 * sound allowance of 1.6 Pa^2 h (80 dBA for 40 hours) in mode 1, or
 * 0.51 Pa^2 h (75 dBA for 40 hours) in mode 2, the more conservative mode
 * the Recommendation suggests for children among others.
 */
export const WHO_WEEKLY_ALLOWANCE_PA2H = { adult: 1.6, sensitive: 0.51 } as const;
export type WhoMode = keyof typeof WHO_WEEKLY_ALLOWANCE_PA2H;
const REFERENCE_PRESSURE_PA = 20e-6;

export interface Segment {
  levelDba: number;
  minutes: number;
}

/** Minutes permitted at a steady level before the daily dose reaches 100%. */
export function permittedMinutes(standard: DailyStandard, levelDba: number): number {
  return (
    standard.criterionMinutes / 2 ** ((levelDba - standard.criterionLevel) / standard.exchangeRate)
  );
}

/** Daily dose in percent: 100 * sum(C_n / T_n), over segments at or above the threshold. */
export function dailyDose(standard: DailyStandard, segments: readonly Segment[]): number {
  let fraction = 0;
  for (const { levelDba, minutes } of segments) {
    if (levelDba < standard.thresholdLevel) continue;
    fraction += minutes / permittedMinutes(standard, levelDba);
  }
  return 100 * fraction;
}

/** The steady 8-hour level that would give the same dose. Null for a dose of zero. */
export function timeWeightedAverage(standard: DailyStandard, dosePercent: number): number | null {
  if (!(dosePercent > 0)) return null;
  return standard.twaFactor * Math.log10(dosePercent / 100) + standard.criterionLevel;
}

/** Minutes left at `levelDba` before the dose reaches 100%. Null when the level does not count. */
export function remainingMinutes(
  standard: DailyStandard,
  dosePercent: number,
  levelDba: number,
): number | null {
  if (levelDba < standard.thresholdLevel) return null;
  return Math.max(0, 1 - dosePercent / 100) * permittedMinutes(standard, levelDba);
}

/** Sound exposure in Pa^2 h, H.870 section 8.1.2: A-weighted pressure squared, times hours. */
export function soundExposure(segments: readonly Segment[]): number {
  let total = 0;
  for (const { levelDba, minutes } of segments) {
    const pressure = REFERENCE_PRESSURE_PA * 10 ** (levelDba / 20);
    total += pressure * pressure * (minutes / 60);
  }
  return total;
}

/** Share of the WHO-ITU weekly allowance, in percent. */
export function weeklyDose(segments: readonly Segment[], mode: WhoMode = 'adult'): number {
  return (100 * soundExposure(segments)) / WHO_WEEKLY_ALLOWANCE_PA2H[mode];
}

/** Minutes per week at a steady level before the WHO-ITU allowance is spent. */
export function weeklyPermittedMinutes(levelDba: number, mode: WhoMode = 'adult'): number {
  return (WHO_WEEKLY_ALLOWANCE_PA2H[mode] / soundExposure([{ levelDba, minutes: 60 }])) * 60;
}

/** Energy-average level of a set of segments: the Leq of the whole session. */
export function equivalentLevel(segments: readonly Segment[]): number | null {
  let energy = 0;
  let minutes = 0;
  for (const segment of segments) {
    energy += 10 ** (segment.levelDba / 10) * segment.minutes;
    minutes += segment.minutes;
  }
  return minutes > 0 && energy > 0 ? 10 * Math.log10(energy / minutes) : null;
}

/** "2 h 31 min", "47 min 37 s", "9 s": the way the NIOSH table prints durations. */
export function formatMinutes(minutes: number): string {
  if (!Number.isFinite(minutes)) return 'no limit';
  const seconds = Math.round(minutes * 60);
  if (seconds < 1) return 'under 1 s';
  if (seconds < 60) return `${seconds} s`;
  if (seconds < 3600) {
    const m = Math.floor(seconds / 60);
    const s = seconds % 60;
    return s === 0 ? `${m} min` : `${m} min ${s} s`;
  }
  const totalMinutes = Math.round(seconds / 60);
  const h = Math.floor(totalMinutes / 60);
  const m = totalMinutes % 60;
  return m === 0 ? `${h} h` : `${h} h ${m} min`;
}

export const EXPLAIN_DIFFERENCE =
  'NIOSH and OSHA disagree by design. NIOSH recommends 85 dBA for 8 hours and halves the ' +
  'time for every 3 dB, which is what equal sound energy implies. OSHA enforces 90 dBA for ' +
  '8 hours and halves the time every 5 dB, which is more lenient and is the law. ' +
  'They are 5 dB apart at 8 hours and drift further apart as the level rises, so the same ' +
  'exposure is always a larger NIOSH dose. Both are workplace limits for a working lifetime; ' +
  'neither was written for music, and neither marks a level below which nothing happens.';
