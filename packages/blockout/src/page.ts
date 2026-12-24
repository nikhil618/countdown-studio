import * as THREE from 'three';
import type { FilmJob } from './job.js';
import { Set3D } from './set3d.js';
import { stage } from './stage.js';

/**
 * The page a hidden browser opens to film a blockout. It asks the studio what to film, draws each
 * frame twice, in color and as depth, and hands them over one after another.
 */
async function film() {
  const job = (await (await fetch('job')).json()) as FilmJob;
  const { w, h, fps, frames, lead } = job;
  const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
  renderer.setPixelRatio(1);
  renderer.setSize(w, h);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  document.body.append(renderer.domElement);
  const set = new Set3D(stage(job.scene, job.duration), { w, h });
  const range = set.reach(renderer);
  const gl = renderer.getContext();
  const size = w * h * 4;
  let sent: Promise<unknown> = Promise.resolve();
  for (let i = 0; i < frames; i++) {
    // Rows run from the bottom up; the encoder turns them over.
    const px = new Uint8Array(size * 2);
    set.show(i / fps - lead);
    set.render(renderer);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px.subarray(0, size));
    set.renderDepth(renderer, range);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px.subarray(size));
    // One frame is on its way while the next is drawn.
    await sent;
    sent = fetch(`frame/${i}`, { method: 'POST', body: px }).then((r) => {
      if (!r.ok) throw new Error(`frame ${i} was not taken`);
    });
    sent.catch(() => {});
  }
  await sent;
}

film().catch((e: unknown) =>
  fetch('error', { method: 'POST', body: e instanceof Error ? e.message : String(e) }),
);
