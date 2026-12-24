import type { BlockoutScene } from '@studio/shared';
import {
  add,
  clamp,
  cross,
  facing,
  hermite,
  len,
  mix,
  mixDeg,
  mixV,
  mul,
  smooth,
  speeds,
  sub,
  turned,
  unit,
  type V,
} from './math.js';
import type { Mesh } from './raster.js';

type Person = BlockoutScene['people'][number];
type Thing = BlockoutScene['things'][number];
type Mark = { t: number; x: number; y: number; z: number };

/** A path through marks: where it is, and how far it has come. */
function path(marks: Mark[], duration: number) {
  const t = marks.map((m) => m.t);
  // Someone on their way as the shot starts or ends keeps going there.
  const moving = { start: t[0]! <= 0.05, end: t.at(-1)! >= duration - 0.05 };
  const axes = (['x', 'y', 'z'] as const).map((k) => {
    const p = marks.map((m) => m[k]);
    return { p, v: speeds(t, p, moving) };
  });
  return (at: number): V => axes.map((a) => hermite(t, a.p, a.v, at)) as V;
}

/** The mark before a moment, the one after it, and how far between them it is. */
function between<T extends { t: number }>(marks: T[], at: number) {
  let i = 0;
  while (i < marks.length - 1 && at >= marks[i + 1]!.t) i++;
  const a = marks[i]!;
  const b = marks[i + 1] ?? a;
  return { a, b, u: b === a ? 0 : clamp((at - a.t) / (b.t - a.t)) };
}

/** Hip height, lean in degrees and how far the feet are in front, for someone 1.75 m tall. */
const POSE = {
  stand: { hip: 0.92, lean: 2, foot: 0, ankle: 0.07 },
  crouch: { hip: 0.42, lean: 32, foot: 0.12, ankle: 0.07 },
  kneel: { hip: 0.5, lean: 3, foot: -0.42, ankle: 0.07 },
  sit: { hip: 0.5, lean: 2, foot: 0.44, ankle: 0.07 },
  lie: { hip: 0.13, lean: -86, foot: 0.84, ankle: 0.1 },
};
/** Seconds to change pose, or to reach out. */
const POSE_S = 0.8;
const REACH_S = 0.5;

export type Body = {
  root: V;
  forward: V;
  hip: V;
  chest: V;
  head: V;
  /** Left, right. */
  hands: [V, V];
  shoulders: [V, V];
  elbows: [V, V];
  hips: [V, V];
  knees: [V, V];
  ankles: [V, V];
  scale: number;
};

/** The bend of a two-part limb, toward `pole`. */
function bend(a: V, b: V, l1: number, l2: number, pole: V): V {
  const d = sub(b, a);
  const l = Math.min(len(d), (l1 + l2) * 0.999);
  const n = unit(d, [0, -1, 0]);
  const x = (l1 * l1 - l2 * l2 + l * l) / (2 * Math.max(l, 1e-6));
  const h = Math.sqrt(Math.max(0, l1 * l1 - x * x));
  const side = unit(sub(pole, mul(n, pole[0] * n[0] + pole[1] * n[1] + pole[2] * n[2])));
  return add(add(a, mul(n, x)), mul(side, h));
}

/** As far toward `to` as a limb of this length gets. */
const within = (from: V, to: V, l: number) => {
  const d = sub(to, from);
  return len(d) <= l ? to : add(from, mul(unit(d), l));
};

const RATE = 60;

