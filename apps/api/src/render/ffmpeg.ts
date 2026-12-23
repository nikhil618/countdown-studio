import { spawn } from 'node:child_process';
import { ffmpegPath } from './clipcheck.js';

/** Runs ffmpeg and gives its log. `signal` stops it. Rejects with its last line if it fails. */
export function ffmpeg(
  args: string[],
  opts: { signal?: AbortSignal; timeoutMs?: number; cwd?: string; okCodes?: number[] } = {},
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
    p.stderr.on('data', (c: Buffer) => (log = (log + c.toString()).slice(-50_000)));
    p.on('error', reject);
    p.on('close', (code) => {
      if ((opts.okCodes ?? [0]).includes(code ?? -1)) resolve(log);
      else reject(new Error(log.trim().split('\n').at(-1) || `ffmpeg stopped with code ${code}`));
    });
  });
}

/** How long a clip's picture lasts, in seconds: its frames counted without decoding them. */
export async function clipSeconds(file: string): Promise<number> {
  const log = await ffmpeg(['-i', file, '-map', '0:v:0', '-c', 'copy', '-f', 'null', '-'], {
    timeoutMs: 60_000,
  });
  const frames = Number([...log.matchAll(/frame=\s*(\d+)/g)].at(-1)?.[1]);
  const fps = Number(/Video:.*?([\d.]+) fps/.exec(log)?.[1]);
  if (!frames || !fps) throw new Error('The clip has no picture.');
  return frames / fps;
}
