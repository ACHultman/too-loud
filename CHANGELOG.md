# Changelog

Notable changes to too-loud. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the versions follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.2.0] - 2026-12-24

A web page. The server's tools, inputs and outputs are unchanged.

### Added

- **<https://achultman.github.io/too-loud/>**: drop an audio file and get its integrated loudness, loudness range, true peak and sample peak, what each delivery target does with it, loudness over time, and a short reading of what that means. It runs in the browser. The file never leaves the machine: the page's Content-Security-Policy forbids it any connection, and a test records every request to check.
- A second page, `dose.html`: a level in dBA and a duration in, the NIOSH and OSHA daily dose and the WHO-ITU weekly share out, with the caveats on the page and not behind a link.
- The page is built from the same files as the server: the meter, the target table, the exposure arithmetic and the wording. `npm run build:web` builds it into `site/` with esbuild, the one new build dependency.
- `Analyzer.series()`: momentary and short-term loudness on the 100 ms grid, which the page draws.
- `npm run test:web`: Playwright in Chromium, Firefox and WebKit at desktop and phone sizes. It compares the page's built worker with the Node meter on the 29 EBU synthetic signals, puts every format beside the server's reading of the same file, runs axe-core in both colour schemes, and records the network.
- CI builds the page, runs those tests, publishes the page to GitHub Pages from `main` once every job is green, and runs the tests again against the published copy.
- [docs/web.md](docs/web.md): how browser decoding differs from the server's, with the measurements.

### Changed

- The `Analyzer` moved to `src/dsp/analyzer.ts` and the wording of results to `src/report.ts`, so that neither needs Node. `src/analyze.ts` still exports `Analyzer` and `Measurement`. Nothing the server prints has changed; the README picture is drawn from its output and CI checks it is the same.
- Development installs now bring in esbuild and Playwright. `npx github:ACHultman/too-loud` builds the server exactly as before; it takes a little longer to install.

### Not verified

- The page in Safari itself, or in any browser on Windows, Android or iOS. The tests run Playwright's builds of three engines on Linux in CI, and I ran them on macOS, plus Google Chrome.
- The page on a machine with little memory, or on a real phone. An hour of stereo audio needed 2 to 7 GB on my machine, depending on the browser.
- The page with a screen reader. axe-core finds nothing; that is not the same.
- Why one Ogg Vorbis file, from ffmpeg's built-in encoder, reads 0.74 dB higher in true peak in all three browsers than in ffmpeg 9.0.1. A libvorbis file agrees to a millionth of a dB.
- Which decoder is right about Opus on Linux, where WebKit reads true peak 0.32 dB below ffmpeg.
- HE-AAC, audio in video files, and 5.1 in anything but WAV, through the page.

## [0.1.1] - 2026-12-24

A hardening release. One fix matters more than the rest.

**0.1.0 could silently drop dose-log entries.** If more than one copy of the server wrote to the same dose log at once (two MCP clients on one machine is enough), each read the file, added its entry and wrote the whole file back, and the later write erased the earlier entry. No error was reported to anyone. Measured against the built 0.1.0: six server processes logging one entry each, five rounds, kept 5 of 30. If you ran 0.1.0 from more than one client, the totals `todays_dose` reports for that period may be too low, and the missing entries cannot be recovered. With a single client, writes were already serialised and nothing was lost.

### Fixed

- The dose log is locked across processes for each read-modify-write, with a lock file beside it. A lock left by a process that died is taken over after ten seconds. A writer that cannot get the lock within fifteen reports `log_busy` and says nothing was changed, instead of losing the entry. The file format is unchanged and a 0.1.0 log loads as it is.
- An unexpected exception is no longer passed to the model as `Unexpected failure: <whatever it said>`. It is logged in full to stderr, and the model gets one fixed sentence ending `[internal_error]`. Failures the user can fix keep their own messages and codes.
- A dose-log directory that cannot be created or written is reported as `log_unwritable`, naming the directory and the system's error code.
- A request the client cancelled is answered `Cancelled.` whatever the SDK aborted it with, and is not logged as a fault.
- The server passes an `onerror` to the SDK, so a failure while setting up a connection is written to stderr instead of vanishing.
- The SIGINT and SIGTERM handlers are installed before the `listening on stdio` line is written, so a signal sent as soon as that line appears closes the transport and exits 0 instead of killing the process.
- `--version` and `--help` no longer call `process.exit()` straight after writing, which could cut off output going down a pipe.

### Changed: behaviour you may notice

