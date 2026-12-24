import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { UserError } from './audio/types.ts';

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

export function dataDirFromEnv(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.TOO_LOUD_DATA_DIR?.trim();
  return configured !== undefined && configured !== ''
    ? path.resolve(configured)
    : path.join(os.homedir(), '.too-loud');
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

export class DoseLog {
  readonly file: string;
  /** Serialises read-modify-write cycles within this process. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(dataDir: string) {
    this.file = path.join(dataDir, 'dose-log.json');
  }

  async read(): Promise<LogEntry[]> {
    let text: string;
    try {
      text = await readFile(this.file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw new UserError('log_unreadable', `Could not read the dose log at ${this.file}.`);
    }
    try {
      const parsed = JSON.parse(text) as Partial<LogFile>;
      return Array.isArray(parsed.entries) ? parsed.entries.filter(isEntry) : [];
    } catch {
      throw new UserError(
        'log_unreadable',
        `The dose log at ${this.file} is not valid JSON. Move it aside to start a new one.`,
      );
    }
  }

  private async write(entries: LogEntry[]): Promise<void> {
    await mkdir(path.dirname(this.file), { recursive: true });
    const body: LogFile = { version: 1, entries };
    // Write beside the target and rename over it, so a crash cannot leave half a file.
    const temp = `${this.file}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(temp, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 });
    await rename(temp, this.file);
  }

  private exclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => undefined);
    return run;
  }

  add(entry: Omit<LogEntry, 'id' | 'loggedAt' | 'day'>, now: Date): Promise<LogEntry> {
    return this.exclusive(async () => {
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
      await this.write(entries);
      return added;
    });
  }

  /** Remove today's entries, or every entry. Returns how many went. */
  clear(scope: 'today' | 'all', now: Date): Promise<number> {
    return this.exclusive(async () => {
      const entries = await this.read();
      const today = localDay(now);
      const kept = scope === 'all' ? [] : entries.filter((e) => e.day !== today);
      if (kept.length !== entries.length) await this.write(kept);
      return entries.length - kept.length;
    });
  }
}
