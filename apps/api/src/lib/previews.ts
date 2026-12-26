import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { PREVIEW_SIDES, type PreviewSide } from '@studio/shared';
import { ffmpeg } from '../render/ffmpeg.js';

/** Pictures this small are shown as they are. */
const SMALL_ENOUGH = 200_000;
/** Pictures shrunk at once. More would take the computer over while a page opens. */
const AT_ONCE = 2;
const TIMEOUT_MS = 60_000;

type Picture = { sha256: string; file: string; mime: string; bytes: number };
export type Preview = { file: string; mime: string };

/**
 * Small copies of library and build pictures, so a page of thumbnails doesn't load files of
 * 30 MB each. Every size is made in one go the first time one is asked for, and kept in one
 * folder, which can be emptied at any time.
 */
export class Previews {
  private making = new Map<string, Promise<boolean>>();
  private running = 0;
  private waiting: (() => void)[] = [];
  private stopped = new AbortController();

  constructor(
    private dir: string,
    private log: { warn: (o: object, msg: string) => void },
  ) {}

  /** The small copy, or null when the picture itself should be shown. */
  async get(pic: Picture, side: PreviewSide): Promise<Preview | null> {
    const type = await this.typeFor(pic);
    if (!type) return null;
    const file = this.pathOf(pic.sha256, side, type);
    if (!existsSync(file) && !(await this.once(pic, type))) return null;
    return { file, mime: type === 'jpg' ? 'image/jpeg' : 'image/png' };
  }

  /** Makes copies ahead of time, one picture after another, so pages find them ready. */
  async warm(pics: Picture[]) {
    for (const p of pics) {
      if (this.stopped.signal.aborted) return;
      await this.get(p, PREVIEW_SIDES[0]).catch(() => null);
    }
  }

  async stop() {
    this.stopped.abort();
    await Promise.all(this.making.values());
  }

  private pathOf(sha256: string, side: number, type: string) {
    return path.join(this.dir, `${sha256}_${side}.${type}`);
  }

  /** What to save the copy as; null to leave the picture alone. */
  private async typeFor(pic: Picture): Promise<'jpg' | 'png' | null> {
    if (pic.bytes <= SMALL_ENOUGH) return null;
    if (pic.mime === 'image/webp') return 'png';
    if (pic.mime !== 'image/png' && pic.mime !== 'image/jpeg') return null;
    const head = await firstBytes(pic.file, 65_536);
    // Phone photos can be stored sideways with a note to turn them, which a copy would lose.
    if (pic.mime === 'image/jpeg') return head.includes('Exif\0\0') ? null : 'jpg';
    // Byte 25 of a PNG is its color type: 0 is gray and 2 is RGB. The others can be see-through.
    return head[25] === 0 || head[25] === 2 ? 'jpg' : 'png';
  }

  /** Two requests at once share the work. False when the picture can't be read. */
  private once(pic: Picture, type: 'jpg' | 'png'): Promise<boolean> {
    let work = this.making.get(pic.sha256);
    if (!work) {
      work = this.make(pic, type)
        .then(() => true)
        .catch((err: unknown) => {
          if (!this.stopped.signal.aborted)
            this.log.warn({ err, sha256: pic.sha256 }, 'no small copy of a picture');
          return false;
        })
        .finally(() => this.making.delete(pic.sha256));
      this.making.set(pic.sha256, work);
    }
    return work;
  }

  private async make(pic: Picture, type: 'jpg' | 'png') {
    if (this.running >= AT_ONCE) await new Promise<void>((go) => this.waiting.push(go));
    else this.running += 1;
    const id = randomBytes(6).toString('hex');
    const parts = PREVIEW_SIDES.map((side) => ({
      part: path.join(this.dir, `${id}_${side}.part.${type}`),
      file: this.pathOf(pic.sha256, side, type),
      side,
    }));
    try {
      this.stopped.signal.throwIfAborted();
      await mkdir(this.dir, { recursive: true });
      const names = parts.map((_, i) => `[p${i}]`);
      const chain = [
        `[0:v]split=${parts.length}${names.join('')}`,
        ...parts.map(
          ({ side }, i) =>
            `[p${i}]scale='min(${side},iw)':'min(${side},ih)':force_original_aspect_ratio=decrease:flags=area${type === 'jpg' ? ',format=yuvj420p' : ''}[o${i}]`,
        ),
      ];
      const args = ['-y', '-i', pic.file, '-filter_complex', chain.join(';')];
      for (const [i, p] of parts.entries()) {
        args.push('-map', `[o${i}]`, '-frames:v', '1');
        if (type === 'jpg') args.push('-q:v', '3');
        args.push(p.part);
      }
      await ffmpeg(args, { timeoutMs: TIMEOUT_MS, signal: this.stopped.signal });
      for (const p of parts) await rename(p.part, p.file);
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.running -= 1;
      for (const p of parts) await rm(p.part, { force: true });
    }
  }
}

async function firstBytes(file: string, n: number) {
  const f = await open(file);
  try {
    const { buffer, bytesRead } = await f.read(Buffer.alloc(n), 0, n, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await f.close();
  }
}
