import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import {
  ACTIVE_JOB_STATUSES,
  FILM_FPS,
  NEEDS_NEW_PROMPT,
  SIZE_PRESETS,
  isOldLayout,
  joinPromptSections,
  sectionsFor,
  type Job,
  type Preflight,
  type Shot,
  type TakeUpscale,
  upscaleSize,
  usualSize,
} from '@studio/shared';
import { ApiError, api } from '../api';
import { useCurrent } from '../state';
import { DeleteTakesDialog } from '../components/DeleteTakesDialog';
import { ClipFlag, ClipReport } from '../components/ClipCheck';
import { RedoPart } from '../components/RedoPart';
import { PromptSections } from '../components/PromptSections';
import { ErrorText, btnLink, btnPrimary, btnQuiet, input, mono } from '../components/ui';
import { PageSpinner } from '../components/Spinner';

export function TakesScreen() {
  const { shotId } = useParams({ from: '/direct/$shotId/takes' });
  const shot = useQuery({ queryKey: ['shot', shotId], queryFn: () => api.shot(shotId) });
  const project = useQuery({
    queryKey: ['project', shot.data?.project_id],
    queryFn: () => api.project(shot.data!.project_id),
    enabled: !!shot.data,
  });
  const error = shot.error ?? (project.data ? null : project.error);
  if (error)
    return (
      <main className="p-8">
        <ErrorText error={error} />
      </main>
    );
  if (!shot.data || !project.data) return <PageSpinner label="Loading the takes" />;
  return (
    <Takes
      key={shot.data.id}
      shot={shot.data}
      shots={project.data.shots}
      frame={project.data.project.frame_shape}
    />
  );
}

/** The shots a shot's next take is rendered onto. */
function joinedWith(shots: Shot[], shot: Shot): Shot[] {
  const i = shots.findIndex((s) => s.id === shot.id);
  return [
    shots[i]?.join?.kind === 'continues' ? shots[i - 1] : undefined,
    shots[i + 1]?.join?.kind === 'led_into' ? shots[i + 1] : undefined,
  ].filter((s): s is Shot => !!s);
}

const upscaling = (u: TakeUpscale) => ACTIVE_JOB_STATUSES.includes(u.status);

/** To the take before (-1) or the take after (1). */
type Step = -1 | 1;

function clipOf(j: Job) {
  return j.outputs.find((o) => o.mime.startsWith('video/')) ?? j.outputs[0];
}