export function personAt(p: Person, duration: number) {
  const where = path(p.marks, duration);
  // Steps follow the distance covered, so feet don't slide.
  const n = Math.ceil(duration * RATE) + 1;
  const gone = new Float64Array(n);
  for (let i = 1; i < n; i++) {
    const d = sub(where(i / RATE), where((i - 1) / RATE));
    gone[i] = gone[i - 1]! + Math.hypot(d[0], d[2]);
  }
  const scale = p.height / 1.75;

  return (t: number): Body => {
    const root = where(t);
    const { a, b, u } = between(p.marks, t);
    const span = b.t - a.t;
    /** 0 to 1 over the last seconds before the next mark. */
    const late = (s: number) => (b === a ? 0 : smooth(1 - (b.t - t) / Math.min(s, span)));
    const turn = mixDeg(a.facing, b.facing, smooth(u));
    const forward = facing(turn);
    const right: V = [-forward[2], 0, forward[0]];
    const k = late(POSE_S);
    const pose = (f: keyof (typeof POSE)['stand']) => mix(POSE[a.pose][f], POSE[b.pose][f], k);

    const i = clamp(t * RATE, 0, n - 1);
    const at = Math.floor(i);
    const dist = mix(gone[at]!, gone[Math.min(n - 1, at + 1)]!, i - at);
    const ahead = sub(where(Math.min(duration, t + 0.05)), where(Math.max(0, t - 0.05)));
    const time = Math.min(duration, t + 0.05) - Math.max(0, t - 0.05);
    const speed = Math.hypot(ahead[0], ahead[2]) / time;
    const way = unit([ahead[0], 0, ahead[2]], forward);
    const run = smooth((speed - 1.8) / 1.6);
    const upright = clamp((pose('hip') - 0.4) / 0.5);
    const go = smooth(speed / 0.5) * upright;
    const step = mix(0.72, 1.15, run) * scale;
    const phase = dist / step;
    const foot = (side: 0 | 1) => {
      const c = (((phase + side) / 2) % 1) * 2;
      // Planted for the first half, swung forward in the second.
      if (c < 1) return { f: step * (0.5 - c), up: 0 };
      return { f: step * (smooth(c - 1) - 0.5), up: Math.sin((c - 1) * Math.PI) };
    };
    const lift = mix(0.1, 0.3, run);
    const bob = Math.abs(Math.sin(phase * Math.PI)) * mix(0.025, 0.06, run) * go;
    const lean = (pose('lean') + go * mix(3, 11, run)) * (Math.PI / 180);
    const hip = add(root, [0, (pose('hip') - go * mix(0.02, 0.06, run) + bob) * scale, 0]);
    const spine: V = add(mul(forward, Math.sin(lean)), [0, Math.cos(lean), 0]);
    const chest = add(hip, mul(spine, 0.5 * scale));
    const head = add(chest, mul(spine, 0.27 * scale));

    const pair = <T>(f: (side: 0 | 1, s: number) => T): [T, T] => [f(0, -1), f(1, 1)];
    const hips = pair((_, s) => add(hip, mul(right, s * 0.09 * scale)));
    const ankles = pair((side, s) => {
      const w = foot(side);
      const still = add(
        add(root, mul(right, s * 0.1 * scale)),
        add(mul(forward, pose('foot') * scale), [0, pose('ankle') * scale, 0]),
      );
      return add(still, add(mul(way, w.f * go), [0, w.up * lift * go * scale, 0]));
    });
    const knees = pair((side) =>
      bend(hips[side], ankles[side], 0.45 * scale, 0.45 * scale, add(forward, [0, 0.35, 0])),
    );
    const shoulders = pair((_, s) => add(chest, mul(right, s * 0.2 * scale)));
    const hands = pair((side, s) => {
      const swing = foot(side === 0 ? 1 : 0).f * go * mix(0.45, 0.35, run);
      const down = mul(spine, -mix(0.52, 0.28, run * go) * scale);
      const rest = add(
        add(shoulders[side], down),
        add(mul(right, s * 0.06 * scale), mul(forward, swing + (0.05 + 0.18 * run * go) * scale)),
      );
      const name = side === 0 ? 'left' : 'right';
      const wants = (m: Person['marks'][number]) => m.reach === name || m.reach === 'both';
      const to = (m: Person['marks'][number]): V => [m.reach_x, m.reach_y, m.reach_z];
      const from = wants(a) ? to(a) : rest;
      const next = wants(b) ? to(b) : rest;
      return within(shoulders[side], mixV(from, next, late(REACH_S)), 0.6 * scale);
    });
    const elbows = pair((side, s) =>
      bend(
        shoulders[side],
        hands[side],
        0.31 * scale,
        0.31 * scale,
        add(mul(forward, -1), add(mul(right, s * 0.4), [0, -0.4, 0])),
      ),
    );
    return {
      ...{ root, forward, hip, chest, head, hands, shoulders, elbows, hips, knees, ankles },
      scale,
    };
  };
}

const PALE: V = [236, 224, 208];
const DARK: V = [58, 60, 66];

