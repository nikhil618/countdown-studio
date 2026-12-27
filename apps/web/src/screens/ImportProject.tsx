import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import {
  importSkip,
  isSystemFile,
  MAX_IMPORT_FILES,
  SHOT_LIST_TEMPLATE,
  type ImportFile,
  type ImportSkipped,
} from '@studio/shared';
import { api } from '../api';
import { ImportReview } from '../components/ImportReview';
import { Spinner } from '../components/Spinner';
import { ErrorText, btnLink, btnPrimary, btnQuiet } from '../components/ui';

const AT_ONCE = 3;

/** Uploads the folder's files, a few at a time, and starts a draft from them. */
async function sendFolder(files: File[], onDone: (n: number, of: number) => void) {
  // "Night market/props/lamp.png": the first part is the folder itself.
  const rel = (f: File) => f.webkitRelativePath || f.name;
  const folder = files[0]?.webkitRelativePath.split('/')[0] ?? '';
  const skipped: ImportSkipped[] = [];
  const wanted: { path: string; file: File }[] = [];
  for (const file of files) {
    const path = folder ? rel(file).slice(folder.length + 1) : rel(file);
    if (isSystemFile(path)) continue;
    const reason = importSkip(path, file.size);
    if (reason) skipped.push({ path, reason });
    else wanted.push({ path, file });
  }
  if (!wanted.length)
    throw new Error(
      'There is nothing in it the studio can read. See the list of file types below.',
    );
  if (wanted.length > MAX_IMPORT_FILES)
    throw new Error(
      `It has ${wanted.length.toLocaleString('en-US')} files. An import takes up to ${MAX_IMPORT_FILES.toLocaleString('en-US')}, so pick a smaller folder.`,
    );
  const sent: ImportFile[] = [];
  let next = 0;
  onDone(0, wanted.length);
  const worker = async () => {
    while (next < wanted.length) {
      const { path, file } = wanted[next++]!;
      const { sha256 } = await api.uploadImportFile(file);
      sent.push({ path, sha256 });
      onDone(sent.length, wanted.length);
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, worker));
  return api.startImport({ folder, files: sent, skipped: skipped.slice(0, 5000) });
}

function saveTemplate() {
  const url = URL.createObjectURL(new Blob([SHOT_LIST_TEMPLATE], { type: 'text/csv' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = 'shot list.csv';
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const READS = [
  ['Script or story', '.txt, .md or .fountain'],
  ['Shot list', '.csv or .json, with a heading over each column'],
  [
    'Pictures',
    'PNG, JPEG, WEBP or GIF, best in folders named characters, places, props and costumes',
  ],
  ['Voices and music', 'WAV, MP3, FLAC, OGG or M4A, in folders named voices and music'],
  ['Look of the film', 'look.txt or look.md'],
] as const;

export function ImportProjectScreen() {
  const { draft } = useSearch({ strict: false }) as { draft?: string };
  return draft ? <Review key={draft} id={draft} /> : <Pick />;
}

function Review({ id }: { id: string }) {
  const draft = useQuery({
    queryKey: ['import', id],
    queryFn: () => api.importDraft(id),
    // The page holds the changes from here on.
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  if (draft.data) return <ImportReview start={draft.data} />;
  return (
    <main className="mx-auto flex w-full max-w-[1560px] flex-col gap-4 px-6 py-10">
      {draft.error ? (
        <>
          <ErrorText error={draft.error} />
          <Link to="/projects/import" className={`${btnQuiet} self-start`}>
            Import a folder
          </Link>
        </>
      ) : (
        <Spinner label="Opening the import" />
      )}
    </main>
  );
}

function Pick() {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const picker = useRef<HTMLInputElement>(null);
  const [progress, setProgress] = useState<{ n: number; of: number } | null>(null);
  const open = useQuery({ queryKey: ['imports'], queryFn: api.imports });
  const send = useMutation({
    mutationFn: (files: File[]) => sendFolder(files, (n, of) => setProgress({ n, of })),
    onSuccess: (d) => {
      void qc.invalidateQueries({ queryKey: ['imports'] });
      void navigate({ to: '/projects/import', search: { draft: d.id } });
    },
    onSettled: () => setProgress(null),
  });
  const discard = useMutation({
    mutationFn: api.deleteImport,
    onSettled: () => qc.invalidateQueries({ queryKey: ['imports'] }),
  });
  // React has no typed prop for picking a whole folder.
  useEffect(() => picker.current?.setAttribute('webkitdirectory', ''), []);

  return (
    <main className="mx-auto flex w-full max-w-[860px] flex-col gap-8 px-6 py-10">
      <div className="flex flex-col gap-3">
        <h1 className="m-0 text-2xl font-semibold">Import a project</h1>
        <p className="m-0 text-[15px] text-muted">
          Pick a folder with work you made outside the studio. You check what was found before
          anything is created, and nothing renders.
        </p>
      </div>
      <div className="flex flex-col items-start gap-3">
        <input
          ref={picker}
          type="file"
          multiple
          hidden
          aria-label="Folder to import"
          onChange={(e) => {
            const files = [...(e.target.files ?? [])];
            e.target.value = '';
            if (files.length) send.mutate(files);
          }}
        />
        <button
          type="button"
          className={btnPrimary}
          disabled={send.isPending}
          onClick={() => picker.current?.click()}
        >
          Choose a folder
        </button>
        {send.isPending && (
          <Spinner
            label={
              progress && progress.n < progress.of
                ? `Reading ${progress.n} of ${progress.of} files`
                : 'Sorting what was found'
            }
          />
        )}
        <p className="m-0 text-[13px] text-muted">
          Your browser may ask if you want to upload the files. They only go to the studio on this
          computer.
        </p>
        <ErrorText error={send.error} />
      </div>

      {!!open.data?.length && (
        <section aria-label="Imports you started" className="flex flex-col gap-3">
          <h2 className="m-0 text-[15px] font-semibold">Imports you started</h2>
          {open.data.map((d) => (
            <div
              key={d.id}
              className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line px-4 py-2"
            >
              <span className="text-[15px]">
                {d.name}
                <span className="block text-[13px] text-muted">
                  {d.shots} shots, {d.items} pictures and sounds
                </span>
              </span>
              <span className="flex gap-2">
                <Link to="/projects/import" search={{ draft: d.id }} className={btnQuiet}>
                  Continue
                </Link>
                <button
                  type="button"
                  className={btnLink}
                  aria-label={`Discard ${d.name}`}
                  disabled={discard.isPending}
                  onClick={() => discard.mutate(d.id)}
                >
                  Discard
                </button>
              </span>
            </div>
          ))}
          <ErrorText error={discard.error} />
        </section>
      )}

      <section aria-label="What it reads" className="flex flex-col gap-3">
        <h2 className="m-0 text-[15px] font-semibold">What it reads</h2>
        <dl className="m-0 grid grid-cols-[minmax(120px,auto)_1fr] gap-x-6 gap-y-2 text-sm">
          {READS.map(([what, how]) => (
            <div key={what} className="contents">
              <dt>{what}</dt>
              <dd className="m-0 text-muted">{how}</dd>
            </div>
          ))}
        </dl>
        <p className="m-0 text-[13px] text-muted">
          Name more pictures of the same thing like “Kai - side.png”, or put them in a folder called
          Kai. No shot list? The Director can break the story into shots afterwards.
        </p>
        <button type="button" className={`${btnQuiet} self-start`} onClick={saveTemplate}>
          Download a shot list template
        </button>
      </section>
    </main>
  );
}