function Takes({
  shot,
  shots,
  frame,
}: {
  shot: Shot;
  shots: Shot[];
  frame: keyof typeof SIZE_PRESETS;
}) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const { setShot } = useCurrent();
  const takes = useQuery({
    queryKey: ['takes', shot.id],
    queryFn: () => api.takes(shot.id),
    refetchInterval: (q) =>
      shot.status === 'queued' ||
      shot.status === 'running' ||
      q.state.data?.some((t) => t.upscaled && upscaling(t.upscaled))
        ? 4000
        : false,
  });
  const [picked, setPicked] = useState<string[]>([]);
  /** Counts renders refused because the prompt no longer fits; each one asks for a new prompt. */
  const [refused, setRefused] = useState(0);
  const [deleting, setDeleting] = useState<Job[] | null>(null);
  const list = takes.data ?? [];
  const chosen = picked.filter((id) => list.some((t) => t.id === id));
  const shown = (chosen.length ? chosen : list.slice(0, 2).map((t) => t.id))
    .map((id) => list.find((t) => t.id === id))
    .filter((t): t is Job => !!t);
  const n = (j: Job) => list.length - list.findIndex((t) => t.id === j.id);
  /** The pane that was just switched, so the keyboard stays on the button that was pressed. */
  const [stepped, setStepped] = useState<{ id: string; by: Step }>();
  const toggle = (id: string) => {
    setStepped(undefined);
    setPicked((p) => {
      const cur = chosen.length ? p : shown.map((t) => t.id);
      return cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id].slice(-2);
    });
  };
  /** The nearest older (-1) or newer (1) take that isn't already showing in the other pane. */
  const beside = (t: Job, by: Step) => {
    let i = list.indexOf(t) - by; // The list is newest first.
    while (list[i] && shown.includes(list[i]!)) i -= by;
    return list[i];
  };
  const step = (from: Job, to: Job, by: Step) => {
    setStepped({ id: to.id, by });
    setPicked(shown.map((t) => (t.id === from.id ? to.id : t.id)));
  };
  const refresh = () => {
    const read = qc.invalidateQueries({ queryKey: ['shot', shot.id] });
    void qc.invalidateQueries({ queryKey: ['project', shot.project_id] });
    void qc.invalidateQueries({ queryKey: ['takes', shot.id] });
    void qc.invalidateQueries({ queryKey: ['preflight', shot.id] });
    void qc.invalidateQueries({ queryKey: ['film', shot.project_id] });
    return read;
  };

  return (
    <main className="mx-auto box-border flex w-full max-w-[1560px] flex-col gap-5 px-6 pt-5 pb-8">
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          <h1 className="m-0 text-2xl font-medium tracking-tight">Takes and prompt</h1>
          <label className="sr-only" htmlFor="which">
            Choose a shot
          </label>
          <select
            id="which"
            value={shot.id}
            onChange={(e) => {
              setShot(shot.project_id, e.target.value);
              void navigate({ to: '/direct/$shotId/takes', params: { shotId: e.target.value } });
            }}
            className="min-h-11 rounded-lg border border-line bg-[#232532] px-2.5 text-sm text-ink"
          >
            {shots.map((s) => (
              <option key={s.id} value={s.id}>
                {s.code}, {s.title}
              </option>
            ))}
          </select>
        </div>
        <Link to="/direct" className={btnLink}>
          Back to Direct
        </Link>
      </div>

      {list.length === 0 ? (
        <p className="m-0 rounded-lg bg-[#232532] px-6 py-10 text-[#cfd3e5]">
          {shot.status === 'queued' || shot.status === 'running'
            ? `${shot.code} is rendering. Its first take shows here when it comes back.`
            : `${shot.code} has no takes yet. Check the prompt below, then render it.`}
        </p>
      ) : (
        <>
          <div className="grid gap-5 md:grid-cols-2">
            {shown.map((t) => (
              <TakePane
                key={t.id}
                take={t}
                n={n(t)}
                inCut={shot.cut_job_id === t.id}
                frame={frame}
                partOf={t.part ? list.find((x) => x.id === t.part!.job_id) : undefined}
                number={n}
                steps={
                  list.length > shown.length
                    ? { previous: beside(t, -1), next: beside(t, 1) }
                    : undefined
                }
                focus={stepped?.id === t.id ? stepped.by : undefined}
                onStep={(to, by) => step(t, to, by)}
                busy={shot.status === 'queued' || shot.status === 'running'}
                onCut={refresh}
                onDelete={() => setDeleting([t])}
              />
            ))}
          </div>
          <div role="group" aria-label="All takes" className="flex flex-wrap gap-3">
            {list.map((t) => {
              const on = shown.some((s) => s.id === t.id);
              return (
                <button
                  key={t.id}
                  type="button"
                  aria-pressed={on}
                  onClick={() => toggle(t.id)}
                  className="flex w-[148px] flex-col gap-1.5 text-left text-[13px]"
                >
                  <span
                    className={`relative block aspect-video w-full overflow-hidden rounded bg-[#262837] ${on ? 'shadow-[0_0_0_2px_#161826,0_0_0_4px_#b5abfc]' : ''}`}
                  >
                    {clipOf(t) && (
                      <video
                        src={clipOf(t)!.url}
                        muted
                        preload="metadata"
                        className="h-full w-full object-cover"
                      />
                    )}
                  </span>
                  <span>
                    Take {n(t)}
                    {shot.cut_job_id === t.id && <span className="text-accent">, in the cut</span>}
                  </span>
                  <ClipFlag job={t} />
                </button>
              );
            })}
          </div>
          {list.length > 1 && (
            <div>
              <button
                type="button"
                className={`${btnLink} px-0! text-warn!`}
                onClick={() => setDeleting(list)}
              >
                Delete all {list.length} takes
              </button>
            </div>
          )}
        </>
      )}
      {deleting && (
        <DeleteTakesDialog
          shot={shot}
          takes={deleting}
          name={deleting.length === 1 ? `take ${n(deleting[0]!)}` : `all ${deleting.length} takes`}
          renumbers={deleting.length === 1 && n(deleting[0]!) < list.length}
          onDeleted={refresh}
          onClose={() => setDeleting(null)}
        />
      )}

      <div className="flex flex-wrap gap-6 border-t border-line pt-5">
        <PromptBox shot={shot} refused={refused} onSaved={refresh} />
        <NextTake
          shot={shot}
          frame={frame}
          joined={joinedWith(shots, shot)}
          takes={list}
          onQueued={refresh}
          onStalePrompt={() => setRefused((n) => n + 1)}
        />
      </div>
    </main>
  );
}

