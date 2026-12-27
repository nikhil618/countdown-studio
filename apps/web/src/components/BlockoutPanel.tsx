import { lazy, Suspense, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CAMERA_PICKS, type Blockout, type Shot, type ShotBlockouts } from '@studio/shared';
import { api } from '../api';
import { Chip, ErrorText, Working, btnLink, btnQuiet, field } from './ui';

/** Three.js is large, so it loads the first time someone looks around. */
const BlockoutView = lazy(() => import('./BlockoutView'));

const busyNow = (v?: Blockout) => v?.status === 'writing' || v?.status === 'drawing';

/**
 * A shot's blockout: say how it is staged and how the camera moves, watch it as plain shapes,
 * change it, and let it guide the shot's renders.
 */
export function BlockoutPanel({
  shot,
  offered = true,
}: {
  shot: Shot;
  /** False hides it, unless a blockout already guides the shot's renders. */
  offered?: boolean;
}) {
  const qc = useQueryClient();
  const [text, setText] = useState('');
  const [picked, setPicked] = useState<string | null>(null);
  const key = ['blockouts', shot.id];
  const query = useQuery({
    queryKey: [...key, shot.duration_s],
    queryFn: () => api.blockouts(shot.id),
    refetchInterval: (q) => (q.state.data?.versions.some(busyNow) ? 1000 : false),
  });
  const { versions = [], guide_id = null, guide_problem = null } = query.data ?? {};
  const running = versions.find(busyNow);
  // The newest one shows by itself; an older one only while it is picked.
  const current = versions.find((v) => v.id === picked) ?? versions[0];
  const guide = versions.find((v) => v.id === guide_id);

  const got = (data: ShotBlockouts) => {
    qc.setQueryData([...key, shot.duration_s], data);
    void qc.invalidateQueries({ queryKey: ['preflight', shot.id] });
    void qc.invalidateQueries({ queryKey: ['render', shot.id] });
  };
  const make = useMutation({
    mutationFn: (from_id?: string) => api.makeBlockout(shot.id, { request: text.trim(), from_id }),
    onSuccess: (data) => {
      got(data);
      setText('');
      setPicked(null);
    },
  });
  const act = useMutation({
    mutationFn: (work: () => Promise<ShotBlockouts>) => work(),
    onSuccess: got,
  });
  const waiting = !!running || make.isPending;
  /** Only a version with a scene can be changed. */
  const base = current?.camera.length ? current : undefined;

  if (!offered && !guide_id && !waiting) return null;
  return (
    <section aria-label="Blockout" className="flex flex-col gap-3 border-t border-line pt-3.5">
      <div className="flex flex-col gap-1">
        <h2 className="m-0 text-[15px] font-medium">Blockout</h2>
        <p className="m-0 text-[13px] text-muted">
          Describe the scene and the camera. The studio plays it with plain shapes, so you can
          settle the moves before you render.
        </p>
      </div>

      {versions.length > 1 && (
        <div role="group" aria-label="Versions" className="flex flex-wrap gap-2">
          {versions.map((v) => (
            <Chip key={v.id} on={v.id === current?.id} onClick={() => setPicked(v.id)}>
              {v.number}
              {v.id === guide_id && ' (guide)'}
            </Chip>
          ))}
        </div>
      )}
      {current && (
        <Version
          key={current.id}
          v={current}
          onStop={() => act.mutate(() => api.cancelBlockout(current.id))}
          onDraw={() => act.mutate(() => api.fitBlockout(current.id))}
          pending={act.isPending || waiting}
        />
      )}

      {current?.status === 'ready' && (
        <label className="flex min-h-11 cursor-pointer items-start gap-2.5 text-sm">
          <input
            type="checkbox"
            checked={guide_id === current.id}
            disabled={act.isPending}
            onChange={(e) => {
              const id = e.target.checked ? current.id : null;
              act.mutate(() => api.setGuide(shot.id, id));
            }}
            className="mt-0.5 h-[18px] w-[18px] accent-accent"
          />
          <span>
            Guide this shot’s renders with blockout {current.number}
            <br />
            <span className="text-[13px] text-muted">
              H3 gets the video as a reference for the camera and staging, and the prompt gets a
              line that says so.{' '}
              {guide_id === current.id && 'A newer version takes over once it is drawn.'}
            </span>
          </span>
        </label>
      )}
      {guide && guide_problem && (
        <div className="flex flex-wrap items-center gap-3">
          <p className="m-0 min-w-0 flex-[1_1_260px] text-sm text-warn">{guide_problem}</p>
          {guide.status === 'ready' && (
            <button
              type="button"
              className={btnQuiet}
              disabled={act.isPending || waiting}
              onClick={() => act.mutate(() => api.fitBlockout(guide.id))}
            >
              Fit to the shot
            </button>
          )}
        </div>
      )}
      <ErrorText error={act.error ?? query.error} />

      <div className="flex flex-col gap-1">
        <label htmlFor="blockout-ask" className="text-[13px] text-muted">
          {base ? 'What to change, or a new scene' : 'The scene and the camera'}
        </label>
        <textarea
          id="blockout-ask"
          rows={3}
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder={
            base
              ? 'Start higher, and end closer to the face.'
              : 'Leave it empty to stage what happens in the shot as it is written.'
          }
          className={`${field} resize-y leading-normal`}
        />
      </div>
      <div role="group" aria-label="Camera moves to add" className="flex flex-wrap gap-2">
        {CAMERA_PICKS.map((c) => (
          <button
            key={c.name}
            type="button"
            title={c.words}
            onClick={() => setText((t) => (t.trim() ? `${t.trim()} ${c.words}` : c.words))}
            className="min-h-9 rounded-full border border-line px-3 text-sm text-muted hover:text-ink"
          >
            + {c.name}
          </button>
        ))}
      </div>
      <ErrorText error={make.error} />
      <div className="flex flex-wrap gap-2">
        {base && (
          <button
            type="button"
            className={btnQuiet}
            disabled={waiting || !text.trim()}
            onClick={() => make.mutate(base.id)}
          >
            Change blockout {base.number}
          </button>
        )}
        <button
          type="button"
          className={base ? btnLink : btnQuiet}
          disabled={waiting}
          onClick={() => make.mutate(undefined)}
        >
          {base ? 'Start a new one' : 'Make the blockout'}
        </button>
      </div>
    </section>
  );
}