export function drawBody(m: Mesh, b: Body, rgb: V, id: number) {
  const s = b.scale;
  const soft = mixV(rgb, [255, 255, 255], 0.25);
  const deep = mixV(rgb, [0, 0, 0], 0.35);
  const spine = unit(sub(b.chest, b.hip), [0, 1, 0]);
  const waist = add(b.hip, mul(spine, 0.2 * s));
  m.ball(b.hip, [0.15 * s, 0.13 * s, 0.13 * s], deep, id);
  m.tube(b.hip, waist, 0.14 * s, 0.135 * s, rgb, id, 12);
  m.tube(waist, b.chest, 0.135 * s, 0.17 * s, rgb, id, 12);
  m.ball(b.chest, [0.17 * s, 0.12 * s, 0.17 * s], rgb, id);
  m.tube(b.shoulders[0], b.shoulders[1], 0.075 * s, 0.075 * s, rgb, id);
  m.tube(b.chest, b.head, 0.055 * s, 0.05 * s, PALE, id);
  m.ball(b.head, [0.1 * s, 0.13 * s, 0.1 * s], PALE, id);
  // Hair behind and a nose in front, so it is plain which way they look.
  const lying = Math.abs(spine[1]) < 0.4;
  const face = lying ? unit(cross(spine, cross(b.forward, spine)), [0, 1, 0]) : b.forward;
  const front: V = lying ? [0, 1, 0] : face;
  m.ball(
    add(b.head, add(mul(front, -0.025 * s), mul(spine, 0.03 * s))),
    [0.108 * s, 0.125 * s, 0.108 * s],
    deep,
    id,
  );
  const nose = add(b.head, mul(front, 0.09 * s));
  m.tube(nose, add(nose, mul(front, 0.05 * s)), 0.028 * s, 0, PALE, id, 6);
  for (const i of [0, 1] as const) {
    m.tube(b.shoulders[i], b.elbows[i], 0.06 * s, 0.05 * s, soft, id);
    m.ball(b.elbows[i], [0.05 * s, 0.05 * s, 0.05 * s], soft, id, 8);
    m.tube(b.elbows[i], b.hands[i], 0.048 * s, 0.036 * s, soft, id);
    m.ball(b.hands[i], [0.05 * s, 0.05 * s, 0.05 * s], PALE, id, 8);
    m.tube(b.hips[i], b.knees[i], 0.09 * s, 0.065 * s, deep, id);
    m.ball(b.knees[i], [0.065 * s, 0.065 * s, 0.065 * s], deep, id, 8);
    m.tube(b.knees[i], b.ankles[i], 0.062 * s, 0.045 * s, deep, id);
    const heel = sub(b.ankles[i], add(mul(front, 0.05 * s), [0, 0.02 * s, 0]));
    m.tube(
      heel,
      add(b.ankles[i], add(mul(front, 0.17 * s), [0, -0.03 * s, 0])),
      0.05 * s,
      0.04 * s,
      DARK,
      id,
      8,
    );
  }
}

export type Placed = { base: V; turn: number; tilt: number };

/** Where a thing is, on its own marks or in someone's hold. */
export function thingAt(
  thing: Thing,
  duration: number,
  /** Where a holder has it at a moment, or undefined if nobody has that name. */
  heldAt: (holder: string, hand: 'left' | 'right', t: number, thing: Thing) => V | undefined,
) {
  // Each stretch on its own marks is one path; a hold interrupts it.
  const runs: { from: number; at: (t: number) => V }[] = [];
  for (let i = 0; i < thing.marks.length; i++) {
    if (thing.marks[i]!.held_by) continue;
    let j = i;
    while (thing.marks[j + 1] && !thing.marks[j + 1]!.held_by) j++;
    runs.push({ from: i, at: path(thing.marks.slice(i, j + 1), duration) });
    i = j;
  }
  const own = (i: number, t: number) => runs.findLast((r) => r.from <= i)!.at(t);
  const place = (i: number, t: number): V => {
    const m = thing.marks[i]!;
    return (
      (m.held_by && heldAt(m.held_by, m.hand, t, thing)) ||
      (m.held_by ? [m.x, m.y, m.z] : own(i, t))
    );
  };
  return (t: number): Placed => {
    let i = 0;
    while (i < thing.marks.length - 1 && t >= thing.marks[i + 1]!.t) i++;
    const { a, b, u } = between(thing.marks, t);
    const e = smooth(u);
    let base = place(i, t);
    // Handed over or let go: it gets to its next place just as that mark begins.
    const changes = b !== a && a.held_by !== b.held_by;
    if (changes) {
      const s = Math.min(0.25, b.t - a.t);
      base = mixV(base, place(i + 1, t), smooth(1 - (b.t - t) / s));
    }
    return { base, turn: mixDeg(a.turn, b.turn, e), tilt: mix(a.tilt, b.tilt, e) };
  };
}

