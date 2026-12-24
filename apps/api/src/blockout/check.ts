import type { BlockoutScene } from '@studio/shared';
import { add, dot, len, sub, turned, type V } from './math.js';
import { Raster } from './raster.js';
import { cast, type Stage } from './stage.js';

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

  // Who is seen, drawn small.
  const k = 160 / Math.max(shape.w, shape.h);
  const r = new Raster(Math.round(shape.w * k), Math.round(shape.h * k));
  const share = (t: number) => {
    st.draw(r, st.moment(t));
    const count = r.counts();
    return (id: number) => count[id]! / r.inv.length;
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
  return [...found.values()];
}
