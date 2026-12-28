import * as THREE from 'three';
import type { Body, Placed } from './actors.js';
import type { View } from './camera.js';
import { add, clamp, cross, mixV, mul, RAD, sub, unit, type V } from './math.js';
import { TONE, type Moment, type Stage } from './stage.js';

const SKY = 0xbcc3cb;
const PALE: V = [236, 224, 208];
const DARK: V = [58, 60, 66];
const UP = new THREE.Vector3(0, 1, 0);

const vec = (v: V) => new THREE.Vector3(v[0], v[1], v[2]);
const darker = (c: V, u: number) => mixV(c, [0, 0, 0], u);

/**
 * A blockout as a Three.js scene. The same one is filmed for the clips, played live on the shot
 * page, and looked at by the checks, so all three always show the same thing.
 */
export class Set3D {
  readonly scene = new THREE.Scene();
  /** The shot's own camera. */
  readonly camera: THREE.PerspectiveCamera;
  /** Solid pieces only, each with whose it is in `userData.id`: 0 is the set. */
  readonly solid = new THREE.Group();
  private readonly extras = new THREE.Group();
  private readonly helper: THREE.CameraHelper;
  private readonly materials = new Map<string, THREE.MeshLambertMaterial>();
  private readonly geometries = new Set<THREE.BufferGeometry>();
  private readonly box = this.keep(new THREE.BoxGeometry(1, 1, 1).translate(0, 0.5, 0));
  private readonly ball = this.keep(new THREE.SphereGeometry(1, 28, 18));
  private readonly tile = tiles();
  /** Set pieces that can stand in the way of someone looking around. */
  private readonly walls: { g: THREE.Object3D; box: THREE.Box3 }[] = [];
  private readonly people: ((b: Body) => void)[];
  private readonly things: THREE.Group[];
  private readonly depth: THREE.ShaderMaterial;

  constructor(
    readonly stage: Stage,
    readonly size: { w: number; h: number },
  ) {
    const { scene } = stage;
    this.camera = new THREE.PerspectiveCamera(50, size.w / size.h, 0.05, 1500);
    this.camera.matrixAutoUpdate = false;
    this.scene.background = new THREE.Color(SKY);
    this.scene.fog = new THREE.FogExp2(SKY, 0.0065);
    this.scene.add(this.solid, this.extras);
    this.light();
    if (scene.ground) this.ground();
    for (const s of scene.set) {
      if (s.shape === 'box' && s.turn % 360 === 0 && s.h <= 0.5 && s.w * s.d >= 9) {
        this.floor(new THREE.BoxGeometry(s.w, s.h, s.d), [s.x, s.y + s.h / 2, s.z]);
        continue;
      }
      const g = this.shape(s.shape, s, TONE[s.tone]!, 0);
      place(g, { base: [s.x, s.y, s.z], turn: s.turn, tilt: 0 });
      this.solid.add(g);
      g.updateMatrixWorld(true);
      this.walls.push({ g, box: new THREE.Box3().setFromObject(g) });
    }
    const now = stage.moment(0);
    this.people = now.bodies.map((b) => this.figure(b.body, b.rgb, b.id));
    this.things = now.things.map((t) => {
      const g = this.shape(t.thing.shape, t.thing, t.rgb, t.id);
      this.solid.add(g);
      return g;
    });
    this.depth = new THREE.ShaderMaterial({
      side: THREE.DoubleSide,
      uniforms: { near: { value: 1 }, far: { value: 0 } },
      vertexShader: `varying float away;
        void main() {
          vec4 p = modelViewMatrix * vec4(position, 1.0);
          away = -p.z;
          gl_Position = projectionMatrix * p;
        }`,
      fragmentShader: `varying float away;
        uniform float near;
        uniform float far;
        void main() {
          gl_FragColor = vec4(vec3((1.0 / away - far) / (near - far)), 1.0);
        }`,
    });
    // The shot's camera and its way through the place, for looking around.
    this.helper = new THREE.CameraHelper(new THREE.PerspectiveCamera(50, size.w / size.h, 0.1, 2));
    const way = Array.from({ length: 121 }, (_, i) =>
      vec(stage.moment((stage.duration * i) / 120).view.eye),
    );
    const line = this.keep(new THREE.BufferGeometry().setFromPoints(way));
    this.extras.add(
      this.helper,
      new THREE.Line(line, new THREE.LineBasicMaterial({ color: 0xff7a1a })),
    );
    this.extras.visible = false;
    this.show(0);
  }

