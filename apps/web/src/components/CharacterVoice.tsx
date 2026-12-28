import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import type { Asset, AssetDetail } from '@studio/shared';
import { api } from '../api';
import { ErrorText, btnLink, btnPrimary, btnQuiet, select } from './ui';

const NOT_NAMES = new Set(['voice', 'audio', 'clip', 'sample', 'final', 'the', 'as', 'of', 'a']);
const wordsIn = (s: string) =>
  (s.toLowerCase().match(/\p{L}+/gu) ?? []).filter((w) => w.length > 1 && !NOT_NAMES.has(w));

/**
 * The voice whose name fits the character: every word of it is in theirs, so VOICE_june fits
 * June Mercer but VOICE_kai_child doesn't fit Kai Mercer. The fullest match wins.
 */
export function suggestVoice(name: string, voices: Asset[], taken: Set<string>): Asset | undefined {
  const theirs = new Set(wordsIn(name));
  return voices
    .map((v) => ({ v, words: wordsIn(v.name) }))
    .filter((x) => !taken.has(x.v.id) && x.words.length && x.words.every((w) => theirs.has(w)))
    .sort((x, y) => y.words.length - x.words.length)[0]?.v;
}

/** A character's own voice: pick one from the library or upload it, listen, then save it. */
export function CharacterVoice({ a, onChanged }: { a: AssetDetail; onChanged: () => void }) {
  const [choosing, setChoosing] = useState(false);
  const [picked, setPicked] = useState<string>();
  const library = useQuery({ queryKey: ['library', {}], queryFn: () => api.library() });
  const voices = (library.data ?? []).filter((x) => x.kind === 'voice');
  const taken = new Set(
    (library.data ?? []).flatMap((x) => (x.id !== a.id && x.voice ? x.voice.id : [])),
  );
  const guess = suggestVoice(a.name, voices, taken);
  const set = useMutation({
    mutationFn: (voice_id: string | null) => api.patchAsset(a.kind, a.id, { voice_id }),
    onSuccess: () => {
      setChoosing(false);
      setPicked(undefined);
      onChanged();
    },
  });
  const upload = useMutation({
    mutationFn: (f: File) => api.importAsset({ kind: 'voice' }, f),
    onSuccess: (r) => {
      setPicked(r.asset.id);
      onChanged();
    },
  });
  const chosenId = picked ?? (a.voice ? a.voice.id : guess?.id) ?? '';
  const chosen = voices.find((v) => v.id === chosenId);
  const first = a.name.split(/\s+/)[0];

  return (
    <section aria-label="Voice" className="flex flex-col gap-2.5">
      <h3 className="m-0 text-[15px] font-semibold">Voice</h3>
      {a.voice && !choosing ? (
        <>
          <span className="text-[13px] text-muted">{a.voice.name}</span>
          <audio
            controls
            src={a.voice.url}
            aria-label={`${a.name}’s voice`}
            className="h-10 w-full"
          />
          <div className="flex flex-wrap gap-2">
            <button type="button" className={btnQuiet} onClick={() => setChoosing(true)}>
              Change
            </button>
            <button
              type="button"
              className={btnLink}
              disabled={set.isPending}
              onClick={() => set.mutate(null)}
            >
              Unlink
            </button>
          </div>
        </>
      ) : (
        <>
          <p className="m-0 text-[13px] text-muted">
            {!a.voice && !picked && guess
              ? `${guess.name} looks like ${first}’s. Listen, then save it.`
              : `Pick a voice from the library or upload one, listen, then save it.`}
          </p>
          <select
            aria-label={`Voice for ${a.name}`}
            className={select}
            value={chosenId}
            onChange={(e) => setPicked(e.target.value)}
          >
            <option value="">No voice</option>
            {voices.map((v) => (
              <option key={v.id} value={v.id}>
                {v.name}
              </option>
            ))}
          </select>
          {chosen && (
            <audio
              controls
              src={chosen.latest.url}
              aria-label={chosen.name}
              className="h-10 w-full"
            />
          )}
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              className={btnPrimary}
              disabled={!chosen || chosen.id === a.voice?.id || set.isPending}
              onClick={() => chosen && set.mutate(chosen.id)}
            >
              Save as {first}’s voice
            </button>
            <label className={`${btnQuiet} cursor-pointer`}>
              {upload.isPending ? 'Uploading…' : 'Upload a voice'}
              <input
                type="file"
                accept="audio/*"
                className="sr-only"
                disabled={upload.isPending}
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  e.target.value = '';
                  if (f) upload.mutate(f);
                }}
              />
            </label>
            {choosing && (
              <button
                type="button"
                className={btnLink}
                onClick={() => {
                  setChoosing(false);
                  setPicked(undefined);
                }}
              >
                Cancel
              </button>
            )}
          </div>
        </>
      )}
      <ErrorText error={set.error ?? upload.error ?? library.error} />
    </section>
  );
}
