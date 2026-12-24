/**
 * Exposure arithmetic, checked against the tables and worked examples printed
 * in the source documents.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  dailyDose,
  equivalentLevel,
  formatMinutes,
  NIOSH,
  OSHA,
  permittedMinutes,
  remainingMinutes,
  soundExposure,
  timeWeightedAverage,
  weeklyDose,
  weeklyPermittedMinutes,
} from '../src/exposure.ts';

/**
 * NIOSH Publication 98-126, Table 1-1: [level dBA, hours, minutes, seconds].
 * The table prints hours and minutes from 80 to 94 dBA, minutes and seconds
 * to 111 dBA, and seconds above that.
 *
 * The 99 dBA row is transcribed as printed, 18 min 59 s. Its own formula gives
 * 18 min 54 s, and the rows either side agree with the formula to the second,
 * so that row is checked against the formula instead (see below).
 */
const NIOSH_TABLE_1_1: [number, number, number, number][] = [
  [80, 25, 24, 0],
  [81, 20, 10, 0],
  [82, 16, 0, 0],
  [83, 12, 42, 0],
  [84, 10, 5, 0],
  [85, 8, 0, 0],
  [86, 6, 21, 0],
  [87, 5, 2, 0],
  [88, 4, 0, 0],
  [89, 3, 10, 0],
  [90, 2, 31, 0],
  [91, 2, 0, 0],
  [92, 1, 35, 0],
  [93, 1, 16, 0],
  [94, 1, 0, 0],
  [95, 0, 47, 37],
  [96, 0, 37, 48],
  [97, 0, 30, 0],
  [98, 0, 23, 49],
  [99, 0, 18, 59],
  [100, 0, 15, 0],
  [101, 0, 11, 54],
  [102, 0, 9, 27],
  [103, 0, 7, 30],
  [104, 0, 5, 57],
  [105, 0, 4, 43],
  [106, 0, 3, 45],
  [107, 0, 2, 59],
  [108, 0, 2, 22],
  [109, 0, 1, 53],
  [110, 0, 1, 29],
  [111, 0, 1, 11],
  [112, 0, 0, 56],
  [113, 0, 0, 45],
  [114, 0, 0, 35],
  [115, 0, 0, 28],
  [116, 0, 0, 22],
  [117, 0, 0, 18],
  [118, 0, 0, 14],
  [119, 0, 0, 11],
  [120, 0, 0, 9],
  [121, 0, 0, 7],
  [122, 0, 0, 6],
  [123, 0, 0, 4],
  [124, 0, 0, 3],
  [125, 0, 0, 3],
  [126, 0, 0, 2],
  [127, 0, 0, 1],
  [128, 0, 0, 1],
  [129, 0, 0, 1],
];

test('NIOSH Table 1-1: permitted duration at every level from 80 to 129 dBA', () => {
  for (const [level, hours, minutes, seconds] of NIOSH_TABLE_1_1) {
    if (level === 99) continue;
    const printed = hours * 3600 + minutes * 60 + seconds;
    const computed = permittedMinutes(NIOSH, level) * 60;
    // The table is printed to the minute at the top and to the second below,
    // sometimes rounded and sometimes truncated: allow one unit of its last digit.
    const unit = level <= 94 ? 60 : 1;
    assert.ok(
      Math.abs(computed - printed) <= unit,
      `${level} dBA: table ${printed} s, formula ${computed.toFixed(1)} s`,
    );
  }
});

/**
 * NIOSH 98-126, Table 1-2: [dose %, 8-hour TWA dBA]. One row is left out: the
 * table prints 50,000% as 102.0 dBA, between 111.5 and 112.8. It means 112.0.
 */
const NIOSH_TABLE_1_2: [number, number][] = [
  [20, 78.0],
  [30, 79.8],
  [40, 81.0],
  [50, 82.0],
  [60, 82.8],
  [70, 83.5],
  [80, 84.0],
  [90, 84.5],
  [100, 85.0],
  [110, 85.4],
  [120, 85.8],
  [130, 86.1],
  [140, 86.5],
  [150, 86.8],
  [170, 87.3],
  [200, 88.0],
  [250, 89.0],
  [300, 89.8],
  [350, 90.4],
  [400, 91.0],
  [450, 91.5],
  [500, 92.0],
  [600, 92.8],
  [700, 93.5],
  [800, 94.0],
  [900, 94.5],
  [1000, 95.0],
  [1500, 96.8],
  [2000, 98.0],
  [3000, 99.8],
  [4000, 101.0],
  [5000, 102.0],
  [10_000, 105.0],
  [45_000, 111.5],
  [60_000, 112.8],
  [100_000, 115.0],
  [1_000_000, 125.0],
  [10_000_000, 135.0],
  [32_500_000, 140.1],
];

test('NIOSH Table 1-1 prints 18 min 59 s at 99 dBA; the formula gives 18 min 54 s', () => {
  assert.equal(Math.round(permittedMinutes(NIOSH, 99) * 60), 18 * 60 + 54);
});

