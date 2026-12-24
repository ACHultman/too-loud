import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { UserError } from './audio/types.ts';
import { absolutePathSetting } from './config.ts';

/**
 * A small local log of listening, so a day's dose can be added up across
 * conversations. One JSON file, on this machine, nowhere else.
 */
export interface LogEntry {
  id: string;
  /** ISO 8601 instant the entry was written. */
  loggedAt: string;
  /** Local calendar day the exposure belongs to, YYYY-MM-DD. */
  day: string;
  levelDba: number;
  minutes: number;
  label?: string;
  /** Whether the level came from a meter or from an estimate. */
  basis: 'measured' | 'estimated';
}

interface LogFile {
  version: 1;
  entries: LogEntry[];
}

const KEEP_DAYS = 35;
const MAX_ENTRIES = 5000;

/**
 * A lock older than this was left behind by a process that died holding it.
 * Holding the lock means reading and rewriting one JSON file of at most
 * MAX_ENTRIES entries (about a megabyte), which takes milliseconds, so ten
 * seconds is three orders of magnitude of slack and not a guess at a deadline.
 */
export const LOCK_STALE_MS: number = 10_000;
/** Longer than the stale window, so a waiter outlasts a dead process's lock instead of giving up on it. */
export const LOCK_WAIT_MS: number = 15_000;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const codeOf = (error: unknown): string | undefined => (error as NodeJS.ErrnoException).code;

/**
 * Windows refuses to replace or open a file for the instant another process
 * has it open or is deleting it, and reports that as EPERM, EACCES or EBUSY.
 * Those pass; everywhere else the same codes mean what they say.
 */
async function patiently<T>(action: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await action();
    } catch (error) {
      const transient =
        process.platform === 'win32' && ['EPERM', 'EACCES', 'EBUSY'].includes(codeOf(error) ?? '');
      if (!transient || attempt >= 50) throw error;
      await sleep(5 + Math.random() * 15);
    }
  }
}

/**
 * Where the dose log lives: $TOO_LOUD_DATA_DIR if set, otherwise ~/.too-loud.
 * The variable has to be absolute or start with ~/; see absolutePathSetting.
 */
export function dataDirFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = os.homedir(),
): string {
  const configured = env.TOO_LOUD_DATA_DIR?.trim();
  if (configured !== undefined && configured !== '') {
    return absolutePathSetting('TOO_LOUD_DATA_DIR', configured, platform, home);
  }
  return (platform === 'win32' ? path.win32 : path.posix).join(home, '.too-loud');
}

