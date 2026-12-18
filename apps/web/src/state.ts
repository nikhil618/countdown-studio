import { create } from 'zustand';
import { persist } from 'zustand/middleware';

/** UI state kept in this browser: which project is open. */
export const useCurrent = create<{ projectId?: string; setProject: (id?: string) => void }>()(
  persist((set) => ({ projectId: undefined, setProject: (projectId) => set({ projectId }) }), {
    name: 'studio-current',
  }),
);
