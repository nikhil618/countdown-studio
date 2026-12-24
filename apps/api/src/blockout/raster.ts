import { type V, cross, dot, sub, unit } from './math.js';

/** Triangles with a flat color and the number of whoever they belong to (0: the set). */
export class Mesh {
  p: number[] = [];
  color: number[] = [];
  id: number[] = [];

  tri(a: V, b: V, c: V, rgb: V, id = 0) {
    this.p.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
    this.color.push(rgb[0], rgb[1], rgb[2]);
    this.id.push(id);
  }
  quad(a: V, b: V, c: V, d: V, rgb: V, id = 0) {
    this.tri(a, b, c, rgb, id);
    this.tri(a, c, d, rgb, id);
  }
  /** A box from its eight corners: four around the bottom, then the four above them. */
  hexa(k: V[], rgb: V, id = 0) {
    const f = (a: number, b: number, c: number, d: number) =>
      this.quad(k[a]!, k[b]!, k[c]!, k[d]!, rgb, id);
    f(0, 1, 2, 3);
    f(4, 5, 6, 7);
    for (let i = 0; i < 4; i++) f(i, (i + 1) % 4, ((i + 1) % 4) + 4, i + 4);
  }
  /** A tapered tube between two points; a radius of 0 makes a cone. */
  tube(a: V, b: V, ra: number, rb: number, rgb: V, id = 0, sides = 10) {
    const f = unit(sub(b, a), [0, 1, 0]);
    const r = unit(cross(f, Math.abs(f[1]) < 0.9 ? [0, 1, 0] : [0, 0, 1]));
    const u = cross(r, f);
    const ring = (c: V, k: number, i: number): V => {
      const t = (2 * Math.PI * i) / sides;
      const [x, y] = [Math.cos(t) * k, Math.sin(t) * k];
      return [c[0] + r[0] * x + u[0] * y, c[1] + r[1] * x + u[1] * y, c[2] + r[2] * x + u[2] * y];
    };
    for (let i = 0; i < sides; i++) {
      const [a0, a1, b0, b1] = [
        ring(a, ra, i),
        ring(a, ra, i + 1),
        ring(b, rb, i),
        ring(b, rb, i + 1),
      ];
      if (ra > 0) this.tri(a, a0, a1, rgb, id);
      if (rb > 0) this.tri(b, b0, b1, rgb, id);
      if (ra > 0) this.tri(a0, a1, b1, rgb, id);
      if (rb > 0) this.tri(a0, b1, b0, rgb, id);
    }
  }
  ball(c: V, r: V, rgb: V, id = 0, sides = 12) {
    const rows = sides / 2;
    const at = (i: number, j: number): V => {
      const [a, b] = [(Math.PI * i) / rows, (2 * Math.PI * j) / sides];
      return [
        c[0] + r[0] * Math.sin(a) * Math.cos(b),
        c[1] + r[1] * Math.cos(a),
        c[2] + r[2] * Math.sin(a) * Math.sin(b),
      ];
    };
    for (let i = 0; i < rows; i++)
      for (let j = 0; j < sides; j++) {
        if (i > 0) this.tri(at(i, j), at(i, j + 1), at(i + 1, j + 1), rgb, id);
        if (i < rows - 1) this.tri(at(i, j), at(i + 1, j + 1), at(i + 1, j), rgb, id);
      }
  }
}

/** Where the camera is, its axes and its lens (36 mm across the long side of the frame). */
export type View = { eye: V; right: V; up: V; fwd: V; lens: number };

const NEAR = 0.05;
/** The number of the open sky. */
const NOBODY = 255;
const SUN: V = unit([0.45, 0.8, 0.4]);
/** Half gone at this distance. */
const HAZE_M = 140;
const SKY: V = [176, 182, 190];

/** Draws triangles into a picture, with how far each pixel is and whose it is. */
export class Raster {
  /** One over the distance; 0 where nothing is. */
  readonly inv: Float32Array;
  /** Red, green and blue in the low three bytes, whose it is in the top one. */
  private readonly ink: Uint32Array;

  constructor(
    readonly w: number,
    readonly h: number,
  ) {
    this.inv = new Float32Array(w * h);
    this.ink = new Uint32Array(w * h);
  }

  clear() {
    this.inv.fill(0);
    this.ink.fill(NOBODY << 24);
  }

  /** How many pixels show each number: people and things from 1, the set 0. */
  counts() {
    const n = new Uint32Array(256);
    for (const i of this.ink) n[i >>> 24]!++;
    return n;
  }

  /** Focal length in pixels. */
  focal(v: View) {
    return (v.lens / 36) * Math.max(this.w, this.h);
  }

