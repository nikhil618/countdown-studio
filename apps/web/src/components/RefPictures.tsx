import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import {
  LOOK_NAME,
  MAX_BUILD_REFS,
  type Asset,
  type AssetBuild,
  type AssetKind,
  type BuildRef,
} from '@studio/shared';
import { api } from '../api';
import { Modal } from './ProjectDialogs';
import { Pic } from './Pic';
import { Spinner } from './Spinner';
import { AssetGrid, closestFirst } from './UseFromLibrary';
import { Chip, ErrorText, KIND_LABEL, KIND_ONE, btnPrimary, btnQuiet, input } from './ui';

const IMAGES = 'image/png,image/jpeg,image/webp,image/gif';
const EXAMPLE: Record<AssetBuild['kind'], string> = {
  character: 'The same person, aged 8',
  scene: 'The same street, at night',
  prop: 'The same bag, torn open',
};

/** The pictures new options are made from, besides the words. */
export function RefPictures({
  b,
  set,
  about,
}: {
  b: AssetBuild;
  set: (x: AssetBuild) => void;
  about?: string;
}) {
  const [picking, setPicking] = useState(false);
  const refs: BuildRef[] = b.refs.map((r) => ({
    sha256: r.sha256,
    name: r.name,
    asset_id: r.asset_id,
    picture: r.picture,
    keep: r.keep,
  }));
  const save = useMutation({
    mutationFn: (next: BuildRef[]) => api.patchBuild(b.id, { refs: next }),
    onSuccess: set,
  });
  const upload = useMutation({
    mutationFn: async (file: File) => {
      const up = await api.uploadPicture(file);
      const name = up.filename.slice(0, 200) || 'Picture';
      const added = { sha256: up.sha256, name, asset_id: null, picture: '', keep: '' };
      return api.patchBuild(b.id, { refs: [...refs, added] });
    },
    onSuccess: set,
  });
  // With no workflow chosen yet, sending the first message says so.
  const room = b.ref_room ?? MAX_BUILD_REFS;
  const pending = save.isPending || upload.isPending;
  return (
    <section
      aria-label="Reference pictures"
      className="flex flex-col gap-3 rounded-lg border border-line px-4 py-3.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="flex min-w-0 flex-[1_1_260px] flex-col gap-0.5">
          <h2 className="m-0 text-[15px] font-medium">Reference pictures</h2>
          <span className="text-[13px] text-muted">
            {refs.length && b.rounds.length
              ? 'The next options you ask for are made from these.'
              : 'Optional. New options are made to match them.'}
          </span>
        </div>
        {refs.length < room && (
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className={btnQuiet}
              disabled={pending}
              onClick={() => setPicking(true)}
            >
              From the library
            </button>
            <label
              className={`${btnQuiet} has-focus-visible:outline-2 has-focus-visible:outline-accent ${pending ? 'pointer-events-none opacity-45' : 'cursor-pointer'}`}
            >
              {upload.isPending ? 'Uploading…' : 'Upload a picture'}
              <input
                type="file"
                accept={IMAGES}
                className="sr-only"
                disabled={pending}
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = '';
                  if (file) upload.mutate(file);
                }}
              />
            </label>
          </div>
        )}
      </div>
      {refs.length > room || room === 0 ? (
        <p className="m-0 text-sm text-warn">
          The {b.kind} workflow in use takes {room || 'no'} reference{' '}
          {room === 1 ? 'picture' : 'pictures'}. Choose the MiniMax H3 Image one in{' '}
          <Link to="/settings">Settings</Link>.
        </p>
      ) : null}
      {b.refs.length > 0 && (
        <ul className="m-0 grid list-none grid-cols-[repeat(auto-fill,minmax(min(300px,100%),1fr))] gap-3 p-0">
          {b.refs.map((r, i) => (
            <li key={r.sha256 + r.picture} className="flex min-w-0 gap-3">
              <Pic
                src={r.url}
                alt={r.name}
                className="h-24 w-20 flex-none rounded bg-[#1b1d2c] object-contain"
              />
              <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="min-w-0 truncate text-sm" title={r.name}>
                    {r.name}
                    {r.picture && <span className="text-muted">, {r.picture}</span>}
                  </span>
                  <button
                    type="button"
                    aria-label={`Remove ${r.name}`}
                    className="min-h-9 flex-none text-sm text-accent"
                    disabled={pending}
                    onClick={() => save.mutate(refs.filter((_, j) => j !== i))}
                  >
                    Remove
                  </button>
                </div>
                <input
                  key={r.keep}
                  aria-label={`What to use from ${r.name}`}
                  className={`${input} min-h-9 w-full px-2.5 text-sm`}
                  defaultValue={r.keep}
                  maxLength={500}
                  placeholder={EXAMPLE[b.kind]}
                  onBlur={(e) => {
                    const keep = e.target.value.trim();
                    if (keep !== r.keep)
                      save.mutate(refs.map((x, j) => (j === i ? { ...x, keep } : x)));
                  }}
                />
              </div>
            </li>
          ))}
        </ul>
      )}
      <ErrorText error={save.error ?? upload.error} />
      {picking && (
        <PickRef
          b={b}
          about={about}
          onClose={() => setPicking(false)}
          onPick={(r) => {
            setPicking(false);
            save.mutate([...refs, r]);
          }}
        />
      )}
    </section>
  );
}

