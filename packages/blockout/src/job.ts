import type { BlockoutScene } from '@studio/shared';

/** What the drawing page is asked to film. */
export type FilmJob = {
  scene: BlockoutScene;
  duration: number;
  w: number;
  h: number;
  fps: number;
  frames: number;
  /** Seconds at the start that show the first moment held still, for a joined shot. */
  lead: number;
};