  draw(m: Mesh, v: View) {
    const f = this.focal(v);
    const [ex, ey, ez] = v.eye;
    const cam = new Float64Array(9);
    for (let i = 0, n = m.id.length; i < n; i++) {
      const o = i * 9;
      let near = 0;
      for (let k = 0; k < 3; k++) {
        const x = m.p[o + k * 3]! - ex;
        const y = m.p[o + k * 3 + 1]! - ey;
        const z = m.p[o + k * 3 + 2]! - ez;
        cam[k * 3] = x * v.right[0] + y * v.right[1] + z * v.right[2];
        cam[k * 3 + 1] = x * v.up[0] + y * v.up[1] + z * v.up[2];
        cam[k * 3 + 2] = x * v.fwd[0] + y * v.fwd[1] + z * v.fwd[2];
        if (cam[k * 3 + 2]! < NEAR) near++;
      }
      if (near === 3) continue;
      const a: V = [m.p[o]!, m.p[o + 1]!, m.p[o + 2]!];
      const normal = unit(
        cross(
          sub([m.p[o + 3]!, m.p[o + 4]!, m.p[o + 5]!], a),
          sub([m.p[o + 6]!, m.p[o + 7]!, m.p[o + 8]!], a),
        ),
        [0, 1, 0],
      );
      // Lit from whichever side is seen, so pieces need no inside or outside.
      const side = dot(normal, sub(v.eye, a)) < 0 ? -1 : 1;
      const light = 0.62 + 0.3 * side * dot(normal, SUN) + 0.1 * side * normal[1];
      const c = i * 3;
      const lit = (k: number) => Math.min(255, Math.max(0, m.color[c + k]! * light));
      const ink = (m.id[i]! << 24) | (lit(2) << 16) | (lit(1) << 8) | lit(0);
      if (near === 0) {
        this.fill(cam, 0, 3, 6, f, ink);
        continue;
      }
      // Cut off the part behind the lens.
      const out: number[] = [];
      for (let k = 0; k < 3; k++) {
        const [p, q] = [k * 3, ((k + 1) % 3) * 3];
        const [zp, zq] = [cam[p + 2]!, cam[q + 2]!];
        if (zp >= NEAR) out.push(cam[p]!, cam[p + 1]!, zp);
        if (zp >= NEAR !== zq >= NEAR) {
          const u = (NEAR - zp) / (zq - zp);
          out.push(
            cam[p]! + (cam[q]! - cam[p]!) * u,
            cam[p + 1]! + (cam[q + 1]! - cam[p + 1]!) * u,
            NEAR,
          );
        }
      }
      for (let k = 6; k < out.length; k += 3) this.fill(out, 0, k - 3, k, f, ink);
    }
  }

  private fill(p: ArrayLike<number>, a: number, b: number, c: number, f: number, color: number) {
    const { w, h, inv, ink } = this;
    const [ia, ib, ic] = [1 / p[a + 2]!, 1 / p[b + 2]!, 1 / p[c + 2]!];
    const [ax, ay] = [w / 2 + p[a]! * f * ia, h / 2 - p[a + 1]! * f * ia];
    const [bx, by] = [w / 2 + p[b]! * f * ib, h / 2 - p[b + 1]! * f * ib];
    const [cx, cy] = [w / 2 + p[c]! * f * ic, h / 2 - p[c + 1]! * f * ic];
    const y0 = Math.max(0, Math.ceil(Math.min(ay, by, cy) - 0.5));
    const y1 = Math.min(h - 1, Math.floor(Math.max(ay, by, cy) - 0.5));
    if (y0 > y1 || Math.max(ax, bx, cx) < 0 || Math.min(ax, bx, cx) > w) return;
    const det = (bx - ax) * (cy - ay) - (cx - ax) * (by - ay);
    if (Math.abs(det) < 1e-9) return;
    // One over the distance runs evenly across the screen.
    const dx = ((ib - ia) * (cy - ay) - (ic - ia) * (by - ay)) / det;
    const dy = ((ic - ia) * (bx - ax) - (ib - ia) * (cx - ax)) / det;
    for (let y = y0; y <= y1; y++) {
      const yc = y + 0.5;
      let lo = Infinity;
      let hi = -Infinity;
      const edge = (px: number, py: number, qx: number, qy: number) => {
        if (py <= yc === qy <= yc) return;
        const x = px + ((yc - py) / (qy - py)) * (qx - px);
        if (x < lo) lo = x;
        if (x > hi) hi = x;
      };
      edge(ax, ay, bx, by);
      edge(bx, by, cx, cy);
      edge(cx, cy, ax, ay);
      const x0 = Math.max(0, Math.ceil(lo - 0.5));
      const x1 = Math.min(w - 1, Math.ceil(hi - 0.5) - 1);
      let k = y * w + x0;
      let z = ia + (x0 + 0.5 - ax) * dx + (yc - ay) * dy;
      for (let x = x0; x <= x1; x++, k++, z += dx) {
        if (z <= inv[k]!) continue;
        inv[k] = z;
        ink[k] = color;
      }
    }
  }

  /**
   * Scales the drawing down by `over`, so edges are smooth, into a picture and its depth: white
   * at `near`, black at `far`, both one over a distance. Far things fade a little to the sky.
   */
  shrink(over: number, near: number, far: number) {
    const [w, h] = [Math.floor(this.w / over), Math.floor(this.h / over)];
    const color = Buffer.allocUnsafe(w * h * 3);
    const depth = Buffer.allocUnsafe(w * h * 3);
    const { inv, ink } = this;
    const area = over * over;
    const span = 255 / (near - far);
    for (let y = 0, q = 0; y < h; y++) {
      const sky = 1.08 - (0.16 * y) / h;
      const [sr, sg, sb] = [SKY[0] * sky, SKY[1] * sky, SKY[2] * sky];
      for (let x = 0; x < w; x++, q += 3) {
        let r = 0;
        let g = 0;
        let b = 0;
        let d = 0;
        for (let v = 0; v < over; v++)
          for (let u = 0; u < over; u++) {
            const k = (y * over + v) * this.w + x * over + u;
            const i = inv[k]!;
            const c = ink[k]!;
            const keep = i === 0 ? 0 : Math.max(0.3, (i * HAZE_M) / (1 + i * HAZE_M));
            r += (c & 255) * keep + sr * (1 - keep);
            g += ((c >> 8) & 255) * keep + sg * (1 - keep);
            b += ((c >> 16) & 255) * keep + sb * (1 - keep);
            const e = (i - far) * span;
            d += e < 0 ? 0 : e > 255 ? 255 : e;
          }
        color[q] = r / area;
        color[q + 1] = g / area;
        color[q + 2] = b / area;
        depth[q] = depth[q + 1] = depth[q + 2] = d / area;
      }
    }
    return { color, depth };
  }
}
