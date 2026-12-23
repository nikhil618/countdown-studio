import { spawn } from 'node:child_process';
import ffmpegInstaller from '@ffmpeg-installer/ffmpeg';
import { JOIN_FRAMES, type ClipBar } from '@studio/shared';

/**
 * Looks at a finished clip for two things that spoil a take: cuts to another shot inside it, and
 * black bars along an edge. Works on small gray frames, so a 6 second clip takes about a second.
 */

const W = 192;
const H = 108;
const SIZE = W * H;

/** Small grayscale frames, one after another, W×H bytes each. */
export type Frames = { data: Buffer; count: number };

export type ClipFindings = {
  /** Seconds into the clip where the picture jumps to another shot. */
  cuts: number[];
  bars: ClipBar[];
};

/** Longest a clip may take to decode before the check gives up. */
const DECODE_TIMEOUT_MS = 120_000;

/** FFMPEG_PATH, or the ffmpeg that comes with `pnpm install`. */
export const ffmpegPath = () => process.env.FFMPEG_PATH || ffmpegInstaller.path;

export async function checkClip(file: string): Promise<ClipFindings> {
  const { frames, fps } = await decode(file);
  return {
    cuts: findCuts(frames).map((f) => Math.round((f / fps) * 100) / 100),
    bars: findBars(frames),
  };
}

function decode(file: string): Promise<{ frames: Frames; fps: number }> {
  return new Promise((resolve, reject) => {
    const args = ['-hide_banner', '-nostdin', '-i', file, '-map', '0:v:0', '-vsync', '0'];
    args.push('-vf', `scale=${W}:${H}:flags=area`, '-pix_fmt', 'gray', '-f', 'rawvideo', '-');
    const p = spawn(ffmpegPath(), args, { windowsHide: true, timeout: DECODE_TIMEOUT_MS });
    const chunks: Buffer[] = [];
    let log = '';
    p.stdout.on('data', (c: Buffer) => chunks.push(c));
    p.stderr.on('data', (c: Buffer) => (log = (log + c.toString()).slice(-20_000)));
    p.on('error', reject);
    p.on('close', (code) => {
      const data = Buffer.concat(chunks);
      const count = Math.floor(data.length / SIZE);
      const fps = Number(/Video:.*?([\d.]+) fps/.exec(log)?.[1]);
      if (code !== 0 || count === 0 || !fps) {
        reject(new Error(log.trim().split('\n').at(-1) || `ffmpeg stopped with code ${code}`));
      } else resolve({ frames: { data, count }, fps });
    });
  });
}

// ---------- Joins ----------

/** Saving a clip changes held frames a little. More than this and they show something else. */
const HELD = { change: 6, alike: 0.9 };

/** The take a clip was made onto: its file, and where in it the shared frames start. */
export type JoinedTo = { file: string; from: (count: number) => number };

/** Whether the frames a clip shares with another take, at its start or its end, still match it. */
export async function joinHolds(clip: string, end: 'start' | 'end', other: JoinedTo) {
  const [a, b] = [(await decode(clip)).frames, (await decode(other.file)).frames];
  return sameFrames(a, end === 'start' ? 0 : a.count - JOIN_FRAMES, b, other.from(b.count));
}

export function sameFrames(a: Frames, fromA: number, b: Frames, fromB: number): boolean {
  if (Math.min(fromA, fromB) < 0) return false;
  if (fromA + JOIN_FRAMES > a.count || fromB + JOIN_FRAMES > b.count) return false;
  let change = 0;
  let alike = 0;
  for (let i = 0; i < JOIN_FRAMES; i++) {
    const x = a.data.subarray((fromA + i) * SIZE, (fromA + i + 1) * SIZE);
    const y = b.data.subarray((fromB + i) * SIZE, (fromB + i + 1) * SIZE);
    const d = difference(x, y);
    change += d / JOIN_FRAMES;
    // Two plain frames have no shapes to compare.
    alike += (d < 1 ? 1 : likeness(x, y)) / JOIN_FRAMES;
  }
  return change <= HELD.change && alike >= HELD.alike;
}

// ---------- Cuts ----------

/** The picture before and after must be at least this unlike (1 = the same picture). */
const UNLIKE = { hard: 0.8, blended: 0.6 };
/** How far the jump must stand above the movement around it. */
const STANDS_OUT = { hard: 1.4, blended: 1.6 };
/** Smallest average change in brightness (0 to 255) that counts, so noise never does. */
const MIN_CHANGE = { hard: 6, blended: 10 };
/** A cut the model blends takes up to this many frames. */
const BLEND = 4;
const NEAR = 5;

