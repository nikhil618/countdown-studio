import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { FILM_FPS, JOIN_CLIP_S } from '@studio/shared';
import { ffmpeg, pictureOf, saveFrame } from './ffmpeg.js';

const WIDTH = 480;
const RATE = 48_000;

/** A clip file and its name in the blob store, which stands for its exact bytes. */
type Clip = { file: string; sha256: string };

/**
 * Small pictures and clips cut from takes for the shot page. Each is made the first time it is
 * asked for and kept in one folder, which can be emptied at any time.
 */
export class Stills {
  private making = new Map<string, Promise<string>>();

  constructor(private dir: string) {}

  /** One frame of a take. Negative numbers count from its end. */
  frame(clip: Clip, n: number) {
    return this.once(`${clip.sha256}_${n}.jpg`, (to) => saveFrame(clip.file, n, to, WIDTH));
  }

  /**
   * Plays the end of one take into the start of the next as the film does: the first without its
   * last `drop` frames, the second without its first `skip`, its sound `shift` seconds on.
   */
  join(first: Clip & { drop: number }, second: Clip & { skip: number; shift: number }) {
    const parted = `${first.sha256}_${first.drop}_${second.sha256}_${second.skip}`;
    const name = `${parted}_${Math.round(second.shift * RATE)}.mp4`;
    return this.once(name, async (to) => {
      const end = (await pictureOf(first.file)).frames - first.drop;
      const long = JOIN_CLIP_S * FILM_FPS;
      const parts = [
        { file: first.file, from: Math.max(0, end - long), to: end, shift: 0 },
        { ...second, from: second.skip, to: second.skip + long },
      ];
      const args = ['-y'];
      const chain: string[] = [];
      for (const [i, p] of parts.entries()) {
        args.push('-i', p.file);
        const s = `start=${Math.max(0, p.from / FILM_FPS + p.shift)}:end=${p.to / FILM_FPS + p.shift}`;
        const even = `aresample=${RATE},aformat=channel_layouts=stereo`;
        chain.push(
          `[${i}:v:0]fps=${FILM_FPS},trim=start_frame=${p.from}:end_frame=${p.to},setpts=PTS-STARTPTS,setsar=1,format=yuv420p[v${i}]`,
          (await hasSound(p.file))
            ? `[${i}:a:0]atrim=${s},asetpts=PTS-STARTPTS,${even}[a${i}]`
            : `anullsrc=r=${RATE}:cl=stereo,atrim=end=${(p.to - p.from) / FILM_FPS}[a${i}]`,
        );
      }
      chain.push('[v0][a0][v1][a1]concat=n=2:v=1:a=1[v][a]');
      args.push('-filter_complex', chain.join(';'), '-map', '[v]', '-map', '[a]');
      args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-c:a', 'aac');
      await ffmpeg([...args, '-movflags', '+faststart', to], { timeoutMs: 120_000 });
    });
  }

  /** The file, made now if it isn't there. Two requests at once share the work. */
  private once(name: string, make: (to: string) => Promise<void>): Promise<string> {
    const file = path.join(this.dir, name);
    if (existsSync(file)) return Promise.resolve(file);
    let work = this.making.get(name);
    if (!work) {
      work = (async () => {
        await mkdir(this.dir, { recursive: true });
        const part = path.join(
          this.dir,
          `${randomBytes(6).toString('hex')}.part${path.extname(name)}`,
        );
        try {
          await make(part);
          await rename(part, file);
        } finally {
          await rm(part, { force: true });
        }
        return file;
      })().finally(() => this.making.delete(name));
      this.making.set(name, work);
    }
    return work;
  }
}

// With no output ffmpeg only lists what is in the file, and calls that an error.
const hasSound = async (file: string) =>
  /Stream #.*Audio:/.test(await ffmpeg(['-i', file], { okCodes: [0, 1] }));