const PICTURED: AssetKind[] = ['character', 'costume', 'scene', 'prop'];

/** Picks a library asset, and which of its pictures to use. */
function PickRef({
  b,
  about,
  onClose,
  onPick,
}: {
  b: AssetBuild;
  about?: string;
  onClose: () => void;
  onPick: (r: BuildRef) => void;
}) {
  const [kind, setKind] = useState<AssetKind>(b.kind);
  const [find, setFind] = useState('');
  const [picked, setPicked] = useState<Asset | null>(null);
  const [shot, setShot] = useState(0);
  const library = useQuery({
    queryKey: ['library', { kind }],
    queryFn: () => api.library({ kind }),
  });
  const q = find.trim().toLowerCase();
  const shown = closestFirst(
    (library.data ?? []).filter(
      (a) => !q || `${a.name} ${a.tags.join(' ')}`.toLowerCase().includes(q),
    ),
    b.name,
    about,
  );
  const pictures = picked
    ? [
        { name: picked.latest.cover, sha256: picked.latest.sha256, url: picked.latest.url },
        ...picked.latest.views,
      ]
    : [];
  const chosen = pictures[shot];
  const used = !!chosen && b.refs.some((r) => r.sha256 === chosen.sha256);
  const what = KIND_LABEL[kind].toLowerCase();
  return (
    <Modal title="Use a library picture as a reference" onClose={onClose}>
      <input
        type="search"
        aria-label={`Search ${what}`}
        placeholder={`Search ${what}`}
        className={input}
        value={find}
        onChange={(e) => setFind(e.target.value)}
      />
      <div role="group" aria-label="Kind" className="flex flex-wrap gap-2">
        {PICTURED.map((k) => (
          <Chip
            key={k}
            on={k === kind}
            onClick={() => {
              setKind(k);
              setPicked(null);
            }}
          >
            {KIND_LABEL[k]}
          </Chip>
        ))}
      </div>
      <AssetGrid
        label={KIND_LABEL[kind]}
        assets={shown}
        picked={picked?.id}
        onPick={(a) => {
          setPicked(a);
          setShot(0);
        }}
        sub={(a) =>
          a.latest.views.length ? `${a.latest.views.length + 1} pictures` : KIND_ONE[kind]
        }
      />
      {library.isPending && <Spinner label="Loading the library" />}
      {library.isSuccess && !shown.length && (
        <p className="m-0 text-muted">
          {q ? `No ${what} match “${find.trim()}”.` : `The library has no ${what} yet.`}
        </p>
      )}
      {picked && pictures.length > 1 && (
        <fieldset className="m-0 flex flex-wrap gap-3 border-0 p-0">
          <legend className="p-0 pb-1.5 text-[13px] text-muted">
            Which picture of {picked.name}?
          </legend>
          {pictures.map((p, i) => (
            <label
              key={i}
              className={`flex w-28 cursor-pointer flex-col gap-1 rounded-lg p-1 text-[13px] has-focus-visible:outline-2 has-focus-visible:outline-accent ${i === shot ? 'bg-accent/15 shadow-[0_0_0_2px_#b5abfc]' : 'hover:bg-white/5'}`}
            >
              <input
                type="radio"
                name="reference-picture"
                className="sr-only"
                checked={i === shot}
                onChange={() => setShot(i)}
              />
              <Pic
                src={p.url}
                alt=""
                data-no-zoom
                className="h-20 w-full rounded bg-[#1b1d2c] object-contain"
              />
              {p.name || LOOK_NAME}
            </label>
          ))}
        </fieldset>
      )}
      <div className="flex flex-wrap justify-end gap-3">
        <button type="button" className={btnQuiet} onClick={onClose}>
          Cancel
        </button>
        <button
          type="button"
          className={btnPrimary}
          disabled={!picked || !chosen || used}
          onClick={() =>
            picked &&
            chosen &&
            onPick({
              sha256: chosen.sha256,
              name: picked.name,
              asset_id: picked.id,
              picture: chosen.name,
              keep: '',
            })
          }
        >
          {!picked ? 'Pick one first' : used ? 'Already a reference' : `Use ${picked.name}`}
        </button>
      </div>
    </Modal>
  );
}
