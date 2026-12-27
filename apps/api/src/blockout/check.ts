import type { BlockoutScene } from '@studio/shared';
import {
  add,
  cast,
  dot,
  len,
  Set3D,
  shares,
  sub,
  turned,
  type Stage,
  type V,
} from '@studio/blockout';

/** The fastest each kind of camera goes (m/s) and turns (degrees/s) before a render can't follow. */
const LIMITS = {
  smooth: { speed: 7, turn: 80 },
  handheld: { speed: 5, turn: 100 },
  drone: { speed: 16, turn: 80 },
  fpv: { speed: 30, turn: 200 },
};

type Piece = BlockoutScene['set'][number];

/** Whether a point is inside a set piece by more than `deep` metres. */
function inside(s: Piece, p: V, deep = 0): boolean {
  const [x, , z] = turned(sub(p, [s.x, 0, s.z]), -s.turn);
  const y = p[1] - s.y;
  if (y < deep || y > s.h - deep) return false;
  if (Math.abs(x) > s.w / 2 - deep || Math.abs(z) > s.d / 2 - deep) return false;
  const back = 0.5 - z / s.d;
  switch (s.shape) {
    case 'ramp':
    case 'stairs':
      return y < s.h * back - deep;
    case 'cylinder':
      return Math.hypot(x, z) < Math.min(s.w, s.d) / 2 - deep;
    case 'cone':
      return Math.hypot(x, z) < (Math.min(s.w, s.d) / 2) * (1 - y / s.h) - deep;
    case 'sphere':
      return (x / s.w) ** 2 + (z / s.d) ** 2 + ((y - s.h / 2) / s.h) ** 2 < 0.25;
    default:
      return true;
  }
}

/** Arcs shorter than this don't come round far enough to be mistaken. */
const ARC = 60;

/**
 * Whether a set looks the same from both ends of an arc around `mid`. Then nothing shows H3 that
 * the camera went round, and it can turn the people instead.
 */
function looksAlike(set: Piece[], mid: V, around: number): boolean {
  // Floors and roads look the same from anywhere.
  const marks = set.filter((s) => !(s.h <= 0.3 && Math.min(s.w, s.d) > 4));
  const angle = Math.min(180, Math.abs(around));
  /** Degrees between the long sides of two pieces; 0 when neither has one. */
  const skew = (a: Piece, b: Piece) => {
    if (Math.abs(a.w - a.d) < 0.2) return 0;
    const long = (s: Piece) => s.turn + (s.d > s.w ? 90 : 0);
    const off = (((long(a) + angle - long(b)) % 180) + 180) % 180;
    return Math.min(off, 180 - off);
  };
  const near = (a: number, b: number) => Math.abs(a - b) < 0.5;
  return marks.every((s) => {
    const p = turned(sub([s.x, s.y, s.z], mid), angle);
    return marks.some((o) => {
      const q = sub([o.x, o.y, o.z], mid);
      return (
        len(sub(p, q)) < 0.5 &&
        near(s.h, o.h) &&
        near(Math.max(s.w, s.d), Math.max(o.w, o.d)) &&
        near(Math.min(s.w, s.d), Math.min(o.w, o.d)) &&
        skew(s, o) < 20
      );
    });
  });
}

/** Head width across the ears and hair, for someone 1.75 m tall. */
const HEAD_M = 0.19;
/**
 * Faces narrower than this come out soft. In published H3 renders, heads 48 to 69 pixels wide
 * were blurred and heads 135 to 156 wide were clear; this sits between them.
 */
const FACE_PX = 90;

/**
 * Whose face never gets big enough in a render of this size for H3 to draw it well. A wide shot
 * may want that, so it is told to the user and never sent back to the model as a mistake.
 */
