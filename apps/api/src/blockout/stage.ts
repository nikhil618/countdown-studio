import type { BlockoutScene } from '@studio/shared';
import { drawBody, drawShape, personAt, thingAt, type Body, type Placed } from './actors.js';
import { cameraPath } from './camera.js';
import { add, clamp, turned, type V } from './math.js';
import { Mesh, type Raster, type View } from './raster.js';

/** Colors that stay apart from each other and from the gray set. */
export const COLORS = [
  { name: 'red', rgb: [214, 58, 52] },
  { name: 'blue', rgb: [44, 104, 214] },
  { name: 'yellow', rgb: [236, 190, 36] },
  { name: 'green', rgb: [46, 158, 82] },
  { name: 'purple', rgb: [146, 74, 196] },
  { name: 'orange', rgb: [240, 128, 32] },
  { name: 'cyan', rgb: [36, 184, 200] },
  { name: 'pink', rgb: [236, 110, 170] },
  { name: 'brown', rgb: [128, 82, 46] },
  { name: 'lime', rgb: [160, 206, 50] },
] as const;

const TONE: Record<string, V> = {
  dark: [92, 95, 100],
  mid: [138, 141, 146],
  light: [186, 188, 191],
};

export const hex = (rgb: readonly number[]) =>
  `#${rgb.map((c) => c.toString(16).padStart(2, '0')).join('')}`;

/** Everyone and everything that moves, in color order. */
export function cast(scene: BlockoutScene) {
  return [...scene.people, ...scene.things].map((who, i) => {
    const c = COLORS[i % COLORS.length]!;
    return { name: who.name, color: c.name, hex: hex(c.rgb), rgb: [...c.rgb] as V, id: i + 1 };
  });
}

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * Puts right what a model gets nearly right, so a small slip never stops a blockout: order,
 * gaps between moves, sizes, lenses. Names that match nobody are returned to be fixed.
 */
export function tidy(written: BlockoutScene, duration: number) {
  const unknown: string[] = [];
  const num = (v: number, or: number, lo: number, hi: number) =>
    clamp(Number.isFinite(v) ? v : or, lo, hi);
  const size = (v: number) => num(Math.abs(v), 1, 0.02, 400);
  const pos = (v: number) => num(v, 0, -500, 500);
  const where = <T extends { x: number; y: number; z: number }>(m: T): T => ({
    ...m,
    x: pos(m.x),
    y: pos(m.y),
    z: pos(m.z),
  });
  const timed = <T extends { t: number; x: number; y: number; z: number }>(marks: T[]): T[] => {
    const out: T[] = [];
    for (const m of [...marks].sort((a, b) => a.t - b.t)) {
      const t = num(m.t, 0, 0, duration);
      // Two marks at one moment would be a jump: the later one wins.
      if (out.length && t - out.at(-1)!.t < 0.02) out.pop();
      out.push(where({ ...m, t }));
    }
    return out;
  };
  const used = new Set<string>();
  const named = <T extends { name: string }>(x: T): T => {
    const stem = x.name.trim() || 'Someone';
    let name = stem;
    for (let i = 2; used.has(name.toLowerCase()); i++) name = `${stem} ${i}`;
    used.add(name.toLowerCase());
    return { ...x, name };
  };
  const people = written.people
    .filter((p) => p.marks.length)
    .slice(0, 8)
    .map((p) => named({ ...p, height: num(p.height, 1.75, 0.4, 12), marks: timed(p.marks) }));
  const shaped = <T extends { w: number; h: number; d: number }>(x: T): T => ({
    ...x,
    w: size(x.w),
    h: size(x.h),
    d: size(x.d),
  });
  const things = written.things
    .filter((p) => p.marks.length)
    .slice(0, 12)
    .map((p) => named(shaped({ ...p, marks: timed(p.marks) })));
  const names = [...people, ...things].map((p) => p.name);
  const find = (name: string, what: string) => {
    const hit = names.find((x) => same(x, name));
    if (!hit) unknown.push(`${what} names "${name}", which is not one of the people or things.`);
    return hit;
  };
  for (const th of things)
    th.marks = th.marks.map((m) => ({
      ...m,
      held_by: m.held_by.trim() ? (find(m.held_by, `${th.name}'s held_by`) ?? '') : '',
    }));
  type Aim = BlockoutScene['camera']['aim'];
  const aim = (a: Aim): Aim => {
    if (same(a.at, 'point') || !a.at.trim()) return where({ ...a, at: 'point' });
    return where({ ...a, at: find(a.at, 'The camera aim') ?? 'point' });
  };
  const lens = (mm: number) => num(mm, 35, 12, 200);
  let from = 0;
  const moves: BlockoutScene['camera']['moves'] = [];
  for (const m of [...written.camera.moves].sort((a, b) => a.from - b.from)) {
    const to = num(m.to, duration, 0, duration);
    if (to - from < 0.05) continue;
    moves.push(where({ ...m, from, to, aim: aim(m.aim), lens: lens(m.lens) }));
    from = to;
  }
  const c = written.camera;
  const start = aim(c.aim);
  if (duration - from > 0.05) {
    const last = moves.at(-1);
    const rest = { x: 0, y: 0, z: 0, around: 0, distance: 0 };
    moves.push({
      ...{ ...rest, move: 'hold' as const, from, to: duration },
      ...{ aim: last?.aim ?? start, lens: last?.lens ?? lens(c.lens) },
    });
  }
  const scene: BlockoutScene = {
    ...written,
    set: written.set
      .slice(0, 150)
      .map((s) => where(shaped({ ...s, turn: num(s.turn, 0, -3600, 3600) }))),
    people,
    things,
    camera: where({ ...c, aim: start, lens: lens(c.lens), moves }),
  };
  return { scene, unknown };
}

