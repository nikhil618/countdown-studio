import { useEffect, useRef } from 'react';
import { useMutation } from '@tanstack/react-query';
import { FULL_SHEET, type BuildKind } from '@studio/shared';
import { api } from '../api';
import { Spinner } from './Spinner';
import { ErrorText, btnLink, btnQuiet } from './ui';

/** The picture an asset's words are held against: its full sheet, else its cover. */
export const wordsPicture = <P extends { name: string }>(pictures: P[]): P | undefined =>
  pictures.find((p) => p.name.trim().toLowerCase() === FULL_SHEET.toLowerCase()) ?? pictures[0];

/** Compares the exact words with the picture. The words only change when the person says so. */
export function WordsCheck({
  kind,
  name,
  words,
  sha256,
  auto = false,
  onUse,
}: {
  kind: BuildKind;
  name: string;
  words: string;
  sha256: string;
  /** Check without being asked, once for each picture. */
  auto?: boolean;
  onUse: (words: string) => void;
}) {
  const check = useMutation({
    mutationFn: (body: { words: string; sha256: string }) =>
      api.checkWords({ kind, name, ...body }),
  });
  const checked = useRef<string>(undefined);
  useEffect(() => {
    if (!auto || checked.current === sha256) return;
    checked.current = sha256;
    check.mutate({ words, sha256 });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [auto, sha256]);

  // An answer about another picture says nothing about this one.
  const about = check.variables?.sha256 === sha256;
  const found = about ? check.data : undefined;
  const used = !!found && found.suggestion.trim() === words.trim();
  if (about && check.isPending) return <Spinner label="Comparing the words with the picture" />;
  return (
    <div className="flex flex-col gap-2">
      {found && !used && found.differences.length > 0 && (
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
            <button type="button" className={btnQuiet} onClick={() => onUse(found.suggestion)}>
              Use these words
            </button>
            <button type="button" className={btnLink} onClick={() => check.reset()}>
              Keep mine
            </button>
          </div>
        </div>
      )}
      {found && (used || !found.differences.length) && (
        <p role="status" className="m-0 text-[13px] text-accent">
          The words match the picture.
        </p>
      )}
      {!found && (
        <div>
          <button
            type="button"
            className="min-h-9 text-left text-sm text-accent disabled:opacity-45"
            disabled={!words.trim()}
            onClick={() => check.mutate({ words, sha256 })}
          >
            Check the words against the picture
          </button>
        </div>
      )}
      {about && <ErrorText error={check.error} />}
    </div>
  );
}
