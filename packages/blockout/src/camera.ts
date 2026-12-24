import type { BlockoutScene } from '@studio/shared';
import {
  add,
  clamp,
  cross,
  hermite,
  len,
  mix,
  mixV,
  mul,
  RAD,
  smooth,
  speeds,
  sub,
  unit,
  type V,
} from './math.js';

/** Where the camera is, its axes and its lens (36 mm across the long side of the frame). */
export type View = { eye: V; right: V; up: V; fwd: V; lens: number };

type Camera = BlockoutScene['camera'];
type Aim = Camera['aim'];
type Move = Camera['moves'][number];

/** Camera samples a second. Frames read between them. */
export const RATE = 96;
/** Moves run into each other over about this long. */
const BLEND_S = 0.14;

/** Eases in and out of rest, with a steady middle; `from` or `to` false keeps moving there. */
function ease(u: number, from: boolean, to: boolean) {
  const [a, b] = [from ? 0.3 : 0, to ? 0.3 : 0];
  const total = 1 - (a + b) / 2;
  const x = clamp(u);
  if (x < a) return (x * x) / (2 * a) / total;
  if (x > 1 - b) return 1 - ((1 - x) * (1 - x)) / (2 * b) / total;
  return (x - a / 2) / total;
}

/**
 * The camera's whole path. `base` gives where the underside of a person or thing is, and is
 * undefined for a name that isn't in the scene.
 */
export function cameraPath(
  c: Camera,
  duration: number,
  base: (name: string, t: number) => V | undefined,
) {
  const point = (a: Aim, t: number): V => {
    const b = a.at === 'point' ? undefined : base(a.at, t);
    return b ? add(b, [a.x, a.y, a.z]) : [a.x, a.y, a.z];
  };
  const n = Math.max(2, Math.ceil(duration * RATE) + 1);
  const eye: V[] = [];
  const look: V[] = [];
  const lens: number[] = [];
  /** A drone, a flight or a walking operator is already moving when the shot starts. */
  const rolling = c.style !== 'smooth';
  const moves = c.moves;
  const active = (i: number) => moves[i] && moves[i].move !== 'hold';
  /** Is the camera at rest where this move starts, or ends? */
  const restsBefore = (i: number) =>
    i === 0 ? !(rolling && moves[0]!.from <= 0.05) : !active(i - 1);
  const restsAfter = (i: number) =>
    i === moves.length - 1 ? !(rolling && moves[i]!.to >= duration - 0.05) : !active(i + 1);

  let at: V = [c.x, c.y, c.z];
  let aim = c.aim;
  let mm = c.lens;
  /** Moves that travel one after another are flown as one curve. */
  const curveOf = (i: number, start: V) => {
    let j = i;
    while (moves[j + 1]?.move === 'travel') j++;
    const t = [moves[i]!.from, ...moves.slice(i, j + 1).map((m) => m.to)];
    const p = [start, ...moves.slice(i, j + 1).map((m): V => [m.x, m.y, m.z])];
    const moving = { start: !restsBefore(i), end: !restsAfter(j) };
    const axes = [0, 1, 2].map((k) => {
      const q = p.map((x) => x[k]!);
      const v = speeds(t, q, moving);
      // Corners on a flown path keep their speed instead of stopping one axis dead.
      for (let m = 1; m < q.length - 1; m++)
        v[m] = (q[m + 1]! - q[m - 1]!) / (t[m + 1]! - t[m - 1]!);
      return { q, v };
    });
    return {
      last: j,
      single: i === j,
      at: (s: number) => axes.map((a) => hermite(t, a.q, a.v, s)) as V,
    };
  };

  let k = 0;
  const push = (e: V, target: V, l: number) => {
    eye.push(e);
    look.push(unit(sub(target, e), look.at(-1)));
    lens.push(l);
    k++;
  };
  let curve: ReturnType<typeof curveOf> | undefined;
  moves.forEach((m: Move, i) => {
    const [t0, t1] = [i === 0 ? 0 : m.from, i === moves.length - 1 ? duration + 1 : m.to];
    const [start, was, wasMm] = [at, aim, mm];
    const s0 = point(m.aim, m.from);
    const offset = sub(start, base(m.aim.at, m.from) ?? s0);
    const flat = Math.hypot(start[0] - s0[0], start[2] - s0[2]);
    const angle = Math.atan2(start[0] - s0[0], start[2] - s0[2]);
    if (m.move === 'travel' && (!curve || i > curve.last)) curve = curveOf(i, start);
    const where = (t: number): V => {
      const u = clamp((t - m.from) / Math.max(1e-6, m.to - m.from));
      const e = ease(u, restsBefore(i), restsAfter(i));
      if (m.move === 'travel')
        return curve!.single ? mixV(start, [m.x, m.y, m.z], e) : curve!.at(clamp(t, m.from, m.to));
      if (m.move === 'orbit') {
        const s = point(m.aim, t);
        const r = mix(flat, m.distance > 0 ? m.distance : flat, e);
        // Seen from above, going to the camera's right turns with the sun's back: plus is right.
        const a = angle + m.around * RAD * e;
        return [s[0] + Math.sin(a) * r, mix(start[1], m.y, e), s[2] + Math.cos(a) * r];
      }
      if (m.move === 'follow') {
        const s = base(m.aim.at, t) ?? s0;
        return add(s, mixV(offset, [m.x, m.y, m.z], smooth(u)));
      }
      return start;
    };
    for (; k < n && k / RATE < t1;) {
      const t = k / RATE;
      if (t < t0) break;
      const u = smooth((t - m.from) / Math.max(1e-6, m.to - m.from));
      const e = where(t);
      // Turn between the two aims by direction, so a far one and a near one blend evenly.
      const [a, b] = [unit(sub(point(was, t), e)), unit(sub(point(m.aim, t), e))];
      push(e, add(e, mixV(a, b, u)), mix(wasMm, m.lens, u));
    }
    at = where(m.to);
    aim = m.aim;
    mm = m.lens;
  });
  while (k < n) push(at, point(aim, k / RATE), mm);

  const eyes = blur(eye);
  const looks = blur(look).map((v) => unit(v));

  return (t: number): View => {
    const x = clamp(t * RATE, 0, n - 1);
    const i = Math.min(n - 2, Math.floor(x));
    const e = mixV(eyes[i]!, eyes[i + 1]!, x - i);
    let fwd = unit(mixV(looks[i]!, looks[i + 1]!, x - i));
    let roll = 0;
    if (c.style === 'handheld') {
      // Breathing and small corrections, slow enough not to read as jitter at 24 fps.
      const w = (hz: number, p: number) => Math.sin(2 * Math.PI * hz * t + p);
      const side = unit(cross(fwd, [0, 1, 0]), [1, 0, 0]);
      const yaw = 0.5 * w(0.37, 0.4) + 0.3 * w(0.83, 2.1) + 0.12 * w(1.9, 1.2);
      const pitch = 0.5 * w(0.29, 1.7) + 0.3 * w(0.97, 0.2) + 0.12 * w(1.7, 2.8);
      fwd = unit(add(fwd, add(mul(side, yaw * 0.012), [0, pitch * 0.01, 0])));
      e[0] += side[0] * yaw * 0.02;
      e[2] += side[2] * yaw * 0.02;
      e[1] += pitch * 0.018;
      roll = 0.5 * w(0.41, 0.9) * RAD;
    } else if (c.style === 'fpv') {
      // It leans into turns, as far as the sideways pull asks for.
      const h = 0.15;
      const p = (s: number) => eyes[Math.round(clamp(s * RATE, 0, n - 1))]!;
      const m = clamp(t, h, Math.max(h, duration - h));
      const pull = mul(sub(add(p(m + h), p(m - h)), mul(p(m), 2)), 1 / (h * h));
      const side = unit(cross(fwd, [0, 1, 0]), [1, 0, 0]);
      const g = pull[0] * side[0] + pull[2] * side[2];
      roll = clamp(Math.atan(g / 9.81), -0.6, 0.6);
    }
    return { eye: e, ...axes(fwd, roll), lens: mix(lens[i]!, lens[i + 1]!, x - i) };
  };
}

