import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import {
  FrameShape,
  ImportContent,
  ImportKind,
  MAX_SHOT_REFS,
  importBlockers,
  isSound,
  itemFor,
  libraryMatch,
  missingRefs,
  shotWarnings,
  type Asset,
  type ImportDraft,
  type ImportItem,
  type ImportShot,
} from '@studio/shared';
import { api } from '../api';
import { useCurrent } from '../state';
import { Pic } from './Pic';
import {
  Chip,
  ErrorText,
  KIND_ONE,
  MusicIcon,
  VoiceIcon,
  btnLink,
  btnPrimary,
  btnQuiet,
  field,
  label,
  select,
} from './ui';

const fileUrl = (sha: string) => `/api/files/${sha}`;
const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const warn = 'm-0 text-[13px] text-warn';
const BUILDS = ['character', 'scene', 'prop'] as const;

type Edit = (change: (d: ImportDraft) => ImportDraft) => void;

/**
 * The draft with its changes saved a moment after each one. `settle` waits until everything is
 * saved, so the project is made from what is on screen.
 */
function useDraft(start: ImportDraft) {
  const [draft, setDraft] = useState(start);
  const [error, setError] = useState<unknown>(null);
  const latest = useRef(start);
  const dirty = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const running = useRef<Promise<void>>(Promise.resolve());

  const save = useCallback(() => {
    clearTimeout(timer.current);
    running.current = running.current
      .catch(() => undefined)
      .then(async () => {
        if (!dirty.current) return;
        dirty.current = false;
        try {
          await api.saveImport(latest.current.id, ImportContent.parse(latest.current));
          setError(null);
        } catch (e) {
          dirty.current = true;
          setError(e);
          throw e;
        }
      });
    return running.current;
  }, []);
  const edit: Edit = useCallback(
    (change) => {
      latest.current = change(latest.current);
      setDraft(latest.current);
      dirty.current = true;
      clearTimeout(timer.current);
      timer.current = setTimeout(() => void save().catch(() => undefined), 600);
    },
    [save],
  );
  /** Takes the server's draft after it changed something itself. */
  const replace = useCallback((d: ImportDraft) => {
    latest.current = d;
    setDraft(d);
  }, []);
  /** Drops what isn't saved yet: the draft is gone. */
  const forget = useCallback(() => {
    dirty.current = false;
    clearTimeout(timer.current);
  }, []);
  // Closing the tab in the moment before a save: save now, and have the browser ask first.
  useEffect(() => {
    const leaving = (e: BeforeUnloadEvent) => {
      if (!dirty.current) return;
      e.preventDefault();
      void save().catch(() => undefined);
    };
    window.addEventListener('beforeunload', leaving);
    return () => window.removeEventListener('beforeunload', leaving);
  }, [save]);
  useEffect(
    () => () => {
      if (dirty.current) void save().catch(() => undefined);
    },
    [save],
  );
  return { draft, edit, settle: save, replace, forget, error };
}

