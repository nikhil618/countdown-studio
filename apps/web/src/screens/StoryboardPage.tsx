import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import type { Shot } from '@studio/shared';
import { api } from '../api';
import { useCurrent } from '../state';
import { Pic } from '../components/Pic';
import { PageSpinner } from '../components/Spinner';
import { Panel, boardState, useStoryboards } from '../components/Storyboard';
import { Chip, ErrorText, btnLink, btnPrimary, btnQuiet } from '../components/ui';

export function StoryboardScreen() {
  const { shotId } = useParams({ from: '/library/storyboards/$shotId' });
  const shot = useQuery({ queryKey: ['shot', shotId], queryFn: () => api.shot(shotId) });
  if (shot.error)
    return (
      <main className="p-8">
        <ErrorText error={shot.error} />
      </main>
    );
  if (!shot.data) return <PageSpinner label="Opening the storyboard" />;
  return <Boards key={shotId} shot={shot.data} />;
}

/** A shot's storyboards: pick or retake each panel, then merge the picks into one picture. */
function Boards({ shot }: { shot: Shot }) {
  const { version } = useSearch({ strict: false }) as { version?: number };
  const navigate = useNavigate();
  const setProject = useCurrent((s) => s.setProject);
  const { query, act } = useStoryboards(shot);
  const all = query.data;
  if (!all)
    return query.error ? (
      <main className="p-8">
        <ErrorText error={query.error} />
      </main>
    ) : (
      <PageSpinner label="Opening the storyboard" />
    );
  const b = all.versions.find((v) => v.number === version) ?? all.versions[0];
  const toShot = (words: string, className: string) => (
    <Link
      to="/direct"
      search={{ shot: shot.id }}
      className={className}
      // The Director works on the open project, which may be another one.
      onClick={() => setProject(shot.project_id)}
    >
      {words}
    </Link>
  );
  if (!b)
    return (
      <main className="mx-auto flex max-w-xl flex-col items-center gap-3 px-6 pt-16 text-center">
        <h1 className="m-0 text-2xl font-medium">{shot.code} has no storyboard yet</h1>
        <p className="m-0 text-muted">Ask for one in the shot’s chat.</p>
        {toShot(`Open ${shot.code}`, btnPrimary)}
      </main>
    );
  const using = all.in_use === b.id;
  const merged = !!b.sheet_url && b.sheet_current;
  const left = b.panels.filter((p) => !p.picked).length;
  return (
    <main className="mx-auto flex w-full max-w-[1560px] flex-1 flex-col gap-6 px-6 py-8">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex flex-col gap-1">
          <Link to="/library" search={{ show: 'storyboards' }} className="text-[13px]">
            Library, Storyboards
          </Link>
          <h1 className="m-0 text-2xl font-semibold">
            {shot.code}, {shot.title}
          </h1>
          <span className="text-[13px] text-muted">
            Storyboard {b.number}. {boardState(b, using)}.
          </span>
        </div>
        {toShot(`Back to ${shot.code}`, btnQuiet)}
      </div>
      {all.versions.length > 1 && (
        <div role="group" aria-label="Storyboards of this shot" className="flex flex-wrap gap-2">
          {all.versions.map((v) => (
            <Chip
              key={v.id}
              on={v.id === b.id}
              onClick={() =>
                void navigate({
                  to: '/library/storyboards/$shotId',
                  params: { shotId: shot.id },
                  search: { version: v.number },
                  replace: true,
                })
              }
            >
              Storyboard {v.number}
              {v.id === all.in_use && <span className="text-muted"> in use</span>}
            </Chip>
          ))}
        </div>
      )}
      {b.shot_changed && (
        <p className="m-0 text-sm text-warn">
          {shot.code} changed after this was drawn. Make a new storyboard in its chat if this one no
          longer fits.
        </p>
      )}
      <div className="flex flex-wrap items-start gap-8">
        <ol className="m-0 grid min-w-0 flex-[999_1_600px] list-none grid-cols-[repeat(auto-fill,minmax(min(360px,100%),1fr))] gap-6 p-0">
          {b.panels.map((p, i) => (
            <Panel
              key={`${b.id}:${i}`}
              p={p}
              n={i + 1}
              busy={act.isPending}
              onPick={(job) => act.mutate(() => api.pickPanel(b.id, i + 1, job))}
              onRetake={(view) => act.mutate(() => api.retakePanel(b.id, i + 1, view))}
            />
          ))}
        </ol>
        <aside
          aria-label="Merged storyboard"
          className="flex flex-[1_1_360px] flex-col gap-4 rounded-xl border border-line p-6"
        >
          <h2 className="m-0 text-[15px] font-medium">Merged storyboard</h2>
          {b.sheet_url ? (
            <Pic
              src={b.sheet_url}
              side={1280}
              alt={`Storyboard ${b.number}, merged`}
              className={`w-full rounded-lg ${merged ? '' : 'opacity-50'}`}
            />
          ) : null}
          <p className="m-0 text-[13px] text-muted">
            {!merged
              ? b.sheet_url
                ? 'A panel changed since these were merged. Merge again to use it.'
                : left
                  ? 'Once every panel has a picture, merge them into one at the size H3 reads.'
                  : 'Merge the pictures you picked into one at the size H3 reads.'
              : !using
                ? `${shot.code} doesn’t follow this one.`
                : all.send && !all.send_problem
                  ? `The prompt of ${shot.code} follows this picture, and it goes to H3 with each render.`
                  : `The prompt of ${shot.code} follows this picture. It isn’t sent to H3.`}
          </p>
          {using && all.send_problem && (
            <p className="m-0 text-[13px] text-warn">{all.send_problem}</p>
          )}
          <div className="flex flex-wrap gap-2">
            {!merged ? (
              <button
                type="button"
                className={btnPrimary}
                disabled={!!left || act.isPending}
                onClick={() => act.mutate(() => api.mergeStoryboard(b.id))}
              >
                {b.sheet_url ? 'Merge again' : 'Merge into one storyboard'}
              </button>
            ) : using ? (
              <>
                {toShot(`Write the prompt in ${shot.code}`, btnPrimary)}
                <button
                  type="button"
                  className={btnLink}
                  disabled={act.isPending}
                  onClick={() =>
                    act.mutate(() => api.useStoryboard(shot.id, { storyboard_id: null }))
                  }
                >
                  Stop using it
                </button>
              </>
            ) : (
              <button
                type="button"
                className={btnPrimary}
                disabled={act.isPending}
                onClick={() =>
                  act.mutate(() => api.useStoryboard(shot.id, { storyboard_id: b.id }))
                }
              >
                Use this storyboard
              </button>
            )}
          </div>
          <ErrorText error={act.error} />
        </aside>
      </div>
    </main>
  );
}
