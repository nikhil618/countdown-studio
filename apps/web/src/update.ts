import { create } from 'zustand';

/** Whether the studio was updated after this page loaded, so the page can't read all it says. */
export const useUpdate = create<{ build?: string; updated: boolean }>()(() => ({ updated: false }));

/** Takes the mark of the studio that answered. The first one is what this page came with. */
export function noteBuild(build?: string) {
  if (!build) return;
  const s = useUpdate.getState();
  if (!s.build) useUpdate.setState({ build });
  else if (s.build !== build) useUpdate.setState({ updated: true });
}
