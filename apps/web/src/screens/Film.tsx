import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import {
  FILM_FPS,
  MIN_CLIP_S,
  TAKE_REASONS,
  onFrame,
  type Film,
  type FilmClip,
  type FilmShot,
  type Trim,
} from '@studio/shared';
import { api } from '../api';
import { useCurrent } from '../state';
import { CutLatest } from '../components/CutLatest';
import { FilmExports } from '../components/FilmExports';
import { FilmUpscale } from '../components/FilmUpscale';
import { FilmPlayer, clock, type At } from '../components/FilmPlayer';
import { ErrorText, btnLink, btnPrimary, btnQuiet, input } from '../components/ui';
import { PageSpinner } from '../components/Spinner';

export function FilmScreen() {
  const projectId = useCurrent((s) => s.projectId);
  const film = useQuery({
    queryKey: ['film', projectId],
    queryFn: () => api.film(projectId!),
    enabled: !!projectId,
  });
  if (!projectId)
    return (
      <Empty>
        <Link to="/">Open a project</Link> to watch its film.
      </Empty>
    );
  if (film.error && !film.data)
    return (
      <main className="p-8">
        <ErrorText error={film.error} />
      </main>
    );
  if (!film.data) return <PageSpinner label="Loading the film" />;
  if (film.data.shots.length === 0)
    return (
      <Empty>
        This project has no shots yet. <Link to="/direct">Break the story into shots</Link>, and the
        whole film plays here, with title cards until the shots are rendered.
      </Empty>
    );
  return <FilmView key={projectId} film={film.data} />;
}

function Empty({ children }: { children: React.ReactNode }) {
  return (
    <main className="mx-auto w-full max-w-[1560px] px-6 pt-5">
      <h1 className="m-0 text-2xl font-medium tracking-tight">Film</h1>
      <p className="mt-5 mb-0 rounded-lg bg-[#232532] px-6 py-10 text-[#cfd3e5]">{children}</p>
    </main>
  );
}

function FilmView({ film }: { film: Film }) {
  const { shots } = film;
  const [place, setAt] = useState<At>({ i: 0, t: 0, n: 0 });
  // Shots can go, or get shorter, while the film is open.
  const i = Math.min(place.i, shots.length - 1);
  const at = { ...place, i, t: Math.min(place.t, shots[i]!.length_s) };
  const shot = shots[i]!;
  return (
    <main className="mx-auto box-border flex w-full max-w-[1560px] flex-col gap-5 px-6 pt-5 pb-8">
      <div className="flex flex-wrap items-baseline gap-x-5 gap-y-1">
        <h1 className="m-0 text-2xl font-medium tracking-tight">Film</h1>
        <Summary film={film} />
        <CutLatest film={film} />
      </div>
      <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_340px]">
        <FilmPlayer shots={shots} frame={film.frame_shape} at={at} onAt={setAt} />
        <ShotPanel key={shot.shot_id} shot={shot} at={at} onAt={setAt} />
      </div>
      <Strip shots={shots} at={at} onPick={(n) => setAt({ i: n, t: 0, n: place.n + 1 })} />
      <FilmUpscale film={film} />
      <FilmExports film={film} />
      <Record film={film} />
    </main>
  );
}

function Summary({ film }: { film: Film }) {
  const chosen = film.shots.filter((s) => s.clip?.chosen).length;
  const unchosen = film.shots.filter((s) => s.clip && !s.clip.chosen).length;
  return (
    <p className="m-0 text-sm text-muted tabular-nums">
      {chosen} of {film.shots.length} shots chosen
      {unchosen > 0 && `, ${unchosen} more with a take`}, {clock(film.length_s)} long
    </p>
  );
}