function Version({
  v,
  onStop,
  onDraw,
  pending,
}: {
  v: Blockout;
  onStop: () => void;
  onDraw: () => void;
  pending: boolean;
}) {
  const [show, setShow] = useState<'color' | 'depth' | 'live'>('color');
  const depth = show === 'depth';
  const url = depth ? v.depth_url : v.video_url;
  const name = `Blockout ${v.number}`;
  if (busyNow(v))
    return (
      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p role="status" className="m-0 text-sm">
            {v.status === 'writing'
              ? `${name}: writing the scene`
              : `${name}: drawing it, ${Math.round(v.progress * 100)}%`}
          </p>
          <button type="button" className={btnLink} onClick={onStop}>
            Stop
          </button>
        </div>
        <Working />
        {v.summary && <p className="m-0 text-sm text-muted">{v.summary}</p>}
      </div>
    );
  return (
    <div className="flex flex-col gap-2.5">
      {v.status === 'failed' && (
        <div className="flex flex-wrap items-center gap-3">
          <p className="m-0 min-w-0 flex-[1_1_260px] text-sm text-warn">
            {name} was not finished. {v.error}
          </p>
          {v.camera.length > 0 && (
            <button type="button" className={btnQuiet} disabled={pending} onClick={onDraw}>
              Draw it again
            </button>
          )}
        </div>
      )}
      {v.status === 'ready' && url && (
        <>
          {show === 'live' ? (
            <Suspense fallback={<Working />}>
              <BlockoutView id={v.id} name={name} />
            </Suspense>
          ) : (
            <video
              key={url}
              src={url}
              controls
              loop
              muted
              playsInline
              className="max-h-[44dvh] w-full max-w-[760px] rounded-lg bg-[#262837]"
              aria-label={`${name}, ${depth ? 'depth' : 'color'}`}
            />
          )}
          <div className="flex flex-wrap items-center gap-2">
            <Chip on={show === 'color'} onClick={() => setShow('color')}>
              Color
            </Chip>
            <Chip on={depth} onClick={() => setShow('depth')}>
              Depth
            </Chip>
            <Chip on={show === 'live'} onClick={() => setShow('live')}>
              Look around in 3D
            </Chip>
            <a
              href={url}
              download={`blockout-${v.number}${depth ? '-depth' : ''}.mp4`}
              className={btnLink}
            >
              Download
            </a>
          </div>
        </>
      )}
      {v.request && <p className="m-0 text-[13px] text-muted">You asked: {v.request}</p>}
      {v.summary && <p className="m-0 text-sm">{v.summary}</p>}
      {v.cast.length > 0 && (
        <ul aria-label="Who is who" className="m-0 flex list-none flex-wrap gap-x-4 gap-y-1 p-0">
          {v.cast.map((c) => (
            <li key={c.name} className="flex items-center gap-1.5 text-[13px]">
              <span
                aria-hidden="true"
                className="h-3 w-3 rounded-full"
                style={{ background: c.hex }}
              />
              {c.name}, {c.color}
            </li>
          ))}
        </ul>
      )}
      {v.camera.length > 0 && (
        <ul aria-label="Camera moves" className="m-0 flex list-none flex-col gap-0.5 p-0">
          {v.camera.map((c) => (
            <li key={c} className="text-[13px] text-muted">
              {c}
            </li>
          ))}
        </ul>
      )}
      {v.tips.map((x) => (
        <p key={x} className="m-0 text-[13px] text-muted">
          {x}
        </p>
      ))}
      {v.notes.length > 0 && (
        <div className="flex flex-col gap-1">
          <p className="m-0 text-[13px] text-warn">The studio’s checks still find:</p>
          <ul className="m-0 flex flex-col gap-0.5 pl-5">
            {v.notes.map((x) => (
              <li key={x} className="text-[13px] text-warn">
                {x}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
