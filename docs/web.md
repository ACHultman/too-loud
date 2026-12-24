# The web page

<https://achultman.github.io/too-loud/>

A static page that does what `measure_loudness` and `compare_targets` do, for people without an MCP client. Drop a file and it reports integrated loudness, loudness range, true peak and sample peak, what each delivery target does with the file, and loudness over time. A second page, `dose.html`, is the `listening_time` and `noise_dose` arithmetic for one level and one duration.

This document is the detail behind the claims on the page: what is shared with the server, what is not, and what I measured.

## What is shared

The page is built by esbuild from `web/src` and from these files in `src/`, which the server is compiled from too:

| File                                                | What it is                                                     |
| --------------------------------------------------- | -------------------------------------------------------------- |
| `src/dsp/analyzer.ts`                               | The `Analyzer`: everything measured about a signal             |
| `src/dsp/loudness.ts`, `kweighting.ts`, `biquad.ts` | BS.1770 loudness, gating, loudness range                       |
| `src/dsp/truepeak.ts`                               | The Annex 2 true-peak meter                                    |
| `src/targets.ts`                                    | The delivery targets, their sources, and the verdict sentences |
| `src/exposure.ts`                                   | NIOSH, OSHA and WHO-ITU arithmetic                             |
| `src/report.ts`                                     | How figures and notes are worded                               |

There is no second copy of the maths. `test/web.test.ts` walks the imports of the three browser entry points and fails if any of them reaches a `node:` module, or if the page stops using one of the files above.

The measuring runs in a Web Worker (`web/src/worker.ts`). The page sends it decoded samples in pieces of 131,072 frames, transferred and not copied, and never more than four pieces ahead of what the worker has finished. The worker feeds each piece to the same streaming `Analyzer.process` the server calls.

## What is not shared: decoding

The server reads WAV, AIFF and FLAC with its own decoders, as a stream, and passes anything else to ffmpeg. A web page has one decoder it can call on a whole file, `decodeAudioData`, and it differs in three ways.

**It resamples without saying so.** `decodeAudioData` returns audio at the sample rate of the context it was called on, whatever rate the file is at. A page that uses the default context measures a 44.1 kHz file after the browser has resampled it to 48 kHz, or to whatever the sound card is set to. So `web/src/sniff.ts` reads the file's own rate from its header (WAV, AIFF, FLAC, MP3, ADTS, MP4 and M4A, Ogg Vorbis, Opus, CAF, WebM), and the page makes an `OfflineAudioContext` at that rate. Then nothing is resampled. The tests check this the direct way: a 24-bit WAV measures the same as on the server to twelve decimal places, which it would not after resampling.

When the header gives no rate, when the rate is outside the meter's 16 to 768 kHz, or when the browser will not make a context at that rate, the page decodes at 48 kHz and puts a note in the result.

**It returns 32-bit floats.** The server converts integer samples to 64-bit floats. For 16 and 24-bit PCM and 32-bit float files, a 32-bit float holds every sample exactly, so nothing is lost. A 32-bit integer or 64-bit float file would lose its lowest bits; I have not measured one.