/**
 * Frame numbers where another shot starts. A cut changes the picture far more than the frames
 * just before and after it do; fast action and camera moves change it evenly. A flash or a light
 * coming on also jumps, but the picture keeps its shapes, so the likeness test leaves it out.
 */
export function findCuts(f: Frames): number[] {
  const at = (i: number) => f.data.subarray(i * SIZE, (i + 1) * SIZE);
  const jumps = (lag: number, kind: 'hard' | 'blended') => {
    const change: number[] = [];
    for (let i = 0; i + lag < f.count; i++) change.push(difference(at(i), at(i + lag)));
    const found: { frame: number; strength: number }[] = [];
    change.forEach((c, i) => {
      if (c < MIN_CHANGE[kind]) return;
      let around = 0;
      // Closer steps than the lag still span the same cut.
      for (let k = lag; k < lag + NEAR; k++) {
        around = Math.max(around, change[i - k] ?? 0, change[i + k] ?? 0);
      }
      const strength = c / (around + 0.5);
      if (strength < STANDS_OUT[kind] || likeness(at(i), at(i + lag)) >= UNLIKE[kind]) return;
      found.push({ frame: i + Math.ceil((lag + 1) / 2), strength });
    });
    return found;
  };
  const cuts = jumps(1, 'hard').map((c) => c.frame);
  const apart = (frame: number) => cuts.every((c) => Math.abs(c - frame) > BLEND + NEAR);
  for (const c of jumps(BLEND, 'blended').sort((a, b) => b.strength - a.strength)) {
    if (apart(c.frame)) cuts.push(c.frame);
  }
  return cuts.sort((a, b) => a - b);
}

function difference(a: Buffer, b: Buffer): number {
  let sum = 0;
  for (let p = 0; p < SIZE; p++) sum += Math.abs(a[p]! - b[p]!);
  return sum / SIZE;
}

/** How alike two pictures' shapes are, whatever their brightness and contrast: 1 is the same. */
function likeness(a: Buffer, b: Buffer): number {
  let ma = 0;
  let mb = 0;
  for (let p = 0; p < SIZE; p++) {
    ma += a[p]!;
    mb += b[p]!;
  }
  ma /= SIZE;
  mb /= SIZE;
  let ab = 0;
  let aa = 0;
  let bb = 0;
  for (let p = 0; p < SIZE; p++) {
    const x = a[p]! - ma;
    const y = b[p]! - mb;
    ab += x * y;
    aa += x * x;
    bb += y * y;
  }
  return ab / Math.sqrt(aa * bb + 1e-6);
}

// ---------- Black bars ----------

const SIDES = ['left', 'right', 'top', 'bottom'] as const;
/** Smallest bar that counts, as a share of the frame. */
const MIN_BAR = 0.02;
/** Look at every Nth frame; a bar has to last this many looks in a row. */
const EVERY = 6;
const LASTS = 3;

/** Black bars that stay for at least half a second or so, at their widest. */
export function findBars(f: Frames): ClipBar[] {
  const bars: ClipBar[] = [];
  for (const side of SIDES) {
    let run: number[] = [];
    let widest = 0;
    for (let i = 0; i < f.count; i += EVERY) {
      const share = barAt(f.data.subarray(i * SIZE, (i + 1) * SIZE), side);
      run = share >= MIN_BAR ? [...run, share].slice(-LASTS) : [];
      if (run.length === LASTS) widest = Math.max(widest, Math.min(...run));
    }
    if (widest) bars.push({ side, percent: Math.round(widest * 100) });
  }
  return bars;
}

/**
 * How much of the frame a black bar takes on one side. A bar is flat, near black, and ends in a
 * straight line, which a dark part of the scene does not. A black frame has no bar.
 */
function barAt(frame: Buffer, side: (typeof SIDES)[number]): number {
  const upright = side === 'left' || side === 'right';
  const depth = upright ? W : H;
  const length = upright ? H : W;
  const px = (d: number, l: number) => {
    const from = side === 'left' || side === 'top' ? d : depth - 1 - d;
    return upright ? frame[l * W + from]! : frame[from * W + l]!;
  };
  const isBlack = (d: number) => {
    let sum = 0;
    let max = 0;
    for (let l = 0; l < length; l++) {
      const v = px(d, l);
      sum += v;
      max = Math.max(max, v);
    }
    return sum / length < 4 && max < 16;
  };
  let d = 0;
  while (d < depth && isBlack(d)) d++;
  if (d === 0 || d >= depth / 2) return 0;
  let lit = 0;
  for (let l = 0; l < length; l++) {
    if (Math.max(px(d, l), px(Math.min(d + 1, depth - 1), l)) > 12) lit++;
  }
  return lit / length >= 0.5 ? d / depth : 0;
}
