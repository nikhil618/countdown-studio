import * as THREE from 'three';
import type { Set3D } from './set3d.js';

/** Rays across and down the part of the frame someone could be in. */
const GRID = 20;

/**
 * How much of the frame each person and thing takes up at a moment, by their number, leaving out
 * what something in front hides. Needs no graphics card, so the studio's checks can ask it.
 */
export function shares(set: Set3D, time: number): Map<number, number> {
  set.show(time);
  set.scene.updateMatrixWorld(true);
  const { camera } = set;
  const solid: THREE.Mesh[] = [];
  const boxes = new Map<number, THREE.Box3>();
  const box = new THREE.Box3();
  const corner = new THREE.Vector3();
  set.solid.traverse((o) => {
    if (!(o instanceof THREE.Mesh)) return;
    solid.push(o);
    const id = o.userData.id as number;
    if (!id) return;
    const seen = boxes.get(id) ?? boxes.set(id, new THREE.Box3().makeEmpty()).get(id)!;
    box.setFromObject(o);
    for (let i = 0; i < 8; i++) {
      corner.set(
        i & 1 ? box.max.x : box.min.x,
        i & 2 ? box.max.y : box.min.y,
        i & 4 ? box.max.z : box.min.z,
      );
      corner.applyMatrix4(camera.matrixWorldInverse);
      if (corner.z > -camera.near) {
        // Partly behind the camera: it could be anywhere in the frame.
        if (box.distanceToPoint(camera.position) < 3) {
          seen.expandByPoint(new THREE.Vector3(-1, -1, 0));
          seen.expandByPoint(new THREE.Vector3(1, 1, 0));
        }
        continue;
      }
      corner.applyMatrix4(camera.projectionMatrix).setZ(0);
      seen.expandByPoint(corner);
    }
  });
  const ray = new THREE.Raycaster();
  ray.near = camera.near;
  const at = new THREE.Vector2();
  const out = new Map<number, number>();
  for (const [id, b] of boxes) {
    const [x0, x1] = [Math.max(-1, b.min.x), Math.min(1, b.max.x)];
    const [y0, y1] = [Math.max(-1, b.min.y), Math.min(1, b.max.y)];
    if (!(x1 > x0 && y1 > y0)) continue;
    let hits = 0;
    for (let i = 0; i < GRID; i++)
      for (let j = 0; j < GRID; j++) {
        at.set(x0 + ((x1 - x0) * (i + 0.5)) / GRID, y0 + ((y1 - y0) * (j + 0.5)) / GRID);
        ray.setFromCamera(at, camera);
        if (ray.intersectObjects(solid, false)[0]?.object.userData.id === id) hits++;
      }
    out.set(id, ((hits / GRID ** 2) * (x1 - x0) * (y1 - y0)) / 4);
  }
  return out;
}
