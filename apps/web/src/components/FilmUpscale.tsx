import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { ClipUpscale, Film } from '@studio/shared';
import { api } from '../api';
import { Modal } from './ProjectDialogs';
import { ErrorText, btnLink, btnPrimary, btnQuiet } from './ui';

const clips = (n: number) => `${n} clip${n === 1 ? '' : 's'}`;

/** Upscales every clip the film plays, and shows how far that is. */
export function FilmUpscale({ film }: { film: Film }) {
  const qc = useQueryClient();
  const [asking, setAsking] = useState(false);
  const refresh = () => {
    for (const key of ['film', 'takes', 'jobs']) void qc.invalidateQueries({ queryKey: [key] });
  };
  const start = useMutation({
    mutationFn: () => api.upscaleFilm(film.project_id),
    onSuccess: () => setAsking(false),
    onSettled: refresh,
  });
  const stop = useMutation({
    mutationFn: () => api.stopUpscales(film.project_id),
    onSettled: refresh,
  });
  const withClip = film.shots.filter((s) => s.clip);
  const of = (state: ClipUpscale['state']) =>
    withClip.filter((s) => s.clip!.upscale?.state === state);
  if (!withClip.length) return null;
  const [full, busy, can, cannot] = [of('full'), of('busy'), of('can'), of('cannot')];
  const failed = can.filter((s) => s.clip!.upscale!.note);
  const unchosen = can.filter((s) => !s.clip!.chosen).length;
  const notes = [...failed, ...cannot];
  return (
    <section aria-label="Upscale" className="flex flex-col gap-3 border-t border-line pt-5">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <h2 className="m-0 text-[15px] font-medium">Upscale</h2>
        {can.length > 0 && (
          <button type="button" className={btnPrimary} onClick={() => setAsking(true)}>
            {full.length || busy.length ? `Upscale the other ${can.length}` : 'Upscale the film'}
          </button>
        )}
        {busy.length > 0 && (
          <button
            type="button"
            className={btnLink}
            disabled={stop.isPending}
            onClick={() => stop.mutate()}
          >
            Stop upscaling
          </button>
        )}
        <span role="status" className="text-[13px] text-muted tabular-nums">
          {full.length} of {clips(withClip.length)} in full HD
          {busy.length > 0 && `, ${busy.length} on the way`}
        </span>
      </div>
      <ErrorText error={stop.error} />
      {notes.length > 0 && (
        <details className="text-[13px] text-muted">
          <summary className="cursor-pointer">
            {[
              failed.length && `${failed.length} failed`,
              cannot.length && `${cannot.length} can’t be upscaled`,
            ]
              .filter(Boolean)
              .join(', ')}
          </summary>
          <ul className="mt-2 mb-0 flex list-none flex-col gap-1 p-0">
            {notes.map((s) => (
              <li key={s.shot_id}>
                {s.code}: {s.clip!.upscale!.note}
              </li>
            ))}
          </ul>
        </details>
      )}
      {asking && (
        <Modal title={`Upscale ${clips(can.length)}?`} onClose={() => setAsking(false)}>
          <p className="m-0 text-sm">
            Each one is made from its saved latent with the same prompt and seed, and keeps its
            sound. It uses pod time for every clip. You can stop it, and finished ones stay.
          </p>
          {unchosen > 0 && (
            <p className="m-0 text-sm text-warn">
              {unchosen} of them {unchosen === 1 ? 'is a newest take' : 'are newest takes'} you
              haven’t chosen for the cut yet.
            </p>
          )}
          <ErrorText error={start.error} />
          <div className="flex justify-end gap-2">
            <button type="button" className={btnQuiet} onClick={() => setAsking(false)}>
              Cancel
            </button>
            <button
              type="button"
              className={btnPrimary}
              disabled={start.isPending}
              onClick={() => start.mutate()}
            >
              Upscale {clips(can.length)}
            </button>
          </div>
        </Modal>
      )}
    </section>
  );
}
