import { existsSync } from 'node:fs';
import { appendFile, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import { EXPORT_SIZES, FILM_FPS, HD_SIZES, type ExportBody, type FilmExport } from '@studio/shared';
import type { Db } from '../db/index.js';
import { exports, type FilmPiece } from '../db/schema.js';
import type { BlobStore } from '../lib/blobs.js';
import { badRequest, conflict, notFound, now } from '../lib/http.js';
import { newId } from '../lib/ids.js';
import { getFilm } from '../store/film.js';
import { getProject } from '../store/projects.js';
import { ffmpeg, framesIn } from './ffmpeg.js';
import { titleCard } from './titlecard.js';

type Log = { warn: (o: object | string, m?: string) => void };
type Row = typeof exports.$inferSelect;

const RATE = 48_000;
/** Bytes of sound (16-bit stereo) that go with one frame of picture. */
const FRAME_BYTES = (RATE / FILM_FPS) * 4;
const sizeOf = (r: Row) => (r.hd ? HD_SIZES : EXPORT_SIZES)[r.frameShape];
/** The share of the work done when every piece is ready to join. */
const PIECES_SHARE = 0.6;
const WORK = '.working';

/**
 * Copies 16-bit stereo from byte `from` on, starting `shift` samples off and easing back to none
 * by the end. The ear can't hear so slow a slide, and the clip's ends both meet their neighbours.
 */
export function easeSound(all: Buffer, out: Buffer, from: number, shift: number) {
  const n = out.length / 4;
  const last = all.length / 4 - 1;
  for (let i = 0; i < n; i++) {
    const at = from / 4 + i + shift * (1 - i / n);
    const k = Math.floor(at);
    if (k > last) break;
    const x = at - k;
    for (const ch of [0, 2]) {
      const v = (d: number) => all.readInt16LE(Math.min(last, Math.max(0, k + d)) * 4 + ch);
      // A curve through the four samples around the place keeps the high notes.
      const [a, b, c, d] = [v(-1), v(0), v(1), v(2)];
      const y = b + 0.5 * x * (c - a + x * (2 * a - 5 * b + 4 * c - d + x * (3 * (b - c) + d - a)));
      out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(y))), i * 4 + ch);
    }
  }
}

/**
 * Makes MP4s of films in the background, one at a time. Each shot becomes a picture-only piece of
 * the same kind, so the pieces join without another encode. Sound goes in one long track, cut or
 * filled with silence to each piece's exact number of frames, so it can't drift from the picture.
 */
export class FilmExporter {
  private working?: Promise<void>;
  private current?: { id: string; stop: AbortController };
  private stopped = false;

  constructor(
    private db: Db,
    private blobs: BlobStore,
    private dir: string,
    private log: Log,
  ) {}

  /** Starts again any export that the studio closed on. */
  start() {
    this.db.update(exports).set({ status: 'queued' }).where(eq(exports.status, 'running')).run();
    void this.run();
  }

  async stop() {
    this.stopped = true;
    this.current?.stop.abort();
    await this.working;
  }

  list(projectId: string): FilmExport[] {
    getProject(this.db, projectId);
    return this.db
      .select()
      .from(exports)
      .where(eq(exports.projectId, projectId))
      .orderBy(desc(exports.createdAt))
      .all()
      .map((r) => this.view(r));
  }

  async add(projectId: string, body: ExportBody = {}): Promise<FilmExport> {
    const film = await getFilm(this.db, this.blobs, projectId);
    if (!film.shots.length)
      throw badRequest({ code: 'NO_SHOTS', message: 'This project has no shots to export yet.' });
    const busy = this.db
      .select({ id: exports.id })
      .from(exports)
      .where(and(eq(exports.projectId, projectId), inArray(exports.status, ['queued', 'running'])))
      .get();
    if (busy)
      throw conflict({ code: 'EXPORTING', message: 'This film is already being exported.' });
    const pieces = film.shots.map((s): FilmPiece => {
      const { code, title, description, clip } = s;
      return {
        ...{ code, title, description },
        sha256: clip?.url.split('/').at(-1) ?? null,
        from: Math.round((clip?.trim_start_s ?? 0) * FILM_FPS),
        frames: Math.max(1, Math.round(s.length_s * FILM_FPS)),
        ...(clip?.sound_shift_s && { shift: clip.sound_shift_s }),
      };
    });
    const id = newId('exp');
    this.db
      .insert(exports)
      .values({
        ...{ id, projectId, pieces, frameShape: film.frame_shape, createdAt: now() },
        hd: body.hd ?? film.shots.some((s) => s.clip?.upscaled),
        name: this.freeName(getProject(this.db, projectId).project.name),
      })
      .run();
    void this.run();
    return this.view(this.row(id));
  }

