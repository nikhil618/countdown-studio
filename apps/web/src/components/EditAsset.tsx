import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import {
  FULL_SHEET,
  LOOK_NAME,
  MAX_ASSET_PICTURES,
  type AssetDetail,
  type AssetVersion,
  type BuildKind,
} from '@studio/shared';
import { api } from '../api';
import { Modal } from './ProjectDialogs';
import { Pic } from './Pic';
import { WordsCheckPanel, useWordsCheck, wordsPicture } from './WordsCheck';
import { ErrorText, btnLink, btnPrimary, btnQuiet, field, input, label } from './ui';

const IMAGES = 'image/png,image/jpeg,image/webp,image/gif';
const plain = (s: string) => s.trim().toLowerCase();
const isSheet = (p: { name: string }) => plain(p.name) === plain(FULL_SHEET);

type Picture = { key: string; name: string; sha256: string; url: string; words?: string };

/** A version's pictures, cover first. */
const picturesOf = (v: AssetVersion): Picture[] =>
  [{ name: v.cover || LOOK_NAME, sha256: v.sha256, url: v.url }, ...v.views].map((p, i) => ({
    ...p,
    key: `${i}`,
  }));

/** Which of the projects using an asset move to the saved version. All of them, to start with. */
function useProjectTicks(a: AssetDetail) {
  const projects = useQuery({ queryKey: ['projects'], queryFn: api.projects });
  const [left, setLeft] = useState<string[]>([]);
  // Archived projects stay as they were.
  const ids = a.projects
    .map((p) => p.project_id)
    .filter((id) => !projects.data?.find((p) => p.id === id)?.archived_at);
  return {
    chosen: ids.filter((id) => !left.includes(id)),
    ticks: ids.length > 0 && (
      <fieldset className="m-0 flex flex-col gap-1 border-0 p-0">
        <legend className="p-0 text-[13px] text-muted">Use it in</legend>
        {ids.map((id) => (
          <label key={id} className="flex min-h-9 items-center gap-3 text-sm">
            <input
              type="checkbox"
              className="size-[18px] flex-none accent-accent"
              checked={!left.includes(id)}
              onChange={(e) =>
                setLeft((x) => (e.target.checked ? x.filter((y) => y !== id) : [...x, id]))
              }
            />
            {projects.data?.find((p) => p.id === id)?.name ?? 'A project'}
          </label>
        ))}
        <span className="text-[13px] text-muted">
          Projects you untick keep the version they have. Finished takes never change.
        </span>
      </fieldset>
    ),
  };
}

