import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { ffmpegPath } from '../render/clipcheck.js';
import { Raster } from './raster.js';
import type { Stage } from './stage.js';

/** Drawn this much larger, then scaled down, so edges are smooth and don't crawl. */
const OVER = 2;

/** Starts an ffmpeg that turns raw frames into a clip. */
function encoder(file: string, w: number, h: number, fps: number, signal: AbortSignal) {
  const p = spawn(
    ffmpegPath(),
    [
      ...['-hide_banner', '-loglevel', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgb24'],
      ...['-s', `${w}x${h}`, '-r', String(fps), '-i', '-'],
      ...['-c:v', 'libx264', '-preset', 'veryfast'],
      ...['-crf', '16', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-f', 'mp4', file],
    ],
    { windowsHide: true, signal, stdio: ['pipe', 'ignore', 'pipe'] },
  );
  let log = '';
  p.stderr.on('data', (c: Buffer) => (log = (log + c.toString()).slice(-5000)));
  const done = new Promise<void>((resolve, reject) => {
    p.on('error', reject);
    p.on('close', (code) =>
      code === 0
        ? resolve()
        : reject(new Error(log.trim().split('\n').at(-1) || `ffmpeg stopped with code ${code}`)),
    );
  });
  // Seen by whoever waits for `done`; a pipe that breaks first must not end the studio.
  done.catch(() => {});
  p.stdin.on('error', () => {});
  return {
    async write(frame: Buffer) {
      if (!p.stdin.write(frame)) await Promise.race([once(p.stdin, 'drain'), done]);
    },
    end() {
      p.stdin.end();
      return done;
    },
  };
}

/** How near and far the shot reaches, so its depth uses the whole range from white to black. */
function reach(st: Stage, w: number, h: number) {
  const r = new Raster(Math.round(w / 8), Math.round(h / 8));
  const inv: number[] = [];
  const looks = 12;
  for (let i = 0; i <= looks; i++) {
    st.draw(r, st.moment((st.duration * i) / looks));
    for (let k = 0; k < r.inv.length; k += 7) if (r.inv[k]! > 0) inv.push(r.inv[k]!);
  }
  if (!inv.length) return { near: 1, far: 0 };
  inv.sort((a, b) => a - b);
  const near = inv[Math.floor(inv.length * 0.99)]!;
  return { near, far: Math.min(inv[Math.floor(inv.length * 0.03)]!, near / 2) };
}

export type DrawOptions = {
  w: number;
  h: number;
  fps: number;
  frames: number;
  /** Seconds at the start that show the first moment held still, for a joined shot. */
  lead: number;
  color: string;
  depth: string;
  signal: AbortSignal;
  onProgress: (done: number) => void;
};

/** Draws the whole shot into two clips: the colored figures, and how far everything is. */
export async function drawVideo(st: Stage, o: DrawOptions) {
  const r = new Raster(o.w * OVER, o.h * OVER);
  const { near, far } = reach(st, o.w, o.h);
  const stop = new AbortController();
  const signal = AbortSignal.any([o.signal, stop.signal]);
  const color = encoder(o.color, o.w, o.h, o.fps, signal);
  const depth = encoder(o.depth, o.w, o.h, o.fps, signal);
  try {
    for (let i = 0; i < o.frames; i++) {
      o.signal.throwIfAborted();
      st.draw(r, st.moment(i / o.fps - o.lead));
      const { color: c, depth: d } = r.shrink(OVER, near, far);
      await Promise.all([color.write(c), depth.write(d)]);
      o.onProgress((i + 1) / o.frames);
      // Lets the studio answer everything else between frames.
      await new Promise(setImmediate);
    }
    await Promise.all([color.end(), depth.end()]);
  } catch (err) {
    stop.abort();
    throw err;
  }
}