  /** Puts everyone, everything and the camera where they are at a moment. */
  show(time: number): Moment {
    const m = this.stage.moment(time);
    m.bodies.forEach((b, i) => this.people[i]!(b.body));
    m.things.forEach((t, i) => place(this.things[i]!, t.at));
    aim(this.camera, m.view, this.size);
    return m;
  }

  /** Where someone looking around starts from: above the action, near the shot camera's side. */
  overview(): { eye: V; target: V } {
    const m = this.stage.moment(this.stage.duration / 2);
    const all = [...m.bodies.map((b) => b.body.hip), ...m.things.map((t) => t.at.base)];
    const target = all.length
      ? mul(
          all.reduce((a, b) => add(a, b)),
          1 / all.length,
        )
      : add(m.view.eye, mul(m.view.fwd, 5));
    const back = unit([-m.view.fwd[0], 0, -m.view.fwd[2]], [0, 0, 1]);
    return { eye: add(target, add(mul(back, 9), [4, 6, 0])), target };
  }

  render(renderer: THREE.WebGLRenderer) {
    this.extras.visible = false;
    renderer.render(this.scene, this.camera);
  }

  /** Draws what a free camera sees of `target`, without the walls in between. */
  renderFree(renderer: THREE.WebGLRenderer, camera: THREE.Camera, target: THREE.Vector3) {
    this.extras.visible = true;
    const c = this.helper.camera as THREE.PerspectiveCamera;
    c.fov = this.camera.fov;
    c.updateProjectionMatrix();
    this.helper.matrix.copy(this.camera.matrixWorld);
    this.helper.matrixWorldNeedsUpdate = true;
    this.helper.update();
    const way = target.clone().sub(camera.position);
    const ray = new THREE.Ray(camera.position, way.clone().normalize());
    const hit = new THREE.Vector3();
    for (const { g, box } of this.walls)
      g.visible = !(
        box.containsPoint(camera.position) ||
        (ray.intersectBox(box, hit) && hit.distanceTo(camera.position) < way.length())
      );
    renderer.render(this.scene, camera);
    for (const { g } of this.walls) g.visible = true;
  }

  /**
   * Draws how far everything is through the shot's camera: white at `near`, black at `far`, both
   * one over a distance.
   */
  renderDepth(renderer: THREE.WebGLRenderer, { near, far }: { near: number; far: number }) {
    const { background } = this.scene;
    this.depth.uniforms.near!.value = near;
    this.depth.uniforms.far!.value = far;
    this.extras.visible = false;
    this.scene.background = null;
    this.scene.overrideMaterial = this.depth;
    renderer.setClearColor(0x000000, 1);
    // Depth shows no shadows, and drawing them again is a good part of the work.
    renderer.shadowMap.autoUpdate = false;
    renderer.render(this.scene, this.camera);
    renderer.shadowMap.autoUpdate = true;
    this.scene.overrideMaterial = null;
    this.scene.background = background;
  }

  /** How near and far the shot reaches, so its depth uses the whole range from white to black. */
  reach(renderer: THREE.WebGLRenderer) {
    const [w, h] = [Math.round(this.size.w / 8), Math.round(this.size.h / 8)];
    const target = new THREE.WebGLRenderTarget(w, h, { type: THREE.FloatType });
    const px = new Float32Array(w * h * 4);
    const inv: number[] = [];
    renderer.setRenderTarget(target);
    for (let i = 0; i <= 12; i++) {
      this.show((this.stage.duration * i) / 12);
      this.renderDepth(renderer, { near: 1, far: 0 });
      renderer.readRenderTargetPixels(target, 0, 0, w, h, px);
      for (let k = 0; k < px.length; k += 28) if (px[k]! > 0) inv.push(px[k]!);
    }
    renderer.setRenderTarget(null);
    target.dispose();
    if (!inv.length) return { near: 1, far: 0 };
    inv.sort((a, b) => a - b);
    const near = inv[Math.floor(inv.length * 0.99)]!;
    return { near, far: Math.min(inv[Math.floor(inv.length * 0.03)]!, near / 2) };
  }

  dispose() {
    for (const g of this.geometries) g.dispose();
    for (const m of this.materials.values()) m.dispose();
    this.helper.dispose();
    this.depth.dispose();
    this.tile.dispose();
    this.scene.traverse((o) => {
      if (o instanceof THREE.DirectionalLight) o.dispose();
    });
  }

