import { type BiquadCoefficients, retune } from './biquad.ts';

/**
 * K-weighting pre-filter, ITU-R BS.1770-5 Annex 1.
 * Coefficients are transcribed from Tables 1 and 2 of the Recommendation and
 * are specified there for a sampling rate of 48 kHz.
 */
export const K_WEIGHTING_REFERENCE_RATE = 48_000;

/** Table 1: stage 1, the shelving filter modelling a spherical head. */
export const K_STAGE_1: BiquadCoefficients = {
  b0: 1.53512485958697,
  b1: -2.69169618940638,
  b2: 1.19839281085285,
  a1: -1.69065929318241,
  a2: 0.73248077421585,
};

/** Table 2: stage 2, the RLB high-pass. */
export const K_STAGE_2: BiquadCoefficients = {
  b0: 1.0,
  b1: -2.0,
  b2: 1.0,
  a1: -1.99004745483398,
  a2: 0.99007225036621,
};

/**
 * Re-derived filters match the 48 kHz response exactly at the pole frequency
 * and drift slightly elsewhere as the rate falls. The 997 Hz reference tone
 * stays within 0.05 dB of -3.01 LKFS down to 16 kHz and is 0.2 dB out at
 * 8 kHz, which is outside the 0.1 LU the EBU allows. So 16 kHz is the floor.
 */
export const MIN_SAMPLE_RATE = 16_000;
export const MAX_SAMPLE_RATE = 768_000;

/**
 * The two K-weighting sections for `sampleRate`. At 48 kHz these are the
 * published tables verbatim; at any other rate they are re-derived from them
 * (see `retune`).
 */
export function kWeighting(sampleRate: number): [BiquadCoefficients, BiquadCoefficients] {
  if (!(sampleRate >= MIN_SAMPLE_RATE && sampleRate <= MAX_SAMPLE_RATE)) {
    throw new RangeError(
      `sample rate ${sampleRate} Hz is outside the supported range ` +
        `${MIN_SAMPLE_RATE} to ${MAX_SAMPLE_RATE} Hz`,
    );
  }
  return [
    retune(K_STAGE_1, K_WEIGHTING_REFERENCE_RATE, sampleRate),
    retune(K_STAGE_2, K_WEIGHTING_REFERENCE_RATE, sampleRate),
  ];
}

/**
 * Channel weights G_i, BS.1770-5 Table 3 and Table 4: 1.41 for channels within
 * 30 degrees of ear height and between 60 and 120 degrees azimuth, 1.0
 * elsewhere, and the LFE channel excluded.
 *
 * A file only tells us a channel count, so the layout is assumed from it using
 * the usual WAV / SMPTE order. The assumption is reported with the result.
 */
export interface ChannelLayout {
  readonly name: string;
  readonly weights: readonly number[];
  readonly assumed: boolean;
}

const SURROUND = 1.41;

export function channelLayout(channels: number): ChannelLayout {
  switch (channels) {
    case 1:
      return { name: 'mono', weights: [1], assumed: false };
    case 2:
      return { name: 'stereo', weights: [1, 1], assumed: false };
    case 5:
      return { name: '5.0 (L R C Ls Rs)', weights: [1, 1, 1, SURROUND, SURROUND], assumed: true };
    case 6:
      return {
        name: '5.1 (L R C LFE Ls Rs)',
        weights: [1, 1, 1, 0, SURROUND, SURROUND],
        assumed: true,
      };
    case 8:
      return {
        name: '7.1 (L R C LFE Lrs Rrs Lss Rss)',
        weights: [1, 1, 1, 0, 1, 1, SURROUND, SURROUND],
        assumed: true,
      };
    default:
      return {
        name: `${channels} channels, layout unknown, all weighted 1.0`,
        weights: new Array<number>(channels).fill(1),
        assumed: true,
      };
  }
}
