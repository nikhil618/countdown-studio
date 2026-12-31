import { useEffect, useRef, useState } from 'react';
import { FULL_SHEET, type BuildKind, type WordsCheck as Found } from '@studio/shared';
import { api } from '../api';
import { Spinner } from './Spinner';
import { ErrorText, btnLink, btnPrimary, btnQuiet } from './ui';

/** The picture an asset's words are held against: its full sheet, else its cover. */
export const wordsPicture = <P extends { name: string }>(pictures: P[]): P | undefined =>
  pictures.find((p) => p.name.trim().toLowerCase() === FULL_SHEET.toLowerCase()) ?? pictures[0];

type Options = {
  kind: BuildKind;
  name: string;
  words: string;
  /** The picture; without one there is nothing to check. */
  sha256?: string;
  /** What the picture was made from. It helps when the words are written from nothing. */
  about?: string;
  /** Check without being asked, once for each picture. */
  auto?: boolean;
  /** Takes the words the person chose, or the first ones when there were none. */
  onUse: (words: string) => void;
};
type Check = { sha256: string; words: string; found?: Found; error?: unknown };

const same = (a: { sha256?: string; words: string }, b: { sha256?: string; words: string }) =>
  a.sha256 === b.sha256 && a.words.trim() === b.words.trim();
const agrees = (c: Check) =>
  !!c.found && (!c.found.differences.length || c.found.suggestion.trim() === c.words.trim());

/**
 * Holds an asset's exact words against its picture. Empty words are filled in from the picture;
 * words that are there only change when the person says so.
 */
export function useWordsCheck({ kind, name, words, sha256, about, auto = false, onUse }: Options) {
  const [check, setCheck] = useState<Check>();
  /** Words the person, or the check, already settled for a picture. */
  const [settled, setSettled] = useState<{ sha256?: string; words: string }>();
  /** Save was pressed and goes on once the words are settled. */
  const [asking, setAsking] = useState(false);
  const wanted = useRef<(words: string) => void>(undefined);
  const now = useRef({ sha256, words, onUse });
  useEffect(() => {
    now.current = { sha256, words, onUse };
  });
  const turn = useRef(0);
  // Closing the page or the dialog calls off a save that still waits for the check.
  const open = useRef(true);
  useEffect(() => {
    open.current = true;
    return () => {
      open.current = false;
      wanted.current = undefined;
    };
  }, []);

  const settle = (chosen: string) => {
    const save = wanted.current;
    wanted.current = undefined;
    setAsking(false);
    setSettled({ sha256: now.current.sha256, words: chosen });
    if (save) save(chosen);
    else if (chosen !== now.current.words) now.current.onUse(chosen);
  };
  const run = async () => {
    if (!sha256) return;
    const mine = ++turn.current;
    const asked = { sha256, words };
    setCheck(asked);
    let done: Check;
    try {
      done = { ...asked, found: await api.checkWords({ kind, name, about, ...asked }) };
    } catch (error) {
      done = { ...asked, error: error ?? new Error('The check failed.') };
    }
    if (!open.current || turn.current !== mine) return;
    setCheck(done);
    if (!same(asked, now.current)) {
      // Changed meanwhile: the answer is about something else, so nothing is saved on it.
      wanted.current = undefined;
      setAsking(false);
    } else if (done.found && !words.trim()) settle(done.found.suggestion);
    else if (agrees(done)) settle(words);
  };

  const checked = useRef<string>(undefined);
  useEffect(() => {
    if (!auto || !sha256 || checked.current === sha256) return;
    checked.current = sha256;
    void run();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [auto, sha256]);

  const busy = !!check && check.sha256 === sha256 && !check.found && !check.error;
  return {
    check,
    settled,
    asking,
    busy,
    words,
    sha256,
    run,
    settle,
    /** Save was pressed and the check is still running. */
    waiting: asking && busy,
    /** Saves once the words are settled: at once if they already are. */
    beforeSave: (save: (words: string) => void) => {
      if (!sha256 || (settled && same(settled, { sha256, words }))) return save(words);
      wanted.current = save;
      setAsking(true);
      // One that is running, or its open question, is about these very words.
      if (check && !check.error && same(check, { sha256, words })) return;
      void run();
    },
    /** Keeps the person's words and puts the question away. */
    keep: () => {
      setCheck(undefined);
      settle(words);
    },
  };
}

/** What the check found, and the buttons that settle it. */
export function WordsCheckPanel({ c }: { c: ReturnType<typeof useWordsCheck> }) {
  const { check, words, sha256, asking } = c;
  // An answer about another picture says nothing about this one.
  const about = check && check.sha256 === sha256 ? check : undefined;
  const found = about?.found;
  const used = !!found && found.suggestion.trim() === words.trim();
  const differ = !!about?.words.trim() && !!found && !used && !agrees(about);
  const card = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (asking && (differ || about?.error)) card.current?.focus();
  }, [asking, differ, about?.error]);

  if (c.busy)
    return (
      <Spinner
        label={
          about?.words.trim()
            ? 'Comparing the words with the picture'
            : 'Writing the words from the picture'
        }
      />
    );
  return (
    <div ref={card} tabIndex={-1} className="flex flex-col gap-2 outline-none">
      {differ && (
        <div className="flex flex-col gap-2.5 rounded-lg border border-line p-3 text-[13px]">
          <span className="font-medium">The words and the picture differ</span>
          <ul className="m-0 flex list-none flex-col gap-2 p-0">
            {found.differences.map((d, i) => (
              <li key={i}>
                Picture: {d.picture}
                <br />
                <span className="text-muted">Words: {d.words || 'not mentioned'}</span>
              </li>
            ))}
          </ul>
          <span className="text-muted">Suggested words</span>
          <p className="m-0 whitespace-pre-wrap">{found.suggestion}</p>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className={asking ? btnPrimary : btnQuiet}
              onClick={() => c.settle(found.suggestion)}
            >
              {asking ? 'Use these words and save' : 'Use these words'}
            </button>
            <button type="button" className={asking ? btnQuiet : btnLink} onClick={c.keep}>
              {asking ? 'Save with mine' : 'Keep mine'}
            </button>
          </div>
        </div>
      )}
      {found && !differ && (used || same(about!, { sha256, words })) && (
        <p role="status" className="m-0 text-[13px] text-accent">
          {about!.words.trim()
            ? 'The words match the picture.'
            : 'Written from the picture. Change them if you like.'}
        </p>
      )}
      {!differ && !(found && (used || same(about!, { sha256, words }))) && (
        <div>
          <button
            type="button"
            className="min-h-9 text-left text-sm text-accent"
            onClick={() => void c.run()}
          >
            {words.trim()
              ? 'Check the words against the picture'
              : 'Write the words from the picture'}
          </button>
        </div>
      )}
      <ErrorText error={about?.error} />
      {asking && !!about?.error && (
        <div>
          <button type="button" className={btnQuiet} onClick={c.keep}>
            Save without checking
          </button>
        </div>
      )}
    </div>
  );
}

/** The check on its own, where the words are saved as soon as they change. */
export function WordsCheck(p: Options & { sha256: string }) {
  return <WordsCheckPanel c={useWordsCheck(p)} />;
}