/** Every shot, as wide as it is long: filled when chosen, half filled with a take, else outlined. */
function Strip({ shots, at, onPick }: { shots: FilmShot[]; at: At; onPick: (i: number) => void }) {
  const current = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    current.current?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [at.i]);
  return (
    <div className="flex flex-col gap-2">
      <div role="group" aria-label="Shots" className="flex gap-1 overflow-x-auto p-1">
        {shots.map((s, i) => {
          const state = s.clip?.chosen ? 'chosen' : s.clip ? 'not chosen yet' : 'not rendered yet';
          const on = i === at.i;
          return (
            <button
              key={s.shot_id}
              ref={on ? current : undefined}
              type="button"
              aria-current={on}
              aria-label={`${s.code}, ${s.title}, ${state}`}
              title={`${s.code}, ${s.title}\n${s.length_s.toFixed(1)} s, ${state}`}
              onClick={() => onPick(i)}
              style={{ flex: `${s.length_s} 0 44px` }}
              className={`relative h-14 overflow-hidden rounded text-left text-[11px] ${
                s.clip?.chosen
                  ? 'bg-accent/70 text-ground'
                  : s.clip
                    ? 'bg-accent/25 text-ink'
                    : 'border border-dashed border-muted/50 text-muted'
              } ${on ? 'shadow-[0_0_0_2px_#161826,0_0_0_4px_#b5abfc]' : ''}`}
            >
              <span className="block truncate px-1.5 pt-1 font-medium">{s.code}</span>
              {on && (
                <span
                  aria-hidden="true"
                  className="absolute inset-y-0 w-0.5 bg-white"
                  style={{ left: `${(at.t / s.length_s) * 100}%` }}
                />
              )}
            </button>
          );
        })}
      </div>
      <p className="m-0 flex flex-wrap gap-x-5 text-[13px] text-muted">
        <span>
          <Key className="bg-accent/70" /> Chosen
        </span>
        <span>
          <Key className="bg-accent/25" /> Newest take, not chosen yet
        </span>
        <span>
          <Key className="border border-dashed border-muted/50" /> Not rendered yet
        </span>
      </p>
    </div>
  );
}

const Key = ({ className }: { className: string }) => (
  <span
    aria-hidden="true"
    className={`mr-1 inline-block h-3 w-4 rounded-sm align-[-1px] ${className}`}
  />
);

function ShotPanel({ shot, at, onAt }: { shot: FilmShot; at: At; onAt: (at: At) => void }) {
  const qc = useQueryClient();
  const clip = shot.clip;
  const choose = useMutation({
    mutationFn: () => api.setCut(shot.shot_id, clip!.job_id),
    onSuccess: () => {
      for (const key of ['film', 'project', 'shot', 'projects'])
        void qc.invalidateQueries({ queryKey: [key] });
    },
  });
  return (
    <section aria-label={`Shot ${shot.code}`} className="flex flex-col gap-4">
      <div className="flex flex-col gap-1">
        <h2 className="m-0 text-lg font-medium">
          {shot.code}, {shot.title}
        </h2>
        <p className="m-0 text-[13px] text-muted">
          {shot.length_s.toFixed(1)} s
          {clip
            ? clip.chosen
              ? ', the take you chose'
              : ', newest take, not chosen yet'
            : ', a title card until it is rendered'}
        </p>
      </div>
      <div className="flex flex-wrap gap-2">
        {clip && !clip.chosen && (
          <button
            type="button"
            className={btnPrimary}
            disabled={choose.isPending}
            onClick={() => choose.mutate()}
          >
            Use this take
          </button>
        )}
        {shot.takes > 0 && (
          <Link
            to="/direct/$shotId/takes"
            params={{ shotId: shot.shot_id }}
            className={clip?.chosen === false ? btnLink : btnQuiet}
          >
            {shot.takes === 1 ? 'See its take' : `Compare ${shot.takes} takes`}
          </Link>
        )}
        <Link
          to="/direct"
          search={{ shot: shot.shot_id }}
          className={shot.takes > 0 ? btnLink : btnQuiet}
        >
          Open in Direct
        </Link>
      </div>
      <ErrorText error={choose.error} />
      {clip && <TrimBox clip={clip} at={at} onAt={onAt} />}
    </section>
  );
}