/** Evens out a path. Past its ends it goes on as it was heading. */
function blur(p: V[]): V[] {
  const r = Math.round(BLEND_S * 2.5 * RATE);
  const w: number[] = [];
  for (let i = -r; i <= r; i++) w.push(Math.exp(-0.5 * (i / RATE / BLEND_S) ** 2));
  const sum = w.reduce((a, b) => a + b, 0);
  const last = p.length - 1;
  const at = (i: number): V => {
    if (i < 0) return sub(mul(p[0]!, 2), p[Math.min(last, -i)]!);
    if (i > last) return sub(mul(p[last]!, 2), p[Math.max(0, 2 * last - i)]!);
    return p[i]!;
  };
  return p.map((_, i) => {
    const o: V = [0, 0, 0];
    for (let j = -r; j <= r; j++) {
      const q = at(i + j);
      const k = w[j + r]! / sum;
      o[0] += q[0] * k;
      o[1] += q[1] * k;
      o[2] += q[2] * k;
    }
    return o;
  });
}

function axes(fwd: V, roll: number) {
  const flat = cross(fwd, [0, 1, 0]);
  // Straight up or down has no level of its own: keep -Z at the top of the frame.
  const r0 = len(flat) < 1e-4 ? ([1, 0, 0] as V) : unit(flat);
  const u0 = cross(r0, fwd);
  const right = add(mul(r0, Math.cos(roll)), mul(u0, -Math.sin(roll)));
  return { fwd, right, up: cross(right, fwd) };
}