export function smallFaces(st: Stage, size: { width: number; height: number }): string[] {
  const widest = new Map<string, number>();
  const HZ = 4;
  const n = Math.max(1, Math.round(st.duration * HZ));
  for (let i = 0; i <= n; i++) {
    const { view, bodies } = st.moment((i / n) * st.duration);
    const focal = (view.lens / 36) * Math.max(size.width, size.height);
    for (const { name, body } of bodies) {
      const way = sub(body.head, view.eye);
      const deep = dot(way, view.fwd);
      if (deep < 0.1) continue;
      const x = (dot(way, view.right) / deep) * focal;
      const y = (dot(way, view.up) / deep) * focal;
      if (Math.abs(x) > size.width / 2 || Math.abs(y) > size.height / 2) continue;
      // The back of a head has no face to blur.
      if (dot(body.forward, way) / len(way) > -0.2) continue;
      const wide = (HEAD_M * body.scale * focal) / deep;
      widest.set(name, Math.max(widest.get(name) ?? 0, wide));
    }
  }
  return [...widest]
    .filter(([, px]) => px < FACE_PX)
    .map(
      ([name, px]) =>
        `The face of ${name} is at most about ${Math.round(px)} pixels wide in a ${size.width} by ${size.height} render, and H3 tends to blur faces under ${FACE_PX}. That is fine for a wide shot. If the face matters, bring the camera closer or use a longer lens.`,
    );
}

const sec = (t: number) => `${t.toFixed(1)} s`;

/**
 * What would look wrong in the drawn blockout, each in one sentence with when it happens and
 * what to change, for the model to fix and the user to read.
 */