function TrimBox({ clip, at, onAt }: { clip: FilmClip; at: At; onAt: (at: At) => void }) {
  const qc = useQueryClient();
  const save = useMutation({
    mutationFn: (t: Trim) => api.trimTake(clip.job_id, t),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['film'] }),
  });
  /** The moment on screen, in the whole clip's time. */
  const here = onFrame(clip.trim_start_s + at.t);
  const set = (t: Partial<Trim>) => {
    // A joined end is cut by the join; what is saved is the user's own trim.
    const next = { ...clip.own_trim, ...t };
    save.mutate(next, {
      // Stay on the same moment where it is still in the film.
      onSuccess: () =>
        onAt({ ...at, t: Math.max(0, here - (t.trim_start_s ?? clip.trim_start_s)), n: at.n + 1 }),
    });
  };
  const left = clip.clip_s - clip.trim_start_s - clip.trim_end_s;
  const canStart = !clip.join_start && clip.clip_s - here - clip.trim_end_s >= MIN_CLIP_S;
  const canEnd = !clip.join_end && here - clip.trim_start_s >= MIN_CLIP_S;
  const trimmed =
    (!clip.join_start && clip.own_trim.trim_start_s > 0) ||
    (!clip.join_end && clip.own_trim.trim_end_s > 0);
  const joined = [
    ['start', 'before', clip.join_start],
    ['end', 'after', clip.join_end],
  ] as const;
  return (
    <div className="flex flex-col gap-3 border-t border-line pt-4">
      <h3 className="m-0 text-[15px] font-medium">Trim</h3>
      <p className="m-0 text-[13px] text-muted">
        Pause where the shot should start or end. The clip file is never changed.
      </p>
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          className={btnQuiet}
          disabled={!canStart || save.isPending}
          onClick={() => set({ trim_start_s: here })}
        >
          Start here
        </button>
        <button
          type="button"
          className={btnQuiet}
          disabled={!canEnd || save.isPending}
          onClick={() => set({ trim_end_s: Math.max(0, onFrame(clip.clip_s - here)) })}
        >
          End here
        </button>
        {trimmed && (
          <button
            type="button"
            className={btnLink}
            disabled={save.isPending}
            onClick={() =>
              set({
                ...(!clip.join_start && { trim_start_s: 0 }),
                ...(!clip.join_end && { trim_end_s: 0 }),
              })
            }
          >
            Undo trims
          </button>
        )}
      </div>
      {joined.map(
        ([end, beside, state]) =>
          state && (
            <p
              key={end}
              className={`m-0 text-[13px] ${state === 'joined' ? 'text-accent' : 'text-warn'}`}
            >
              {state === 'joined'
                ? `The ${end} plays as one take with the shot ${beside} it. The frames they share are cut for you.`
                : `The ${end} was made to join another take than the one ${beside} it now, so it won’t match. Render this shot again.`}
            </p>
          ),
      )}
      <div className="grid grid-cols-2 gap-3">
        <Seconds
          key={`s${clip.trim_start_s}`}
          label="Cut at the start"
          disabled={!!clip.join_start}
          value={clip.trim_start_s}
          onSave={(v) => set({ trim_start_s: v })}
        />
        <Seconds
          key={`e${clip.trim_end_s}`}
          label="Cut at the end"
          disabled={!!clip.join_end}
          value={clip.trim_end_s}
          onSave={(v) => set({ trim_end_s: v })}
        />
      </div>
      <p className="m-0 text-[13px] text-muted tabular-nums">
        Plays {left.toFixed(2)} s of {clip.clip_s.toFixed(2)} s
      </p>
      <ErrorText error={save.error} />
    </div>
  );
}

function Seconds({
  label,
  value,
  disabled,
  onSave,
}: {
  label: string;
  value: number;
  disabled?: boolean;
  onSave: (v: number) => void;
}) {
  const [text, setText] = useState(value.toFixed(2));
  const commit = () => {
    const v = Number(text);
    if (text.trim() === '' || !Number.isFinite(v) || v < 0) setText(value.toFixed(2));
    else if (Math.abs(v - value) >= 0.5 / FILM_FPS) onSave(v);
  };
  return (
    <label className="flex flex-col gap-1 text-[13px] text-muted">
      {label} (s)
      <input
        type="number"
        min={0}
        step={0.05}
        disabled={disabled}
        className={input}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => e.key === 'Enter' && commit()}
      />
    </label>
  );
}

/** How many tries a shot takes, from every take ever made here. */
function Record({ film }: { film: Film }) {
  const r = film.record;
  if (r.takes === 0) return null;
  const n = (k: number, what: string) => `${k} ${what}${k === 1 ? '' : 's'}`;
  return (
    <section aria-label="Take record" className="border-t border-line pt-5">
      <h2 className="m-0 text-[15px] font-medium">
        {r.per_chosen_shot === null
          ? 'No take chosen yet'
          : `${r.per_chosen_shot} take${r.per_chosen_shot === 1 ? '' : 's'} per chosen shot`}
      </h2>
      <p className="mt-1 mb-0 max-w-[80ch] text-[13px] text-muted tabular-nums">
        {n(r.takes, 'take')} made for {n(r.shots_chosen, 'chosen shot')}
        {r.deleted > 0 && `, ${r.deleted} since deleted`}. They used{' '}
        {n(Math.round(r.gpu_seconds / 60), 'minute')} on pods.
        {r.reasons.length > 0 &&
          ` Deleted for: ${r.reasons.map((x) => `${TAKE_REASONS[x.reason].toLowerCase()} (${x.takes})`).join(', ')}.`}
      </p>
    </section>
  );
}