  private keep<T extends THREE.BufferGeometry>(g: T): T {
    this.geometries.add(g);
    return g;
  }

  private paint(rgb: V): THREE.MeshLambertMaterial {
    const key = rgb.map(Math.round).join();
    let m = this.materials.get(key);
    if (!m) {
      const color = new THREE.Color().setRGB(
        rgb[0] / 255,
        rgb[1] / 255,
        rgb[2] / 255,
        THREE.SRGBColorSpace,
      );
      m = new THREE.MeshLambertMaterial({ color, side: THREE.DoubleSide });
      this.materials.set(key, m);
    }
    return m;
  }

  private mesh(g: THREE.BufferGeometry, rgb: V, id: number) {
    const m = new THREE.Mesh(g, this.paint(rgb));
    m.castShadow = true;
    m.receiveShadow = true;
    m.userData.id = id;
    return m;
  }

  private light() {
    const { stage } = this;
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x9a9890, 2.1));
    const sun = new THREE.DirectionalLight(0xffffff, 2);
    // Shadows cover where people and things go; one fixed frame keeps their edges still.
    const spots = [0, 0.25, 0.5, 0.75, 1].flatMap((u) => {
      const m = stage.moment(stage.duration * u);
      return [...m.bodies.map((b) => b.body.root), ...m.things.map((t) => t.at.base)];
    });
    if (!spots.length) spots.push([0, 0, 0]);
    const box = new THREE.Box3().setFromPoints(spots.map(vec));
    const mid = box.getCenter(new THREE.Vector3());
    const r = clamp(box.getSize(new THREE.Vector3()).length() / 2 + 9, 10, 60);
    sun.position.copy(mid).add(new THREE.Vector3(0.45, 0.85, 0.5).normalize().multiplyScalar(90));
    sun.target.position.copy(mid);
    sun.castShadow = true;
    Object.assign(sun.shadow.camera, { left: -r, right: r, top: r, bottom: -r, near: 1, far: 220 });
    sun.shadow.mapSize.set(2048, 2048);
    sun.shadow.normalBias = 0.03;
    sun.shadow.bias = -0.0004;
    this.scene.add(sun, sun.target);
  }

  /** Tiles of 2 m on one grid for the whole scene, so a camera move shows on any floor. */
  private floor(shape: THREE.BufferGeometry, at: V) {
    const g = this.keep(shape.translate(at[0], at[1], at[2]));
    const [p, uv] = [g.getAttribute('position'), g.getAttribute('uv')];
    for (let i = 0; i < p.count; i++) uv.setXY(i, p.getX(i) / 4, -p.getZ(i) / 4);
    const key = 'tiles';
    const m = this.materials.get(key) ?? new THREE.MeshLambertMaterial({ map: this.tile });
    this.materials.set(key, m);
    const mesh = new THREE.Mesh(g, m);
    mesh.receiveShadow = true;
    mesh.userData.id = 0;
    this.solid.add(mesh);
  }

  private ground() {
    // A little under 0, so a set floor laid on the ground wins.
    this.floor(new THREE.PlaneGeometry(1800, 1800).rotateX(-Math.PI / 2), [0, -0.005, 0]);
  }

  /** A shape standing on the middle of its underside, y up and its front toward -z. */
  private shape(kind: string, size: { w: number; h: number; d: number }, rgb: V, id: number) {
    const { w, h, d } = size;
    const group = new THREE.Group();
    const put = (g: THREE.BufferGeometry, c: V = rgb) => {
      const m = this.mesh(g, c, id);
      group.add(m);
      return m;
    };
    /** A box from the middle of its underside. */
    const box = (x: number, y: number, z: number, bw: number, bh: number, bd: number, c?: V) => {
      const m = put(this.box, c);
      m.position.set(x, y, z);
      m.scale.set(bw, bh, bd);
    };
    const tube = (a: V, b: V, ra: number, rb: number, c?: V) => {
      const l = Math.hypot(...sub(b, a));
      stretch(put(this.keep(new THREE.CylinderGeometry(rb, ra, l, 28)), c), a, b, l);
    };
    const dark = darker(rgb, 0.4);
    const r = (Math.min(w, d) || w) / 2;
    switch (kind) {
      case 'cylinder':
        tube([0, 0, 0], [0, h, 0], r, r);
        break;
      case 'cone':
        tube([0, 0, 0], [0, h, 0], r, 0);
        break;
      case 'sphere': {
        const m = put(this.ball);
        m.position.y = h / 2;
        m.scale.set(w / 2, h / 2, d / 2);
        break;
      }
      case 'ramp': {
        // Rises toward the back: a triangle seen from the side, pulled across the width.
        const side = new THREE.Shape([
          new THREE.Vector2(-d / 2, 0),
          new THREE.Vector2(d / 2, 0),
          new THREE.Vector2(d / 2, h),
        ]);
        const g = new THREE.ExtrudeGeometry(side, { depth: w, bevelEnabled: false });
        put(this.keep(g.translate(0, 0, -w / 2).rotateY(Math.PI / 2)));
        break;
      }
      case 'stairs': {
        const n = clamp(Math.round(h / 0.18), 1, 60);
        for (let i = 0; i < n; i++)
          box(0, 0, d / 2 - (d * (i + 0.5)) / n, w, (h * (i + 1)) / n, d / n);
        break;
      }
      case 'grate': {
        const n = clamp(Math.round(w / 0.14), 2, 80);
        const t = clamp(w / n / 4, 0.01, 0.05);
        for (let i = 0; i <= n; i++) box(-w / 2 + (w * i) / n, 0, 0, t, h, d);
        for (const z of [-d / 2, 0, d / 2]) box(0, 0, z, w, h * 0.9, t);
        break;
      }
      case 'car':
        box(0, h * 0.18, 0, w, h * 0.42, d);
        box(0, h * 0.6, d * 0.06, w * 0.86, h * 0.36, d * 0.5, dark);
        box(0, h * 0.94, d * 0.06, w * 0.8, h * 0.06, d * 0.44);
        for (const x of [-1, 1])
          for (const z of [-0.31, 0.31])
            tube(
              [x * w * 0.4, h * 0.22, z * d],
              [x * w * 0.52, h * 0.22, z * d],
              h * 0.22,
              h * 0.22,
              DARK,
            );
        break;
      case 'claw': {
        // An arm that ends in a palm and four hooked fingers, reaching up.
        const k = Math.min(w, d) / 2;
        tube([0, 0, 0], [0, h * 0.62, 0], k * 0.55, k * 0.4);
        tube([0, h * 0.62, 0], [0, h * 0.72, 0], k * 0.4, k * 0.7);
        for (let i = 0; i < 4; i++) {
          const a = (Math.PI * (i + 0.5)) / 2;
          const f = (m: number, y: number): V => [Math.cos(a) * k * m, h * y, Math.sin(a) * k * m];
          tube(f(0.55, 0.7), f(1, 0.84), k * 0.24, k * 0.19);
          tube(f(1, 0.84), f(0.72, 1), k * 0.19, 0, dark);
        }
        break;
      }
      default:
        box(0, 0, 0, w, h, d);
    }
    return group;
  }

  /** A jointed figure. Gives back what moves it to a body's pose. */
  private figure(first: Body, rgb: V, id: number): (b: Body) => void {
    const s = first.scale;
    const soft = mixV(rgb, [255, 255, 255], 0.25);
    const deep = darker(rgb, 0.35);
    const group = new THREE.Group();
    this.solid.add(group);
    const limb = (ra: number, rb: number, c: V) => {
      const m = this.mesh(this.keep(new THREE.CylinderGeometry(rb * s, ra * s, 1, 24)), c, id);
      group.add(m);
      return (a: V, b: V) => stretch(m, a, b, 1);
    };
    const ball = (r: V, c: V) => {
      const m = this.mesh(this.ball, c, id);
      m.scale.set(r[0] * s, r[1] * s, r[2] * s);
      group.add(m);
      return (at: V, turn?: THREE.Quaternion) => {
        m.position.set(...at);
        if (turn) m.quaternion.copy(turn);
      };
    };
    const twice = <T>(f: () => T): [T, T] => [f(), f()];
    const pelvis = ball([0.16, 0.13, 0.12], deep);
    const belly = limb(0.135, 0.13, rgb);
    const ribs = limb(0.13, 0.165, rgb);
    const chest = ball([0.19, 0.13, 0.13], rgb);
    const neck = limb(0.055, 0.05, PALE);
    const head = ball([0.095, 0.13, 0.11], PALE);
    // Hair behind and a nose in front, so it is plain which way they look.
    const hair = ball([0.105, 0.125, 0.112], deep);
    const nose = limb(0.028, 0, PALE);
    const parts = twice(() => ({
      shoulder: ball([0.075, 0.075, 0.075], soft),
      upper: limb(0.06, 0.05, soft),
      elbow: ball([0.05, 0.05, 0.05], soft),
      fore: limb(0.048, 0.036, soft),
      hand: ball([0.042, 0.06, 0.05], PALE),
      thigh: limb(0.09, 0.065, deep),
      knee: ball([0.065, 0.065, 0.065], deep),
      shin: limb(0.062, 0.045, deep),
      heel: ball([0.05, 0.05, 0.05], DARK),
      foot: limb(0.05, 0.04, DARK),
      toe: ball([0.04, 0.04, 0.04], DARK),
    }));
    return (b) => {
      const spine = unit(sub(b.chest, b.hip), [0, 1, 0]);
      const lying = Math.abs(spine[1]) < 0.4;
      const front: V = lying ? [0, 1, 0] : b.forward;
      const right = unit(cross(front, spine), [1, 0, 0]);
      const face = cross(spine, right);
      const turn = new THREE.Quaternion().setFromRotationMatrix(
        new THREE.Matrix4().makeBasis(vec(right), vec(spine), vec(mul(face, -1))),
      );
      const waist = add(b.hip, mul(spine, 0.2 * s));
      pelvis(b.hip, turn);
      belly(b.hip, waist);
      ribs(waist, b.chest);
      chest(b.chest, turn);
      neck(b.chest, b.head);
      head(b.head, turn);
      hair(add(b.head, add(mul(face, -0.03 * s), mul(spine, 0.03 * s))), turn);
      const tip = add(b.head, mul(face, 0.095 * s));
      nose(tip, add(tip, mul(face, 0.05 * s)));
      parts.forEach((p, i) => {
        const k = i as 0 | 1;
        p.shoulder(b.shoulders[k]);
        p.upper(b.shoulders[k], b.elbows[k]);
        p.elbow(b.elbows[k]);
        p.fore(b.elbows[k], b.hands[k]);
        p.hand(b.hands[k], turn);
        p.thigh(b.hips[k], b.knees[k]);
        p.knee(b.knees[k]);
        p.shin(b.knees[k], b.ankles[k]);
        const heel = sub(b.ankles[k], add(mul(front, 0.05 * s), [0, 0.02 * s, 0]));
        const toe = add(b.ankles[k], add(mul(front, 0.17 * s), [0, -0.03 * s, 0]));
        p.heel(heel);
        p.foot(heel, toe);
        p.toe(toe);
      });
    };
  }
}