function TakePane({
  take,
  n,
  inCut,
  frame,
  partOf,
  number,
  steps,
  focus,
  onStep,
  busy,
  onCut,
  onDelete,
}: {
  take: Job;
  n: number;
  inCut: boolean;
  frame: keyof typeof SIZE_PRESETS;
  /** The take it keeps, when only part of it was made again. */
  partOf?: Job;
  number: (j: Job) => number;
  /** The takes this pane can switch to; missing when every take is already showing. */
  steps?: { previous?: Job; next?: Job };
  /** The step that brought this take here, whose button keeps the focus. */
  focus?: Step;
  onStep: (to: Job, by: Step) => void;
  busy: boolean;
  onCut: () => void;
  onDelete: () => void;
}) {
  const qc = useQueryClient();
  const cut = useMutation({
    mutationFn: () => api.setCut(take.shot_id!, inCut ? null : take.id),
    onSuccess: onCut,
  });
  const [note, setNote] = useState(take.note);
  const save = useMutation({
    mutationFn: () => api.noteJob(take.id, note),
    onSettled: () => void qc.invalidateQueries({ queryKey: ['takes'] }),
  });
  const [redoing, setRedoing] = useState(false);
  /** Plays the take as it was rendered, to compare it with its upscaled copy. */
  const [original, setOriginal] = useState(false);
  const bigger = take.upscaled?.url;
  const clip = clipOf(take);
  const player = useRef<HTMLVideoElement>(null);
  /** Shows the moment just before a cut, so playing on shows it happen. */
  const seek = (s: number) => {
    if (player.current) player.current.currentTime = Math.max(0, s - 0.5);
  };
  const facts = [
    `${take.width}×${take.height}`,
    `seed ${take.seed}`,
    take.workflow_name && `${take.workflow_name} v${take.workflow_version}`,
    take.draft && 'draft',
    take.fast && 'faster attention',
    take.gpu_seconds != null && `${Math.round(take.gpu_seconds)} s on ${take.pod_name ?? 'a pod'}`,
    take.cost != null && `$${take.cost.toFixed(2)}`,
  ].filter(Boolean);
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {steps && (
        <div className="flex justify-between gap-2">
          <StepButton
            to={steps.previous}
            number={number}
            // At either end the pressed button turns off, so the other one takes the focus.
            autoFocus={focus === -1 || (focus === 1 && !steps.next)}
            onClick={(to) => onStep(to, -1)}
          >
            <span aria-hidden="true">←</span> Previous take
          </StepButton>
          <StepButton
            to={steps.next}
            number={number}
            autoFocus={focus === 1 || (focus === -1 && !steps.previous)}
            onClick={(to) => onStep(to, 1)}
          >
            Next take <span aria-hidden="true">→</span>
          </StepButton>
        </div>
      )}
      <div className="relative aspect-video overflow-hidden rounded-lg bg-[#262837]">
        {clip && (
          <video
            ref={player}
            src={bigger && !original ? bigger : clip.url}
            controls
            className="h-full w-full object-cover"
            aria-label={`Take ${n}`}
          />
        )}
      </div>
      <div className="flex min-h-11 flex-wrap items-center justify-between gap-2">
        <h2 className="m-0 text-[15px] font-medium">
          Take {n}
          {inCut && <span className="font-normal text-accent">, in the cut</span>}
        </h2>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            aria-pressed={inCut}
            className={inCut ? btnLink : btnQuiet}
            disabled={cut.isPending}
            onClick={() => cut.mutate()}
          >
            {inCut ? 'Take out of the cut' : 'Use in the cut'}
          </button>
          {take.frames && clip && (
            <button
              type="button"
              aria-expanded={redoing}
              className={btnLink}
              onClick={() => setRedoing((x) => !x)}
            >
              Redo a part
            </button>
          )}
          <button
            type="button"
            aria-label={`Delete take ${n}`}
            className={`${btnLink} text-warn!`}
            onClick={onDelete}
          >
            Delete
          </button>
        </div>
      </div>
      <ErrorText error={cut.error} />
      <p className="m-0 text-[13px] text-muted tabular-nums">{facts.join(', ')}</p>
      {clip && take.frames && (
        <Upscale
          take={take}
          frame={frame}
          original={original}
          onOriginal={setOriginal}
          onChanged={onCut}
        />
      )}
      {redoing && take.frames && (
        <RedoPart
          take={{ ...take, frames: take.frames }}
          n={n}
          player={player}
          busy={busy}
          onQueued={onCut}
          onClose={() => setRedoing(false)}
        />
      )}
      {take.part && (
        <p className="m-0 text-[13px] text-muted">
          Only {(take.part.first / FILM_FPS).toFixed(1)} to{' '}
          {((take.part.last + 1) / FILM_FPS).toFixed(1)} s were made again. The rest, and the sound,
          are from {partOf ? `take ${number(partOf)}` : 'a take you deleted'}.
        </p>
      )}
      {take.joins && (
        <p className="m-0 text-[13px] text-muted">
          {[
            take.joins.after && 'The first 22 frames repeat the end of the shot before.',
            take.joins.before && 'The last 22 frames repeat the start of the shot after.',
          ]
            .filter(Boolean)
            .join(' ')}{' '}
          The Film page cuts them out.
          {take.joins.look && ' Its look was held to the first take of the chain.'}
        </p>
      )}
      {!take.has_data && (
        <p className="m-0 text-[13px] text-muted">
          No take data was saved, so a shot joined to this take is made from its video. For the
          cleanest join, render it again with the same seed on a pod that has the studio’s nodes.
        </p>
      )}
      <ClipReport job={take} onSeek={seek} />
      <label className="flex flex-col gap-1 text-[13px] text-muted">
        Your note
        <input
          className={input}
          value={note}
          onChange={(e) => setNote(e.target.value)}
          onBlur={() => note !== take.note && save.mutate()}
          placeholder="What works, what doesn’t"
        />
      </label>
    </div>
  );
}

