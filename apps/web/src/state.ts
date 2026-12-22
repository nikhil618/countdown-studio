import { create } from 'zustand';
import { persist } from 'zustand/middleware';

export const CHAT_WIDTH = { min: 320, max: 760, initial: 392 };
export const clampChat = (w: number) =>
  Math.round(Math.min(CHAT_WIDTH.max, Math.max(CHAT_WIDTH.min, w)));

/** UI state kept in this browser: which project is open, and the shot on screen in each. */
export const useCurrent = create<{
  projectId?: string;
  setProject: (id?: string) => void;
  shotByProject: Record<string, string>;
  setShot: (projectId: string, shotId: string) => void;
  /** Which Director chat is open in each project: the shot on screen's own, or Whole film. */
  chatByProject: Record<string, 'film' | 'shot'>;
  setChat: (projectId: string, chat: 'film' | 'shot') => void;
  /** Width of the Director chat on wide screens, in pixels. */
  chatWidth: number;
  setChatWidth: (w: number) => void;
}>()(
  persist(
    (set) => ({
      projectId: undefined,
      setProject: (projectId) => set({ projectId }),
      shotByProject: {},
      setShot: (projectId, shotId) =>
        set((s) => ({ shotByProject: { ...s.shotByProject, [projectId]: shotId } })),
      chatByProject: {},
      setChat: (projectId, chat) =>
        set((s) => ({ chatByProject: { ...s.chatByProject, [projectId]: chat } })),
      chatWidth: CHAT_WIDTH.initial,
      setChatWidth: (w) => set({ chatWidth: clampChat(w) }),
    }),
    { name: 'studio-current' },
  ),
);
