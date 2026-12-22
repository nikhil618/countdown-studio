import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { ffmpegPath } from '../render/clipcheck.js';

/**
 * Largest picture sent inside a request to OpenRouter. NVIDIA, which serves the free models
 * there, documents 180 to 200 KB for a picture written as text, and that makes it a third bigger.
 */
export const MAX_INLINE_BYTES = 140_000;

/** Longest side and JPEG quality (2 is best, 31 worst), tried in order until one is small enough. */
const TRIES = [
  [1280, 4],
  [1024, 5],
  [896, 8],
  [768, 12],
  [512, 16],
] as const;
const TIMEOUT_MS = 20_000;

/** Copies already made this run, by file path. Paths are content hashes, so they never go stale. */
const made = new Map<string, Promise<Buffer | null>>();
const KEEP = 50;

/** A JPEG copy of a picture under the limit, or null when it is small already or can't be read. */
export async function smallPicture(file: string): Promise<Buffer | null> {
  const size = await stat(file).then(
    (s) => s.size,
    () => 0,
  );
  if (size <= MAX_INLINE_BYTES) return null;
  const known = made.get(file);
  if (known) return known;
  const copy = shrink(file).catch(() => null);
  made.set(file, copy);
  if (made.size > KEEP) made.delete(made.keys().next().value!);
  const out = await copy;
  // A failure may pass, so the next call tries again.
  if (!out) made.delete(file);
  return out;
}

async function shrink(file: string): Promise<Buffer> {
  let out: Buffer = Buffer.alloc(0);
  for (const [side, quality] of TRIES) {
    out = await toJpeg(file, side, quality);
    if (out.length <= MAX_INLINE_BYTES) break;
  }
  return out;
}

function toJpeg(file: string, side: number, quality: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const fit = `scale='min(${side},iw)':'min(${side},ih)':force_original_aspect_ratio=decrease`;
    const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-i', file, '-frames:v', '1'];
    args.push('-vf', fit, '-pix_fmt', 'yuvj420p', '-q:v', String(quality), '-f', 'mjpeg', '-');
    const p = spawn(ffmpegPath(), args, { windowsHide: true, timeout: TIMEOUT_MS });
    const chunks: Buffer[] = [];
    let log = '';
    p.stdout.on('data', (c: Buffer) => chunks.push(c));
    p.stderr.on('data', (c: Buffer) => (log = (log + c.toString()).slice(-2000)));
    p.on('error', reject);
    p.on('close', (code) => {
      const data = Buffer.concat(chunks);
      if (code !== 0 || !data.length) reject(new Error(log.trim() || `ffmpeg stopped: ${code}`));
      else resolve(data);
    });
  });
}