/** Changes an asset's pictures, cover and words, and saves them as its next version. */
export function EditAssetDialog({
  a,
  onClose,
  onSaved,
}: {
  a: AssetDetail;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [pictures, setPictures] = useState(() => picturesOf(a.latest));
  const [cover, setCover] = useState(pictures[0]!.key);
  const [words, setWords] = useState(a.exact_words);
  const { chosen, ticks } = useProjectTicks(a);

  const uploading = useMutation({
    mutationFn: (x: { file: File; replaces?: string }) => api.uploadPicture(x.file),
    onSuccess: (up, x) =>
      setPictures((ps) => {
        if (x.replaces)
          return ps.map((p) =>
            p.key === x.replaces ? { ...p, sha256: up.sha256, url: up.url } : p,
          );
        const base = up.filename.replace(/\.[^.]+$/, '').slice(0, 56) || 'Picture';
        let name = base;
        for (let n = 2; ps.some((p) => plain(p.name) === plain(name)); n++) name = `${base} ${n}`;
        return [...ps, { key: `new-${name}-${up.sha256}`, name, sha256: up.sha256, url: up.url }];
      }),
  });
  const ordered = [
    ...pictures.filter((p) => p.key === cover),
    ...pictures.filter((p) => p.key !== cover),
  ];
  const save = useMutation({
    mutationFn: (exact_words: string) =>
      api.editAsset(a.kind, a.id, {
        base_version: a.current_version,
        pictures: ordered.map((p) => ({
          name: p.name.trim(),
          sha256: p.sha256,
          ...(p.words !== undefined && { words: p.words.trim() }),
        })),
        exact_words,
        project_ids: chosen,
      }),
    onSuccess: () => {
      onSaved();
      onClose();
    },
  });

  const id = (ps: { name: string; sha256: string }[]) =>
    ps.map((p) => `${p.name.trim()} ${p.sha256}`).join('\n');
  const was = picturesOf(a.latest);
  const newPictures = id(ordered) !== id(was);
  const wordsOf = (ps: Picture[]) => ps.map((p) => p.words?.trim() ?? '').join('\n');
  const newWords = words !== a.exact_words || wordsOf(ordered) !== wordsOf(was);
  const names = pictures.map((p) => plain(p.name));
  const problem = names.some((n) => !n)
    ? 'Give every picture a name.'
    : new Set(names).size < names.length
      ? 'Give each picture its own name.'
      : null;
  const next = Math.max(...a.versions.map((v) => v.version)) + 1;
  const sheet = pictures.find(isSheet);
  const read = wordsPicture(ordered)!;
  const pictured = (['character', 'scene', 'prop'] as string[]).includes(a.kind);
  const otherPicture = read.sha256 !== wordsPicture(was)!.sha256;
  const check = useWordsCheck({
    kind: a.kind as BuildKind,
    name: a.name,
    words,
    sha256: pictured ? read.sha256 : undefined,
    about: a.notes,
    auto: otherPicture,
    onUse: setWords,
  });
  const saveWith = (w: string) => {
    setWords(w);
    save.mutate(w);
  };
  const change = (key: string, to: Partial<Picture>) =>
    setPictures((ps) => ps.map((p) => (p.key === key ? { ...p, ...to } : p)));
  const pick = (replaces?: string) => (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (file) uploading.mutate({ file, replaces });
  };

  return (
    <Modal title={`Edit ${a.name}`} onClose={onClose}>
      {sheet && pictures.length > 1 && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <button
            type="button"
            className={btnQuiet}
            onClick={() => {
              setPictures([sheet]);
              setCover(sheet.key);
            }}
          >
            Keep only the full sheet
          </button>
          <span className="text-[13px] text-muted">
            It becomes the cover, and the other pictures go.
          </span>
        </div>
      )}
      <div
        role="group"
        aria-label="Pictures"
        className="grid grid-cols-[repeat(auto-fill,minmax(min(200px,100%),1fr))] gap-4"
      >
        {pictures.map((p) => (
          <div
            key={p.key}
            className={`flex flex-col gap-2 rounded-lg border p-2.5 ${p.key === cover ? 'border-accent' : 'border-line'}`}
          >
            <Pic
              src={p.url}
              alt={p.name}
              className="aspect-[4/3] w-full rounded bg-[#1b1d2c] object-contain"
            />
            <input
              aria-label={`Name of ${p.name || 'this picture'}`}
              className={`${input} min-h-9 px-2.5 text-sm`}
              value={p.name}
              maxLength={60}
              onChange={(e) => change(p.key, { name: e.target.value })}
            />
            <label className="flex min-h-9 items-center gap-2.5 text-sm">
              <input
                type="radio"
                name="cover"
                className="size-[18px] flex-none accent-accent"
                checked={p.key === cover}
                onChange={() => setCover(p.key)}
              />
              Cover
            </label>
            {p.key !== cover && !isSheet(p) && (
              <textarea
                aria-label={`Exact words for shots that use ${p.name || 'this picture'}`}
                className={`${field} min-h-16 px-2.5 py-2 text-[13px]`}
                value={p.words ?? ''}
                maxLength={10_000}
                placeholder="Its own words, if the usual ones don’t fit it"
                onChange={(e) => change(p.key, { words: e.target.value })}
              />
            )}
            <div className="flex flex-wrap gap-x-4">
              <label className="inline-flex min-h-9 cursor-pointer items-center text-sm text-accent has-focus-visible:outline-2 has-focus-visible:outline-accent">
                Replace
                <input
                  type="file"
                  aria-label={`Replace ${p.name}`}
                  accept={IMAGES}
                  className="sr-only"
                  onChange={pick(p.key)}
                />
              </label>
              {pictures.length > 1 && (
                <button
                  type="button"
                  aria-label={`Remove ${p.name}`}
                  className="min-h-9 text-sm text-accent"
                  onClick={() => {
                    const rest = pictures.filter((x) => x.key !== p.key);
                    setPictures(rest);
                    if (p.key === cover) setCover(wordsPicture(rest)!.key);
                  }}
                >
                  Remove
                </button>
              )}
            </div>
          </div>
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-3">
        {pictures.length < MAX_ASSET_PICTURES && (
          <label className={`${btnQuiet} cursor-pointer`}>
            {uploading.isPending ? 'Uploading…' : 'Add a picture'}
            <input type="file" accept={IMAGES} className="sr-only" onChange={pick()} />
          </label>
        )}
        <span className="flex-[1_1_240px] text-[13px] text-muted">
          {sheet ? 'Shots send the full sheet' : 'Shots send the cover'}
          {pictures.length > 1 ? ', unless you pick another picture for a shot on Direct.' : '.'}
        </span>
      </div>
      <ErrorText error={uploading.error} />
      <label className={label}>
        Exact words used in every prompt
        <textarea
          className={`${field} min-h-28`}
          value={words}
          onChange={(e) => setWords(e.target.value)}
        />
      </label>
      {pictured && <WordsCheckPanel c={check} />}
      {newPictures && ticks}
      {problem && <p className="m-0 text-sm text-warn">{problem}</p>}
      <ErrorText error={save.error} />
      <div className="flex flex-wrap justify-end gap-3">
        <button type="button" className={btnLink} onClick={onClose}>
          Cancel
        </button>
        <button
          type="button"
          className={btnPrimary}
          disabled={
            !!problem ||
            uploading.isPending ||
            save.isPending ||
            check.waiting ||
            (!newPictures && !newWords)
          }
          onClick={() =>
            // Words and picture that both stay as they were need no check.
            otherPicture || words !== a.exact_words || !words.trim()
              ? check.beforeSave(saveWith)
              : save.mutate(words)
          }
        >
          {check.waiting
            ? 'Checking the words…'
            : newPictures
              ? `Save as version ${next}`
              : 'Save the words'}
        </button>
      </div>
    </Modal>
  );
}

/** Every version an asset has had, any of which can be made the current one again. */
export function Versions({ a, onChanged }: { a: AssetDetail; onChanged: () => void }) {
  const [asking, setAsking] = useState<number>();
  const { chosen, ticks } = useProjectTicks(a);
  const use = useMutation({
    mutationFn: (version: number) => api.useVersion(a.kind, a.id, { version, project_ids: chosen }),
    onSuccess: () => {
      setAsking(undefined);
      onChanged();
    },
  });
  const audio = a.kind === 'voice' || a.kind === 'music';
  return (
    <details className="flex flex-col gap-3">
      <summary className="min-h-9 cursor-pointer text-[15px] font-semibold">
        {a.versions.length} versions
      </summary>
      <ul className="m-0 flex list-none flex-col gap-3 p-0 pt-2">
        {[...a.versions]
          .sort((x, y) => y.version - x.version)
          .map((v) => (
            <li key={v.version} className="flex flex-col gap-2">
              <div className="flex items-center gap-3">
                {audio ? (
                  <audio
                    controls
                    src={v.url}
                    aria-label={`Version ${v.version}`}
                    className="h-9 w-40"
                  />
                ) : (
                  <Pic
                    src={v.url}
                    alt={`Version ${v.version}`}
                    className="h-14 w-20 flex-none rounded bg-[#1b1d2c] object-contain"
                  />
                )}
                <span className="text-sm">
                  Version {v.version}
                  <br />
                  <span className="text-[13px] text-muted">
                    {new Date(v.created_at).toLocaleDateString()}
                    {v.views.length > 0 && `, ${v.views.length + 1} pictures`}
                  </span>
                </span>
                {v.version === a.current_version ? (
                  <span className="ml-auto text-[13px] text-accent">Current</span>
                ) : (
                  asking !== v.version && (
                    <button
                      type="button"
                      className={`${btnLink} ml-auto flex-none px-2`}
                      aria-label={`Use version ${v.version}`}
                      onClick={() => setAsking(v.version)}
                    >
                      Use this one
                    </button>
                  )
                )}
              </div>
              {asking === v.version && (
                <div className="flex flex-col gap-3 rounded-lg border border-line p-3">
                  {ticks}
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      className={btnPrimary}
                      disabled={use.isPending}
                      onClick={() => use.mutate(v.version)}
                    >
                      Go back to version {v.version}
                    </button>
                    <button type="button" className={btnLink} onClick={() => setAsking(undefined)}>
                      Cancel
                    </button>
                  </div>
                  <ErrorText error={use.error} />
                </div>
              )}
            </li>
          ))}
      </ul>
    </details>
  );
}
