# Contributing

Bug reports are the most useful thing. For a wrong measurement, say what the file is (format, sample rate, channels, length), what too-loud reported, and what another meter reported, with its name and version. If you can share the file or a way to generate it, better.

## Working on it

Node 22.18 or later. ffmpeg is optional; some tests are skipped without it.

```sh
npm install
npm test                           # builds, then runs everything
npm run lint && npm run typecheck
```

Tests run the TypeScript sources directly. CI runs them on Linux, macOS and Windows under Node 22 and 24, and audits the built server with mcp-pedant.

## Rules I hold myself to

- **Numbers come from documents.** A filter coefficient, a limit or a delivery target has a source, and the source is cited next to it. If a publisher does not state a figure, the code says so and computes nothing.
- **Every claim in the README can be reproduced.** The tables come from `npm run conformance`, `npm run truepeak-study`, `npm run bench` and `npm run demo`. If you change a result, rerun the script and update the table. If something was not checked, the README says so.
- **No audio in the repository that someone else made.** Fixtures are synthesised by `scripts/make-fixtures.ts` and the tests generate the rest in code. The EBU's recordings stay out; see the README for how to run those cases yourself.
- **A speed-up comes with a test that the result did not change**, to the bit where that is possible.
- **Errors are for the person reading them.** Expected failures are `UserError`s with a code and a sentence that says what to do.

## Adding a delivery target

Add it to `src/targets.ts` with the publisher's own wording, a link to the publisher's own page, and the date you read it. Third-party measurements of what a platform does are not a source.

## Releases

The version lives in `package.json`, `manifest.json` and `server.json`; a test fails if they disagree or if `CHANGELOG.md` has no entry for it. Tags are `v` plus the version.

## The README picture

The terminal picture at the top of the README is drawn from real output by `scripts/render-hero.mjs`. If you change what the tool prints, run `npm run build && npm run hero`, look at the four files in `.github/readme/`, and commit them. The demo is synthesised and prints the same thing every time, so CI runs `npm run hero -- --check` and fails if the picture is out of date. The header of the script says what is cut and what styling is added.
