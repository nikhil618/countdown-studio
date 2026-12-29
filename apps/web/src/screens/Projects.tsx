import { useState } from 'react';
import { useMutation, useQuery, useQueries, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import type { Project } from '@studio/shared';
import { api } from '../api';
import { useCurrent } from '../state';
import {
  ErrorText,
  Filmstrip,
  btnLink,
  btnPrimary,
  btnQuiet,
  stripShowsParts,
} from '../components/ui';
import { DeleteProjectDialog, EditProjectDialog } from '../components/ProjectDialogs';
import { Spinner } from '../components/Spinner';

function countLine(c: { shots: number; rendered: number }) {
  if (c.shots === 0) return 'No shots yet';
  return `${c.shots} shot${c.shots === 1 ? '' : 's'}, ${c.rendered} rendered`;
}

export function ProjectsScreen() {
  const { projectId, setProject } = useCurrent();
  const list = useQuery({ queryKey: ['projects'], queryFn: api.projects });
  const projects = (list.data ?? []).filter((p) => !p.archived_at);
  const archived = (list.data ?? []).filter((p) => p.archived_at);
  const currentId = projects.some((p) => p.id === projectId) ? projectId : projects[0]?.id;
  // Each card shows its project's strip, so load the details.
  const details = useQueries({
    queries: projects.map((p) => ({
      queryKey: ['project', p.id],
      queryFn: () => api.project(p.id),
    })),
  });
  const detailOf = (id: string) => details.find((d) => d.data?.project.id === id)?.data;
  const now = currentId ? detailOf(currentId) : undefined;
  const [dialog, setDialog] = useState<'edit' | 'delete' | null>(null);
  const close = () => setDialog(null);
  // The first project is shown when none is open yet, so going on with it has to open it.
  const open = () => now && setProject(now.project.id);
  const archive = useArchive();

  return (
    <main className="mx-auto flex w-full max-w-[1560px] flex-col gap-12 px-6 py-10">
      <ErrorText error={list.error} />
      {list.isPending && <Spinner label="Loading projects" />}
      {now && (
        <section aria-label="Continue" className="flex flex-col gap-4">
          <div className="flex flex-wrap items-end justify-between gap-6">
            <div className="flex flex-col gap-3">
              <h1 className="m-0 text-[44px] leading-tight font-semibold">{now.project.name}</h1>
              <p className="m-0 text-[17px] text-muted">
                {countLine(now.project.counts)}
                {now.parts.length > 0 &&
                  ` in ${now.parts.length} part${now.parts.length === 1 ? '' : 's'}`}
                .
              </p>
            </div>
            <div className="flex flex-wrap gap-3">
              <Link to="/direct" className={btnPrimary} onClick={open}>
                Keep directing
              </Link>
              <Link to="/render" className={btnQuiet} onClick={open}>
                See the batch
              </Link>
              <button type="button" className={btnQuiet} onClick={() => setDialog('edit')}>
                Edit
              </button>
              <button
                type="button"
                className={btnQuiet}
                disabled={archive.isPending}
                onClick={() => archive.mutate({ id: now.project.id, archived: true })}
              >
                {archive.isPending ? 'Archiving…' : 'Archive'}
              </button>
              <button
                type="button"
                className={`${btnLink} text-warn!`}
                onClick={() => setDialog('delete')}
              >
                Delete
              </button>
            </div>
          </div>
          {archive.variables?.id === now.project.id && <ErrorText error={archive.error} />}
          <Filmstrip shots={now.shots} height="h-16" />
          <p className="m-0 text-[13px] text-muted">
            {stripShowsParts(now.shots)
              ? 'Each block is a part of the film. It fills up as its shots are rendered.'
              : 'Outlined frames are planned, filled ones are rendered.'}
          </p>
          {dialog === 'edit' && <EditProjectDialog project={now.project} onClose={close} />}
          {dialog === 'delete' && <DeleteProjectDialog project={now.project} onClose={close} />}
        </section>
      )}

      <section aria-label="All projects" className="flex flex-col gap-4">
        <div className="flex items-center justify-between gap-4">
          <h2 className="m-0 text-xl font-semibold">
            {list.data?.length ? 'All projects' : 'Start your first project'}
          </h2>
          <div className="flex flex-wrap gap-3">
            <Link to="/projects/import" className={btnQuiet}>
              Import a project
            </Link>
            <Link to="/projects/new" className={btnQuiet}>
              New project
            </Link>
          </div>
        </div>
        <div className="grid grid-cols-[repeat(auto-fill,minmax(min(320px,100%),1fr))] gap-4">
          {projects.map((p) => {
            const d = detailOf(p.id);
            const on = p.id === currentId;
            return (
              <button
                key={p.id}
                type="button"
                aria-pressed={on}
                onClick={() => setProject(p.id)}
                className={`flex flex-col gap-4 rounded-xl border p-4 text-left ${on ? 'border-accent' : 'border-line hover:border-muted'}`}
              >
                <Filmstrip shots={d?.shots ?? []} />
                <span className="text-[17px] text-ink">
                  {p.name}
                  <br />
                  <span className="text-[13px] text-muted">{countLine(p.counts)}</span>
                </span>
              </button>
            );
          })}
          <Link
            to="/projects/new"
            className="flex min-h-32 items-center justify-center rounded-xl border border-dashed border-line p-4 text-[15px]"
          >
            Start another one and reuse your library
          </Link>
        </div>
      </section>

      {archived.length > 0 && <Archived list={archived} />}
    </main>
  );
}

function useArchive() {
  const qc = useQueryClient();
  const { projectId, setProject } = useCurrent();
  return useMutation({
    mutationFn: (b: { id: string; archived: boolean }) => api.archiveProject(b.id, b.archived),
    onSuccess: (d, b) => {
      if (b.archived && projectId === b.id) setProject(undefined);
      if (!b.archived) setProject(b.id);
      qc.setQueryData(['project', b.id], d);
      // The library says which projects use an asset, and lists storyboards.
      for (const key of ['projects', 'library', 'asset'])
        void qc.invalidateQueries({ queryKey: [key] });
    },
  });
}

/** Projects put away: nothing in them is lost, and they can come back. */
function Archived({ list }: { list: Project[] }) {
  const archive = useArchive();
  const [deleting, setDeleting] = useState<Project | null>(null);
  return (
    <details aria-label="Archived projects" className="flex flex-col gap-4">
      <summary className="min-h-11 cursor-pointer content-center text-[15px] text-muted">
        Archived projects ({list.length})
      </summary>
      <p className="m-0 mb-3 text-[13px] text-muted">
        Shots and takes are kept. Library assets that only archived projects use can be removed.
      </p>
      <ul className="m-0 flex list-none flex-col gap-2 p-0">
        {list.map((p) => (
          <li
            key={p.id}
            className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line px-4 py-2"
          >
            <span className="text-[15px]">
              {p.name}
              <br />
              <span className="text-[13px] text-muted">{countLine(p.counts)}</span>
            </span>
            <span className="flex flex-wrap gap-3">
              <button
                type="button"
                aria-label={`Bring back ${p.name}`}
                className={btnQuiet}
                disabled={archive.isPending}
                onClick={() => archive.mutate({ id: p.id, archived: false })}
              >
                Bring back
              </button>
              <button
                type="button"
                aria-label={`Delete ${p.name}`}
                className={`${btnLink} text-warn!`}
                onClick={() => setDeleting(p)}
              >
                Delete
              </button>
            </span>
          </li>
        ))}
      </ul>
      <ErrorText error={archive.error} />
      {deleting && <DeleteProjectDialog project={deleting} onClose={() => setDeleting(null)} />}
    </details>
  );
}