/** Local calendar day of `date`, YYYY-MM-DD. */
export function localDay(date: Date): string {
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** The `days` local calendar days ending on `date`, newest first. */
export function recentDays(date: Date, days: number): string[] {
  return Array.from({ length: days }, (_, i) => {
    const d = new Date(date.getFullYear(), date.getMonth(), date.getDate() - i, 12);
    return localDay(d);
  });
}

function isEntry(value: unknown): value is LogEntry {
  if (typeof value !== 'object' || value === null) return false;
  const e = value as Record<string, unknown>;
  return (
    typeof e.id === 'string' &&
    typeof e.loggedAt === 'string' &&
    typeof e.day === 'string' &&
    typeof e.levelDba === 'number' &&
    Number.isFinite(e.levelDba) &&
    typeof e.minutes === 'number' &&
    Number.isFinite(e.minutes) &&
    (e.basis === 'measured' || e.basis === 'estimated')
  );
}

export interface DoseLogOptions {
  /** How long a writer waits for another process's lock before giving up. */
  lockWaitMs?: number;
  /** Age at which a lock is taken to belong to a process that died. */
  lockStaleMs?: number;
}

export class DoseLog {
  readonly file: string;
  /** Held, across processes, for the length of one read-modify-write cycle. */
  readonly lockFile: string;
  private readonly lockWaitMs: number;
  private readonly lockStaleMs: number;
  /** Serialises read-modify-write cycles within this process, so it does not queue on its own lock. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(dataDir: string, options: DoseLogOptions = {}) {
    this.file = path.join(dataDir, 'dose-log.json');
    this.lockFile = `${this.file}.lock`;
    this.lockWaitMs = options.lockWaitMs ?? LOCK_WAIT_MS;
    this.lockStaleMs = options.lockStaleMs ?? LOCK_STALE_MS;
  }

  /** Readers take no lock: a write replaces the file in one rename, so a read sees the old file or the new one. */
  async read(): Promise<LogEntry[]> {
    let text: string;
    try {
      text = await patiently(() => readFile(this.file, 'utf8'));
    } catch (error) {
      if (codeOf(error) === 'ENOENT') return [];
      throw new UserError('log_unreadable', `Could not read the dose log at ${this.file}.`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new UserError(
        'log_unreadable',
        `The dose log at ${this.file} is not valid JSON. Move it aside to start a new one.`,
      );
    }
    // Anything else in the file is refused, not read as "no entries". The next
    // write replaces the whole file, so a log taken for empty, or an entry
    // skipped because it could not be read, would be exposure quietly erased.
    const file = parsed as Partial<Record<keyof LogFile, unknown>> | null;
    const entries = typeof file === 'object' && file !== null ? file.entries : undefined;
    const known = file?.version === undefined || file.version === 1;
    if (!known || !Array.isArray(entries) || !entries.every(isEntry)) {
      throw new UserError(
        'log_unreadable',
        `The dose log at ${this.file} is not one this version of too-loud can read` +
          (known ? '' : ' (it says it is a newer format)') +
          '. Nothing was changed. Move it aside to start a new one.',
      );
    }
    return entries;
  }

  /** Called with the lock held. `stillMine` is asked last, just before the file is replaced. */
  private async write(entries: LogEntry[], stillMine: () => Promise<boolean>): Promise<void> {
    const body: LogFile = { version: 1, entries };
    // Write beside the target and rename over it, so a crash cannot leave half a file.
    // The name is unique per process and per call, so two writers never share a temp file.
    const temp = `${this.file}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 });
      if (!(await stillMine())) throw this.busy();
      await patiently(() => rename(temp, this.file));
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined);
      throw this.unwritable(error);
    }
  }

  /**
   * A directory that is missing, read-only or full is the user's to fix, so it
   * is said in a sentence with the directory and the system's error code. The
   * errno's own message is left out: it adds only the syscall. Anything that is
   * not a file-system error is passed on as it came.
   */
  private unwritable(error: unknown): unknown {
    const code = codeOf(error);
    if (error instanceof UserError || typeof code !== 'string') return error;
    return new UserError(
      'log_unwritable',
      `Could not write the dose log in ${path.dirname(this.file)}: ${code}. Check that the ` +
        'directory can be created and written to, or point TOO_LOUD_DATA_DIR at one that can.',
    );
  }

  private busy(): UserError {
    return new UserError(
      'log_busy',
      `The dose log at ${this.file} is busy: another too-loud process is writing to it. ` +
        'Nothing was changed. Try again in a moment.',
    );
  }

  /**
   * One read-modify-write at a time, across processes. Two MCP clients on one
   * machine means two of these servers and one dose log; without this, each
   * reads the file, adds its entry and writes the whole file back, and the
   * later write erases the earlier entry without an error anywhere.
   *
   * The lock is a file created with the exclusive flag, which is atomic on
   * every platform Node runs on, holding a token only this call knows.
   *
   * A lock older than `lockStaleMs` is taken over. Two waiters can decide that
   * about the same lock at once, and the slower one can then remove the
   * faster one's new lock. So the holder checks its token is still in the
   * file immediately before it replaces the log, and reports "busy" instead
   * of writing if it is not; and it only ever removes a lock that is its own.
   * What is left needs a crash, two waiters and a few microseconds together.
   */
  private async locked<T>(task: (stillMine: () => Promise<boolean>) => Promise<T>): Promise<T> {
    await mkdir(path.dirname(this.file), { recursive: true }).catch((error: unknown) => {
      throw this.unwritable(error);
    });
    const token = `${process.pid} ${randomUUID()}`;
    const stillMine = (): Promise<boolean> =>
      readFile(this.lockFile, 'utf8').then(
        (held) => held === token,
        () => false,
      );
    const deadline = Date.now() + this.lockWaitMs;
    for (;;) {
      try {
        const handle = await open(this.lockFile, 'wx', 0o600);
        try {
          await handle.writeFile(token);
        } finally {
          await handle.close();
        }
        break;
      } catch (error) {
        // Windows reports EPERM (or EACCES) for a lock file another process is
        // in the middle of deleting. Anywhere else those mean what they say.
        const contended =
          codeOf(error) === 'EEXIST' ||
          (process.platform === 'win32' &&
            ['EPERM', 'EACCES', 'EBUSY'].includes(codeOf(error) ?? ''));
        if (!contended) throw this.unwritable(error);
        const age = await stat(this.lockFile).then(
          (info) => Date.now() - info.mtimeMs,
          () => 0,
        );
        if (age > this.lockStaleMs) await unlink(this.lockFile).catch(() => undefined);
        else if (Date.now() > deadline) throw this.busy();
        else await sleep(5 + Math.random() * 25);
      }
    }
    try {
      return await task(stillMine);
    } finally {
      if (await stillMine()) await patiently(() => unlink(this.lockFile)).catch(() => undefined);
    }
  }

  private exclusive<T>(task: (stillMine: () => Promise<boolean>) => Promise<T>): Promise<T> {
    const start = (): Promise<T> => this.locked(task);
    const run = this.queue.then(start, start);
    this.queue = run.catch(() => undefined);
    return run;
  }

  add(entry: Omit<LogEntry, 'id' | 'loggedAt' | 'day'>, now: Date): Promise<LogEntry> {
    return this.exclusive(async (stillMine) => {
      const keep = new Set(recentDays(now, KEEP_DAYS));
      const entries = (await this.read()).filter((e) => keep.has(e.day));
      if (entries.length >= MAX_ENTRIES) {
        throw new UserError('log_full', `The dose log already holds ${MAX_ENTRIES} entries.`);
      }
      const added: LogEntry = {
        id: randomUUID(),
        loggedAt: now.toISOString(),
        day: localDay(now),
        ...entry,
      };
      entries.push(added);
      await this.write(entries, stillMine);
      return added;
    });
  }

  /** Remove today's entries, or every entry. Returns how many went. */
  clear(scope: 'today' | 'all', now: Date): Promise<number> {
    return this.exclusive(async (stillMine) => {
      const entries = await this.read();
      const today = localDay(now);
      const kept = scope === 'all' ? [] : entries.filter((e) => e.day !== today);
      if (kept.length !== entries.length) await this.write(kept, stillMine);
      return entries.length - kept.length;
    });
  }
}
