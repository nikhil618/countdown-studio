import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  EXPORT_SIZE,
  ExportSize,
  filmExportSize,
  type Film,
  type FilmExport,
} from '@studio/shared';
import { api } from '../api';
import { clock } from './FilmPlayer';
import { Modal } from './ProjectDialogs';
import { ErrorText, btnLink, btnPrimary, btnQuiet } from './ui';

const busy = (e: FilmExport) => e.status === 'queued' || e.status === 'running';

const SIZE_NAMES = { usual: 'HD', hd: 'Full HD', qhd: '1440p' };

const size = (bytes: number) =>
  bytes < 1e9 ? `${Math.max(1, Math.round(bytes / 1e6))} MB` : `${(bytes / 1e9).toFixed(1)} GB`;

/** Saves the film as one MP4, and lists the ones made before. */
export function FilmExports({ film }: { film: Film }) {
  const qc = useQueryClient();
  const key = ['exports', film.project_id];
  const list = useQuery({
    queryKey: key,
    queryFn: () => api.exports(film.project_id),
    refetchInterval: (q) => (q.state.data?.some(busy) ? 1000 : false),
  });
  const refresh = () => qc.invalidateQueries({ queryKey: key });
  const [picked, setPicked] = useState<ExportSize>();
  const to = picked ?? filmExportSize(film);
  const sharp = film.shots.filter((s) => (to === 'qhd' ? s.clip?.qhd : s.clip?.upscaled)).length;
  const make = useMutation({
    mutationFn: () => api.exportFilm(film.project_id, { size: to }),
    onSettled: refresh,
  });
  const [playing, setPlaying] = useState<FilmExport>();
  const [deleting, setDeleting] = useState<FilmExport>();
  const items = list.data ?? [];
  const cards = film.shots.filter((s) => !s.clip).length;
  return (
    <section aria-label="Exports" className="flex flex-col gap-3 border-t border-line pt-5">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <h2 className="m-0 text-[15px] font-medium">Exports</h2>
        <button
          type="button"
          className={btnPrimary}
          disabled={make.isPending || items.some(busy)}
          onClick={() => make.mutate()}
        >
          Export to MP4
        </button>
        <select
          aria-label="Export size"
          value={to}
          onChange={(e) => setPicked(ExportSize.parse(e.target.value))}
          className="min-h-11 rounded-lg border border-line bg-[#232532] px-2.5 text-sm text-ink"
        >
          {ExportSize.options.map((k) => {
            const { width, height } = EXPORT_SIZE[k][film.frame_shape];
            return (
              <option key={k} value={k}>
                {SIZE_NAMES[k]}, {width}×{height}
              </option>
            );
          })}
        </select>
        <span className="text-[13px] text-muted">
          One file, {clock(film.length_s)} long
          {to !== 'usual' &&
            `, ${sharp} of ${film.shots.length} shots upscaled${to === 'qhd' ? ' to 1440p or more' : ''}`}
          {cards > 0 && `, with ${cards} title card${cards === 1 ? '' : 's'} for missing shots`}
        </span>
      </div>
      <ErrorText error={make.error ?? list.error} />
      {items.length > 0 && (
        <ul className="m-0 flex list-none flex-col p-0">
          {items.map((e) => (
            <Item
              key={e.id}
              e={e}
              onPlay={() => setPlaying(e)}
              onDelete={() => setDeleting(e)}
              onGone={refresh}
            />
          ))}
        </ul>
      )}
      {playing?.url && (
        <Modal title={playing.name} onClose={() => setPlaying(undefined)}>
          <video
            src={playing.url}
            controls
            autoPlay
            aria-label={playing.name}
            className="max-h-[70vh] w-full rounded-lg bg-black"
          />
          <div className="flex justify-end">
            <button type="button" className={btnQuiet} onClick={() => setPlaying(undefined)}>
              Close
            </button>
          </div>
        </Modal>
      )}
      {deleting && (
        <DeleteExport
          e={deleting}
          onClose={() => setDeleting(undefined)}
          onDeleted={() => {
            setDeleting(undefined);
            void refresh();
          }}
        />
      )}
    </section>
  );
}

function Item({
  e,
  onPlay,
  onDelete,
  onGone,
}: {
  e: FilmExport;
  onPlay: () => void;
  onDelete: () => void;
  onGone: () => void;
}) {
  const remove = useMutation({ mutationFn: () => api.deleteExport(e.id), onSettled: onGone });
  const percent = Math.round(e.progress * 100);
  return (
    <li className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-line py-3 first:border-t-0">
      <div className="flex min-w-60 flex-1 flex-col gap-1">
        <span className="text-[15px] break-words">{e.name}</span>
        {busy(e) ? (
          <progress
            aria-label={`Exporting ${e.name}`}
            max={100}
            value={percent}
            className="h-2 w-full max-w-md accent-accent"
          />
        ) : (
          <span
            className={`text-[13px] tabular-nums ${e.status === 'failed' ? 'text-warn' : 'text-muted'}`}
          >
            {e.status === 'failed'
              ? `The export stopped. ${e.error ?? ''}`
              : e.url
                ? `${clock(e.length_s)}, ${size(e.bytes ?? 0)}, ${e.shots - e.cards} of ${e.shots} shots rendered`
                : 'The file is no longer in the exports folder.'}
          </span>
        )}
      </div>
      {busy(e) ? (
        <>
          <span className="text-[13px] text-muted tabular-nums">
            {e.status === 'queued' ? 'Waiting' : `${percent}%`}
          </span>
          <button
            type="button"
            className={btnLink}
            disabled={remove.isPending}
            onClick={() => remove.mutate()}
          >
            Stop
          </button>
        </>
      ) : (
        <>
          {e.url && (
            <>
              <button type="button" className={btnQuiet} onClick={onPlay}>
                Play
              </button>
              <a href={`${e.url}?download`} download={e.name} className={btnQuiet}>
                Download
              </a>
            </>
          )}
          <button
            type="button"
            className={btnLink}
            disabled={remove.isPending}
            onClick={e.url ? onDelete : () => remove.mutate()}
          >
            {e.url ? 'Delete' : 'Remove'}
          </button>
        </>
      )}
      <ErrorText error={remove.error} />
    </li>
  );
}

function DeleteExport({
  e,
  onClose,
  onDeleted,
}: {
  e: FilmExport;
  onClose: () => void;
  onDeleted: () => void;
}) {
  const remove = useMutation({ mutationFn: () => api.deleteExport(e.id), onSuccess: onDeleted });
  return (
    <Modal title="Delete this export?" onClose={onClose}>
      <p className="m-0 text-[15px] text-ink">
        {e.name} is deleted from your disk. The shots, takes and trims stay, so you can export the
        film again.
      </p>
      <ErrorText error={remove.error} />
      <div className="flex flex-wrap justify-end gap-3">
        <button type="button" className={btnQuiet} onClick={onClose}>
          Keep it
        </button>
        <button
          type="button"
          className={`${btnPrimary} bg-warn!`}
          disabled={remove.isPending}
          onClick={() => remove.mutate()}
        >
          Delete export
        </button>
      </div>
    </Modal>
  );
}
