import { createWriteStream, mkdirSync, readdirSync, rmSync, type WriteStream } from 'node:fs';
import path from 'node:path';
import { Writable } from 'node:stream';

const FILE = /^studio-(\d{4}-\d{2}-\d{2})\.log$/;

/**
 * Log output: every line goes to the terminal and to a file per day in the log folder
 * (`studio-2026-12-18.log`, one JSON object per line). Files older than `keepDays` are removed.
 */
export class LogStream extends Writable {
  private day = '';
  private file?: WriteStream;

  constructor(
    private dir: string,
    private keepDays = 14,
    private echo: NodeJS.WritableStream | null = process.stdout,
  ) {
    super();
    mkdirSync(dir, { recursive: true });
  }

  override _write(chunk: Buffer, _enc: BufferEncoding, cb: (e?: Error | null) => void) {
    this.echo?.write(chunk);
    const day = new Date().toISOString().slice(0, 10);
    if (day !== this.day) this.open(day);
    this.file!.write(chunk, cb);
  }

  override _final(cb: (e?: Error | null) => void) {
    if (this.file) this.file.end(cb);
    else cb();
  }

  private open(day: string) {
    this.file?.end();
    this.day = day;
    this.file = createWriteStream(path.join(this.dir, `studio-${day}.log`), { flags: 'a' });
    this.file.on('error', () => {
      // A full or missing disk must not take the studio down: keep logging to the terminal.
    });
    pruneLogs(this.dir, this.keepDays);
  }
}

export function pruneLogs(dir: string, keepDays: number, today = new Date()) {
  const cutoff = new Date(today.getTime() - keepDays * 86_400_000).toISOString().slice(0, 10);
  try {
    for (const name of readdirSync(dir)) {
      const m = FILE.exec(name);
      if (m && m[1]! < cutoff) rmSync(path.join(dir, name), { force: true });
    }
  } catch {
    // Nothing to prune.
  }
}

/** Fields never written to the logs. */
export const REDACT = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-api-key"]',
  '*.password',
  '*.apiKey',
  '*.api_key',
  '*.token',
];
