import { useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { StudioEvent } from '@studio/shared';
import { toastProblem } from './problems';

/**
 * Listens to GET /events and refreshes what each change touches, so screens update live
 * instead of polling. The browser reconnects by itself if the studio restarts.
 */
export function useLiveEvents() {
  const qc = useQueryClient();
  useEffect(() => {
    if (typeof EventSource === 'undefined') return;
    const es = new EventSource('/api/events');
    // Group bursts (a batch finishing many jobs at once) into one refresh.
    let pending = new Set<string>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const flush = () => {
      const keys = pending;
      pending = new Set();
      timer = undefined;
      for (const k of keys) void qc.invalidateQueries({ queryKey: JSON.parse(k) as unknown[] });
    };
    const touch = (...keys: unknown[][]) => {
      for (const k of keys) pending.add(JSON.stringify(k));
      timer ??= setTimeout(flush, 250);
    };
    es.onmessage = (m) => {
      const r = StudioEvent.safeParse(JSON.parse(m.data as string));
      if (!r.success) return;
      const e = r.data;
      if (e.type === 'job') {
        touch(['jobs'], ['pods'], ['costs'], ['render']);
        if (e.project_id)
          touch(['batch', e.project_id], ['project', e.project_id], ['film', e.project_id]);
        if (e.shot_id) touch(['takes', e.shot_id], ['shot', e.shot_id]);
        if (e.status === 'succeeded') touch(['builds'], ['build'], ['library'], ['storyboards']);
      } else if (e.type === 'pod') {
        touch(['pods'], ['health']);
      } else if (e.type === 'batch') {
        touch(['batch', e.project_id], ['jobs'], ['render']);
      } else if (e.type === 'problem') {
        touch(['problems']);
        toastProblem(e);
      } else {
        touch(['project', e.id], ['projects'], ['shot'], ['render'], ['film', e.id]);
      }
    };
    return () => {
      clearTimeout(timer);
      es.close();
    };
  }, [qc]);
}
