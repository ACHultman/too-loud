# True peak: what the default reads, and the alternative

True peak is an estimate. The samples in a file are points on a continuous waveform, and the waveform can go higher between them. A true-peak meter interpolates between the samples and reports the largest value it finds. How good the estimate is depends on the interpolator.

## The default is the filter in the standard

BS.1770-5 Annex 2 describes a meter: oversample by 4, through a 48-tap filter whose coefficients are printed in the document, and take the largest absolute value. That is what `measure_loudness` does unless told otherwise, with the coefficients copied from the Recommendation. Below 88.2 kHz it oversamples 4x, below 176.4 kHz 2x (every other phase of the same filter), and above that not at all.

It is the default because a figure quoted against a spec should come from the meter the spec describes. It is also what EBU Tech 3341 tests, and it passes those tests.

It is a short filter. Twelve taps per phase leaves a passband that ripples by a couple of tenths of a dB and a stopband only about 40 dB down. So the reading depends on frequency and on where the samples fall:

- It can read **low**. A sine at a sixth of the sample rate reads 0.30 dB under (Tech 3341 case 17). Full-scale white noise reads about 1 dB under.
- It can read **high**. A 19 kHz sine at 48 kHz reads 0.17 dB over its real peak.

Tech 3341 allows +0.2 / -0.4 dB for this reason. A file that the default reads as -1.0 dBTP has a real peak somewhere between about -1.2 and -0.7 on tonal material, and possibly higher on dense, clipped material.

## The alternative: `"true_peak": "precise"`

Pass `"true_peak": "precise"` to `measure_loudness` and it uses a different interpolator:

- 8x oversampling below 88.2 kHz, 4x below 176.4 kHz, 2x below 352.8 kHz.
- A Kaiser-windowed sinc (beta 10), 48 taps per phase. Each phase is scaled to unity gain at DC. The original samples pass through untouched, so the reading is never under the sample peak.

The result says which was used: `true_peak_method` is `bs1770` or `precise`, `true_peak_oversampling` gives the factor, and the text output labels a `precise` reading as not being the Annex 2 filter.

It is not the meter in BS.1770 and I do not claim it is. Use it when a file sits within a few tenths of a dB of a limit and you want to know which side it is really on. Quote the default when someone asks for a BS.1770 true peak.

It costs time. On ordinary programme a measurement took about 12% longer (0.81 s to 0.91 s for ten minutes of stereo). On full-scale noise, where the meter cannot skip anything, it took 4.6 times as long (2.6 s to 11.9 s).

## Measurements

`npm run truepeak-study` prints this table. All figures are dBTP; the error against the reference is in brackets.