**It decodes everything at once.** See [Size](#size).

### Measured differences

The same files through the page and through the server's path (`measureFile`: native decoders, or ffmpeg 9.0.1), on macOS. The file is `scripts/demo-signal.ts`, 20 seconds at 44.1 kHz unless it says otherwise: a loop into a clipper, about -10 LUFS. Differences are page minus server. "0" means under 1e-12.

| File                              | Engine          | Integrated, LU | True peak, dB | Sample peak, dB |
| --------------------------------- | --------------- | -------------- | ------------- | --------------- |
| WAV 24-bit                        | all three       | 0              | 0             | 0               |
| WAV 32-bit float, 48 kHz          | all three       | 0              | 0             | 0               |
| WAV 24-bit, 96 kHz                | all three       | 0              | 0             | 0               |
| WAV 16-bit                        | WebKit          | 0              | 0             | 0               |
| WAV 16-bit                        | Chrome, Firefox | +0.00013       | +0.00026      | +0.00026        |
| FLAC 16-bit                       | Firefox, WebKit | 0              | 0             | 0               |
| FLAC 16-bit                       | Chrome          | +0.00013       | +0.00026      | +0.00026        |
| Apple Lossless, AIFF              | WebKit          | 0              | 0             | 0               |
| MP3 192 kbit/s                    | Chrome          | +0.000001      | +0.0000005    | 0               |
| MP3 192 kbit/s                    | Firefox         | +0.00013       | +0.00009      | -0.00003        |
| MP3 192 kbit/s                    | WebKit          | -0.00002       | +0.00014      | -0.00003        |
| MP3 96 kbit/s, 22.05 kHz          | WebKit          | -0.0086        | +0.0001       | +0.0001         |
| AAC 192 kbit/s in M4A             | all three       | under 0.00004  | +0.000002     | +0.000002       |
| Opus 160 kbit/s                   | all three       | under 0.000001 | under 1e-7    | 0               |
| Ogg Vorbis, from ffmpeg's encoder | all three       | +0.0001        | **+0.74**     | **+0.74**       |

Three things in that table are worth a sentence.

The 0.00026 dB on 16-bit files is 20 log10(32768 / 32767). Chrome and Firefox read a 16-bit peak that much higher than the server does. It is far below anything the page prints.

The WebKit 22.05 kHz MP3 is the largest loudness difference I found in a file that decoded properly: 0.009 LU, with loudness range off by 0.013 LU.

The Vorbis row is a disagreement I can only half explain. On macOS all three browsers read the same true peak, 0.74 dB above what ffmpeg 9.0.1 reads from the same file, while loudness agrees to 0.001 LU. That file came from ffmpeg's built-in Vorbis encoder, because the ffmpeg on my machine has no libvorbis. In CI on Linux, where the file comes from libvorbis, all three browsers agree with ffmpeg to 0.000001 dB. So it looks like something about that one encoder's output and not about Vorbis in a browser. I have not found out what.

On Linux in CI, WebKit decodes through GStreamer, and two rows come out differently from macOS. Opus reads 0.32 dB lower in true peak and sample peak than ffmpeg, with loudness within 0.0004 LU. MP3 reads 0.008 LU lower at 44.1 kHz and 0.019 LU lower at 22.05 kHz, with loudness range 0.011 LU lower. Chromium and Firefox on Linux match their macOS rows, except that their Vorbis row is zero.

### What resampling would have cost

To put a number on the thing the page avoids, I decoded the same files at the wrong rate on purpose and measured both. Resampled minus native:

| File and conversion | Integrated, LU    | Loudness range, LU | True peak, dB    | Sample peak, dB |
| ------------------- | ----------------- | ------------------ | ---------------- | --------------- |
| WAV, 44.1 to 48 kHz | -0.007 to -0.013  | under 0.0003       | under 0.0003     | under 0.0003    |
| WAV, 48 to 44.1 kHz | -0.017 to -0.051  | up to -0.013       | under 0.001      | under 0.001     |
| WAV, 96 to 48 kHz   | -0.048 to -0.052  | -0.002             | under 0.001      | under 0.001     |
| MP3, 44.1 to 48 kHz | -0.0001 to -0.001 | 0                  | -0.038 to -0.055 | +0.115          |

The ranges are across Chrome 159, Firefox 162 and WebKit 27.2. So on this material resampling costs up to 0.05 LU and 0.06 dB of true peak, which is inside the 0.1 LU the EBU allows a meter and still not nothing. Sample peak moves most, which is what sample peak does. A signal built to have inter-sample peaks would move further; I have not measured how far.

### Not handled

- **HE-AAC with implicit signalling.** The header of such a file gives the rate of its AAC core, half the rate the decoder puts out. The page would then ask for half the rate, and the browser would resample down to it. Explicit signalling is read correctly. I have no such file and have not tested either case.
- **Video files.** The file picker accepts MP4, MOV and WebM, and the header reader finds the audio track. Whether a browser's `decodeAudioData` takes a file with a video track I have not tested.
- **Channel order above stereo.** The page assumes what the server assumes: WAV order, taken from the channel count. A 5.1 WAV is tested. A 5.1 AAC or FLAC, where a browser may reorder channels, is not.
- **A decoder that never answers.** WebKit on Linux, given a PNG, neither decoded it nor refused it. So a picture, a PDF, a zip or plain text is now refused before the decoder sees it, and any other decode is given 30 seconds plus 3 seconds per megabyte before the page stops waiting and says so.
- **A damaged file.** Chrome and Firefox decode what they can of a broken FLAC and report success. Where a lossless header states the length, the page compares it with what came back: under half and it refuses, under 98% and it measures with a note. A damaged MP3 or AAC has no stated length to compare with.

## Formats

It depends on the browser. These are files I generated, run through the page.

| Format                           | Chrome 159, macOS | Firefox 162, macOS | WebKit 27.2, macOS |
| -------------------------------- | ----------------- | ------------------ | ------------------ |
| WAV, 16 and 24-bit, 32-bit float | yes               | yes                | yes                |
| MP3                              | yes               | yes                | yes                |
| FLAC                             | yes               | yes                | yes                |
| AAC in M4A                       | yes               | yes                | yes                |
| Ogg Vorbis                       | yes               | yes                | yes                |
| Opus                             | yes               | yes                | yes                |
| Apple Lossless in M4A            | no                | no                 | yes                |
| AIFF                             | no                | no                 | yes                |

In CI the same tests run on Ubuntu with Playwright's Chromium 161, Firefox 162 and WebKit 27.2. Chromium and Firefox decode the same six formats and refuse the same two. WebKit there decodes all eight, and it reads the test-side encoder's FLAC that WebKit on macOS will not.

"WebKit" is the WebKit build that Playwright ships, not Safari. I have not run Safari, or any browser on Windows, Android or iOS.

One oddity: WebKit returns zero samples for the FLAC files written by this repository's test-side encoder (`test/flac-writer.ts`), which Chrome, Firefox, ffmpeg and the native decoder all read. It reads ffmpeg's FLAC. The page reports "no audio samples" for such a file. I have not found out what WebKit objects to.

## Size

A browser decodes a whole file into memory at four bytes a sample. An hour of stereo at 44.1 kHz is 1.2 GB decoded, and the compressed file is held alongside it until the decode finishes.

Measured on a 48 GB Apple M5 Pro, one hour of stereo at 44.1 kHz, start to result. Memory is the rise in resident size of the browser's processes, sampled twice a second with `ps`, so it is rough.

| File                  | Chrome 159  | Firefox 162  | WebKit 27.2 |
| --------------------- | ----------- | ------------ | ----------- |
| FLAC, 307 MB          | 8 s, 2.9 GB | 13 s, 1.8 GB | 9 s, 3.4 GB |
| MP3 128 kbit/s, 58 MB | 9 s, 3.7 GB | 13 s, 2.3 GB | 9 s, 2.7 GB |
| WAV 16-bit, 635 MB    | 7 s, 2.9 GB | 19 s, 2.4 GB | 8 s, 6.6 GB |

The longest gap between animation frames while that ran was 141 ms in Chrome, 20 ms in Firefox and 79 ms in WebKit. The tab stays usable.

The page refuses two things before it starts: a file larger than 1,536 MB, and one whose header says it will decode to more than 2,048 MB. That is 1 hour 41 minutes of stereo at 44.1 kHz, 46 minutes at 96 kHz. For MP3 the length is estimated from the first frame's bit rate, which is right for constant bit rate and rough for variable. For AAC, Vorbis and Opus the page cannot tell in advance and tries.

With the second limit lifted, two and three hours of FLAC and MP3 measured correctly in all three engines on that machine, in 17 to 42 seconds, with memory rising 3 to 9 GB. So the limit is a guess at what an ordinary machine survives, not a wall I hit. CI measures the same hour on a GitHub-hosted Linux runner with 16 GB: 11 to 15 seconds in Chromium, 15 to 21 in Firefox, 11 to 16 in WebKit, though Chromium there went up to 0.66 seconds between frames. I have not tried a machine with 8 GB of memory. I have not tried a real phone, and would expect a phone to give up well before an hour.

The MCP server streams and has none of this.

## Privacy

The file is read with `File.arrayBuffer()`, decoded and measured in the tab. There is no server to send it to. This is enforced rather than promised, by the policy in each page's `<meta http-equiv="Content-Security-Policy">`:

```
default-src 'none'; script-src 'self'; worker-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'none'; media-src 'none'; font-src 'none'; object-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'
```

`connect-src 'none'` means the page cannot open a connection to anywhere, this site included: no `fetch`, no XHR, no WebSocket, no beacon. No inline script or style is allowed, and there is none. `img-src data:` is for the icon in the tab, which is a data URI so that no browser goes looking for `/favicon.ico`.

What the tests check, in each of three engines at two sizes (`web/tests/page.spec.ts`):

- Loading the loudness page makes four requests: the HTML, one stylesheet, the page's script, the worker's script. All four are to the site.
- After that, running the demo, measuring two files, moving the chart reading, copying the result and being refused a text file make no request at all. The worker is started when the page loads so that its script is not fetched later.
- A `fetch` and an image request to another origin, made from inside the page, are refused by the policy, raise `securitypolicyviolation`, and never reach the network.
- Nothing about the file is written to the URL, the title, cookies, `localStorage` or `sessionStorage`.
- No element has a `style` attribute or an inline handler.

What that does not cover: GitHub Pages serves the files and sees the request for the page, like any host. The policy is in a `<meta>` element because GitHub Pages cannot send headers, and a `<meta>` policy cannot set `frame-ancestors`, so another site could put this page in a frame. Links to the publishers' pages are ordinary links, sent with `rel="noopener noreferrer"` and a `no-referrer` policy.

There are no fonts, images, analytics or third-party scripts. The clipboard is written to only when you press "Copy as text".

## Weight

`npm run build:web` prints this.

```
index.html                     10.3 kB    3.7 kB gzipped
dose.html                       6.4 kB    2.3 kB gzipped
styles.9f573ca35c.css           8.9 kB    2.7 kB gzipped
main.64fd21c426.js             38.7 kB   15.7 kB gzipped
worker.f79609a1e4.js           11.9 kB    4.8 kB gzipped
dose.3db198f5ae.js              4.6 kB    2.2 kB gzipped
The loudness page: 69.8 kB, 27.0 kB gzipped, in four requests.
The dose page: 19.8 kB, 7.2 kB gzipped, in three requests.
```

No framework. The only build dependency is esbuild.

## Accessibility

Checked by axe-core (WCAG 2.0, 2.1 and 2.2, levels A and AA) in each engine, at desktop and phone sizes, in light and dark, in three states of the loudness page (before a file, with a result and every disclosure open, after a refusal) and two of the dose page. It reports no violations. axe finds what a machine can find; I have not sat a screen-reader user in front of it, and I have not tested it with VoiceOver or NVDA myself.

By hand in the tests: the tab order, the file chooser opening from the keyboard, focus moving to the result heading when a measurement finishes, the result being announced through a live region, and the chart reading moving with the arrow keys.

The chart has four ways in: the picture, a sentence that says what it shows, a slider that reads both curves at any point and works from the keyboard, and a table. The two lines differ in colour and in weight. The colours were checked for separation under the common colour-vision deficiencies and for 3:1 contrast against both backgrounds.

## Tests

`npm run test:web` builds the page, serves it on localhost and runs Playwright: Chromium, Firefox and WebKit, each at a desktop size and a phone size. `TOO_LOUD_SITE_URL=https://achultman.github.io/too-loud/ npm run test:web` runs the same tests against the published page. CI does both, the second after each deploy.

- `parity.spec.ts`: the 29 signals of the EBU synthetic cases, written as raw floats, measured by the Node `Analyzer` and by the page's built worker in each engine. Every figure agrees to within 1e-12, relative. The largest difference seen is 3.6e-16, in all three engines. It is not asserted bit-for-bit because the meter calls `Math.log10`, `tan` and `atan`, which engines may round differently.
- `formats.spec.ts`: the table above. Lossless formats must agree with the server to 0.001; lossy ones to 0.03 LU and 0.1 dB. A format a browser refuses must be refused in words.
- `page.spec.ts`: the demo, the chart, copy, drop, refusals, silence, 5.1, the 8 kHz fallback, the keyboard, axe, the network.
- `dose.spec.ts`: the calculator against `src/exposure.ts`, its caveats, its validation, axe.
- `long.spec.ts`: an hour-long file, with `TOO_LOUD_LONG_MINUTES=60`.

Fixtures are generated by `web/tests/make-fixtures.ts`. Nothing in them is a recording.
