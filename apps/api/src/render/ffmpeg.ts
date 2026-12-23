import { spawn } from 'node:child_process';
import { ffmpegPath } from './clipcheck.js';

/** Runs ffmpeg and gives its log. `signal` stops it. Rejects with its last line if it fails. */
export function ffmpeg(
  args: string[],
  opts: {
    signal?: AbortSignal;
    timeoutMs?: number;
    cwd?: string;
    okCodes?: number[];
    /** Called with how many seconds of the output are written so far. */
    onTime?: (seconds: number) => void;
  } = {},
): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = spawn(ffmpegPath(), ['-hide_banner', '-nostdin', ...args], {
      windowsHide: true,
      timeout: opts.timeoutMs,
      signal: opts.signal,
      cwd: opts.cwd,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let log = '';
    p.stderr.on('data', (c: Buffer) => {
      log = (log + c.toString()).slice(-50_000);
      const t = opts.onTime && [...log.slice(-400).matchAll(/time=(\d+):(\d+):([\d.]+)/g)].at(-1);
      if (t) opts.onTime!(Number(t[1]) * 3600 + Number(t[2]) * 60 + Number(t[3]));
    });
    p.on('error', reject);
    p.on('close', (code) => {
      if ((opts.okCodes ?? [0]).includes(code ?? -1)) resolve(log);
      else reject(new Error(log.trim().split('\n').at(-1) || `ffmpeg stopped with code ${code}`));
    });
  });
}

/** Frames written, from ffmpeg's log. */
export const framesIn = (log: string) =>
  Number([...log.matchAll(/frame=\s*(\d+)/g)].at(-1)?.[1] ?? 0);

/** A clip's frames, counted without decoding them, and how many play a second. */
export async function pictureOf(file: string) {
  const log = await ffmpeg(['-i', file, '-map', '0:v:0', '-c', 'copy', '-f', 'null', '-'], {
    timeoutMs: 60_000,
  });
  const frames = framesIn(log);
  const fps = Number(/Video:.*?([\d.]+) fps/.exec(log)?.[1]);
  if (!frames || !fps) throw new Error('The clip has no picture.');
  return { frames, fps };
}

/** How long a clip's picture lasts, in seconds. */
export async function clipSeconds(file: string): Promise<number> {
  const { frames, fps } = await pictureOf(file);
  return frames / fps;
}

/** Saves one frame of a clip as a JPEG. Negative numbers count from the clip's end. */
export async function saveFrame(file: string, n: number, to: string, width: number) {
  const { frames } = await pictureOf(file);
  const frame = Math.min(frames - 1, Math.max(0, n < 0 ? frames + n : n));
  const pick = `select=eq(n\\,${frame}),scale=${width}:-2`;
  await ffmpeg(['-y', '-i', file, '-vf', pick, '-frames:v', '1', '-q:v', '3', to], {
    timeoutMs: 60_000,
  });
}