test('NIOSH Table 1-2: dose to 8-hour TWA', () => {
  for (const [dose, twa] of NIOSH_TABLE_1_2) {
    const computed = timeWeightedAverage(NIOSH, dose);
    assert.ok(
      computed !== null && Math.abs(computed - twa) <= 0.051,
      `${dose}%: table ${twa}, formula ${computed?.toFixed(2)}`,
    );
  }
});

test('NIOSH Table 1-2 misprints the 50,000% row; the formula gives 112.0', () => {
  const computed = timeWeightedAverage(NIOSH, 50_000);
  assert.ok(computed !== null && Math.abs(computed - 112.0) < 0.05);
});

/** OSHA 29 CFR 1910.95 Appendix A, Table G-16a: [level dBA, reference duration in hours]. */
const OSHA_TABLE_G16A: [number, number][] = [
  [80, 32],
  [81, 27.9],
  [82, 24.3],
  [83, 21.1],
  [84, 18.4],
  [85, 16],
  [86, 13.9],
  [87, 12.1],
  [88, 10.6],
  [89, 9.2],
  [90, 8],
  [91, 7.0],
  [92, 6.1],
  [93, 5.3],
  [94, 4.6],
  [95, 4],
  [96, 3.5],
  [97, 3.0],
  [98, 2.6],
  [99, 2.3],
  [100, 2],
  [101, 1.7],
  [102, 1.5],
  [103, 1.3],
  [104, 1.1],
  [105, 1],
  [106, 0.87],
  [107, 0.76],
  [108, 0.66],
  [109, 0.57],
  [110, 0.5],
  [111, 0.44],
  [112, 0.38],
  [113, 0.33],
  [114, 0.29],
  [115, 0.25],
  [116, 0.22],
  [117, 0.19],
  [118, 0.16],
  [119, 0.14],
  [120, 0.125],
  [121, 0.11],
  [122, 0.095],
  [123, 0.082],
  [124, 0.072],
  [125, 0.063],
  [126, 0.054],
  [127, 0.047],
  [128, 0.041],
  [129, 0.036],
  [130, 0.031],
];

test('OSHA Table G-16a: reference duration at every level from 80 to 130 dBA', () => {
  for (const [level, hours] of OSHA_TABLE_G16A) {
    const computed = permittedMinutes(OSHA, level) / 60;
    // Printed to two or three significant figures.
    const unit = hours >= 10 ? 0.1 : hours >= 1 ? 0.1 : hours >= 0.1 ? 0.01 : 0.001;
    assert.ok(
      Math.abs(computed - hours) <= unit * 0.6,
      `${level} dBA: table ${hours} h, formula ${computed.toFixed(4)} h`,
    );
  }
});

/** OSHA 1910.95 Appendix A, Table A-1: [dose %, TWA]. */
const OSHA_TABLE_A1: [number, number][] = [
  [10, 73.4],
  [15, 76.3],
  [20, 78.4],
  [25, 80.0],
  [30, 81.3],
  [35, 82.4],
  [40, 83.4],
  [45, 84.2],
  [50, 85.0],
  [55, 85.7],
  [60, 86.3],
  [65, 86.9],
  [70, 87.4],
  [75, 87.9],
  [80, 88.4],
  [81, 88.5],
  [82, 88.6],
  [83, 88.7],
  [84, 88.7],
  [85, 88.8],
  [86, 88.9],
  [90, 89.2],
  [100, 90.0],
  [150, 92.9],
  [200, 95.0],
  [250, 96.6],
  [300, 97.9],
  [400, 100.0],
  [500, 101.6],
  [600, 102.9],
  [700, 104.0],
  [800, 105.0],
  [900, 105.8],
  [999, 106.6],
];

test('OSHA Table A-1: dose to TWA', () => {
  for (const [dose, twa] of OSHA_TABLE_A1) {
    const computed = timeWeightedAverage(OSHA, dose);
    assert.ok(
      computed !== null && Math.abs(computed - twa) <= 0.051,
      `${dose}%: table ${twa}, formula ${computed?.toFixed(2)}`,
    );
  }
});

test('OSHA Appendix A worked example: 91% is 89.3 dB, 50% is 85 dB', () => {
  assert.equal(timeWeightedAverage(OSHA, 91)?.toFixed(1), '89.3');
  assert.equal(timeWeightedAverage(OSHA, 50)?.toFixed(1), '85.0');
});

test('OSHA: a constant level for a full shift has a TWA equal to that level', () => {
  for (const level of [85, 90, 95, 100]) {
    const dose = dailyDose(OSHA, [{ levelDba: level, minutes: 480 }]);
    const twa = timeWeightedAverage(OSHA, dose);
    assert.ok(twa !== null && Math.abs(twa - level) < 0.01, `${level}: ${twa}`);
  }
});

