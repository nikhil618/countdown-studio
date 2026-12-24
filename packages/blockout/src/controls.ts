import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import type { BlockoutPlay } from '@studio/shared';
import { Set3D } from './set3d.js';
import { stage } from './stage.js';

/** `film`: through the shot's camera. `free`: from anywhere, with the shot's camera drawn in. */
export type Look = 'film' | 'free';

/** Plays a blockout in a canvas, through the shot's camera or one that can be moved freely. */
export class Player {
  private readonly renderer: THREE.WebGLRenderer;
  private readonly set: Set3D;
  private readonly eye: THREE.PerspectiveCamera;
  private readonly controls: OrbitControls;
  private look: Look = 'film';
  private time = 0;
  private asked = 0;

  constructor(canvas: HTMLCanvasElement, { scene, duration_s, w, h }: BlockoutPlay) {
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
    this.renderer.setPixelRatio(1);
    this.renderer.setSize(w, h, false);
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
    this.set = new Set3D(stage(scene, duration_s), { w, h });
    this.eye = new THREE.PerspectiveCamera(50, w / h, 0.05, 1500);
    this.controls = new OrbitControls(this.eye, canvas);
    this.controls.maxPolarAngle = Math.PI * 0.6;
    const from = this.set.overview();
    this.eye.position.set(...from.eye);
    this.controls.target.set(...from.target);
    this.controls.addEventListener('change', () => this.draw());
    this.controls.update();
    this.setLook('film');
  }

  setLook(look: Look) {
    this.look = look;
    this.controls.enabled = look === 'free';
    this.draw();
  }

  seek(time: number) {
    this.time = time;
    this.draw();
  }

  /** Draws once before the next repaint, however often it is asked. */
  private draw() {
    this.asked ||= requestAnimationFrame(() => {
      this.asked = 0;
      this.set.show(this.time);
      if (this.look === 'free') this.set.renderFree(this.renderer, this.eye, this.controls.target);
      else this.set.render(this.renderer);
    });
  }

  dispose() {
    cancelAnimationFrame(this.asked);
    this.controls.dispose();
    this.set.dispose();
    this.renderer.dispose();
  }
}