export function ImportReview({ start }: { start: ImportDraft }) {
  const { draft, edit, settle, replace, forget, error } = useDraft(start);
  const qc = useQueryClient();
  const navigate = useNavigate();
  const { setProject } = useCurrent();
  const library = useQuery({ queryKey: ['library', {}], queryFn: () => api.library() });

  const sort = useMutation({
    mutationFn: async () => {
      await settle();
      return api.sortImport(draft.id);
    },
    onSuccess: replace,
  });
  const story = useMutation({
    mutationFn: async (path: string) => {
      await settle();
      return api.setImportStory(draft.id, path);
    },
    onSuccess: replace,
  });
  const create = useMutation({
    mutationFn: async () => {
      await settle();
      const missing = missingRefs(draft);
      return { made: await api.createFromImport(draft.id), missing };
    },
    onSuccess: ({ made }) => {
      forget();
      setProject(made.project.id);
      for (const key of ['projects', 'library', 'imports'])
        void qc.invalidateQueries({ queryKey: [key] });
    },
  });
  const discard = useMutation({
    mutationFn: async () => {
      forget();
      await settle().catch(() => undefined);
      await api.deleteImport(draft.id);
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['imports'] });
      void navigate({ to: '/projects/import', search: {} });
    },
  });

  const setItem = useCallback(
    (id: string, patch: Partial<ImportItem>) =>
      edit((d) => ({
        ...d,
        items: d.items.map((i) => (i.id === id ? { ...i, guess: false, ...patch } : i)),
      })),
    [edit],
  );
  /** Renames it in the shots too, so they still point at it. */
  const rename = useCallback(
    (id: string, name: string) =>
      edit((d) => {
        const item = d.items.find((i) => i.id === id)!;
        const others = d.items.filter((i) => i.id !== id);
        return {
          ...d,
          items: d.items.map((i) => (i.id === id ? { ...i, name, guess: false } : i)),
          shots: name.trim()
            ? d.shots.map((s) => {
                if (!s.refs.some((r) => itemFor([item], r) && !itemFor(others, r))) return s;
                return {
                  ...s,
                  refs: s.refs.map((r) => (itemFor([item], r) ? { ...r, name: name.trim() } : r)),
                };
              })
            : d.shots,
        };
      }),
    [edit],
  );
  const joinTo = useCallback(
    (id: string, mainId: string) =>
      edit((d) => {
        const item = d.items.find((i) => i.id === id)!;
        const { path, sha256, name } = item;
        return {
          ...d,
          items: d.items
            .filter((i) => i.id !== id)
            .map((i) =>
              i.id === mainId
                ? { ...i, views: [...i.views, { path, sha256, name }, ...item.views].slice(0, 100) }
                : i,
            ),
        };
      }),
    [edit],
  );
  const splitOff = useCallback(
    (id: string, at: number) =>
      edit((d) => {
        const n = d.items.findIndex((i) => i.id === id);
        const main = d.items[n]!;
        const v = main.views[at]!;
        const ids = new Set(d.items.map((i) => i.id));
        let k = d.items.length + 1;
        while (ids.has(`i${k}`)) k++;
        const own: ImportItem = {
          id: `i${k}`,
          path: v.path,
          sha256: v.sha256,
          name: `${main.name} ${v.name}`.slice(0, 200),
          kind: main.kind,
          guess: false,
          views: [],
          use_asset_id: null,
        };
        const items = d.items.with(n, { ...main, views: main.views.filter((_, i) => i !== at) });
        items.splice(n + 1, 0, own);
        return { ...d, items };
      }),
    [edit],
  );
  const setShot = useCallback(
    (id: string, patch: Partial<ImportShot> | null) =>
      edit((d) => ({
        ...d,
        shots: d.shots.flatMap((s) => (s.id !== id ? [s] : patch ? [{ ...s, ...patch }] : [])),
      })),
    [edit],
  );

  if (create.data)
    return <Made name={create.data.made.project.name} missing={create.data.missing} />;

  const blockers = importBlockers(draft);
  const missing = missingRefs(draft);
  const kept = draft.items.filter((i) => i.kind);
  const loose = draft.items.filter((i) => !i.kind);
  const unsorted = loose.filter((i) => !i.guess).length;
  const guesses = kept.filter((i) => i.guess).length;
  const flagged = draft.shots.flatMap((s, n) => (shotWarnings(s).length ? [n + 1] : []));
  const clashes = kept.filter(
    (i) => !i.use_asset_id && libraryMatch(i, library.data ?? [])?.same === false,
  ).length;
  const busy = sort.isPending || story.isPending || create.isPending || discard.isPending;

  const checks = [
    guesses && `${count(guesses, 'file')} sorted by the model. Check the name and kind.`,
    loose.length && `${count(loose.length, 'file')} will be left out until you choose a kind.`,
    clashes && `${count(clashes, 'name')} already used in your library by another picture.`,
    flagged.length &&
      `Look at shot ${flagged.slice(0, 10).join(', ')}${flagged.length > 10 ? ` and ${flagged.length - 10} more` : ''}.`,
    missing.length &&
      `No file for ${missing
        .slice(0, 12)
        .map((m) => `${m.name} (${KIND_ONE[m.kind].toLowerCase()})`)
        .join(
          ', ',
        )}${missing.length > 12 ? ` and ${missing.length - 12} more` : ''}. The shots are imported without them, and you can build them later.`,
    draft.skipped.length && `${count(draft.skipped.length, 'file')} can’t be imported.`,
  ].filter((x): x is string => !!x);

  return (
    <main className="mx-auto flex w-full max-w-[1560px] flex-wrap gap-10 px-6 py-10">
      <fieldset
        disabled={busy}
        className="m-0 flex min-w-0 flex-[999_1_600px] flex-col gap-10 border-0 p-0"
      >
        <h1 className="m-0 text-2xl font-semibold">Check the import</h1>

        <section aria-label="Project" className="flex flex-col gap-5">
          <label className={label}>
            Name
            <input
              className={`${field} max-w-[520px] text-[17px]`}
              maxLength={200}
              value={draft.name}
              onChange={(e) => edit((d) => ({ ...d, name: e.target.value }))}
            />
          </label>
          {draft.texts.length > 0 && (
            <label className={`${label} max-w-[520px]`}>
              Story comes from
              <select
                className={select}
                value={draft.story_path ?? ''}
                onChange={(e) => story.mutate(e.target.value)}
              >
                {draft.story_path === null && <option value="">The shot list</option>}
                {draft.texts.map((t) => (
                  <option key={t.path} value={t.path}>
                    {t.path}
                  </option>
                ))}
              </select>
            </label>
          )}
          <ErrorText error={story.error} />
          <label className={label}>
            Story
            <textarea
              className={`${field} min-h-48`}
              maxLength={1_000_000}
              value={draft.story}
              onChange={(e) => edit((d) => ({ ...d, story: e.target.value }))}
            />
          </label>
          <label className={label}>
            How every shot should look and feel
            <textarea
              className={`${field} min-h-24`}
              maxLength={100_000}
              value={draft.direction}
              onChange={(e) => edit((d) => ({ ...d, direction: e.target.value }))}
            />
          </label>
          <div aria-label="Frame shape" role="group" className="flex flex-wrap gap-2">
            {FrameShape.options.map((s) => (
              <Chip
                key={s}
                on={draft.frame_shape === s}
                onClick={() => edit((d) => ({ ...d, frame_shape: s }))}
              >
                {s}
              </Chip>
            ))}
          </div>
        </section>

        {draft.items.length > 0 && (
          <section aria-label="Pictures and sounds" className="flex flex-col gap-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h2 className="m-0 text-lg font-semibold">Pictures and sounds</h2>
              {(unsorted > 0 || sort.isPending) && (
                <button type="button" className={btnQuiet} onClick={() => sort.mutate()}>
                  {sort.isPending
                    ? 'Sorting…'
                    : `Sort ${unsorted > 24 ? `24 of ${unsorted}` : unsorted} with the cloud model`}
                </button>
              )}
            </div>
            {unsorted > 0 && (
              <p className="m-0 text-[13px] text-muted">
                Folders and names didn’t say what{' '}
                {unsorted === 1 ? 'one file is' : `${unsorted} files are`}. Choose a kind yourself,
                or let the model look at small copies of the pictures.
              </p>
            )}
            <ErrorText error={sort.error} />
            <div className="grid grid-cols-[repeat(auto-fill,minmax(min(260px,100%),1fr))] gap-4">
              {[...loose, ...kept].map((i) => (
                <ItemCard
                  key={i.id}
                  item={i}
                  library={library.data}
                  mains={kept}
                  setItem={setItem}
                  rename={rename}
                  joinTo={joinTo}
                  splitOff={splitOff}
                />
              ))}
            </div>
          </section>
        )}

        <section aria-label="Shots" className="flex flex-col gap-4">
          <h2 className="m-0 text-lg font-semibold">Shots</h2>
          {draft.shot_list && (
            <p className="m-0 text-[13px] text-muted">
              From {draft.shot_list.path}.
              {draft.shot_list.described.length > 0 &&
                ` Added to the descriptions: ${draft.shot_list.described.join(', ')}.`}
              {draft.shot_list.ignored.length > 0 &&
                ` Not used: ${draft.shot_list.ignored.join(', ')}.`}
            </p>
          )}
          {draft.shots.length === 0 && (
            <p className="m-0 text-sm text-muted">
              No shots. Ask the Director to break the story into shots once the project is made.
            </p>
          )}
          <ol className="m-0 flex list-none flex-col gap-3 p-0">
            {draft.shots.map((s, n) => (
              <ShotRow
                key={s.id}
                n={n + 1}
                shot={s}
                items={draft.items}
                newPart={n === 0 || draft.shots[n - 1]!.part !== s.part}
                setShot={setShot}
              />
            ))}
          </ol>
        </section>

        {draft.skipped.length > 0 && (
          <section aria-label="Files left out" className="flex flex-col gap-3">
            <h2 className="m-0 text-lg font-semibold">Files left out</h2>
            <ul className="m-0 flex max-h-72 list-none flex-col gap-1.5 overflow-auto p-0 text-sm">
              {draft.skipped.map((f) => (
                <li key={f.path} className="[overflow-wrap:anywhere]">
                  {f.path} <span className="text-muted">{f.reason}</span>
                </li>
              ))}
            </ul>
          </section>
        )}
      </fieldset>

      <aside
        aria-label="Summary"
        className="flex flex-[1_1_320px] flex-col gap-4 self-start rounded-xl border border-line p-6 lg:sticky lg:top-20"
      >
        <h2 className="m-0 text-xl font-semibold">What will be created</h2>
        <p className="m-0 text-[15px] text-muted">
          {count(draft.shots.length, 'shot')},{' '}
          {count(kept.length, 'picture or sound', 'pictures and sounds')}
          {draft.story.trim() ? ' and the story' : ', no story'}.
        </p>
        {checks.length > 0 && (
          <ul aria-label="To check" className="m-0 flex list-disc flex-col gap-2 pl-5 text-sm">
            {checks.map((c) => (
              <li key={c}>{c}</li>
            ))}
          </ul>
        )}
        {blockers.map((b) => (
          <p key={b} className={warn}>
            {b}
          </p>
        ))}
        <button
          type="button"
          className={btnPrimary}
          disabled={busy || blockers.length > 0}
          onClick={() => create.mutate()}
        >
          {create.isPending ? 'Creating…' : 'Create project'}
        </button>
        <ErrorText error={create.error ?? error} />
        <p className="m-0 text-[13px] text-muted">
          Changes are saved as you go, so you can leave and come back. Nothing in your library is
          changed or replaced.
        </p>
        <button
          type="button"
          className={btnLink}
          disabled={busy}
          onClick={() => {
            if (window.confirm('Discard this import? Your own folder isn’t touched.'))
              discard.mutate();
          }}
        >
          Discard this import
        </button>
        <ErrorText error={discard.error} />
      </aside>
    </main>
  );
}