/** Draws a shape standing on `base`, turned and tipped about the middle of its underside. */
export function drawShape(
  m: Mesh,
  shape: string,
  size: { w: number; h: number; d: number },
  at: Placed,
  rgb: V,
  id = 0,
) {
  const tip = (at.tilt * Math.PI) / 180;
  const [ct, st] = [Math.cos(tip), Math.sin(tip)];
  /** From the shape's own space (y up from its underside, -z in front) to the scene. */
  const p = (x: number, y: number, z: number): V =>
    add(at.base, turned([x, y * ct + z * st, z * ct - y * st], at.turn));
  const { w, h, d } = size;
  const box = (x: number, y: number, z: number, bw: number, bh: number, bd: number, c = rgb) => {
    const [a, b, e, f] = [x - bw / 2, x + bw / 2, z - bd / 2, z + bd / 2];
    const ring = (yy: number) => [p(a, yy, e), p(b, yy, e), p(b, yy, f), p(a, yy, f)];
    m.hexa([...ring(y), ...ring(y + bh)], c, id);
  };
  const dark = mixV(rgb, [0, 0, 0], 0.4);
  if (shape === 'box') return box(0, 0, 0, w, h, d);
  if (shape === 'ramp') {
    // Rises toward the back.
    const c = [p(-w / 2, 0, d / 2), p(w / 2, 0, d / 2), p(w / 2, 0, -d / 2), p(-w / 2, 0, -d / 2)];
    return m.hexa([...c, c[0]!, c[1]!, p(w / 2, h, -d / 2), p(-w / 2, h, -d / 2)], rgb, id);
  }
  if (shape === 'stairs') {
    const n = clamp(Math.round(h / 0.18), 1, 60);
    for (let i = 0; i < n; i++) box(0, 0, d / 2 - (d * (i + 0.5)) / n, w, (h * (i + 1)) / n, d / n);
    return;
  }
  if (shape === 'grate') {
    const n = clamp(Math.round(w / 0.14), 2, 80);
    const t = clamp(w / n / 4, 0.01, 0.05);
    for (let i = 0; i <= n; i++) box(-w / 2 + (w * i) / n, 0, 0, t, h, d);
    for (const z of [-d / 2, 0, d / 2]) box(0, 0, z, w, h * 0.9, t);
    return;
  }
  if (shape === 'car') {
    // Its front is -z.
    box(0, h * 0.18, 0, w, h * 0.42, d);
    box(0, h * 0.6, d * 0.06, w * 0.86, h * 0.36, d * 0.5, dark);
    box(0, h * 0.94, d * 0.06, w * 0.8, h * 0.06, d * 0.44);
    for (const x of [-1, 1])
      for (const z of [-0.31, 0.31])
        m.tube(
          p(x * w * 0.4, h * 0.22, z * d),
          p(x * w * 0.52, h * 0.22, z * d),
          h * 0.22,
          h * 0.22,
          DARK,
          id,
          14,
        );
    return;
  }
  if (shape === 'claw') {
    // An arm that ends in a palm and four hooked fingers, reaching up.
    const r = Math.min(w, d) / 2;
    m.tube(p(0, 0, 0), p(0, h * 0.62, 0), r * 0.55, r * 0.4, rgb, id, 12);
    m.tube(p(0, h * 0.62, 0), p(0, h * 0.72, 0), r * 0.4, r * 0.7, rgb, id, 12);
    for (let i = 0; i < 4; i++) {
      const a = (Math.PI * (i + 0.5)) / 2;
      const f = (k: number, y: number) => p(Math.cos(a) * r * k, h * y, Math.sin(a) * r * k);
      m.tube(f(0.55, 0.7), f(1, 0.84), r * 0.24, r * 0.19, rgb, id, 8);
      m.tube(f(1, 0.84), f(0.72, 1), r * 0.19, 0, dark, id, 8);
    }
    return;
  }
  const r = (Math.min(w, d) || w) / 2;
  if (shape === 'cylinder') return m.tube(p(0, 0, 0), p(0, h, 0), r, r, rgb, id, 20);
  if (shape === 'cone') return m.tube(p(0, 0, 0), p(0, h, 0), r, 0, rgb, id, 20);
  m.ball(p(0, h / 2, 0), [w / 2, h / 2, d / 2], rgb, id, 16);
}
