export type V = [number, number, number];

export const add = (a: V, b: V): V => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const sub = (a: V, b: V): V => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const mul = (a: V, k: number): V => [a[0] * k, a[1] * k, a[2] * k];
export const dot = (a: V, b: V) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a: V, b: V): V => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
export const len = (a: V) => Math.hypot(a[0], a[1], a[2]);
export const unit = (a: V, or: V = [0, 0, -1]): V => {
  const l = len(a);
  return l < 1e-9 ? or : mul(a, 1 / l);
};
export const mix = (a: number, b: number, u: number) => a + (b - a) * u;
export const mixV = (a: V, b: V, u: number): V => [
  mix(a[0], b[0], u),
  mix(a[1], b[1], u),
  mix(a[2], b[2], u),
];
export const clamp = (x: number, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, x));
export const smooth = (x: number) => {
  const u = clamp(x);
  return u * u * (3 - 2 * u);
};
export const RAD = Math.PI / 180;

/** The way something turned `deg` faces: 0 is -Z, 90 is +X. */
export const facing = (deg: number): V => [Math.sin(deg * RAD), 0, -Math.cos(deg * RAD)];

/** Turns a local point (x right, z back) so that local -Z faces `deg`. */
export const turned = (p: V, deg: number): V => {
  const s = Math.sin(deg * RAD);
  const c = Math.cos(deg * RAD);
  return [p[0] * c - p[2] * s, p[1], p[0] * s + p[2] * c];
};

/** The shortest way from one angle to another. */
export const mixDeg = (a: number, b: number, u: number) =>
  a + ((((b - a) % 360) + 540) % 360) * u - 180 * u;

/**
 * A smooth curve through timed values, given its speed at each. Before the first and after the
 * last it stays put.
 */
export function hermite(t: number[], p: number[], v: number[], at: number): number {
  const last = t.length - 1;
  if (at <= t[0]!) return p[0]!;
  if (at >= t[last]!) return p[last]!;
  let i = 0;
  while (at > t[i + 1]!) i++;
  const h = t[i + 1]! - t[i]!;
  const u = (at - t[i]!) / h;
  const u2 = u * u;
  const u3 = u2 * u;
  return (
    (2 * u3 - 3 * u2 + 1) * p[i]! +
    (u3 - 2 * u2 + u) * h * v[i]! +
    (3 * u2 - 2 * u3) * p[i + 1]! +
    (u3 - u2) * h * v[i + 1]!
  );
}

/**
 * Speeds for `hermite` that never overshoot a mark. The ends are at rest unless the movement is
 * already under way there.
 */
export function speeds(t: number[], p: number[], moving: { start: boolean; end: boolean }) {
  const last = t.length - 1;
  if (last === 0) return [0];
  const d = p.slice(1).map((x, i) => (x - p[i]!) / (t[i + 1]! - t[i]!));
  return p.map((_, i) => {
    if (i === 0) return moving.start ? d[0]! : 0;
    if (i === last) return moving.end ? d[last - 1]! : 0;
    const [a, b] = [d[i - 1]!, d[i]!];
    return a * b <= 0 ? 0 : (2 * a * b) / (a + b);
  });
}