const ItemCard = memo(function ItemCard({
  item,
  library,
  mains,
  setItem,
  rename,
  joinTo,
  splitOff,
}: {
  item: ImportItem;
  library?: Asset[];
  mains: ImportItem[];
  setItem: (id: string, patch: Partial<ImportItem>) => void;
  rename: (id: string, name: string) => void;
  joinTo: (id: string, mainId: string) => void;
  splitOff: (id: string, at: number) => void;
}) {
  const sound = importIsSound(item);
  const match = libraryMatch(item, library ?? []);
  const used = item.use_asset_id ? library?.find((a) => a.id === item.use_asset_id) : undefined;
  const others = mains.filter((m) => m.id !== item.id && !isSound(m.kind!));
  return (
    <div
      role="group"
      aria-label={item.name || item.path}
      className={`flex flex-col gap-3 rounded-xl border p-3 ${item.kind ? 'border-line' : 'border-dashed border-muted'}`}
    >
      <span className="flex aspect-video items-center justify-center overflow-hidden rounded-lg bg-surface">
        {!sound ? (
          <Pic src={fileUrl(item.sha256)} alt="" className="h-full w-full object-contain" />
        ) : item.kind === 'music' ? (
          <MusicIcon />
        ) : (
          <VoiceIcon />
        )}
      </span>
      {sound && <audio controls preload="none" src={fileUrl(item.sha256)} className="w-full" />}
      <span className="truncate text-[12px] text-muted" title={item.path}>
        {item.path}
      </span>
      <input
        aria-label={`Name of ${item.path}`}
        className={field}
        maxLength={200}
        value={item.name}
        onChange={(e) => rename(item.id, e.target.value)}
      />
      <select
        aria-label={`Kind of ${item.path}`}
        className={select}
        value={item.kind ?? ''}
        onChange={(e) =>
          setItem(item.id, {
            kind: (e.target.value || null) as ImportKind | null,
            use_asset_id: null,
          })
        }
      >
        <option value="">Leave out</option>
        {ImportKind.options
          .filter((k) => isSound(k) === sound)
          .map((k) => (
            <option key={k} value={k}>
              {KIND_ONE[k]}
            </option>
          ))}
      </select>
      {item.guess && item.kind && (
        <p className={warn}>
          The model’s guess.{' '}
          <button
            type="button"
            className="cursor-pointer border-0 bg-transparent p-0 text-accent underline"
            onClick={() => setItem(item.id, {})}
          >
            It’s right
          </button>
        </p>
      )}
      {item.guess && !item.kind && (
        <p className="m-0 text-[13px] text-muted">The model couldn’t place it.</p>
      )}
      {match?.same && !item.use_asset_id && (
        <p className="m-0 text-[13px] text-muted">
          Already in your library as {match.asset.name}. That one is used.
        </p>
      )}
      {(match?.same === false || item.use_asset_id) && (
        <label className={label}>
          <span className="text-warn">Your library already has {(used ?? match?.asset)?.name}</span>
          <select
            className={select}
            value={item.use_asset_id ?? ''}
            onChange={(e) => setItem(item.id, { use_asset_id: e.target.value || null })}
          >
            <option value="">Add this file as a separate one</option>
            <option value={(used ?? match?.asset)?.id ?? item.use_asset_id!}>
              Use the one in the library
            </option>
          </select>
        </label>
      )}
      {!sound && others.length > 0 && (
        <select
          aria-label={`Make ${item.path} an extra view`}
          className={select}
          value=""
          onChange={(e) => joinTo(item.id, e.target.value)}
        >
          <option value="">Its own picture</option>
          {others.map((m) => (
            <option key={m.id} value={m.id}>
              Another view of {m.name}
            </option>
          ))}
        </select>
      )}
      {item.views.length > 0 && (
        <ul className="m-0 grid list-none grid-cols-3 gap-2 p-0">
          {item.views.map((v, at) => (
            <li key={v.path} className="flex min-w-0 flex-col gap-1 text-[12px] text-muted">
              <Pic
                src={fileUrl(v.sha256)}
                alt=""
                className="aspect-square w-full rounded-md object-cover"
              />
              <span className="truncate">{v.name}</span>
              <button
                type="button"
                aria-label={`Make ${v.path} its own picture`}
                className="cursor-pointer border-0 bg-transparent p-0 text-left text-accent"
                onClick={() => splitOff(item.id, at)}
              >
                Split off
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
});

const importIsSound = (i: ImportItem) => /\.(wav|mp3|flac|ogg|m4a)$/i.test(i.path);

const ShotRow = memo(function ShotRow({
  n,
  shot,
  items,
  newPart,
  setShot,
}: {
  n: number;
  shot: ImportShot;
  items: ImportItem[];
  newPart: boolean;
  setShot: (id: string, patch: Partial<ImportShot> | null) => void;
}) {
  const [seconds, setSeconds] = useState(String(shot.duration_s));
  const unused = items.filter(
    (i) => i.kind && i.kind !== 'music' && i.name.trim() && !shot.refs.some((r) => itemFor([i], r)),
  );
  return (
    <li className={newPart && n > 1 ? 'mt-4' : ''}>
      <div
        role="group"
        aria-label={`Shot ${n}`}
        className="flex flex-col gap-3 rounded-xl border border-line p-4"
      >
        <div className="flex flex-wrap items-end gap-3">
          <span className="min-w-7 self-center text-sm text-muted">{n}</span>
          <label className={`${label} flex-[1_1_160px]`}>
            Part
            <input
              className={field}
              maxLength={200}
              value={shot.part}
              onChange={(e) => setShot(shot.id, { part: e.target.value })}
            />
          </label>
          <label className={`${label} flex-[2_1_220px]`}>
            Title
            <input
              className={field}
              maxLength={300}
              value={shot.title}
              onChange={(e) => setShot(shot.id, { title: e.target.value })}
            />
          </label>
          <label className={`${label} w-24`}>
            Seconds
            <input
              type="number"
              min={1}
              max={120}
              step="any"
              className={field}
              value={seconds}
              onChange={(e) => {
                setSeconds(e.target.value);
                const v = Number(e.target.value);
                if (v > 0 && v <= 120) setShot(shot.id, { duration_s: v, note: '' });
              }}
              onBlur={() => setSeconds(String(shot.duration_s))}
            />
          </label>
          <button
            type="button"
            className={btnLink}
            aria-label={`Leave out shot ${n}`}
            onClick={() => setShot(shot.id, null)}
          >
            Leave out
          </button>
        </div>
        <label className={label}>
          What happens
          <textarea
            className={`${field} min-h-20`}
            maxLength={20_000}
            value={shot.description}
            onChange={(e) => setShot(shot.id, { description: e.target.value })}
          />
        </label>
        <div className="flex flex-wrap items-center gap-2">
          {shot.refs.map((r, at) => {
            const has = itemFor(items, r);
            return (
              <button
                key={`${r.kind}:${r.name}`}
                type="button"
                title="Take it out of this shot"
                aria-label={`Take ${r.name} out of shot ${n}`}
                className={`inline-flex min-h-9 items-center gap-2 rounded-full border px-3 text-[13px] ${has ? 'border-line' : 'border-dashed border-warn text-warn'}`}
                onClick={() => setShot(shot.id, { refs: shot.refs.filter((_, i) => i !== at) })}
              >
                {r.name}
                <span className="text-muted">{has ? KIND_ONE[r.kind] : 'no file'}</span>
                <span aria-hidden="true">×</span>
              </button>
            );
          })}
          {unused.length > 0 && shot.refs.length < MAX_SHOT_REFS && (
            <select
              aria-label={`Add to shot ${n}`}
              className={`${select} max-w-48`}
              value=""
              onChange={(e) => {
                const i = unused.find((x) => x.id === e.target.value);
                if (i)
                  setShot(shot.id, {
                    refs: [...shot.refs, { name: i.name.trim(), kind: i.kind! }],
                  });
              }}
            >
              <option value="">Add…</option>
              {unused.map((i) => (
                <option key={i.id} value={i.id}>
                  {i.name} ({KIND_ONE[i.kind!].toLowerCase()})
                </option>
              ))}
            </select>
          )}
        </div>
        {shotWarnings(shot).map((w) => (
          <p key={w} className={warn}>
            {w}
          </p>
        ))}
      </div>
    </li>
  );
});

function Made({ name, missing }: { name: string; missing: ReturnType<typeof missingRefs> }) {
  return (
    <main className="mx-auto flex w-full max-w-[860px] flex-col items-start gap-6 px-6 py-10">
      <h1 className="m-0 text-2xl font-semibold">{name} is ready</h1>
      <Link to="/direct" search={{}} className={btnPrimary}>
        Start directing
      </Link>
      {missing.length > 0 && (
        <section aria-label="Still to build" className="flex w-full flex-col gap-3">
          <h2 className="m-0 text-[15px] font-semibold">Named in your shots, with no file</h2>
          {missing.map((m) => {
            const kind = BUILDS.find((k) => k === m.kind);
            return (
              <div
                key={`${m.kind}:${m.name}`}
                className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line px-4 py-2 text-[15px]"
              >
                <span>
                  {m.name}
                  <span className="block text-[13px] text-muted">
                    {KIND_ONE[m.kind]}, in {count(m.shots, 'shot')}
                  </span>
                </span>
                {kind && (
                  <Link to="/library/build" search={{ kind, name: m.name }} className={btnQuiet}>
                    Build
                  </Link>
                )}
              </div>
            );
          })}
        </section>
      )}
    </main>
  );
}