  async remove(id: string) {
    const r = this.row(id);
    // Deleting the row first tells a running export that nobody wants it.
    this.db.delete(exports).where(eq(exports.id, id)).run();
    if (this.current?.id === id) {
      this.current.stop.abort();
      await this.working;
      void this.run();
    }
    await rm(path.join(this.dir, r.name), { force: true });
  }

  async file(id: string) {
    const r = this.row(id);
    const file = path.join(this.dir, r.name);
    if (r.status !== 'done' || !existsSync(file)) throw notFound('The exported file');
    return { file, name: r.name, bytes: (await stat(file)).size };
  }

  /** Makes every export that is waiting. Overlapping calls share one round. */
  run(): Promise<void> {
    this.working ??= this.round()
      .catch((e) => this.log.warn({ err: e }, 'export failed'))
      .finally(() => (this.working = undefined));
    return this.working;
  }

  private async round() {
    while (!this.stopped) {
      const r = this.db
        .select()
        .from(exports)
        .where(eq(exports.status, 'queued'))
        .orderBy(asc(exports.createdAt))
        .limit(1)
        .get();
      if (!r) return;
      const stop = new AbortController();
      this.current = { id: r.id, stop };
      this.save(r.id, { status: 'running', progress: 0 });
      try {
        this.save(r.id, { status: 'done', progress: 1, bytes: await this.make(r, stop.signal) });
      } catch (e) {
        // Stopped by the person (the row is gone) or by the studio closing (it starts again).
        if (stop.signal.aborted) return;
        this.log.warn({ err: e, export: r.id }, 'could not export the film');
        this.save(r.id, { status: 'failed', error: (e as Error).message });
      } finally {
        this.current = undefined;
        await rm(path.join(this.dir, WORK), { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  private async make(r: Row, signal: AbortSignal): Promise<number> {
    const cwd = path.join(this.dir, WORK);
    await rm(cwd, { recursive: true, force: true });
    await mkdir(cwd, { recursive: true });
    const total = r.pieces.reduce((a, p) => a + p.frames, 0);
    let frames = 0;
    let list = '';
    for (const [i, p] of r.pieces.entries()) {
      const name = `p${i}.mov`;
      const made = p.sha256
        ? await this.clip(p, this.blobs.pathOf(p.sha256), name, r, cwd, signal)
        : await this.card(p, name, r, cwd, signal);
      // Lengths in the files are rounded to a millisecond, which adds up over hundreds of shots.
      list += `file '${name}'\nduration ${(made / FILM_FPS).toFixed(6)}\n`;
      frames += made;
      this.save(r.id, { progress: (PIECES_SHARE * frames) / total });
    }
    await writeFile(path.join(cwd, 'list.txt'), list);
    const args = ['-y', '-f', 'concat', '-i', 'list.txt'];
    args.push('-f', 's16le', '-ar', `${RATE}`, '-ac', '2', '-i', 'sound.pcm');
    args.push('-map', '0:v:0', '-map', '1:a:0', '-c:v', 'copy');
    args.push('-af', 'loudnorm=I=-14:TP=-1.5', '-ar', `${RATE}`, '-c:a', 'aac', '-b:a', '192k');
    args.push('-movflags', '+faststart', 'film.mp4');
    let saved = 0;
    await ffmpeg(args, {
      cwd,
      signal,
      onTime: (t) => {
        if (Date.now() - saved < 500) return;
        saved = Date.now();
        const done = Math.min(1, (t * FILM_FPS) / frames);
        this.save(r.id, { progress: PIECES_SHARE + (1 - PIECES_SHARE) * done });
      },
    });
    const { size } = await stat(path.join(cwd, 'film.mp4'));
    signal.throwIfAborted();
    await rename(path.join(cwd, 'film.mp4'), path.join(this.dir, r.name));
    return size;
  }

  /** The part of a clip that the film plays, fitted to the frame. Gives its number of frames. */
  private async clip(
    p: FilmPiece,
    file: string,
    name: string,
    r: Row,
    cwd: string,
    signal: AbortSignal,
  ) {
    if (!existsSync(file)) throw new Error(`The clip file for ${p.code} is missing.`);
    const { width: w, height: h } = sizeOf(r);
    // With no output ffmpeg only lists what is in the file, and calls that an error.
    const info = await ffmpeg(['-i', file], { signal, okCodes: [0, 1] });
    const shape = /Video:.*?\b(\d{2,5})x(\d{2,5})\b/.exec(info);
    // A clip a hair off the film's shape (H3's 1344×768 in a 16:9 film) is cropped to fill it;
    // anything further off keeps all its picture, with bars.
    const near = !!shape && Math.abs(Number(shape[1]) / Number(shape[2]) / (w / h) - 1) < 0.03;
    const fit = near
      ? `scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h}`
      : `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2`;
    const part = `trim=start_frame=${p.from}:end_frame=${p.from + p.frames},setpts=PTS-STARTPTS`;
    const args = ['-y', '-i', file, '-map', '0:v:0'];
    args.push('-vf', `fps=${FILM_FPS},${part},${fit},setsar=1,format=yuv420p`, ...PICTURE, name);
    const frames = framesIn(
      await ffmpeg(args, { cwd, signal }).catch((e: Error) => {
        throw new Error(`The clip for ${p.code} can’t be read. ${e.message}`);
      }),
    );
    if (!frames) throw new Error(`The clip for ${p.code} can’t be read.`);

    const sound = Buffer.alloc(frames * FRAME_BYTES);
    if (/Stream #.*Audio:/.test(info)) {
      const out = ['-map', '0:a:0', '-af', 'aresample=async=1:first_pts=0'];
      out.push('-ar', `${RATE}`, '-ac', '2', '-f', 's16le', 'clip.pcm');
      await ffmpeg(['-y', '-i', file, ...out], { cwd, signal });
      const all = await readFile(path.join(cwd, 'clip.pcm'));
      if (p.shift) easeSound(all, sound, p.from * FRAME_BYTES, p.shift * RATE);
      else all.copy(sound, 0, p.from * FRAME_BYTES);
    }
    await appendFile(path.join(cwd, 'sound.pcm'), sound);
    return frames;
  }

  private async card(p: FilmPiece, name: string, r: Row, cwd: string, signal: AbortSignal) {
    const size = sizeOf(r);
    const blank = `color=c=0x14161c:s=${size.width}x${size.height}:r=${FILM_FPS}`;
    const args = ['-y', '-f', 'lavfi', '-i', blank, '-vf', await titleCard(cwd, size, p)];
    args.push('-frames:v', `${p.frames}`, ...PICTURE, name);
    await ffmpeg(args, { cwd, signal });
    await appendFile(path.join(cwd, 'sound.pcm'), Buffer.alloc(p.frames * FRAME_BYTES));
    return p.frames;
  }

  private save(id: string, set: Partial<Row>) {
    this.db.update(exports).set(set).where(eq(exports.id, id)).run();
  }

  private row(id: string): Row {
    const r = this.db.select().from(exports).where(eq(exports.id, id)).get();
    if (!r) throw notFound('Export');
    return r;
  }

  private view(r: Row): FilmExport {
    const there = r.status === 'done' && existsSync(path.join(this.dir, r.name));
    return {
      id: r.id,
      project_id: r.projectId,
      name: r.name,
      status: r.status,
      progress: r.progress,
      length_s: r.pieces.reduce((a, p) => a + p.frames, 0) / FILM_FPS,
      shots: r.pieces.length,
      cards: r.pieces.filter((p) => !p.sha256).length,
      hd: r.hd,
      bytes: r.bytes,
      error: r.error,
      created_at: r.createdAt,
      url: there ? `/api/exports/${r.id}/file` : null,
    };
  }

  /** "The Countdown 2026-12-23 14.05.mp4", safe on Windows and not taken yet. */
  private freeName(project: string) {
    const d = new Date();
    const two = (n: number) => String(n).padStart(2, '0');
    const day = `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
    // eslint-disable-next-line no-control-regex
    const safe = project.replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ');
    const base = `${safe.trim().slice(0, 80) || 'Film'} ${day} ${two(d.getHours())}.${two(d.getMinutes())}`;
    const taken = (n: string) =>
      existsSync(path.join(this.dir, n)) ||
      !!this.db.select().from(exports).where(eq(exports.name, n)).get();
    let name = `${base}.mp4`;
    for (let i = 2; taken(name); i++) name = `${base} (${i}).mp4`;
    return name;
  }
}

/** Every piece is encoded the same way, without B-frames, so joining keeps every frame in place. */
const PICTURE = ['-an', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-bf', '0'];
PICTURE.push('-pix_fmt', 'yuv420p', '-video_track_timescale', '12288');