| Signal                                         | Reference       | Annex 2 (default) | `precise`     | ffmpeg `ebur128` | Sample peak |
| ---------------------------------------------- | --------------- | ----------------- | ------------- | ---------------- | ----------- |
| Tech 3341 #15: fs/4 sine, 0.50 FS, phase 0°    | -6.02           | -6.02 (+0.00)     | -6.02 (+0.00) | -6.0             | -6.02       |
| Tech 3341 #16: fs/4 sine, 0.50 FS, phase 45°   | -6.02           | -5.98 (+0.04)     | -6.02 (+0.00) | -6.0             | -9.03       |
| Tech 3341 #17: fs/6 sine, 0.50 FS, phase 60°   | -6.02           | -6.32 (-0.30)     | -6.02 (+0.00) | -6.0             | -7.27       |
| Tech 3341 #18: fs/8 sine, 0.50 FS, phase 67.5° | -6.02           | -6.03 (-0.01)     | -6.02 (+0.00) | -6.0             | -6.71       |
| Tech 3341 #19: fs/4 sine, 1.41 FS, phase 45°   | +2.98           | +3.03 (+0.04)     | +2.98 (+0.00) | +3.0             | -0.03       |
| Tech 3341 #20: inter-sample burst, offset 0    | -0.13           | -0.13 (+0.00)     | -0.13 (+0.00) | -0.1             | -0.13       |
| Tech 3341 #21: inter-sample burst, offset 1    | -0.13           | -0.09 (+0.04)     | -0.13 (+0.01) | -0.1             | -0.48       |
| Tech 3341 #22: inter-sample burst, offset 2    | -0.13           | -0.21 (-0.08)     | -0.13 (+0.01) | -0.1             | -2.54       |
| Tech 3341 #23: inter-sample burst, offset 3    | -0.13           | -0.09 (+0.04)     | -0.13 (+0.01) | -0.1             | -0.48       |
| 997 Hz sine, 0 dBFS, 48 kHz                    | 0.00            | +0.01 (+0.01)     | 0.00 (+0.00)  | 0.0              | 0.00        |
| 11 025 Hz sine, 0 dBFS, phase 45°, 44.1 kHz    | 0.00            | +0.04 (+0.04)     | 0.00 (+0.00)  | 0.0              | -3.01       |
| 15 kHz sine, 0 dBFS, 48 kHz                    | 0.00            | -0.01 (-0.01)     | 0.00 (-0.00)  | 0.0              | -0.07       |
| 19 kHz sine, 0 dBFS, 48 kHz                    | 0.00            | +0.17 (+0.17)     | 0.00 (+0.00)  | 0.0              | 0.00        |
| 20 kHz sine, 0 dBFS, 44.1 kHz                  | 0.00            | 0.00 (+0.00)      | 0.00 (+0.00)  | 0.0              | 0.00        |
| 24 kHz sine, 0 dBFS, phase 45°, 96 kHz         | 0.00            | +0.04 (+0.04)     | 0.00 (+0.00)  | 0.0              | -3.01       |
| Clipped synthetic master, 44.1 kHz             | -0.23 (64x FFT) | -0.40 (-0.17)     | -0.19 (+0.04) | -0.3             | -0.41       |
| White noise at full scale, 48 kHz              | +5.64 (64x FFT) | +4.66 (-0.98)     | +5.60 (-0.04) | +5.3             | -0.01       |
| The master after MP3 at 128 kbit/s             | -0.41 (64x FFT) | -0.42 (-0.01)     | -0.42 (-0.01) | -0.4             | -0.42       |
| The master after AAC at 128 kbit/s             | +1.23 (64x FFT) | +1.11 (-0.12)     | +1.22 (-0.01) | +1.2             | +0.91       |

Measured on 2026-12-24 with ffmpeg 9.0.1. ffmpeg prints true peak to one decimal, so its column cannot be compared more finely than that.

The clipped master row, and the MP3 and AAC rows made from it, use the first 20 seconds of the demo file, most of which is its quiet opening section. The whole 3:32 file, measured in [the README's session](../README.md#a-session), reads +0.25 dBTP on the default meter. The two figures are different stretches of the same file, not a disagreement.

What the reference is:

- For the sines it is the amplitude, which is exact.
- For the EBU burst (cases 20 to 23) it is the peak of the 4x-rate signal the EBU document specifies, before it is decimated. The continuous peak is a little higher still. The EBU's expected value for these cases is 0.0 dBTP.
- For everything else there is no analytic answer. The reference is band-limited interpolation by FFT zero-padding at 64x, around the six largest sample peaks in each channel. It is the best estimate I have, and it is not ground truth. In particular it looks only near the largest samples, so it can miss a peak that rises from small ones.

## What I take from it

On every signal with a known answer, `precise` is within 0.01 dB. The default is within the EBU tolerance on all of them and outside ±0.1 dB on two.

`precise` is not perfect either. On the clipped master it reads 0.04 dB **over** the FFT reference. I checked that this is the filter and not the reference: the FFT figure does not move between window sizes of 16 384 and 262 144, and windowed sincs of other lengths at that spot read between -0.12 and -0.22, getting to -0.22 only at several thousand taps per phase. A finite filter has a little passband error near Nyquist, and clipped material has energy there. So read `precise` as good to a few hundredths of a dB, not as exact.

ffmpeg's meter sits between the two on the hard cases: it is closer than Annex 2 on noise and clipped material, and it too reads under the reference there.

The codec rows are the practical point. The master's sample peak is -0.41 dBFS. After AAC at 128 kbit/s the decoded file peaks at +1.2 dBTP. A true-peak limit exists to leave room for that, and no interpolator applied to the master predicts it. Measure the encoded file if that is the one you ship.

## Why not make the better filter the default

Because then the number would not be a BS.1770 true peak, and the README says it is. Two meters that both follow Annex 2 should agree to the last digit. A better interpolator that nobody else runs gives a figure nobody else can reproduce. So the standard's meter is the default and the alternative is opt-in and labelled.
