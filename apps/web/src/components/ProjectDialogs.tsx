import { useEffect, useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { FrameShape, type Project, type ProjectPattern } from '@studio/shared';
import { ApiError, api } from '../api';
import { useCurrent } from '../state';
import { PatternPicker } from './PatternPicker';
import { Chip, ErrorText, btnLink, btnPrimary, btnQuiet, field, label } from './ui';

/** A centered panel over the screen. Escape or the backdrop closes it. */
export function Modal({
  title,
  onClose,
  children,
}: {
  title: string;
  onClose: () => void;
  children: React.ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    box.current?.querySelector<HTMLElement>('input, textarea, button')?.focus();
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/60 px-4 py-10"
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div
        ref={box}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className="flex w-full max-w-[720px] flex-col gap-5 rounded-xl border border-line bg-[#232532] p-6 shadow-xl"
      >
        <h2 className="m-0 text-xl font-semibold">{title}</h2>
        {children}
      </div>
    </div>
  );
}

/** Change a project's name, story, direction and frame shape. */
export function EditProjectDialog({ project, onClose }: { project: Project; onClose: () => void }) {
  const qc = useQueryClient();
  const [name, setName] = useState(project.name);
  const [story, setStory] = useState(project.story);
  const [direction, setDirection] = useState(project.direction);
  const [shape, setShape] = useState<FrameShape>(project.frame_shape);
  const [pattern, setPattern] = useState<ProjectPattern>(project.pattern);
  const save = useMutation({
    mutationFn: () =>
      api.patchProject(project.id, {
        expected_revision: project.revision,
        ...(name.trim() !== project.name && { name: name.trim() }),
        ...(story !== project.story && { story }),
        ...(direction !== project.direction && { direction }),
        ...(shape !== project.frame_shape && { frame_shape: shape }),
        ...(pattern !== project.pattern && { pattern }),
      }),
    onSuccess: (d) => {
      qc.setQueryData(['project', project.id], d);
      void qc.invalidateQueries({ queryKey: ['projects'] });
      void qc.invalidateQueries({ queryKey: ['project', project.id] });
      onClose();
    },
  });
  const stale = save.error instanceof ApiError && save.error.code === 'STALE_REVISION';
  const changed =
    name.trim() !== project.name ||
    story !== project.story ||
    direction !== project.direction ||
    shape !== project.frame_shape ||
    pattern !== project.pattern;

  return (
    <Modal title="Edit project" onClose={onClose}>
      <form
        className="flex flex-col gap-5"
        onSubmit={(e) => {
          e.preventDefault();
          if (changed && name.trim()) save.mutate();
        }}
      >
        <label className={label}>
          Name
          <input
            className={`${field} text-[17px]`}
            value={name}
            maxLength={200}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <label className={label}>
          Story
          <textarea
            className={`${field} min-h-48`}
            value={story}
            onChange={(e) => setStory(e.target.value)}
          />
        </label>
        <div className="flex flex-col gap-2">
          <PatternPicker value={pattern} onChange={setPattern} />
          {pattern !== project.pattern && project.counts.shots > 0 && (
            <p className="m-0 text-[13px] text-muted">
              Shots you have stay as they are. New ones follow this.
            </p>
          )}
        </div>
        <label className={label}>
          Direction: how every shot should look and feel
          <textarea
            className={`${field} min-h-24`}
            value={direction}
            onChange={(e) => setDirection(e.target.value)}
          />
        </label>
        <div className="flex flex-col gap-2">
          <span className="text-[13px] text-muted">Frame shape</span>
          <div aria-label="Frame shape" role="group" className="flex flex-wrap gap-2">
            {FrameShape.options.map((s) => (
              <Chip key={s} on={shape === s} onClick={() => setShape(s)}>
                {s}
              </Chip>
            ))}
          </div>
          {shape !== project.frame_shape && project.counts.rendered > 0 && (
            <p className="m-0 text-[13px] text-warn">
              Shots already rendered keep their old shape. New renders use {shape}.
            </p>
          )}
        </div>
        {stale ? (
          <p role="alert" className="m-0 text-sm text-warn">
            This project changed since you opened it (maybe the Director edited it). Close and open
            Edit again to see the latest, then make your change.
          </p>
        ) : (
          <ErrorText error={save.error} />
        )}
        <div className="flex flex-wrap justify-end gap-3">
          <button type="button" className={btnLink} onClick={onClose}>
            Cancel
          </button>
          <button
            type="submit"
            className={btnPrimary}
            disabled={!changed || !name.trim() || save.isPending || stale}
          >
            {save.isPending ? 'Saving…' : 'Save changes'}
          </button>
        </div>
      </form>
    </Modal>
  );
}

/** Delete a project for good. The person types its name to confirm. */
export function DeleteProjectDialog({
  project,
  onClose,
}: {
  project: Project;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const { projectId, setProject } = useCurrent();
  const [typed, setTyped] = useState('');
  const remove = useMutation({
    mutationFn: () => api.deleteProject(project.id, typed),
    onSuccess: () => {
      if (projectId === project.id) setProject(undefined);
      qc.removeQueries({ queryKey: ['project', project.id] });
      void qc.invalidateQueries({ queryKey: ['projects'] });
      void qc.invalidateQueries({ queryKey: ['problems'] });
      void qc.invalidateQueries({ queryKey: ['library'] });
      void qc.invalidateQueries({ queryKey: ['asset'] });
      onClose();
    },
  });
  const ok = typed.trim() === project.name;
  const { shots, rendered } = project.counts;

  return (
    <Modal title={`Delete ${project.name}?`} onClose={onClose}>
      <form
        className="flex flex-col gap-5"
        onSubmit={(e) => {
          e.preventDefault();
          if (ok) remove.mutate();
        }}
      >
        <p className="m-0 text-[15px] text-ink">
          This deletes the project for good, along with{' '}
          {shots > 0 &&
            `its ${shots} shot${shots === 1 ? '' : 's'}${rendered ? ` and ${rendered} rendered take${rendered === 1 ? '' : 's'}` : ''}, `}
          its batches, the Director chat and its problems. Characters, places and other references
          stay in your library.
        </p>
        <label className={label}>
          Type {project.name} to confirm
          <input
            className={field}
            value={typed}
            autoComplete="off"
            onChange={(e) => setTyped(e.target.value)}
          />
        </label>
        <ErrorText error={remove.error} />
        <div className="flex flex-wrap justify-end gap-3">
          <button type="button" className={btnQuiet} onClick={onClose}>
            Keep it
          </button>
          <button
            type="submit"
            disabled={!ok || remove.isPending}
            className={`${btnPrimary} bg-warn!`}
          >
            {remove.isPending ? 'Deleting…' : 'Delete project'}
          </button>
        </div>
      </form>
    </Modal>
  );
}
