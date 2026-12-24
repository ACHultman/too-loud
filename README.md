# too-loud

[![CI](https://github.com/ACHultman/too-loud/actions/workflows/ci.yml/badge.svg)](https://github.com/ACHultman/too-loud/actions/workflows/ci.yml)

An MCP server, and a web page, that answer two questions about audio: how loud is this file, and what does a given level do to my ears over a given time.

**[Use it in your browser](https://achultman.github.io/too-loud/).** Drop a file, read the answer. The file never leaves your machine: it is decoded and measured in the tab, there is no server and no analytics, and the page makes no network request once it has loaded.

<picture>
  <source media="(prefers-color-scheme: dark) and (max-width: 640px)" srcset=".github/readme/hero-dark-narrow.svg">
  <source media="(prefers-color-scheme: dark)" srcset=".github/readme/hero-dark.svg">
  <source media="(max-width: 640px)" srcset=".github/readme/hero-light-narrow.svg">
  <img src=".github/readme/hero-light.svg" width="836" alt="A session with the too-loud MCP server. First, measure_loudness on a WAV master: integrated loudness minus 7.5 LUFS, loudness range 5.6 LU, true peak plus 0.25 dBTP, then what each service does on delivery: Spotify turns it down 6.5 dB, Apple Music 8.5 dB, YouTube publishes no figure, Bandcamp plays it as mastered. Second, noise_dose for an hour of rehearsal at 97 dBA and ninety minutes on a train at 85: 219 percent of the NIOSH daily dose, 42 percent of OSHA's, 137 percent of the WHO-ITU week, and the line: over the NIOSH limit and legal under OSHA, both statements are true.">
</picture>

The first is a measurement. It reads a file and reports integrated loudness, loudness range, short-term and momentary maxima and true peak, per ITU-R BS.1770-5 and EBU R 128, then says what the streaming services will do with it, where they have said.

The second is arithmetic. Give it a level in dBA and a duration and it works out the NIOSH dose, the OSHA dose, the WHO-ITU weekly allowance, and how long you have left today.

It keeps the two apart. A file's LUFS is a digital level. It is not sound pressure at an ear, and the server will not pretend it is unless you tell it how your playback chain is calibrated.

The server runs locally over stdio. No network, no telemetry. The [web page](#the-web-page) is the same meter built for a browser.

## Install

Node 22.18 or later. Nothing is on npm; `npx` installs from GitHub and builds on install.

Claude Code:

```sh
claude mcp add too-loud -- npx -y github:ACHultman/too-loud#v0.2.0
```

npm 12 needs `--allow-git=root` after `-y`.

Claude Desktop, in `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "too-loud": {
      "command": "npx",
      "args": ["-y", "github:ACHultman/too-loud#v0.2.0"]
    }
  }
}
```

Anything else that speaks MCP over stdio: run `npx -y github:ACHultman/too-loud#v0.2.0`, or clone, `npm install`, and run `node dist/index.js`.

Pin the tag, as above, so an update is something you choose. Use the tag and not a full 40-character commit SHA: npm 10 fails on those with "GitFetcher requires an Arborist constructor to pack a tarball". A ref name or a 12-character short SHA works on npm 10.9, 11.17 and 12.2, which are the three I tried.

npm 12 refuses git packages unless told otherwise. There, add `--allow-git=root` after `-y`. That permits the package you named and not git dependencies further down.

[Settings](#settings) are environment variables, all optional. [SECURITY.md](SECURITY.md) says what the server will and will not open.

## A session

This is `npm run demo`: the built server, started as a child process and driven over stdio by the SDK client. The "master" is synthesised by the script (a loop into a clipper), so the session is reproducible and nobody's record is in the repo. Paths are shortened to `/demo`; nothing else is edited.

```text
> measure_loudness {"path":"/demo/night-drive-master.wav","targets":["spotify","apple_music","youtube","bandcamp"]}
/demo/night-drive-master.wav
  wav, pcm_s24le, 44100 Hz, stereo, 3:32

  Integrated loudness   −7.5 LUFS
  Loudness range        5.6 LU
  Max short-term (3 s)  −6.2 LUFS
  Max momentary (0.4 s) −5.8 LUFS
  True peak             +0.25 dBTP  (4x oversampled)
  Sample peak           −0.40 dBFS

On delivery:
  Spotify (Normal)           Turned down 6.5 dB to −14.0 LUFS. True peak is +0.3 dBTP; the stated maximum is −2.0 dBTP.
  Apple Music (Sound Check)  Turned down 8.5 dB to −16.0 LUFS. True peak is +0.3 dBTP; the stated maximum is −1.0 dBTP.
  YouTube                    No published figure, so nothing to compute.
  Bandcamp                   Played as mastered. Bandcamp says it does not normalise.

Sound pressure: not estimated. LUFS and dBFS are digital levels: they say how large the numbers in the file are, not how loud a converter, amplifier, volume knob and pair of headphones make them. No calibration was supplied, so no dB SPL or noise dose is estimated.

Note: True peak is over full scale by 0.25 dB: this will clip a converter or codec with no headroom.

> measure_loudness {"path":"/demo/night-drive-master.wav","targets":["spotify"],"calibration":{"sensitivity_db_spl_per_mw":100,"impedance_ohms":32,"source_vrms_at_full_scale":1,"volume_db":-6}}
/demo/night-drive-master.wav
  wav, pcm_s24le, 44100 Hz, stereo, 3:32

  Integrated loudness   −7.5 LUFS
  Loudness range        5.6 LU
  Max short-term (3 s)  −6.2 LUFS
  Max momentary (0.4 s) −5.8 LUFS
  True peak             +0.25 dBTP  (4x oversampled)
  Sample peak           −0.40 dBFS

On delivery:
  Spotify (Normal)  Turned down 6.5 dB to −14.0 LUFS. True peak is +0.3 dBTP; the stated maximum is −2.0 dBTP.

Sound pressure (estimate): about 91 dBA at the louder ear, averaged over the file.
  Calibration: 100.0 dB SPL/mW at 32 Ω = 114.9 dB SPL/V, 1 V RMS at full scale (+0.0 dBV) − 6.0 dB volume = 108.9 dB SPL at 0 dBFS.
  One play: 3.1% of the NIOSH daily dose, 0.9% of OSHA’s, 1.9% of the WHO-ITU week.
  At that level NIOSH allows 1 h 55 min a day.
  An estimate: the calibration is taken on trust, the headphone is assumed flat, and no diffuse-field correction is applied. This is arithmetic from published exposure limits, not a medical device and not advice about your hearing.

Note: True peak is over full scale by 0.25 dB: this will clip a converter or codec with no headroom.

> listening_time {"level_dba":100}
At 100 dBA:
  NIOSH (85 dBA / 8 h, 3 dB)   15 min per day
  OSHA  (90 dBA / 8 h, 5 dB)   2 h per day
  WHO-ITU (80 dBA / 40 h)      24 min per week
OSHA allows 8 times as long as NIOSH at this level.
This is arithmetic from published exposure limits, not a medical device and not advice about your hearing.

> noise_dose {"segments":[{"level_dba":97,"minutes":60,"label":"rehearsal"},{"level_dba":85,"minutes":90,"label":"train, earbuds"}],"then_level_dba":80}
2 h 30 min in total, averaging 93.4 dBA.
  NIOSH dose     219%   8-hour TWA 88.4 dBA
  OSHA dose       42%   8-hour TWA 83.8 dBA
  WHO-ITU        137%   of a week’s allowance
Left today at 80 dBA: NIOSH none, OSHA 18 h 27 min.
Over the NIOSH limit and legal under OSHA. Both statements are true.
This is arithmetic from published exposure limits, not a medical device and not advice about your hearing.

> measure_loudness {"path":"/demo/final-FINAL-v7.wav"}
(isError) No file at /demo/final-FINAL-v7.wav. [file_not_found]
```

## The web page

<https://achultman.github.io/too-loud/> is for people without an MCP client. Drop an audio file, or press the demo button, and it shows integrated loudness, loudness range, true peak and sample peak; what each [delivery target](#delivery-targets) does with the file, in the same words the server uses; loudness over time; and a short reading of what it means. A second page works out a NIOSH, OSHA and WHO-ITU dose from a level and a duration.

It is the same code. The page is built from the files in `src/` that the server is compiled from: the meter, the target table, the exposure arithmetic and the wording. A test fails if the page grows its own copy or if one of those files starts needing Node. The 29 EBU synthetic signals go through the page's built worker in Chromium, Firefox and WebKit and through the Node meter, and every figure agrees to within 1e-12, relative.

Only the decoding differs. The server reads WAV, AIFF and FLAC itself and gives the rest to ffmpeg. A page has `decodeAudioData`, which returns 32-bit floats and quietly resamples to the rate of the context it was called on. So the page reads the file's own sample rate from its header and asks for a context at that rate. Nothing is resampled. Where it cannot do that, it decodes at 48 kHz and says so in the result.

What that came to on a 20-second test master, page against server, on macOS:

| File                                    | Difference from the server                                                      |
| --------------------------------------- | ------------------------------------------------------------------------------- |
| WAV, 24-bit and 32-bit float, to 96 kHz | None to twelve decimal places, in all three engines                             |
| WAV and FLAC, 16-bit                    | None in WebKit. 0.0003 dB and 0.0001 LU high in Chrome; in Firefox for WAV only |
| MP3, AAC, Opus (server side: ffmpeg)    | Under 0.0002 LU and 0.0004 dB of true peak, with the WebKit exceptions below    |
| Ogg Vorbis                              | None from libvorbis. A file from ffmpeg's own encoder: true peak 0.74 dB high   |
| Resampled by the browser (the fallback) | Up to 0.05 LU, 0.06 dB of true peak, 0.12 dB of sample peak                     |

WebKit is the exception. Its MP3 loudness came out up to 0.009 LU low on macOS and 0.019 LU low on Linux, and on Linux it read an Opus file's true peak 0.32 dB below ffmpeg's. The Vorbis row is one file I cannot explain: all three browsers agree with each other and not with ffmpeg 9.0.1.

What a browser will decode is up to the browser. Chrome 159, Firefox 162 and Playwright's WebKit 27.2, all on macOS, read WAV, MP3, FLAC, AAC, Ogg Vorbis and Opus. Only WebKit read Apple Lossless and AIFF. In CI on Linux, Playwright's Chromium and Firefox did the same, and its WebKit read all eight. I have not run Safari itself, or anything on Windows, Android or iOS. A file the browser refuses gets an error, not a number.

A browser decodes a whole file into memory, at four bytes a sample. An hour of stereo at 44.1 kHz took 7 to 19 seconds and 2 to 7 GB of memory on a 48 GB Apple M5 Pro, depending on the browser, and 11 to 21 seconds on a 16 GB CI runner. The page stops at a 1,536 MB file or 2,048 MB of decoded audio, which is 1 hour 41 minutes of stereo at 44.1 kHz. That limit is a guess at what an ordinary machine survives: I have not tried one with 8 GB, or a real phone. The server streams and has no such limit.

The page weighs about 70 kB, 27 kB gzipped, in four requests. There is no framework, no font, no image and no third-party script. Its Content-Security-Policy has `connect-src 'none'`, so the browser itself refuses any connection the page might try to open. A test records every request in each browser: four when the page loads, none after. axe-core finds no WCAG A or AA violation in either colour scheme, at desktop or phone size, in any of the three engines. I have not tested it with a screen reader.

It has no "precise" true-peak mode and takes no playback calibration, so it never estimates sound pressure. [docs/web.md](docs/web.md) has the full tables, the method, and the list of what is not handled.

## Tools

| Tool               | What it does                                                                                      |
| ------------------ | ------------------------------------------------------------------------------------------------- |
| `measure_loudness` | Measures a local audio file. Optional `targets`, `calibration` and `true_peak`.                   |
| `compare_targets`  | Same target comparison, from numbers you already have.                                            |
| `listening_time`   | Permitted time at a level under NIOSH, OSHA and WHO-ITU.                                          |
| `noise_dose`       | Dose and 8-hour TWA for a list of level and duration segments, and time left at a level you name. |
| `log_exposure`     | Adds an entry to a local dose log for today.                                                      |
| `todays_dose`      | Today's log and totals, plus the last seven days against the WHO-ITU allowance.                   |
| `clear_dose_log`   | Deletes today's entries or all of them.                                                           |

Every tool has an input schema and an output schema, returns `structuredContent` alongside readable text, and reports expected failures (no such file, not audio, too large, timed out, bad calibration) as `isError` results with a short code. A parameter the schema does not list is refused by name, not ignored. A failure that is the server's own fault is reported as one fixed sentence ending `[internal_error]`; the exception itself goes to the server's stderr and not to the model.

## Settings

All optional, all environment variables.

| Variable                | Meaning                                                | Default                      |
| ----------------------- | ------------------------------------------------------ | ---------------------------- |
| `TOO_LOUD_ALLOWED_DIRS` | Only read audio under these directories (a path list). | anywhere you can read        |
| `TOO_LOUD_MAX_FILE_MB`  | Largest file to open.                                  | 2048                         |
| `TOO_LOUD_TIMEOUT_S`    | Time limit for one measurement.                        | 180                          |
| `TOO_LOUD_FFMPEG`       | Path to ffmpeg, or `off`.                              | `ffmpeg` on the PATH, if any |
| `TOO_LOUD_DATA_DIR`     | Where the dose log lives.                              | `~/.too-loud`                |

A path in `TOO_LOUD_DATA_DIR`, in `TOO_LOUD_ALLOWED_DIRS` or in `TOO_LOUD_FFMPEG` has to be absolute, or be `~` or start with `~/`, which is expanded to your home directory (client config files do not go through a shell, so `~` would otherwise be a directory named `~`). Anything else stops the server at startup with exit code 1 and a line on stderr that names the variable: a relative path would be taken from whatever directory the client started the server in. `TOO_LOUD_FFMPEG` may also be a bare command name, which is looked up on the `PATH`. No `XDG_*` variable is read.

The dose log is one file, `dose-log.json`, and more than one copy of the server may write to it: two MCP clients on one machine is two servers. Each write takes a lock file beside it (`dose-log.json.lock`) for the few milliseconds it needs. A lock older than ten seconds is treated as left by a process that died and is taken over. A writer that cannot get the lock within fifteen seconds reports `log_busy` and writes nothing. 0.1.0 had no such lock and could lose entries; see the [changelog](CHANGELOG.md).

WAV (PCM and float, RF64 and BW64), AIFF, AIFF-C and FLAC (up to 32 bits) are decoded natively, in a stream, so memory does not grow with the length of the file. Other formats, and compressed audio inside a WAV or AIFF-C wrapper, go through ffmpeg if you have it, restricted to local files and a short list of audio formats so a playlist or a URL in disguise is refused. Without ffmpeg, an MP3 gets an honest "unsupported format".

Paths must be absolute, or start with `~/`, or be a `file://` URI for this machine. Any other URL is refused, and so are network (UNC) and device paths on Windows. Symlinks are resolved before the allowed-directory check, and only regular files are opened.

## LUFS, dB SPL, dBA, dose

**dBFS** is level relative to digital full scale. **LUFS** is the same idea after a filter that roughly tracks how loud things sound (K-weighting), averaged over the programme with quiet passages gated out. Both describe the numbers in the file.

**dB SPL** is sound pressure in air, relative to 20 µPa. **dBA** is dB SPL after A-weighting, which discounts low and very high frequencies. The exposure limits are written in dBA.

Between the two sit a converter, an amplifier, a volume control and a transducer. The same file is background music on a laptop speaker and a problem in efficient headphones turned all the way up. So the server reports sound pressure only when given a calibration: either the SPL a full-scale 1 kHz sine produces at the current volume, or the headphone's rated sensitivity and impedance plus the source's output voltage. It then A-weights the file itself, since K-weighting and A-weighting are different filters and a bass-heavy track reads lower in dBA than its LUFS suggests. The result is labelled an estimate, with its assumptions listed: the calibration is taken on trust, the headphone is assumed flat, and no diffuse-field correction is applied.

**Dose** is the fraction of a permitted exposure used up. The standards disagree about what is permitted:

|                                         | Limit for 8 hours          | Each halving of time costs | At 100 dBA        |
| --------------------------------------- | -------------------------- | -------------------------- | ----------------- |
| NIOSH (1998), a recommendation          | 85 dBA                     | 3 dB                       | 15 minutes a day  |
| OSHA 29 CFR 1910.95, the US legal limit | 90 dBA                     | 5 dB                       | 2 hours a day     |
| WHO-ITU H.870, for personal audio       | 80 dBA for 40 hours a week | 3 dB                       | 24 minutes a week |

Three decibels is a doubling of sound energy, so NIOSH and WHO-ITU are equal-energy rules: twice the energy, half the time. OSHA's 5 dB is older and more permissive, and it starts 5 dB higher. That is how one evening can be 219% of one limit and 42% of another.

This is arithmetic from published limits. It is not a medical device and it knows nothing about your hearing.

## How I checked the measurement

I wrote BS.1770 from the Recommendation instead of shelling out to ffmpeg. The measurement is the point of the project, so it should be something I can test against the standard directly, and a from-scratch meter runs anywhere Node does with no binary to find. The filter coefficients and the true-peak interpolator are the tables in BS.1770-5, copied from the document. For sample rates other than 48 kHz the two filters are re-derived from those tables by mapping them back to the analogue prototype and forward again at the new rate, with no extra constants.

The test is the EBU's own: Tech 3341 (meter conformance) and Tech 3342 (loudness range), 2023 editions, with the tolerances those documents print. The synthetic cases are fully specified in the text, so the test suite generates them in code. `npm run conformance` prints the full table; CI runs it on Linux, macOS and Windows.

| Cases              | Signal                                       | Expected                     | Measured                   | Tolerance      |
| ------------------ | -------------------------------------------- | ---------------------------- | -------------------------- | -------------- |
| 3341 #1, #2        | 1 kHz stereo at -23 and -33 dBFS             | M, S, I = -23.0, -33.0 LUFS  | -22.99, -32.99             | ±0.1 LU        |
| 3341 #3, #4, #5    | level steps, to exercise both gates          | I = -23.0 LUFS               | -23.01, -23.01, -22.98     | ±0.1 LU        |
| 3341 #6            | 5.0 surround                                 | I = -23.0 LUFS               | -23.02                     | ±0.1 LU        |
| 3341 #9, #10, #11  | short-term meter dynamics                    | S = -23.0 LUFS; error 0.0 LU | -22.99; +0.01              | ±0.1 LU        |
| 3341 #12, #13, #14 | momentary meter dynamics                     | M = -23.0 LUFS; error 0.0 LU | -22.96, -22.99; +0.01      | ±0.1 LU        |
| 3341 #15, #16, #18 | inter-sample sines at fs/4 and fs/8          | -6.0 dBTP                    | -6.02, -5.98, -6.03        | +0.2 / -0.4 dB |
| 3341 #17           | inter-sample sine at fs/6                    | -6.0 dBTP                    | -6.32                      | +0.2 / -0.4 dB |
| 3341 #19           | fs/4 sine over full scale                    | +3.0 dBTP                    | +3.03                      | +0.2 / -0.4 dB |
| 3341 #20 to #23    | one inter-sample peak, four sampling offsets | 0.0 dBTP                     | -0.13, -0.09, -0.21, -0.09 | +0.2 / -0.4 dB |
| 3342 #1 to #4      | level steps                                  | LRA = 10, 5, 20, 15 LU       | 10.00, 5.00, 20.00, 15.00  | ±1 LU          |

29 checks, 29 pass. The true-peak rows are the default meter.

**Not run:** Tech 3341 #7 and #8 and Tech 3342 #5 and #6. Those four use two real programme recordings from the [EBU loudness test set](https://tech.ebu.ch/publications/ebu_loudness_test_set). I can't regenerate them in code. The EBU's terms of use (July 2019) allow them for assessing audio equipment in internal research and development, and say "You may not copy, modify, merge, publish, distribute, sublicense, and/or sell copies", so they are not in this repository and no script here fetches them. I also could not get them: the EBU's site answered my downloads with a 403. Until someone runs them, the claim is "passes every synthetic case", not "EBU Mode compliant".

To run them yourself: download the test set from the EBU under its terms, unpack it, and set `TOO_LOUD_EBU_DIR` to the directory. `npm test` and `npm run conformance` then measure the four cases against -23.0 LUFS ±0.1 and LRA 5 and 15 LU ±1. That code path is tested with stand-in files only. If you run it, I would like to hear the numbers.

Case 17 reads 0.3 dB low. That is the interpolation filter in BS.1770 Annex 2 being what it is: twelve taps per phase, a stopband about 40 dB down. It is inside the tolerance, which is lopsided for this reason.

### True peak

The default true-peak meter is the one printed in BS.1770-5 Annex 2, because a figure quoted against a spec should come from the meter the spec describes. It is a short filter. On my test signals it reads between 0.30 dB under and 0.17 dB over the real peak of a sine, depending on frequency and phase, and about 1 dB under on full-scale white noise.

`"true_peak": "precise"` asks for a different interpolator: 8x oversampling through a 48-tap-per-phase windowed sinc. It reads every signal with a known answer within 0.01 dB. It is not the standard's meter, the output says so, and it is slower. Use it when a file is within a few tenths of a limit.

| Signal                              | Real peak       | Annex 2 (default) | `precise` | ffmpeg `ebur128` |
| ----------------------------------- | --------------- | ----------------- | --------- | ---------------- |
| Tech 3341 #17, fs/6 sine at 0.5     | -6.02           | -6.32             | -6.02     | -6.0             |
| Tech 3341 #22, inter-sample burst   | -0.13           | -0.21             | -0.13     | -0.1             |
| 19 kHz sine at 0 dBFS, 48 kHz       | 0.00            | +0.17             | 0.00      | 0.0              |
| Clipped synthetic master, 44.1 kHz  | -0.23 (64x FFT) | -0.40             | -0.19     | -0.3             |
| White noise at full scale, 48 kHz   | +5.64 (64x FFT) | +4.66             | +5.60     | +5.3             |
| That master after AAC at 128 kbit/s | +1.23 (64x FFT) | +1.11             | +1.22     | +1.2             |

All dBTP. Where there is no analytic answer the reference is a 64x FFT interpolation, which is my best estimate and not ground truth; `precise` reads 0.04 dB over it on the clipped master. The clipped master rows use the first 20 seconds of the demo file, most of which is its quiet opening section. The whole 3:32 file, measured in [the session above](#a-session), reads +0.25 dBTP on the default meter. The full table, the method and the reasoning are in [docs/true-peak.md](docs/true-peak.md), and `npm run truepeak-study` reproduces it.

### Other checks

- Against ffmpeg's `ebur128` filter where ffmpeg is installed: integrated loudness within 0.1 LU on an MP3 decoded by both. On synthesised programme at 22.05, 44.1, 48 and 96 kHz, a manual comparison agreed to ffmpeg's printed precision for integrated loudness and range.
- The native FLAC decoder against ffmpeg's, sample for sample, on files written by a test-side encoder to hit the corners of RFC 9639: variable block sizes, every stereo mode, escaped and 5-bit Rice partitions, wasted bits, 8 to 32 bits. Outside the suite, a one-off comparison of WAV, AIFF, AIFF-C and RF64 files written by ffmpeg, at 8 to 32 bits and float, found no differing sample.
- The native FLAC decoder against the MD5 of the original audio that a FLAC file carries, over fixtures covering fixed and LPC prediction, stereo decorrelation, wasted bits, 16, 24 and 32 bit, 5.1, and block sizes at the edges of the header's table. The fixtures are synthesised tones and noise. Each frame's CRC-16 is checked as well, so a file with no MD5 is still verified.
- Exposure maths against the tables the standards print: NIOSH Table 1-1, OSHA Table G-16a and the Appendix A dose-to-TWA table, and the H.870 weekly allowance. Two rows are exempted as misprints in the NIOSH document and the tests say which: Table 1-1 gives 18 min 59 s at 99 dBA where its own formula gives 18 min 54 s, and Table 1-2 gives a TWA of 102.0 for a 50,000% dose where the formula gives 112.0.
- Properties, on generated inputs: X dB of gain moves every loudness figure by X LU and leaves range alone; block size and channel order don't change the result; +3 dB halves NIOSH time and +5 dB halves OSHA time; dose is additive.
- Every tool through an in-memory MCP client, and the built server over real stdio. Cancelling a request stops the decode.
- The web page in Chromium, Firefox and WebKit, at desktop and phone sizes, on every push, and again against the published page after each deploy. See [The web page](#the-web-page).
- [mcp-pedant](https://github.com/ACHultman/mcp-pedant), my MCP server reviewer, audits the built server in CI. Any finding it rates low or higher fails the build.

## Speed

One hour of 16-bit 48 kHz audio, best of three runs, ffmpeg not involved. Apple M5 Pro, Node 24.19.0, macOS. "Before" is the code as first pushed (commit `c889ec8`); "after" is 0.1.0. `npm run bench` prints the "after" columns on your machine.

| Signal                           | Format | File     | Before  | After   | After, times real time |
| -------------------------------- | ------ | -------- | ------- | ------- | ---------------------- |
| stereo programme                 | WAV    | 659 MiB  | 7.75 s  | 4.53 s  | 795x                   |
| stereo programme                 | FLAC   | 462 MiB  | 19.75 s | 12.75 s | 282x                   |
| 5.1 programme                    | WAV    | 1978 MiB | 22.15 s | 12.04 s | 299x                   |
| 5.1 programme                    | FLAC   | 1387 MiB | refused | 36.16 s | 100x                   |
| stereo white noise at full scale | WAV    | 659 MiB  | 33.10 s | 15.19 s | 237x                   |
| stereo white noise at full scale | FLAC   | 671 MiB  | 41.90 s | 23.09 s | 156x                   |

The first version read a whole FLAC into memory and refused anything over 1 GiB. It now streams: measuring the one-hour stereo FLAC peaked at 104 MiB of resident memory, down from 560 MiB.

Full-scale noise is the worst case, because the true-peak meter skips stretches that cannot beat the peak it already has and noise gives it none to skip. The machine was not otherwise idle during these runs, so take the figures as rough.

The time went on three loops: reading PCM samples through a general-purpose reader, decoding FLAC residuals one bit-reader call at a time, and running each filter section in its own pass. Each now has a specialised loop, and a test that compares it bit for bit with the plain version. The measurements of all six files are identical to the last digit before and after.

## Delivery targets

Checked against each publisher's own page on 2026-12-24. The tool returns the wording and the link with every comparison.

| Target                               | What the publisher says                                                                                                                                                                                        | Source                                                                                                                                 |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Spotify                              | Normalises to -14 LUFS (ITU 1770). Loud setting -11 with a limiter, Quiet -19. Quiet tracks are raised only as far as -1 dBTP allows. Keep masters under -1 dBTP, or -2 if louder than -14.                    | [Spotify for Artists](https://support.spotify.com/us/artists/article/loudness-normalization/)                                          |
| Apple Podcasts                       | -16 LKFS ±1, true peak at or under -1 dBFS.                                                                                                                                                                    | [Audio requirements](https://podcasters.apple.com/support/893-audio-requirements)                                                      |
| Apple Music                          | No Sound Check figure in Apple Music's own documentation. The -16 used here comes from the podcasts page, which says Sound Check plays content "at -16 dB". How far quiet tracks are raised is not documented. | same, and [Apple Digital Masters](https://www.apple.com/apple-music/apple-digital-masters/docs/apple-digital-masters.pdf)              |
| SoundCloud                           | Normalises on playback; recommends -14 LUFS and -1 dBTP. Does not say whether quiet tracks are raised.                                                                                                         | [SoundCloud Help](https://help.soundcloud.com/hc/en-us/articles/360053660014-Will-SoundCloud-play-my-track-at-the-level-it-s-mastered) |
| EBU R 128                            | -23.0 LUFS, ±1.0 LU where that is not achievable in practice (live), -1 dBTP.                                                                                                                                  | [R 128-2023](https://tech.ebu.ch/publications/r128)                                                                                    |
| ATSC A/85                            | -24 LKFS for content exchanged without metadata, about ±2 dB, true peak under -2 dBTP.                                                                                                                         | [A/85](https://www.atsc.org/atsc-documents/a85-techniques-for-establishing-and-maintaining-audio-loudness/)                            |
| AES TD1008                           | -16 LUFS for track-normalised music (+0.2 LU, and not below -20), -1 dBTP at the codec input.                                                                                                                  | [AESTD1008.1.21-9](https://www.aes.org/technical/documentDownloads.cfm?docID=731)                                                      |
| YouTube, Tidal, Amazon Music, Deezer | **No published figure.** Their help pages say normalisation exists and give no number. The -14 everyone quotes for YouTube is measured by third parties, not stated by YouTube.                                | linked in each result                                                                                                                  |
| Bandcamp                             | Says it does not normalise.                                                                                                                                                                                    | [Bandcamp Help](https://get.bandcamp.help/en/articles/15263082-is-there-a-required-lufs-setting-for-my-audio-files)                    |

Where there is no published figure the tool says so and computes nothing. These pages change; the date is in the output so you can tell how stale it is.

## Limits

- Sample rates from 16 kHz to 768 kHz. Below 16 kHz the re-derived K-weighting drifts (0.2 dB at 8 kHz), so the server refuses instead of being slightly wrong.
- Channel layout is assumed from the channel count: mono, stereo, and 5.0, 5.1 and 7.1 in WAV order, with the surround weighting and LFE exclusion from BS.1770. Anything else is treated as unweighted channels and the result says so. Channel masks in the file are not read, and layouts with height channels are not recognised.
- True peak by default uses the BS.1770 Annex 2 filter: 4x below 88.2 kHz, 2x below 176.4 kHz, none above. See [True peak](#true-peak).
- Loudness range on anything under a minute is reported with a note; EBU R 128 advises against relying on it there.
- Native FLAC reads any length and the bit depths RFC 9639 allows, 4 to 32; the tests cover 8, 16, 20, 24 and 32. A file whose frames fail their CRC or whose audio fails its MD5 is refused as corrupt, not measured.
- A WAV or FLAC that ends early is measured as far as it goes, with a note.
- The dBA estimate assumes a flat headphone and applies no diffuse-field correction, which H.870 asks for. H.870 itself says the uncertainty of device-based dose estimates can be large. Treat the figure as "roughly this", and treat a measured calibration as much better than a datasheet sensitivity.
- The A-weighting curve is built from the constants in IEC 61672-1 as they are widely reproduced. I have not read the standard itself, which is paywalled. The digital filter is within 0.5 dB of that curve up to 20 kHz.
- The exposure limits were written for workplace noise over a working life. Applying them to music is common practice and still an extrapolation.
- The dose log is a JSON file you fill in by hand or by asking. Nothing is measured from a microphone and nothing listens.

Not goals: a limiter, a normaliser, batch processing, anything real-time.

## Sources

- ITU-R BS.1770-5 (11/2023), _Algorithms to measure audio programme loudness and true-peak audio level_. <https://www.itu.int/rec/R-REC-BS.1770>
- EBU Tech 3341 (2023), _Loudness metering: "EBU Mode" metering_. <https://tech.ebu.ch/publications/tech3341>
- EBU Tech 3342 (2023), _Loudness range_. <https://tech.ebu.ch/publications/tech3342>
- EBU R 128-2023, _Loudness normalisation and permitted maximum level of audio signals_. <https://tech.ebu.ch/publications/r128>
- NIOSH (1998), _Criteria for a Recommended Standard: Occupational Noise Exposure_, publication 98-126. <https://www.cdc.gov/niosh/docs/98-126/>
- OSHA, 29 CFR 1910.95 and Appendix A. <https://www.ecfr.gov/current/title-29/section-1910.95>
- ITU-T H.870 (03/2022), _Guidelines for safe listening devices/systems_. <https://www.itu.int/rec/T-REC-H.870>
- RFC 9639, _Free Lossless Audio Codec (FLAC)_. <https://www.rfc-editor.org/rfc/rfc9639>

## Development

```sh
npm install
npm test                 # builds, then runs everything
npm run conformance      # the EBU table
npm run truepeak-study   # the true-peak table (wants ffmpeg)
npm run bench            # the speed table; writes about 6 GB to the temp directory
npm run demo             # the session above
npm run mcpb             # an MCP Bundle in build/
npm run build:web        # the web page, into site/
npm run test:web         # the page in three browsers (npx playwright install first)
npm run lint && npm run typecheck
```

TypeScript, strict. Node runs the test sources directly, with no compile step for them. `npm test` builds `dist/` first because some suites start the built server. Two runtime dependencies: the MCP SDK and zod. The web page has none; esbuild bundles it. [CONTRIBUTING.md](CONTRIBUTING.md) has the house rules and [CHANGELOG.md](CHANGELOG.md) the history.

### MCP Registry

Not listed yet. The [MCP Registry](https://modelcontextprotocol.io/registry) holds metadata that points at a package somewhere else, and for a project that is not on npm it accepts an MCP Bundle attached to a GitHub release. So the pieces are here: `manifest.json`, `server.json`, and `npm run mcpb`, which builds `build/too-loud-0.2.0.mcpb` and a copy of `server.json` with the bundle's SHA-256 in it. `server.json` validates against the registry's schema and the manifest against the MCPB tool's. The bundle unpacks and the server in it runs. Publishing a GitHub Release runs a workflow that checks the tag against `package.json`, builds the bundle on the tagged commit and attaches it with that `server.json`. I have not installed the bundle in Claude Desktop, and nothing has been published to the registry or to npm.

## Related

- [mcp-pedant](https://github.com/ACHultman/mcp-pedant): the reviewer. It audits an MCP server and cites the spec for each finding.
- [mcp-stickler](https://github.com/ACHultman/mcp-stickler): the proxy. It sits between a client and a stdio server and enforces a policy.
- [careful-mcp-server](https://github.com/ACHultman/careful-mcp-server): the starter. It writes a TypeScript MCP server that passes the review.
- [claude-plugins](https://github.com/ACHultman/claude-plugins): the marketplace. It installs my MCP servers as Claude Code plugins.

## Licence

MIT. Copyright Adam Hultman.