export function checkStage(st: Stage, shape: { w: number; h: number }): string[] {
  const { scene, duration } = st;
  const found = new Map<string, string>();
  const say = (key: string, text: string) => found.has(key) || found.set(key, text);
  const limit = LIMITS[scene.camera.style];
  const HZ = 12;
  const n = Math.max(1, Math.round(duration * HZ));
  let before: ReturnType<Stage['moment']> | undefined;
  let topSpeed = { v: 0, t: 0 };
  let topTurn = { v: 0, t: 0 };

  for (let i = 0; i <= n; i++) {
    const t = (i / n) * duration;
    const m = st.moment(t);
    const { eye, fwd } = m.view;
    if (scene.ground && eye[1] < 0.05)
      say('under', `At ${sec(t)} the camera is below the ground. Keep its height above 0.1.`);
    for (const s of scene.set)
      if (s.shape !== 'grate' && inside(s, eye))
        say(`cam:${s.name}`, `At ${sec(t)} the camera is inside ${s.name}. Route it around.`);
    for (const { name, body } of m.bodies) {
      const spine = sub(body.head, body.hip);
      const along = Math.min(
        1,
        Math.max(0, dot(sub(eye, body.hip), spine) / (dot(spine, spine) || 1)),
      );
      const gap = len(
        sub(eye, add(body.hip, [spine[0] * along, spine[1] * along, spine[2] * along])),
      );
      if (gap < 0.32)
        say(`near:${name}`, `At ${sec(t)} the camera goes through ${name}. Keep it 0.5 m away.`);
      for (const s of scene.set)
        if ([body.hip, body.chest, body.head].some((p) => inside(s, p, 0.06)))
          say(
            `body:${name}:${s.name}`,
            `At ${sec(t)} ${name} is inside ${s.name}. Move one of them.`,
          );
    }
    for (let a = 0; a < m.bodies.length; a++)
      for (let b = a + 1; b < m.bodies.length; b++) {
        const [p, q] = [m.bodies[a]!, m.bodies[b]!];
        if (len(sub(p.body.chest, q.body.chest)) < 0.28)
          say(`two:${a}:${b}`, `At ${sec(t)} ${p.name} and ${q.name} are in the same place.`);
      }
    for (const { thing, at, held } of m.things) {
      if (held) continue;
      if (scene.ground && at.base[1] < -0.2 && at.base[1] + thing.h > 0.1)
        say(
          `floor:${thing.name}`,
          `At ${sec(t)} ${thing.name} comes through solid ground. Set ground to false and build the floor from boxes around an opening.`,
        );
      const tip = (at.tilt * Math.PI) / 180;
      for (const s of scene.set) {
        // Something thinner than the gaps slips between the bars.
        if (s.shape === 'grate' && Math.min(thing.w, thing.d) < 0.12) continue;
        // Close together, so a thin grate can't fall between two of the points.
        const steps = Math.min(60, Math.max(4, Math.ceil(thing.h / Math.max(0.02, s.h / 2))));
        for (let k = 1; k < steps; k++) {
          const y = thing.h * (0.1 + (0.8 * k) / steps);
          const p = add(at.base, turned([0, y * Math.cos(tip), -y * Math.sin(tip)], at.turn));
          if (!inside(s, p)) continue;
          say(
            `thing:${thing.name}:${s.name}`,
            `At ${sec(t)} ${thing.name} passes through ${s.name}. Leave an opening for it, or move it.`,
          );
          break;
        }
      }
    }
    if (before) {
      const dt = duration / n;
      const v = len(sub(eye, before.view.eye)) / dt;
      const w = (Math.acos(Math.min(1, dot(fwd, before.view.fwd))) * 180) / Math.PI / dt;
      if (v > topSpeed.v) topSpeed = { v, t };
      if (w > topTurn.v) topTurn = { v: w, t };
      m.bodies.forEach((b, k) => {
        const d = sub(b.body.root, before!.bodies[k]!.body.root);
        if (Math.hypot(d[0], d[2]) / dt > 8.5)
          say(
            `fast:${b.name}`,
            `At ${sec(t)} ${b.name} moves faster than anyone can run. Give them more time or less distance.`,
          );
      });
    }
    before = m;
  }
  if (topSpeed.v > limit.speed)
    say(
      'speed',
      `At ${sec(topSpeed.t)} the camera moves at ${topSpeed.v.toFixed(0)} m/s; ${limit.speed} is the most for a ${scene.camera.style} camera. Shorten the way or give it longer.`,
    );
  if (topTurn.v > limit.turn)
    say(
      'turn',
      `At ${sec(topTurn.t)} the camera turns ${topTurn.v.toFixed(0)} degrees a second; ${limit.turn} is the most for a ${scene.camera.style} camera. Turn it over a longer time.`,
    );

  // Something parked in the scene shows the arc as well as the set does.
  const parked = scene.things.some((th) => th.marks.length === 1 && !th.marks[0]!.held_by);
  scene.camera.moves.forEach((m, i) => {
    if (m.move !== 'orbit' || Math.abs(m.around) < ARC || parked) return;
    const base = m.aim.at === 'point' ? undefined : st.base(m.aim.at, m.from);
    const mid = add(base ?? [0, 0, 0], [m.aim.x, 0, m.aim.z]);
    if (looksAlike(scene.set, [mid[0], 0, mid[2]], m.around))
      say(
        `alike:${i}`,
        `The set looks the same from both ends of the orbit at ${sec(m.from)}, so the render can't tell that the camera goes round. Put something tall on one side only.`,
      );
  });

  // Who is seen, and how much of the frame they take up.
  const set = new Set3D(st, shape);
  const share = (t: number) => {
    const seen = shares(set, t);
    return (id: number) => seen.get(id) ?? 0;
  };
  const who = cast(scene);
  const seen = new Set<string>();
  scene.camera.moves.forEach((m, i) => {
    for (const u of [0.5, 1]) {
      const t = m.from + (m.to - m.from) * u;
      const of = share(t);
      for (const c of who) if (of(c.id) > 0.0004) seen.add(c.name);
      const aimed = who.find((c) => c.name === m.aim.at);
      if (aimed && of(aimed.id) <= 0.0004)
        say(
          `aim:${i}`,
          `At ${sec(t)} the camera is aimed at ${aimed.name}, but something hides them. Move the camera or what is in the way.`,
        );
    }
  });
  if (duration > 0) {
    const of = share(0);
    for (const c of who) if (of(c.id) > 0.0004) seen.add(c.name);
  }
  for (const c of who)
    if (!seen.has(c.name))
      say(`unseen:${c.name}`, `${c.name} is never clearly in the frame. Bring them into view.`);
  set.dispose();
  return [...found.values()];
}
