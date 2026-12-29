import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Asset, BuildKind } from '@studio/shared';
import { api } from '../api';
import { Modal } from './ProjectDialogs';
import { ErrorText, KIND_LABEL, KIND_ONE, btnPrimary, btnQuiet, input } from './ui';
import { Pic } from './Pic';
import { Spinner } from './Spinner';

const SMALL = new Set(['the', 'and', 'with', 'from', 'for', 'its', 'his', 'her', 'their', 'into']);
const wordsOf = (s: string) =>
  new Set((s.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []).filter((w) => !SMALL.has(w)));

/** Library assets with the likeliest stand-ins first: a shared word in the name counts most. */
export function closestFirst(assets: Asset[], name: string, about = ''): Asset[] {
  const inName = wordsOf(name);
  const inAbout = wordsOf(about);
  const score = (a: Asset) => {
    const theirs = wordsOf(`${a.name} ${a.tags.join(' ')}`);
    const look = wordsOf(`${a.exact_words} ${a.notes}`);
    let n = 0;
    for (const w of inName) n += theirs.has(w) ? 100 : look.has(w) ? 10 : 0;
    for (const w of inAbout) n += theirs.has(w) || look.has(w) ? 1 : 0;
    return n;
  };
  return assets
    .map((a) => ({ a, n: score(a) }))
    .sort((x, y) => y.n - x.n || x.a.name.localeCompare(y.a.name))
    .map((x) => x.a);
}

/** The library's pictures to pick one from. */
export function AssetGrid({
  label,
  assets,
  picked,
  onPick,
  sub,
}: {
  label: string;
  assets: Asset[];
  picked?: string;
  onPick: (a: Asset) => void;
  /** The small line under a name. */
  sub: (a: Asset) => string;
}) {
  return (
    <div
      role="radiogroup"
      aria-label={label}
      className="grid max-h-[50vh] grid-cols-[repeat(auto-fill,minmax(180px,1fr))] gap-3 overflow-y-auto p-1"
    >
      {assets.map((a) => (
        <label
          key={a.id}
          className={`flex cursor-pointer flex-col gap-1.5 rounded-lg p-1.5 text-sm has-focus-visible:outline-2 has-focus-visible:outline-accent ${picked === a.id ? 'bg-accent/15 shadow-[0_0_0_2px_#b5abfc]' : 'hover:bg-white/5'}`}
        >
          <input
            type="radio"
            name="library-asset"
            className="sr-only"
            checked={picked === a.id}
            onChange={() => onPick(a)}
          />
          <Pic
            src={a.latest.url}
            alt=""
            data-no-zoom
            className="aspect-video w-full rounded bg-[#1b1d2c] object-contain"
          />
          <span className="[overflow-wrap:anywhere]">{a.name}</span>
          <span className="text-[13px] text-muted">{sub(a)}</span>
        </label>
      ))}
    </div>
  );
}

/** Takes a picture the library already has instead of building one, under the name asked for. */
export function UseFromLibrary({
  projectId,
  kind,
  name,
  about,
  onClose,
  onUsed,
}: {
  projectId: string;
  kind: BuildKind;
  /** What the project calls it. Without one, it keeps its library name. */
  name?: string;
  about?: string;
  onClose: () => void;
  onUsed?: () => void;
}) {
  const qc = useQueryClient();
  const [find, setFind] = useState('');
  const [picked, setPicked] = useState<Asset | null>(null);
  const library = useQuery({
    queryKey: ['library', { kind }],
    queryFn: () => api.library({ kind }),
  });
  const here = (a: Asset) => a.projects.some((p) => p.project_id === projectId);
  // With no new name to give it, one that is already in the project has nothing to do.
  const all = (library.data ?? []).filter((a) => name || !here(a));
  const q = find.trim().toLowerCase();
  const shown = closestFirst(
    all.filter((a) => !q || `${a.name} ${a.tags.join(' ')}`.toLowerCase().includes(q)),
    name ?? '',
    about,
  );
  const use = useMutation({
    mutationFn: (a: Asset) => api.useAssetAs(projectId, a.id, name || undefined),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ['project', projectId] });
      void qc.invalidateQueries({ queryKey: ['library'] });
      void qc.invalidateQueries({ queryKey: ['asset'] });
      void qc.invalidateQueries({ queryKey: ['conversations'] });
      onClose();
      onUsed?.();
    },
  });
  const what = KIND_LABEL[kind].toLowerCase();
  const renamed = !!picked && !!name && picked.name.trim().toLowerCase() !== name.toLowerCase();
  return (
    <Modal
      title={name ? `Use one from the library for ${name}` : 'Use one from the library'}
      onClose={onClose}
    >
      <input
        type="search"
        aria-label={`Search ${what}`}
        placeholder={`Search ${what}`}
        className={input}
        value={find}
        onChange={(e) => setFind(e.target.value)}
      />
      <AssetGrid
        label={KIND_LABEL[kind]}
        assets={shown}
        picked={picked?.id}
        onPick={setPicked}
        sub={(a) =>
          here(a)
            ? 'Already in this project'
            : a.latest.views.length
              ? `${a.latest.views.length} more ${a.latest.views.length === 1 ? 'view' : 'views'}`
              : KIND_ONE[kind]
        }
      />
      {library.isPending && <Spinner label="Loading the library" />}
      {library.isSuccess && !shown.length && (
        <p className="m-0 text-muted">
          {all.length
            ? `No ${what} match “${find.trim()}”.`
            : `The library has no ${what} to use yet.`}
        </p>
      )}
      {renamed && (
        <p className="m-0 text-[13px] text-muted">
          In this project, {picked.name} also goes by {name}. Its name in the library stays the
          same.
        </p>
      )}
      <ErrorText error={library.error ?? use.error} />
      <div className="flex flex-wrap justify-end gap-3">
        <button type="button" className={btnQuiet} onClick={onClose}>
          Cancel
        </button>
        <button
          type="button"
          className={btnPrimary}
          disabled={!picked || use.isPending}
          onClick={() => picked && use.mutate(picked)}
        >
          {!picked ? 'Pick one first' : use.isPending ? 'Adding…' : `Use ${picked.name}`}
        </button>
      </div>
    </Modal>
  );
}