function StepButton({
  to,
  number,
  autoFocus,
  onClick,
  children,
}: {
  to?: Job;
  number: (j: Job) => number;
  autoFocus: boolean;
  onClick: (to: Job) => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      className={btnQuiet}
      disabled={!to}
      autoFocus={autoFocus && !!to}
      title={to && `Show take ${number(to)}`}
      onClick={() => to && onClick(to)}
    >
      {children}
    </button>
  );
}

/** Draws a take bigger, and shows how that is going. */
function Upscale({
  take,
  frame,
  original,
  onOriginal,
  onChanged,
}: {
  take: Job;
  frame: keyof typeof SIZE_PRESETS;
  original: boolean;
  onOriginal: (on: boolean) => void;
  onChanged: () => void;
}) {
  const start = useMutation({
    mutationFn: () => api.upscaleTake(take.id),
    onSuccess: onChanged,
  });
  const cancel = useMutation({
    mutationFn: () => api.cancelJob(take.upscaled!.job_id),
    onSettled: onChanged,
  });
  const remove = useMutation({
    mutationFn: () => api.removeUpscale(take.id),
    onSuccess: () => {
      onOriginal(false);
      onChanged();
    },
  });
  const up = take.upscaled;
  const size = upscaleSize(take, frame);
  const error = <ErrorText error={start.error ?? cancel.error ?? remove.error} />;
  if (up && upscaling(up))
    return (
      <div className="flex flex-wrap items-center gap-x-3 text-[13px]">
        <span role="status">
          Upscaling to {up.width}×{up.height}.{' '}
          <span className="text-muted">
            {up.waiting_reason ?? 'The action and the sound stay as they are.'}
          </span>
        </span>
        <button
          type="button"
          className={btnLink}
          disabled={cancel.isPending}
          onClick={() => cancel.mutate()}
        >
          Cancel upscale
        </button>
        {error}
      </div>
    );
  if (up?.url)
    return (
      <div className="flex flex-wrap items-center gap-x-3 text-[13px]">
        <span>
          Upscaled to {up.width}×{up.height}
          {up.cost != null && ` for $${up.cost.toFixed(2)}`}. The film plays it.
        </span>
        <button
          type="button"
          aria-pressed={original}
          className={btnLink}
          onClick={() => onOriginal(!original)}
        >
          {original ? 'Show the upscale' : 'Show the original'}
        </button>
        <button
          type="button"
          className={btnLink}
          disabled={remove.isPending}
          onClick={() => remove.mutate()}
        >
          Remove upscale
        </button>
        {error}
      </div>
    );
  if (!size) return null;
  if (!take.has_data)
    return (
      <p className="m-0 text-[13px] text-muted">
        It can’t be upscaled without its saved latent. Render it again with the same seed first.
      </p>
    );
  return (
    <div className="flex flex-wrap items-center gap-x-3 text-[13px]">
      <button
        type="button"
        className={btnQuiet}
        disabled={start.isPending}
        onClick={() => start.mutate()}
      >
        {up ? 'Try the upscale again' : `Upscale to ${size.width}×${size.height}`}
      </button>
      <span className="text-muted">
        {take.joins
          ? 'Upscale the take it is joined to first, so the join stays clean.'
          : 'Made from the saved latent with the same prompt and seed. The sound stays.'}
      </span>
      {up?.error && <span className="text-warn">The upscale failed: {up.error}</span>}
      {error}
    </div>
  );
}

