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

/** How long a clip's picture lasts, in seconds: its frames counted without decoding them. */
export async function clipSeconds(file: string): Promise<number> {
  const log = await ffmpeg(['-i', file, '-map', '0:v:0', '-c', 'copy', '-f', 'null', '-'], {
    timeoutMs: 60_000,
  });
  const frames = framesIn(log);
  const fps = Number(/Video:.*?([\d.]+) fps/.exec(log)?.[1]);
  if (!frames || !fps) throw new Error('The clip has no picture.');
  return frames / fps;
}
