import { UserError } from './audio/types.ts';

/**
 * From digital level to sound pressure.
 *
 * A file knows how big its numbers are. It does not know how loud they are:
 * that is decided by the converter, the amplifier, the volume control and
 * the transducer, none of which are in the file. One number ties the two
 * scales together, and only the listener can supply it:
 *
 *   the SPL a full-scale 1 kHz sine produces at the ear, at the volume in use.
 *
 * It can be given directly (measured with a coupler or an SPL meter), or
 * derived from a headphone's rated sensitivity and the source's output level.
 */
export interface CalibrationInput {
  spl_at_full_scale_db?: number | undefined;
  sensitivity_db_spl_per_volt?: number | undefined;
  sensitivity_db_spl_per_mw?: number | undefined;
  impedance_ohms?: number | undefined;
  source_vrms_at_full_scale?: number | undefined;
  volume_db?: number | undefined;
}

export interface Calibration {
  /** dB SPL at the ear for a 0 dBFS 1 kHz sine at the current volume. */
  splAtFullScale: number;
  /** How that figure was arrived at, for the record. */
  derivation: string;
}

const round1 = (value: number): string => value.toFixed(1);

export function resolveCalibration(input: CalibrationInput): Calibration {
  const volume = input.volume_db ?? 0;
  const volumeText =
    volume === 0 ? '' : ` ${volume > 0 ? '+' : '\u2212'} ${round1(Math.abs(volume))} dB volume`;

  let spl: number;
  let derivation: string;

  if (input.spl_at_full_scale_db !== undefined) {
    spl = input.spl_at_full_scale_db + volume;
    derivation = `${round1(input.spl_at_full_scale_db)} dB SPL at 0 dBFS as supplied${volumeText}`;
  } else {
    const vrms = input.source_vrms_at_full_scale;
    if (vrms === undefined) {
      throw new UserError(
        'bad_calibration',
        'A calibration needs either spl_at_full_scale_db, or a headphone sensitivity plus ' +
          'source_vrms_at_full_scale (the output voltage for a full-scale sine at full volume).',
      );
    }
    let perVolt: number;
    let sensitivityText: string;
    if (input.sensitivity_db_spl_per_volt !== undefined) {
      perVolt = input.sensitivity_db_spl_per_volt;
      sensitivityText = `${round1(perVolt)} dB SPL/V`;
    } else if (input.sensitivity_db_spl_per_mw !== undefined) {
      if (input.impedance_ohms === undefined) {
        throw new UserError(
          'bad_calibration',
          'A sensitivity in dB SPL/mW needs impedance_ohms to become a voltage sensitivity.',
        );
      }
      // 1 mW into Z ohms is sqrt(Z / 1000) volts, so 1 V is 10 log10(1000 / Z) dB above 1 mW.
      perVolt = input.sensitivity_db_spl_per_mw + 10 * Math.log10(1000 / input.impedance_ohms);
      sensitivityText =
        `${round1(input.sensitivity_db_spl_per_mw)} dB SPL/mW at ${input.impedance_ohms} \u03a9 ` +
        `= ${round1(perVolt)} dB SPL/V`;
    } else {
      throw new UserError(
        'bad_calibration',
        'Give a headphone sensitivity: sensitivity_db_spl_per_volt, or ' +
          'sensitivity_db_spl_per_mw with impedance_ohms.',
      );
    }
    const voltage = 20 * Math.log10(vrms);
    spl = perVolt + voltage + volume;
    derivation =
      `${sensitivityText}, ${vrms} V RMS at full scale ` +
      `(${voltage >= 0 ? '+' : '\u2212'}${round1(Math.abs(voltage))} dBV)${volumeText}`;
  }

  if (!(spl >= 40 && spl <= 160)) {
    throw new UserError(
      'bad_calibration',
      `That calibration puts a full-scale sine at ${round1(spl)} dB SPL, which is not a ` +
        'plausible headphone or loudspeaker level. Check the units.',
    );
  }
  return { splAtFullScale: spl, derivation: `${derivation} = ${round1(spl)} dB SPL at 0 dBFS` };
}

export const UNCALIBRATED_NOTE =
  'These are digital levels. LUFS and dBFS say how large the numbers in the file are, not ' +
  'how much sound pressure reaches an ear: that depends on the converter, amplifier, volume ' +
  'setting and transducer. No calibration was supplied, so no dB SPL or dose is estimated.';

export const CALIBRATED_ASSUMPTIONS: readonly string[] = [
  'The calibration figure is taken on trust; an error of 3 dB in it doubles or halves the dose.',
  'The transducer is treated as flat. Real headphones vary by several dB across frequency ' +
    'and between units.',
  'Rated sensitivities are measured at an ear simulator. Exposure limits assume a sound-field ' +
    'level, and standards such as ITU-T H.870 apply a diffuse-field correction that is not ' +
    'applied here.',
  'The level is the A-weighted average over the whole file with nothing else going on: ' +
    'no EQ, no normalisation, no other sound in the room.',
];