test('OSHA Table G-16: the permissible exposures printed in the regulation are 100% doses', () => {
  const table: [number, number][] = [
    [8, 90],
    [6, 92],
    [4, 95],
    [3, 97],
    [2, 100],
    [1.5, 102],
    [1, 105],
    [0.5, 110],
    [0.25, 115],
  ];
  for (const [hours, level] of table) {
    const dose = dailyDose(OSHA, [{ levelDba: level, minutes: hours * 60 }]);
    // G-16 rounds its durations: 6 h at 92 dBA is 99% by the formula, 3 h at 97 is 99%.
    assert.ok(Math.abs(dose - 100) < 2, `${hours} h at ${level} dBA: ${dose.toFixed(1)}%`);
  }
});

test('the criterion exposure is a 100% dose and the criterion level as a TWA', () => {
  assert.equal(dailyDose(NIOSH, [{ levelDba: 85, minutes: 480 }]), 100);
  assert.equal(dailyDose(OSHA, [{ levelDba: 90, minutes: 480 }]), 100);
  assert.equal(timeWeightedAverage(NIOSH, 100), 85);
  assert.equal(timeWeightedAverage(OSHA, 100), 90);
});

test('the same day is a bigger dose under NIOSH than under OSHA', () => {
  const day = [
    { levelDba: 88, minutes: 240 },
    { levelDba: 97, minutes: 30 },
  ];
  // NIOSH: 4 h of a permitted 4 h, plus 30 min of a permitted 30 min.
  assert.ok(Math.abs(dailyDose(NIOSH, day) - 200) < 1e-9);
  // OSHA: 4 h of 10.56 h, plus 0.5 h of 3.03 h.
  assert.ok(Math.abs(dailyDose(OSHA, day) - 54.4) < 0.1);
});

test('levels below 80 dBA are not integrated into either daily dose', () => {
  const quiet = [{ levelDba: 79.9, minutes: 600 }];
  assert.equal(dailyDose(NIOSH, quiet), 0);
  assert.equal(dailyDose(OSHA, quiet), 0);
  assert.equal(timeWeightedAverage(NIOSH, 0), null);
  assert.equal(remainingMinutes(NIOSH, 0, 70), null);
});

test('remaining time scales with what is left of the budget', () => {
  assert.equal(remainingMinutes(NIOSH, 50, 88), 120);
  assert.equal(remainingMinutes(NIOSH, 100, 88), 0);
  assert.equal(remainingMinutes(NIOSH, 250, 88), 0);
});

test('ITU-T H.870 section 8.1.2 worked example: 80 dBA for 40 h is 1.6 Pa^2 h', () => {
  const exposure = soundExposure([{ levelDba: 80, minutes: 40 * 60 }]);
  assert.ok(Math.abs(exposure - 1.6) < 1e-9, String(exposure));
  assert.ok(Math.abs(weeklyDose([{ levelDba: 80, minutes: 2400 }]) - 100) < 1e-9);
});

test('ITU-T H.870 Tables 1 and 2: weekly listening time by level', () => {
  // [dBA, minutes per week]. The tables halve the time per 3 dB and round, so
  // they sit a few percent off the 1.6 and 0.51 Pa^2 h they are derived from.
  const mode1: [number, number][] = [
    [107, 4.5],
    [104, 9.5],
    [101, 19],
    [98, 37.5],
    [95, 75],
    [92, 150],
    [89, 300],
    [86, 600],
    [83, 1200],
    [80, 2400],
  ];
  for (const [level, minutes] of mode1) {
    const computed = weeklyPermittedMinutes(level, 'adult');
    assert.ok(Math.abs(computed / minutes - 1) < 0.07, `${level} dBA: ${computed} vs ${minutes}`);
  }
  const mode2: [number, number][] = [
    [107, 1.5],
    [104, 3],
    [101, 6],
    [98, 12],
    [95, 24],
    [92, 48],
    [89, 96],
    [86, 195],
    [83, 384],
    [80, 750],
    [77, 1500],
    [75, 2400],
  ];
  for (const [level, minutes] of mode2) {
    const computed = weeklyPermittedMinutes(level, 'sensitive');
    assert.ok(Math.abs(computed / minutes - 1) < 0.07, `${level} dBA: ${computed} vs ${minutes}`);
  }
});

test('equivalent level is an energy average, not an arithmetic one', () => {
  const leq = equivalentLevel([
    { levelDba: 100, minutes: 30 },
    { levelDba: 70, minutes: 30 },
  ]);
  assert.ok(leq !== null && Math.abs(leq - 96.99) < 0.01, String(leq));
  assert.equal(equivalentLevel([]), null);
});

test('durations are printed the way the NIOSH table prints them', () => {
  assert.equal(formatMinutes(480), '8 h');
  assert.equal(formatMinutes(permittedMinutes(NIOSH, 90)), '2 h 31 min');
  assert.equal(formatMinutes(permittedMinutes(NIOSH, 95)), '47 min 37 s');
  assert.equal(formatMinutes(permittedMinutes(NIOSH, 100)), '15 min');
  assert.equal(formatMinutes(permittedMinutes(NIOSH, 120)), '9 s');
  assert.equal(formatMinutes(0.001), 'under 1 s');
});
