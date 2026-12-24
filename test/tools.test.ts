import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, describe, mock, test } from 'node:test';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { measureFile } from '../src/analyze.ts';
import { serve } from '../src/serve.ts';
import { createServer, SERVER_VERSION } from '../src/server.ts';
import { TARGETS } from '../src/targets.ts';
import { ERAS, LIMITS, OPEN, scratchDir } from './helpers.ts';
import { encodeWav, interSampleSine, tones } from './signals.ts';

// Everything below runs twice: once speaking 2026-07-28, once the 2025 handshake.
for (const { era, mode, negotiated } of ERAS) {
  describe(`the tools over ${era}`, () => {
    const dir = scratchDir();
    const dataDir = path.join(dir, 'data');
    let clock = new Date(2026, 11, 24, 10, 0, 0);

    const client = new Client(
      { name: 'too-loud-tests', version: '0.0.0' },
      { versionNegotiation: { mode } },
    );
    const config = {
      open: { ...OPEN, env: { TOO_LOUD_FFMPEG: 'off' } },
      limits: LIMITS,
      dataDir,
      now: () => clock,
    };
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    // Through the same entry the real binary uses, so the era decision is under test too.
    const handle = serve(() => createServer(config), { transport: serverSide });

    // A 1 kHz tone at -14 dBFS for 30 s: integrated -14 LUFS, A-weighted level -14 dBFS.
    const tone = path.join(dir, 'tone.wav');
    writeFileSync(tone, encodeWav(tones([{ seconds: 30, dbfs: -14 }]), 48_000, 'pcm24'));

    before(async () => {
      await client.connect(clientSide);
    });
    after(async () => {
      await client.close();
      await handle.close();
    });

    test('the era asked for is the era negotiated', () => {
      assert.equal(client.getNegotiatedProtocolVersion(), negotiated);
    });

    interface Result {
      isError?: boolean;
      content: { type: string; text?: string }[];
      structuredContent?: Record<string, unknown>;
    }

    async function call(name: string, args: Record<string, unknown>): Promise<Result> {
      return (await client.callTool({ name, arguments: args })) as Result;
    }
    const text = (result: Result): string => result.content.map((c) => c.text ?? '').join('\n');
    // The type parameter is a cast, used once on purpose: tests say what shape they expect.
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters
    const data = <T>(result: Result): T => {
      assert.notEqual(result.isError, true, text(result));
      assert.ok(result.structuredContent, 'expected structuredContent');
      return result.structuredContent as T;
    };

    interface Loudness {
      file: { container: string; duration_seconds: number; channels: number };
      loudness: Record<string, number | null> & { true_peak_method: string };
      a_weighted_level_dbfs: (number | null)[];
      targets: { id: string; gain_db: number | null; verdict: string }[];
      sound_pressure: {
        calibrated: boolean;
        note: string;
        estimated_level_dba: number | null;
        spl_at_full_scale_db: number | null;
        per_play: {
          niosh: { dose_percent: number; permitted: string | null };
          osha: { dose_percent: number };
          who_weekly_percent: number;
        } | null;
        assumptions: string[];
      };
      notes: string[];
      remark: string | null;
    }

    test('the server introduces itself and says what it is not', () => {
      assert.deepEqual(client.getServerVersion(), { name: 'too-loud', version: SERVER_VERSION });
      assert.match(SERVER_VERSION, /^\d+\.\d+\.\d+/);
      assert.match(client.getInstructions() ?? '', /not sound pressure/);
      assert.match(client.getInstructions() ?? '', /not a medical device/);
    });

    test('every tool has a title, schemas on both sides, and honest annotations', async () => {
      const { tools } = await client.listTools();
      assert.deepEqual(
        tools.map((tool) => tool.name),
        [
          'measure_loudness',
          'compare_targets',
          'listening_time',
          'noise_dose',
          'log_exposure',
          'todays_dose',
          'clear_dose_log',
        ],
      );
      for (const tool of tools) {
        assert.ok(tool.title, tool.name);
        assert.ok((tool.description ?? '').length > 60, tool.name);
        assert.equal(tool.inputSchema.type, 'object', tool.name);
        assert.equal(tool.outputSchema?.type, 'object', tool.name);
        assert.equal(tool.annotations?.openWorldHint, false, tool.name);
        assert.equal(typeof tool.annotations.readOnlyHint, 'boolean', tool.name);
      }
      const hint = (name: string) => tools.find((tool) => tool.name === name)?.annotations;
      assert.equal(hint('measure_loudness')?.readOnlyHint, true);
      assert.equal(hint('log_exposure')?.readOnlyHint, false);
      assert.equal(hint('log_exposure')?.destructiveHint, false);
      assert.equal(hint('clear_dose_log')?.destructiveHint, true);
    });

    test('measure_loudness: numbers, targets, and no sound pressure without a calibration', async () => {
      const result = await call('measure_loudness', { path: tone });
      const out = data<Loudness>(result);
      assert.equal(out.file.container, 'wav');
      assert.equal(out.file.duration_seconds, 30);
      assert.ok(Math.abs(out.loudness.integrated_lufs! - -14) < 0.05);
      assert.ok(Math.abs(out.loudness.true_peak_dbtp! - -14) < 0.2);
      assert.ok(Math.abs(out.loudness.loudness_range_lu!) < 0.1);
      assert.ok(Math.abs(out.a_weighted_level_dbfs[0]! - -14) < 0.05);
      assert.equal(out.targets.length, TARGETS.length);
      assert.match(out.targets.find((t) => t.id === 'spotify')!.verdict, /On target/);

      assert.equal(out.sound_pressure.calibrated, false);
      assert.equal(out.sound_pressure.estimated_level_dba, null);
      assert.equal(out.sound_pressure.per_play, null);
      assert.match(out.sound_pressure.note, /digital levels/);
      assert.match(out.sound_pressure.note, /No calibration was supplied/);

      const shown = text(result);
      assert.match(shown, /Integrated loudness\s+\u221214\.0 LUFS/);
      assert.match(shown, /Sound pressure: not estimated/);
      assert.doesNotMatch(shown, /dBA at the/);
      // Under a minute, so the LRA caveat applies.
      assert.match(out.notes.join(' '), /under a minute/);
    });

    test('measure_loudness: a calibration turns digital level into an estimate, labelled as one', async () => {
      const out = data<Loudness>(
        await call('measure_loudness', {
          path: tone,
          targets: ['spotify'],
          calibration: { spl_at_full_scale_db: 114 },
        }),
      );
      assert.deepEqual(
        out.targets.map((t) => t.id),
        ['spotify'],
      );
      const sp = out.sound_pressure;
      assert.equal(sp.calibrated, true);
      // 114 dB SPL at full scale, A-weighted level of -14 dBFS: 100 dBA.
      assert.ok(Math.abs(sp.estimated_level_dba! - 100) < 0.05);
      // NIOSH allows 15 minutes at 100 dBA; half a minute is 3.33%.
      assert.ok(Math.abs(sp.per_play!.niosh.dose_percent - 3.3) < 0.11);
      assert.equal(sp.per_play!.niosh.permitted, '15 min per day');
      // OSHA allows 2 hours: 0.42%.
      assert.ok(Math.abs(sp.per_play!.osha.dose_percent - 0.4) < 0.11);
      assert.match(sp.note, /estimate/i);
      assert.ok(sp.assumptions.length >= 3);
    });

    test('measure_loudness: calibration from a rated sensitivity', async () => {
      // 100 dB SPL/mW at 32 ohms is 114.9 dB SPL/V; 1 V RMS at full scale, volume at -10 dB.
      const out = data<Loudness>(
        await call('measure_loudness', {
          path: tone,
          calibration: {
            sensitivity_db_spl_per_mw: 100,
            impedance_ohms: 32,
            source_vrms_at_full_scale: 1,
            volume_db: -10,
          },
        }),
      );
      const expected = 100 + 10 * Math.log10(1000 / 32) - 10;
      assert.ok(Math.abs(out.sound_pressure.spl_at_full_scale_db! - expected) < 0.05);
      assert.ok(Math.abs(out.sound_pressure.estimated_level_dba! - (expected - 14)) < 0.1);
    });

    test('measure_loudness: when the budget is shorter than the file, it says so once', async () => {
      const out = data<Loudness>(
        await call('measure_loudness', { path: tone, calibration: { spl_at_full_scale_db: 134 } }),
      );
      // 120 dBA: NIOSH allows 9 seconds. The file is 30.
      assert.equal(out.remark, 'That is 9 s of budget. The file is 30 s.');
    });

    test('measure_loudness: expected failures come back as isError with a reason', async () => {
      const cases: [Record<string, unknown>, RegExp][] = [
        [{ path: path.join(dir, 'missing.wav') }, /No file at .*\[file_not_found\]/],
        [{ path: 'tone.wav' }, /absolute path.*\[bad_path\]/],
        [{ path: 'https://example.com/tone.wav' }, /URL.*\[bad_path\]/],
        [{ path: dir }, /is a directory.*\[not_a_file\]/],
        [{ path: tone, targets: ['myspace'] }, /Unknown target id: myspace/],
        [{ path: tone, calibration: {} }, /\[bad_calibration\]/],
        [
          {
            path: tone,
            calibration: { sensitivity_db_spl_per_mw: 100, source_vrms_at_full_scale: 1 },
          },
          /impedance_ohms/,
        ],
        [{ path: tone, calibration: { spl_at_full_scale_db: 300 } }, /not a\s+plausible|plausible/],
      ];
      for (const [args, pattern] of cases) {
        const result = await call('measure_loudness', args);
        assert.equal(result.isError, true, JSON.stringify(args));
        assert.match(text(result), pattern);
        assert.equal(result.structuredContent, undefined);
      }

      const notAudio = path.join(dir, 'notes.txt');
      writeFileSync(notAudio, 'not audio');
      const unsupported = await call('measure_loudness', { path: notAudio });
      assert.equal(unsupported.isError, true);
      assert.match(text(unsupported), /\[unsupported_format\]/);
    });

    test('measure_loudness: arguments the schema rejects are tool errors too', async () => {
      const result = await call('measure_loudness', { path: 42 });
      assert.equal(result.isError, true);
      assert.match(text(result), /Input validation error/);
    });

    test('measure_loudness: silence is reported as silence', async () => {
      const silent = path.join(dir, 'silence.wav');
      writeFileSync(silent, encodeWav([new Float64Array(96_000)], 48_000, 'pcm16'));
      const out = data<Loudness>(await call('measure_loudness', { path: silent }));
      assert.equal(out.loudness.integrated_lufs, null);
      assert.equal(out.loudness.true_peak_dbtp, null);
      assert.deepEqual(out.targets, []);
      assert.match(out.notes.join(' '), /silence/);
    });

    test('compare_targets: a loud master on every target, sources attached', async () => {
      const result = await call('compare_targets', { integrated_lufs: -8.5, true_peak_dbtp: 0.4 });
      const out = data<{
        sources_checked: string;
        targets: {
          id: string;
          gain_db: number | null;
          true_peak_ok: boolean | null;
          sources: { url: string }[];
        }[];
      }>(result);
      const spotify = out.targets.find((t) => t.id === 'spotify')!;
      assert.equal(spotify.gain_db, -5.5);
      assert.equal(spotify.true_peak_ok, false);
      assert.equal(out.targets.find((t) => t.id === 'youtube')!.gain_db, null);
      assert.ok(out.targets.every((t) => t.sources.length > 0));
      assert.match(text(result), /YouTube\s+No published figure/);
      assert.match(out.sources_checked, /^\d{4}-\d{2}-\d{2}$/);

      const unknown = await call('compare_targets', { integrated_lufs: -14, targets: ['nope'] });
      assert.equal(unknown.isError, true);
    });

    test('listening_time: NIOSH, OSHA and WHO-ITU at 100 dBA', async () => {
      const result = await call('listening_time', { level_dba: 100 });
      const out = data<Record<string, number | string | null>>(result);
      assert.equal(out.niosh_minutes_per_day, 15);
      assert.equal(out.osha_minutes_per_day, 120);
      assert.equal(out.who_minutes_per_week, 24);
      assert.match(String(out.why_they_differ), /3 dB.*5 dB/s);
      assert.equal(out.remark, 'OSHA allows 8 times as long as NIOSH at this level.');
      assert.match(text(result), /NIOSH.*15 min per day/);
      assert.match(text(result), /not a medical device/);
    });

    test('listening_time: under 80 dBA and over the ceilings', async () => {
      const quiet = data<Record<string, unknown>>(await call('listening_time', { level_dba: 70 }));
      assert.equal(quiet.niosh_minutes_per_day, null);
      assert.equal(quiet.osha_minutes_per_day, null);
      assert.equal(quiet.who_minutes_per_week, 24_000);

      const loud = data<Record<string, unknown>>(await call('listening_time', { level_dba: 120 }));
      assert.equal(loud.niosh_minutes_per_day, 0.15);
      assert.equal(loud.osha_minutes_per_day, null);
      assert.match(String((loud.notes as string[])[0]), /115 dBA/);

      assert.equal((await call('listening_time', { level_dba: -3 })).isError, true);
      assert.equal((await call('listening_time', { level_dba: 400 })).isError, true);
    });

    test('noise_dose: a rehearsal and a commute', async () => {
      const result = await call('noise_dose', {
        segments: [
          { level_dba: 97, minutes: 60, label: 'rehearsal' },
          { level_dba: 85, minutes: 90, label: 'commute, earbuds' },
        ],
        then_level_dba: 91,
      });
      const out = data<{
        total_minutes: number;
        equivalent_level_dba: number;
        exposure: {
          niosh: { dose_percent: number; twa_dba: number };
          osha: { dose_percent: number };
        };
        remaining: { niosh_minutes: number; osha_minutes: number };
        remark: string | null;
      }>(result);
      assert.equal(out.total_minutes, 150);
      // NIOSH: 60 of a permitted 30 minutes, plus 90 of 480.
      assert.equal(out.exposure.niosh.dose_percent, 218.8);
      // OSHA: 1 h of 3.03, plus 1.5 h of 16.
      assert.equal(out.exposure.osha.dose_percent, 42.4);
      assert.equal(out.remaining.niosh_minutes, 0);
      assert.ok(Math.abs(out.remaining.osha_minutes - 0.576 * 417.8) < 1);
      assert.equal(
        out.remark,
        'Over the NIOSH limit and legal under OSHA. Both statements are true.',
      );
      assert.match(text(result), /NIOSH dose\s+219%/);
    });

    test('noise_dose: bad segments are refused by the schema', async () => {
      assert.equal((await call('noise_dose', { segments: [] })).isError, true);
      assert.equal(
        (await call('noise_dose', { segments: [{ level_dba: 90, minutes: -5 }] })).isError,
        true,
      );
    });

    interface Today {
      day: string;
      entries: { level_dba: number; minutes: number; label: string | null; basis: string }[];
      total_minutes: number;
      exposure: { niosh: { dose_percent: number } };
      who_last_7_days_percent: number;
      remaining: { niosh_minutes: number | null } | null;
      log_file: string;
    }

    test('the dose log: add, read, roll over to a new day, clear', async () => {
      const empty = data<Today>(await call('todays_dose', {}));
      assert.equal(empty.day, '2026-12-24');
      assert.deepEqual(empty.entries, []);
      assert.equal(empty.exposure.niosh.dose_percent, 0);
      assert.ok(empty.log_file.startsWith(dataDir));

      await call('log_exposure', {
        level_dba: 94,
        minutes: 30,
        label: 'mixing',
        basis: 'measured',
      });
      const logged = await call('log_exposure', { level_dba: 88, minutes: 60 });
      const two = data<Today>(logged);
      assert.equal(two.entries.length, 2);
      assert.equal(two.entries[0]!.label, 'mixing');
      assert.equal(two.entries[1]!.basis, 'estimated');
      // 30 of 60 minutes at 94 dBA, 60 of 240 at 88 dBA.
      assert.equal(two.exposure.niosh.dose_percent, 75);
      assert.match(text(logged), /1 of today.s levels is an estimate/);

      const left = data<Today>(await call('todays_dose', { then_level_dba: 85 }));
      assert.equal(left.remaining?.niosh_minutes, 120);

      // Next morning: a clean day, but the week remembers.
      clock = new Date(2026, 11, 25, 9, 0, 0);
      const tomorrow = data<Today>(await call('todays_dose', {}));
      assert.equal(tomorrow.day, '2026-12-25');
      assert.deepEqual(tomorrow.entries, []);
      assert.equal(tomorrow.exposure.niosh.dose_percent, 0);
      assert.ok(tomorrow.who_last_7_days_percent > 0);

      await call('log_exposure', { level_dba: 90, minutes: 10 });
      const cleared = data<{ removed: number }>(await call('clear_dose_log', { scope: 'today' }));
      assert.equal(cleared.removed, 1);
      assert.equal(
        data<{ removed: number }>(await call('clear_dose_log', { scope: 'all' })).removed,
        2,
      );
      assert.equal(
        data<{ removed: number }>(await call('clear_dose_log', { scope: 'all' })).removed,
        0,
      );
      clock = new Date(2026, 11, 24, 10, 0, 0);
    });

    test('the dose log survives a corrupt file by saying so', async () => {
      writeFileSync(path.join(dataDir, 'dose-log.json'), '{ not json');
      const result = await call('todays_dose', {});
      assert.equal(result.isError, true);
      assert.match(text(result), /not valid JSON.*\[log_unreadable\]/);
      writeFileSync(path.join(dataDir, 'dose-log.json'), '{"version":1,"entries":[{"junk":true}]}');
      // An entry it cannot read is not skipped: the next write would erase it for good.
      const junk = await call('todays_dose', {});
      assert.equal(junk.isError, true);
      assert.match(text(junk), /not one this version of too-loud can read.*\[log_unreadable\]/);
      const refused = await call('log_exposure', { level_dba: 94, minutes: 30 });
      assert.equal(refused.isError, true);
      assert.equal(
        readFileSync(path.join(dataDir, 'dose-log.json'), 'utf8'),
        '{"version":1,"entries":[{"junk":true}]}',
      );
      rmSync(path.join(dataDir, 'dose-log.json'));
    });

    test('measure_loudness: true peak is BS.1770 Annex 2 unless "precise" is asked for', async () => {
      // EBU Tech 3341 case 17: the true peak is -6.02 dBTP and Annex 2 reads 0.3 dB under it.
      const file = path.join(dir, 'case17.wav');
      writeFileSync(
        file,
        encodeWav(
          interSampleSine({ rateDivisor: 6, amplitude: 0.5, phaseDegrees: 60 }),
          48_000,
          'float32',
        ),
      );
      const standard = await call('measure_loudness', { path: file });
      const precise = await call('measure_loudness', { path: file, true_peak: 'precise' });
      const a = data<Loudness>(standard).loudness;
      const b = data<Loudness>(precise).loudness;
      assert.equal(a.true_peak_method, 'bs1770');
      assert.equal(a.true_peak_oversampling, 4);
      assert.equal(a.true_peak_dbtp, -6.32);
      assert.equal(b.true_peak_method, 'precise');
      assert.equal(b.true_peak_oversampling, 8);
      assert.equal(b.true_peak_dbtp, -6.02);
      assert.match(text(standard), /\(4x oversampled\)/);
      assert.match(
        text(precise),
        /8x oversampled; "precise" filter, not the one in BS\.1770 Annex 2/,
      );

      const bad = await client
        .callTool({ name: 'measure_loudness', arguments: { path: file, true_peak: 'best' } })
        .then((r) => r as Result);
      assert.equal(bad.isError, true);
    });

    test('cancelling the request stops the decode', async () => {
      // Ten minutes of stereo takes over a second to measure; the cancel lands within a few ms.
      const long = path.join(dir, 'long.wav');
      writeFileSync(long, encodeWav(tones([{ seconds: 600, dbfs: -20 }]), 48_000, 'pcm16'));

      let begin: () => void = () => undefined;
      const begun = new Promise<void>((resolve) => (begin = resolve));
      const outcome: unknown[] = [];
      let settle: () => void = () => undefined;
      const settled = new Promise<void>((resolve) => (settle = resolve));
      const watched = createServer({
        open: { ...OPEN, maxBytes: 1024 ** 3, env: { TOO_LOUD_FFMPEG: 'off' } },
        limits: LIMITS,
        dataDir,
        measure: async (...args) => {
          begin();
          try {
            return await measureFile(...args);
          } catch (error) {
            outcome.push(error);
            throw error;
          } finally {
            settle();
          }
        },
      });
      const caller = new Client({ name: 'too-loud-cancel', version: '0.0.0' });
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      await watched.connect(serverSide);
      await caller.connect(clientSide);

      const logged = mock.method(console, 'error', () => undefined);
      const controller = new AbortController();
      const pending = caller.callTool(
        { name: 'measure_loudness', arguments: { path: long } },
        { signal: controller.signal },
      );
      pending.catch(() => undefined);
      await begun;
      const cancelledAt = performance.now();
      controller.abort();

      await assert.rejects(pending);
      await settled;
      // Had the decode run on to the end of the file there would be no error here.
      // What is thrown is whatever reason the SDK aborted with, so match it loosely.
      assert.equal(outcome.length, 1, 'the measurement should have been stopped, not finished');
      assert.match(String(outcome[0]), /abort/i);
      // It stopped because it was told to, not because it ran out of file.
      assert.ok(performance.now() - cancelledAt < 500);
      // A cancelled request is not a fault in the server, and is not logged as one.
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(
        logged.mock.calls.map((call) => String(call.arguments[0])),
        [],
      );
      logged.mock.restore();
      await caller.close();
      await watched.close();
    });

    // -- unknown parameters ------------------------------------------------------

    test('every tool input schema is closed, nested objects included', async () => {
      const { tools } = await client.listTools();
      assert.equal(tools.length, 7);
      const open: string[] = [];
      const walk = (schema: unknown, where: string): void => {
        if (typeof schema !== 'object' || schema === null) return;
        const node = schema as Record<string, unknown>;
        if (node.type === 'object' && node.additionalProperties !== false) open.push(where);
        for (const [key, value] of Object.entries(node)) {
          if (Array.isArray(value))
            value.forEach((item, i) => {
              walk(item, `${where}.${key}[${i}]`);
            });
          else walk(value, `${where}.${key}`);
        }
      };
      for (const tool of tools) walk(tool.inputSchema, tool.name);
      assert.deepEqual(open, []);
    });

    test('a misspelled parameter is refused by name, and nothing is logged', async () => {
      await call('clear_dose_log', { scope: 'all' });
      const cases: [string, Record<string, unknown>, RegExp][] = [
        ['log_exposure', { level_dba: 94, minutes: 30, lable: 'rehearsal' }, /"lable"/],
        ['noise_dose', { segments: [{ level_dba: 94, minutes: 30, lable: 'x' }] }, /"lable"/],
        [
          'noise_dose',
          { segments: [{ level_dba: 94, minutes: 30 }], then_level: 85 },
          /"then_level"/,
        ],
        ['todays_dose', { then_level: 85 }, /"then_level"/],
        ['listening_time', { level_dba: 94, level: 94 }, /"level"/],
        ['compare_targets', { integrated_lufs: -14, true_peak: -1 }, /"true_peak"/],
        ['measure_loudness', { path: tone, target: ['spotify'] }, /"target"/],
        [
          'measure_loudness',
          { path: tone, calibration: { spl_at_full_scale: 100 } },
          /"spl_at_full_scale"/,
        ],
        ['clear_dose_log', { scope: 'today', confirm: true }, /"confirm"/],
      ];
      for (const [name, args, pattern] of cases) {
        const result = await call(name, args);
        assert.equal(result.isError, true, `${name} accepted ${JSON.stringify(args)}`);
        assert.match(text(result), /Unrecognized key/);
        assert.match(text(result), pattern);
      }
      const today = data<{ entries: unknown[] }>(await call('todays_dose', {}));
      assert.deepEqual(today.entries, []);
    });
  });
}
