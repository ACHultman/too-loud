# Changelog

Notable changes to too-loud. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the versions follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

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

[Unreleased]: https://github.com/ACHultman/too-loud/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/ACHultman/too-loud/releases/tag/v0.1.0
