import { create } from 'zustand';
import { persist } from 'zustand/middleware';

/** UI state kept in this browser: which project is open, and the shot on screen in each. */
export const useCurrent = create<{
  projectId?: string;
  setProject: (id?: string) => void;
  shotByProject: Record<string, string>;
  setShot: (projectId: string, shotId: string) => void;
}>()(
  persist(
    (set) => ({
      projectId: undefined,
      setProject: (projectId) => set({ projectId }),
      shotByProject: {},
      setShot: (projectId, shotId) =>
        set((s) => ({ shotByProject: { ...s.shotByProject, [projectId]: shotId } })),
    }),
    { name: 'studio-current' },
  ),
);