function PromptBox({
  shot,
  refused,
  onSaved,
}: {
  shot: Shot;
  refused: number;
  onSaved: () => unknown;
}) {
  const [draft, setEdit] = useState<Record<string, string> | null>(null);
  const [ask, setAsk] = useState('');
  const write = useMutation({
    /** The shot's revision when a refused render asked for it; 'asked' for a click. */
    mutationFn: (_why: 'asked' | number) => api.writePrompt(shot.id),
    onSuccess: async (r) => {
      // The voice of someone who is heard may have gone on the shot: read it again before a save.
      if (r.revision !== shot.revision) await onSaved();
      setEdit(r.prompt_sections);
    },
  });
  // A render was refused because the prompt doesn't fit the shot: write a new one to look over.
  const answered = useRef(0);
  const stale = typeof write.variables === 'number';
  // A replacement is out of date once the saved prompt changes somewhere else, like the chat.
  const outdated =
    stale && !write.isPending && (write.data?.revision ?? write.variables) !== shot.revision;
  const edit = outdated ? null : draft;
  const replacing = stale && !outdated && (write.isPending || !!edit);
  const writeNew = write.mutate;
  useEffect(() => {
    if (refused <= answered.current) return;
    answered.current = refused;
    // Never over words being edited by hand.
    if (edit || write.isPending) return;
    writeNew(shot.revision);
  }, [refused, edit, write.isPending, writeNew, shot.revision]);
  const save = useMutation({
    mutationFn: (sections: Record<string, string>) =>
      api.patchShot(shot.id, { expected_revision: shot.revision, prompt_sections: sections }),
    onSuccess: () => {
      setEdit(null);
      write.reset();
      onSaved();
    },
  });
  const assist = useMutation({
    mutationFn: () => api.assistShot(shot.id, ask),
  });
  const keepAssist = useMutation({
    mutationFn: (description: string) =>
      api.patchShot(shot.id, { expected_revision: shot.revision, description }),
    onSuccess: () => {
      assist.reset();
      setAsk('');
      onSaved();
    },
  });
  const check = useQuery({
    queryKey: ['preflight', shot.id, shot.revision],
    queryFn: () => api.preflight(shot.id),
  });
  const sections = edit ?? shot.prompt_sections ?? {};
  const list = sectionsFor(sections);
  const text = joinPromptSections(sections);
  const missing = list
    .filter((s) => s.by !== 'studio' && !sections[s.key]?.trim())
    .map((s) => s.header.toLowerCase());
  const status = !text
    ? 'Not written yet. The shot can’t render until it is.'
    : missing.length
      ? `Missing: ${missing.join(', ')}.`
      : `All ${list.length} sections are there. ${text.length.toLocaleString()} of 7,000 characters.`;

  return (
    <section aria-label="Prompt" className="flex min-w-0 flex-[999_1_520px] flex-col gap-2.5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-baseline gap-x-3.5 gap-y-1">
          <h2 className="m-0 text-[15px] font-medium">H3 prompt</h2>
          <span className={`text-[13px] ${text.length > 7000 ? 'text-warn' : 'text-muted'}`}>
            {status}
          </span>
        </div>
        <div className="flex gap-1">
          <button
            type="button"
            className={btnLink}
            disabled={write.isPending}
            onClick={() => write.mutate('asked')}
          >
            {write.isPending ? 'Writing…' : text ? 'Write it again' : 'Write it'}
          </button>
          {edit ? (
            <>
              <button
                type="button"
                className={btnLink}
                onClick={() => {
                  setEdit(null);
                  write.reset();
                }}
              >
                Discard
              </button>
              <button
                type="button"
                className={btnPrimary}
                disabled={save.isPending}
                onClick={() => save.mutate(edit)}
              >
                Save prompt
              </button>
            </>
          ) : (
            <button
              type="button"
              className={btnLink}
              onClick={() => {
                write.reset();
                setEdit({ ...sections });
              }}
            >
              Edit
            </button>
          )}
        </div>
      </div>
      <div className="flex max-h-[480px] flex-col gap-4 overflow-y-auto rounded-lg bg-[#232532] px-4.5 py-4">
        <PromptSections sections={sections} onEdit={edit ? setEdit : undefined} />
      </div>
      {replacing && (
        <p role="status" className="m-0 text-sm text-warn">
          {edit
            ? 'The saved prompt no longer fits this shot, so here is a new one. Save it, then render again. Discard keeps the old one.'
            : 'The saved prompt no longer fits this shot. Writing a new one…'}
        </p>
      )}
      {edit && <p className="m-0 text-[13px] text-muted">Not saved until you press Save prompt.</p>}
      {!edit && text && isOldLayout(shot.prompt_sections) && (
        <p className="m-0 text-[13px] text-muted">
          Written in an older layout. Write it again to get H3’s reference layout.
        </p>
      )}
      {!edit && check.data && <GuideList check={check.data} />}
      {edit && write.data && (
        <GuideList
          check={{
            shot_id: shot.id,
            code: shot.code,
            ok: write.data.problems.length === 0,
            problems: write.data.problems,
            warnings: write.data.warnings,
          }}
        />
      )}
      <ErrorText error={write.error ?? save.error} />

      <div className="mt-3 flex flex-col gap-2">
        <label htmlFor="assist" className="text-[13px] text-muted">
          Quick fix to what happens in {shot.code}
        </label>
        <div className="flex flex-wrap gap-2">
          <input
            id="assist"
            className={`${input} flex-1`}
            value={ask}
            onChange={(e) => setAsk(e.target.value)}
            placeholder="For example: make the rain heavier"
          />
          <button
            type="button"
            className={btnQuiet}
            disabled={!ask.trim() || assist.isPending}
            onClick={() => assist.mutate()}
          >
            {assist.isPending ? 'Asking…' : 'Ask'}
          </button>
        </div>
        {assist.data && (
          <div className="flex flex-col gap-2 rounded-lg border border-line bg-[#232532] p-3.5">
            <p className="m-0 text-sm text-faint line-through">{shot.description}</p>
            <p className="m-0 text-sm">{assist.data.description}</p>
            <div className="flex gap-2">
              <button
                type="button"
                className={btnQuiet}
                onClick={() => keepAssist.mutate(assist.data.description)}
              >
                Accept change
              </button>
              <button type="button" className={btnLink} onClick={() => assist.reset()}>
                Keep mine
              </button>
            </div>
          </div>
        )}
        <ErrorText error={assist.error ?? keepAssist.error} />
      </div>
    </section>
  );
}