- **Tool inputs are strict.** A parameter a tool's schema does not list is now refused, as an `isError` result that names it (`Unrecognized key: "lable"`). 0.1.0 ignored it and carried on, so `log_exposure` with `lable` logged an unlabelled entry. A caller that was sending extra keys will now get an error. This applies to all seven tools and to the `calibration` and `segments` objects inside them. Published input schemas now carry `additionalProperties: false`.
- **Relative paths in the environment are refused at startup.** `TOO_LOUD_DATA_DIR`, each entry of `TOO_LOUD_ALLOWED_DIRS`, and a `TOO_LOUD_FFMPEG` with a directory in it have to be absolute, or be `~` or start with `~/`, which is now expanded to the home directory. Anything else exits with code 1 and a line on stderr. 0.1.0 took a relative path from the working directory, wherever the client had started the server. A bare command name in `TOO_LOUD_FFMPEG` is still looked up on the `PATH`.
- **An unknown command-line argument exits with code 2** and a pointer to `--help`. 0.1.0 ignored it and started the server.
- **A dose log the server cannot fully read is refused, not treated as empty.** 0.1.0 skipped entries it could not read and took a file with no `entries` list for an empty log, and the next write then replaced the file without them. Now `todays_dose`, `log_exposure` and `clear_dose_log` all report `log_unreadable`, change nothing, and say to move the file aside. A log written by 0.1.0 is not affected.
- Settings are read once at startup, not once per connection.
- A write to the dose log leaves `dose-log.json.lock` in the data directory for the few milliseconds it takes.

### Added

- `npm run smoke`: packs the project, installs the tarball in an empty directory and holds a session with the installed server in both protocol eras.
- `npm run check`, `npm run pedant` and `npm run validate:server-json` (against the MCP Registry's schema, vendored in `schemas/`).
- Tests drive the server in both protocol eras, 2026-07-28 and the 2025 handshake, in memory and over stdio. 0.1.0's tests only ever used the 2025 handshake.
- A test with six server processes writing one dose log.
- CI: install from git with `npx` on npm 10, 11 and 12; a time limit on every job; the mcp-pedant audit run with `--probe-writes`, followed by a check that it wrote nothing; `server.json` validated; the tarball smoke test.
- A release workflow: publishing a GitHub Release checks the tag against `package.json`, builds the MCP Bundle on the tagged commit and attaches it with a `server.json` carrying its SHA-256. Nothing is published to npm or to the MCP Registry.
- Dependabot for the GitHub Actions and the npm dependencies.

### Not verified

- The stale-lock takeover has a window I did not close: it needs a writer to crash holding the lock and two others to take the lock over within microseconds of each other. The holder re-checks its lock immediately before replacing the file, which narrows it and does not remove it.
- The lock is tested on Linux, macOS and Windows in CI on local disks. I have not tried a data directory on a network file system.

## [0.1.0] - 2026-12-24

The first release.

### Added

- `measure_loudness`: integrated loudness, loudness range, maximum short-term and momentary loudness and true peak of a local audio file, per ITU-R BS.1770-5 and EBU R 128, written from the Recommendation. Passes the 29 synthetic checks of EBU Tech 3341 and Tech 3342 (2023).
- `measure_loudness` takes `true_peak`: `bs1770` (the default, the filter in BS.1770-5 Annex 2) or `precise` (8x oversampling through a longer filter). The result says which was used. See [docs/true-peak.md](docs/true-peak.md).
- `compare_targets`: what Spotify, Apple, SoundCloud, EBU R 128, ATSC A/85 and AES TD1008 say they do with a given loudness, with each publisher's wording and link. Platforms that publish no figure are listed as such.
- `listening_time`, `noise_dose`, `log_exposure`, `todays_dose`, `clear_dose_log`: NIOSH, OSHA and WHO-ITU exposure arithmetic, and a local dose log.
- An optional playback calibration that turns a file's level into an estimated dBA, with the assumptions listed.
- Native decoders for WAV (PCM and float, RF64 and BW64, WAVE_FORMAT_EXTENSIBLE), AIFF and AIFF-C, and FLAC (4 to 32 bits, streamed, with each frame's CRC and the file's MD5 checked). Other formats go through ffmpeg when it is installed, restricted to local files and a short list of audio formats.
- Paths may be `file://` URIs for local files.
- Limits on file size, measurement time and programme length. A cancelled MCP request stops the decode.
- `npm run conformance`, `npm run truepeak-study`, `npm run bench` and `npm run demo`, which print the tables in the README.
- `npm run mcpb` builds an MCP Bundle for a GitHub release, and `server.json` describes it for the MCP Registry. Nothing is published to npm or to the registry yet.
- CI on Linux, macOS and Windows under Node 22 and 24, and an audit of the built server by [mcp-pedant](https://github.com/ACHultman/mcp-pedant).

### Not verified

- EBU Tech 3341 cases 7 and 8 and Tech 3342 cases 5 and 6 need recordings the EBU distributes under terms that forbid redistribution. They are opt-in (`TOO_LOUD_EBU_DIR`) and I have not been able to run them.

[Unreleased]: https://github.com/ACHultman/too-loud/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/ACHultman/too-loud/compare/v0.1.1...v0.2.0
[0.1.1]: https://github.com/ACHultman/too-loud/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/ACHultman/too-loud/releases/tag/v0.1.0
