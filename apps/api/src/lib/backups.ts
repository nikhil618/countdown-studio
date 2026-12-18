import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import type { Backup, BackupReason } from '@studio/shared';

/** Backups are named `studio-<time>-<reason>.db`, so they sort by time and say why they exist. */
const NAME =
  /^studio-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z-(auto|manual|upgrade|restore)\.db$/;

/** Upgrade and restore backups are kept apart from the regular ones, this many of each. */
const KEEP_SPECIAL = 3;

export function backupName(reason: BackupReason, at = new Date()): string {
  return `studio-${at.toISOString().replace(/:/g, '-').replace('.', '-')}-${reason}.db`;
}

export function parseBackupName(name: string): { at: string; reason: BackupReason } | undefined {
  const m = NAME.exec(name);
  if (!m) return undefined;
  return { at: `${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z`, reason: m[6] as BackupReason };
}

export function listBackups(dir: string): Backup[] {
  if (!existsSync(dir)) return [];
  const out: Backup[] = [];
  for (const name of readdirSync(dir)) {
    const p = parseBackupName(name);
    if (!p) continue;
    out.push({
      name,
      reason: p.reason,
      created_at: p.at,
      bytes: statSync(path.join(dir, name)).size,
    });
  }
  return out.sort((a, b) => b.created_at.localeCompare(a.created_at));
}

/** Drops the oldest backups past the limits. */
export function pruneBackups(dir: string, keep: number) {
  const all = listBackups(dir);
  const regular = all.filter((b) => b.reason === 'auto' || b.reason === 'manual');
  const extra = [
    ...regular.slice(keep),
    ...all.filter((b) => b.reason === 'upgrade').slice(KEEP_SPECIAL),
    ...all.filter((b) => b.reason === 'restore').slice(KEEP_SPECIAL),
  ];
  for (const b of extra) rmSync(path.join(dir, b.name), { force: true });
}

/**
 * Copies the live database with SQLite's online backup, so it is consistent even while the
 * studio is writing. The copy is written under a temporary name and renamed when complete.
 */
export async function backupDatabase(
  sqlite: Database.Database,
  dir: string,
  reason: BackupReason,
): Promise<Backup> {
  mkdirSync(dir, { recursive: true });
  const name = backupName(reason);
  const tmp = path.join(dir, `${name}.partial`);
  await sqlite.backup(tmp);
  renameSync(tmp, path.join(dir, name));
  const p = parseBackupName(name)!;
  return { name, reason, created_at: p.at, bytes: statSync(path.join(dir, name)).size };
}

/**
 * Before a schema upgrade: folds the write-ahead log into the file and copies it, so the
 * pre-upgrade data can be put back if the new version misbehaves.
 */
export function backupBeforeUpgrade(sqlite: Database.Database, file: string, dir: string) {
  sqlite.pragma('wal_checkpoint(TRUNCATE)');
  mkdirSync(dir, { recursive: true });
  copyFileSync(file, path.join(dir, backupName('upgrade')));
}

type BackupLog = { warn: (o: object, m?: string) => void; info: (o: object, m?: string) => void };

/**
 * Takes a backup every few hours while the studio runs (and soon after it starts, if the last
 * one is older than that), keeping the newest few.
 */
export class BackupService {
  private timer?: NodeJS.Timeout;
  private running?: Promise<Backup>;

  constructor(
    private sqlite: Database.Database,
    readonly dir: string,
    private settings: () => { backup_every_hours: number; backups_kept: number },
    private log: BackupLog,
    private onFail: (message: string) => void,
  ) {}

  start(checkEveryMs = 10 * 60_000) {
    void this.maybeRun();
    this.timer = setInterval(() => void this.maybeRun(), checkEveryMs);
  }

  stop() {
    clearInterval(this.timer);
  }

  list() {
    return listBackups(this.dir);
  }

  /** When the last regular backup was taken, and when the next one is due. */
  schedule(): { last_at: string | null; next_at: string | null } {
    const last = this.list().find((b) => b.reason === 'auto' || b.reason === 'manual');
    const every = this.settings().backup_every_hours;
    const next =
      every === 0
        ? null
        : new Date(
            last ? Date.parse(last.created_at) + every * 3_600_000 : Date.now(),
          ).toISOString();
    return { last_at: last?.created_at ?? null, next_at: next };
  }

  async maybeRun() {
    const { next_at } = this.schedule();
    if (next_at && Date.parse(next_at) <= Date.now()) await this.run('auto').catch(() => {});
  }

  /** Takes a backup now (one at a time). */
  run(reason: 'auto' | 'manual'): Promise<Backup> {
    this.running ??= (async () => {
      try {
        const b = await backupDatabase(this.sqlite, this.dir, reason);
        pruneBackups(this.dir, this.settings().backups_kept);
        this.log.info({ backup: b.name }, 'database backed up');
        return b;
      } catch (e) {
        const message = `The database backup failed: ${(e as Error).message}`;
        this.log.warn({ err: e }, 'database backup failed');
        this.onFail(message);
        throw e;
      }
    })().finally(() => (this.running = undefined));
    return this.running;
  }
}