function NextTake({
  shot,
  frame,
  joined,
  takes,
  onQueued,
  onStalePrompt,
}: {
  shot: Shot;
  frame: keyof typeof SIZE_PRESETS;
  /** The shots this one is rendered onto. */
  joined: Shot[];
  takes: Job[];
  onQueued: () => void;
  onStalePrompt: () => void;
}) {
  const sizes = SIZE_PRESETS[frame];
  const [seed, setSeed] = useState<'new' | number>('new');
  const [picked, setSize] = useState<number>();
  const settings = useQuery({ queryKey: ['system-settings'], queryFn: api.systemSettings });
  const [fast, setFast] = useState<boolean>();
  const [draft, setDraft] = useState<boolean>();
  const drafting = draft ?? settings.data?.draft_shots ?? false;
  const size = picked ?? usualSize(frame, drafting);
  const choices = () => ({
    ...(seed !== 'new' && { seed }),
    ...(fast !== undefined && { fast }),
    ...(draft !== undefined && { draft }),
    // A joined shot takes the size of the take it joins.
    ...(!joined.length && {
      size: { width: sizes[size]!.width, height: sizes[size]!.height },
    }),
  });
  const go = useMutation({
    mutationFn: () => api.submitShot(shot.id, choices()),
    onSuccess: onQueued,
    onError: (e) => {
      const found = (e instanceof ApiError ? e.detail : null) as {
        problems?: { code: string }[];
      } | null;
      // Only when a new prompt settles everything in the way.
      if (found?.problems?.length && found.problems.every((p) => NEEDS_NEW_PROMPT.has(p.code)))
        onStalePrompt();
    },
  });
  const check = useQuery({
    queryKey: ['preflight', shot.id, shot.revision],
    queryFn: () => api.preflight(shot.id),
  });
  const waiting = useQuery({
    queryKey: ['jobs', 'held', shot.id],
    queryFn: () => api.jobs({ shot_id: shot.id, status: 'held' }),
    refetchInterval: 5000,
  });
  const held = waiting.data?.[0];
  const hold = useMutation({
    mutationFn: () => api.holdShot(shot.id, choices()),
    onSuccess: () => {
      void waiting.refetch();
      onQueued();
    },
  });
  const busy = shot.status === 'queued' || shot.status === 'running';
  const written = !!joinPromptSections(shot.prompt_sections);
  const radio = 'flex min-h-11 cursor-pointer items-center gap-2.5';
  return (
    <section aria-label="Next take" className="flex min-w-0 flex-[1_1_300px] flex-col gap-3.5">
      <h2 className="m-0 flex min-h-11 items-center text-[15px] font-medium">Next take</h2>
      <fieldset className="m-0 flex flex-col gap-1 border-0 p-0">
        <legend className="pb-1 text-[13px] text-muted">Seed</legend>
        <label className={radio}>
          <input
            type="radio"
            name="seed"
            checked={seed === 'new'}
            onChange={() => setSeed('new')}
            className="h-[18px] w-[18px] accent-accent"
          />
          A new seed
        </label>
        {takes.slice(0, 3).map((t, i) => (
          <label key={t.id} className={radio}>
            <input
              type="radio"
              name="seed"
              checked={seed === t.seed}
              onChange={() => setSeed(t.seed)}
              className="h-[18px] w-[18px] accent-accent"
            />
            Same as take {takes.length - i} ({t.seed})
          </label>
        ))}
      </fieldset>
      {joined.length > 0 && (
        <p className="m-0 text-[13px] text-muted">
          Made as one take with {joined.map((s) => s.code).join(' and ')}, at the same size. The
          clip repeats about a second of it, which the Film page cuts out.
        </p>
      )}
      <fieldset
        hidden={joined.length > 0}
        className={`m-0 flex-col gap-1 border-0 p-0 ${joined.length ? 'hidden' : 'flex'}`}
      >
        <legend className="pb-1 text-[13px] text-muted">Size</legend>
        {sizes.map((s, i) => (
          <label key={s.label} className={radio}>
            <input
              type="radio"
              name="size"
              checked={size === i}
              onChange={() => setSize(i)}
              className="h-[18px] w-[18px] accent-accent"
            />
            {s.label}, {s.width}×{s.height}
          </label>
        ))}
      </fieldset>
      <label className={`${radio} items-start!`}>
        <input
          type="checkbox"
          checked={drafting}
          onChange={(e) => setDraft(e.target.checked)}
          className="mt-0.5 h-[18px] w-[18px] flex-none accent-accent"
        />
        <span>
          Draft
          <br />
          <span className="text-[13px] text-muted">
            8 steps with the speed LoRA, for trying prompts. Upscale the take you pick.
          </span>
        </span>
      </label>
      <label className={`${radio} items-start!`}>
        <input
          type="checkbox"
          checked={fast ?? (shot.style !== 'action' && (settings.data?.fast_shots ?? true))}
          onChange={(e) => setFast(e.target.checked)}
          className="mt-0.5 h-[18px] w-[18px] flex-none accent-accent"
        />
        <span>
          Faster attention
          <br />
          <span className="text-[13px] text-muted">
            To see what it changes, render once with it and once without, on the same seed.
          </span>
        </span>
      </label>
      <button
        type="button"
        className={btnPrimary}
        disabled={busy || !written || go.isPending}
        onClick={() => go.mutate()}
      >
        {busy ? 'Rendering' : `Render take ${takes.length + 1}`}
      </button>
      <p className="m-0 text-[13px] text-muted">
        {written
          ? 'The takes you have stay as they are.'
          : 'Write and save the H3 prompt first, then render.'}
      </p>
      {held ? (
        <p className="m-0 text-[13px] text-muted">
          A render is on hold. {held.waiting_reason}{' '}
          <Link to="/render" search={{ view: 'queue', group: 'held' }} className="underline">
            See it in the Queue
          </Link>
        </p>
      ) : (
        !busy &&
        check.data?.ok === false && (
          <div className="flex flex-col items-start gap-1">
            <button
              type="button"
              className={btnQuiet}
              disabled={hold.isPending}
              onClick={() => hold.mutate()}
            >
              Queue it on hold
            </button>
            <p className="m-0 text-[13px] text-muted">
              It can’t render yet. On hold, it joins the queue by itself once everything that must
              be fixed is.
            </p>
          </div>
        )
      )}
      <ErrorText error={go.error ?? hold.error} />
    </section>
  );
}

/** What pre-flight and the prompt guide say about the saved prompt. */
function GuideList({ check }: { check: Preflight }) {
  if (!check.problems.length && !check.warnings.length)
    return <p className="m-0 text-[13px] text-muted">Passes the prompt guide and pre-flight.</p>;
  const row = (p: Preflight['problems'][number], must: boolean) => (
    <li key={`${p.code}-${p.message}`} className="flex flex-col gap-0.5">
      <span className={must ? 'text-warn' : 'text-muted'}>
        <span className="font-medium">{must ? 'Must fix: ' : 'Should fix: '}</span>
        {p.message}
      </span>
      {p.excerpt && <span className={`text-faint ${mono}`}>“{p.excerpt}”</span>}
    </li>
  );
  return (
    <section aria-label="Prompt guide" className="flex flex-col gap-1.5">
      <h3 className="m-0 text-[13px] font-medium">
        Before it renders: {check.problems.length} to fix, {check.warnings.length} to look at
      </h3>
      <ul className="m-0 flex list-none flex-col gap-1.5 p-0 text-[13px]">
        {check.problems.map((p) => row(p, true))}
        {check.warnings.map((p) => row(p, false))}
      </ul>
    </section>
  );
}