export type Moment = {
  view: View;
  bodies: { name: string; id: number; rgb: V; body: Body }[];
  things: {
    thing: BlockoutScene['things'][number];
    id: number;
    rgb: V;
    at: Placed;
    held: boolean;
  }[];
};

/** A tidied scene, ready to be looked at and drawn at any moment. */
export function stage(scene: BlockoutScene, duration: number) {
  const colors = cast(scene);
  const people = scene.people.map((p) => ({ name: p.name, at: personAt(p, duration) }));
  const props = new Map<string, (t: number) => Placed>();
  let depth = 0;
  for (const th of scene.things)
    props.set(
      th.name,
      thingAt(th, duration, (holder, hand, t, what) => {
        const who = people.find((p) => p.name === holder);
        if (who) return add(who.at(t).hands[hand === 'left' ? 0 : 1], [0, -what.h / 2, 0]);
        const by = scene.things.find((x) => x.name === holder);
        // Two things that hold each other have no place to be.
        if (!by || by.name === what.name || depth > 4) return undefined;
        depth++;
        const at = props.get(by.name)!(t);
        depth--;
        const tip = (at.tilt * Math.PI) / 180;
        const up = by.h * 0.9;
        const grip = add(at.base, turned([0, up * Math.cos(tip), -up * Math.sin(tip)], at.turn));
        return add(grip, [0, -what.h / 2, 0]);
      }),
    );
  const base = (name: string, t: number) =>
    people.find((p) => p.name === name)?.at(t).root ?? props.get(name)?.(t).base;
  const camera = cameraPath(scene.camera, duration, base);

  const set = new Mesh();
  /** Tiles of 2 m on one grid for the whole scene, so a camera move shows on any floor. */
  const tiles = (x0: number, x1: number, z0: number, z1: number, y: number) => {
    for (let i = Math.floor(x0 / 2); i * 2 < x1; i++)
      for (let j = Math.floor(z0 / 2); j * 2 < z1; j++) {
        const [l, r] = [Math.max(x0, i * 2), Math.min(x1, i * 2 + 2)];
        const [b, f] = [Math.max(z0, j * 2), Math.min(z1, j * 2 + 2)];
        const c: V = (i + j) % 2 ? [128, 131, 134] : [118, 121, 125];
        set.quad([l, y, b], [r, y, b], [r, y, f], [l, y, f], c);
      }
  };
  if (scene.ground) {
    const [w, y] = [900, -0.02];
    set.quad([-w, y, -w], [w, y, -w], [w, y, w], [-w, y, w], [123, 126, 130]);
    const at = scene.set[0] ?? scene.people[0]?.marks[0] ?? { x: 0, z: 0 };
    tiles(at.x - 40, at.x + 40, at.z - 40, at.z + 40, 0);
  }
  for (const s of scene.set) {
    drawShape(set, s.shape, s, { base: [s.x, s.y, s.z], turn: s.turn, tilt: 0 }, TONE[s.tone]!);
    const floor = s.shape === 'box' && s.turn % 360 === 0 && s.h <= 0.5 && s.w * s.d >= 9;
    const [w, d] = [Math.min(s.w, 80) / 2, Math.min(s.d, 80) / 2];
    if (floor) tiles(s.x - w, s.x + w, s.z - d, s.z + d, s.y + s.h + 0.004);
  }

  const moment = (time: number): Moment => {
    const t = clamp(time, 0, duration);
    return {
      view: camera(t),
      bodies: people.map((p, i) => ({
        name: p.name,
        id: colors[i]!.id,
        rgb: colors[i]!.rgb,
        body: p.at(t),
      })),
      things: scene.things.map((thing, i) => {
        const c = colors[people.length + i]!;
        const mark = thing.marks.findLast((m) => m.t <= t) ?? thing.marks[0]!;
        return { thing, id: c.id, rgb: c.rgb, at: props.get(thing.name)!(t), held: !!mark.held_by };
      }),
    };
  };
  const draw = (r: Raster, m: Moment) => {
    const acting = new Mesh();
    for (const b of m.bodies) drawBody(acting, b.body, b.rgb, b.id);
    for (const p of m.things) drawShape(acting, p.thing.shape, p.thing, p.at, p.rgb, p.id);
    r.clear();
    r.draw(acting, m.view);
    r.draw(set, m.view);
  };
  return { scene, duration, moment, draw, base };
}
export type Stage = ReturnType<typeof stage>;