/** Lays a cylinder of length `l` along its middle from `a` to `b`. */
function stretch(m: THREE.Mesh, a: V, b: V, l: number) {
  const way = vec(sub(b, a));
  const len = way.length();
  m.position.set(...mixV(a, b, 0.5));
  m.scale.y = Math.max(len / l, 1e-4);
  if (len > 1e-6) m.quaternion.setFromUnitVectors(UP, way.divideScalar(len));
}

function place(g: THREE.Object3D, at: Placed) {
  g.position.set(...at.base);
  g.rotation.set(-at.tilt * RAD, -at.turn * RAD, 0, 'YXZ');
}

/** Points a camera the way a view does. */
export function aim(c: THREE.PerspectiveCamera, v: View, size: { w: number; h: number }) {
  c.matrix.makeBasis(vec(v.right), vec(v.up), vec(mul(v.fwd, -1))).setPosition(...v.eye);
  c.matrix.decompose(c.position, c.quaternion, c.scale);
  c.updateMatrixWorld(true);
  const focal = (v.lens / 36) * Math.max(size.w, size.h);
  c.fov = (2 * Math.atan(size.h / 2 / focal)) / RAD;
  c.updateProjectionMatrix();
}

/** Two tones of gray in a check, 4 m to a side. */
function tiles() {
  const n = 128;
  const px = new Uint8Array(n * n * 4);
  for (let y = 0; y < n; y++)
    for (let x = 0; x < n; x++) {
      const c = x < n / 2 === y < n / 2 ? 118 : 131;
      px.set([c, c + 2, c + 5, 255], (y * n + x) * 4);
    }
  const t = new THREE.DataTexture(px, n, n);
  t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.magFilter = THREE.LinearFilter;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.generateMipmaps = true;
  t.anisotropy = 8;
  t.needsUpdate = true;
  return t;
}
