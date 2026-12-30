import { useEffect, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  SCENE_CARD_FIELDS,
  SHOT_CARD_FIELDS,
  SceneCard,
  ShotCard,
  missingCast,
  nameList,
  takeSides,
  type ProjectDetail,
  type Shot,
} from '@studio/shared';
import { api } from '../api';
import { SceneClothes } from './SceneClothes';
import { ErrorText, Working, btnLink, btnQuiet } from './ui';

/**
 * How a scene and a shot are directed: written by the model or by hand, saved when you leave a
 * card, and followed by the prompt writer.
 */
export function CardsPanel({ detail, shot }: { detail: ProjectDetail; shot: Shot }) {
  const qc = useQueryClient();
  const pid = detail.project.id;
  const [again, setAgain] = useState(false);
  const scene = detail.parts.find((p) => p.title === shot.part);
  const mine = detail.shots.filter((s) => s.part === shot.part);
  const missing = mine.filter((s) => !s.card).length;
  const name = scene ? `S${scene.number}${scene.title ? `, ${scene.title}` : ''}` : 'this scene';
  const refresh = () => {
    // The scene card counts for every shot of the scene.
    void qc.invalidateQueries({ queryKey: ['preflight'] });
    return qc.invalidateQueries({ queryKey: ['project', pid] });
  };
  const draft = useMutation({
    mutationFn: (replace: boolean) => api.draftCards(pid, { part: shot.part, replace }),
    onSuccess: () => setAgain(false),
    onSettled: refresh,
  });
  const at = detail.shots.findIndex((s) => s.id === shot.id);
  const { prev, next } = takeSides(detail.shots, at);
  const beside = [prev, next].filter((s) => !!s);
  const unseen = missingCast(shot, detail.assets, beside);
  const names = nameList(unseen.map((a) => a.name));
  const add = useMutation({
    mutationFn: () =>
      api.setMaterials(shot.id, {
        expected_revision: shot.revision,
        refs: [
          ...shot.refs.map((r) => ({ asset_id: r.asset_id, role: r.role })),
          ...unseen.map((a) => ({ asset_id: a.asset_id, role: 'picture' as const })),
        ],
      }),
    onSettled: refresh,
  });
  const unsettled = draft.data?.clothes.some(
    (c) => (scene?.looks.find((l) => l.asset_id === c.asset_id)?.picture ?? null) === null,
  );
  const none = missing === mine.length && !scene?.card;
  const complete = !missing && !!scene?.card;
  return (
    <section aria-label="Cards" className="flex flex-col gap-3 border-t border-line pt-3.5">
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div className="flex min-w-0 flex-[1_1_300px] flex-col gap-1">
          <h2 className="m-0 text-[15px] font-medium">Cards</h2>
          <p className="m-0 text-[13px] text-muted">
            Settle how the scene and this shot are directed. The prompt writer follows these cards.
          </p>
        </div>
        {draft.isPending ? (
          <div role="status" className="flex w-[240px] flex-col gap-2 text-[13px] text-muted">
            Writing the cards for {name}
            <Working />
          </div>
        ) : complete ? (
          !again && (
            <button type="button" className={btnLink} onClick={() => setAgain(true)}>
              Draft them again
            </button>
          )
        ) : (
          <button type="button" className={btnQuiet} onClick={() => draft.mutate(false)}>
            {none ? `Draft cards for ${name}` : `Draft the missing cards for ${name}`}
          </button>
        )}
      </div>
      {again && !draft.isPending && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
          <span>
            This writes over the scene card and {mine.length === 1 ? 'the' : `all ${mine.length}`}{' '}
            shot card{mine.length === 1 ? '' : 's'} of {name}.
          </span>
          <button type="button" className={btnQuiet} onClick={() => draft.mutate(true)}>
            Write over them
          </button>
          <button type="button" className={btnLink} onClick={() => setAgain(false)}>
            Keep them
          </button>
        </div>
      )}
      <ErrorText error={draft.error} />
      {unsettled && (
        <span role="status" className="text-sm text-warn">
          No card was written yet. Choose the clothes below, then draft the cards.
        </span>
      )}
      <SceneClothes detail={detail} part={shot.part} name={name} onSaved={refresh} />
      {!!draft.data?.left_out.length && (
        <div role="status" className="flex flex-col gap-1 text-sm">
          <span className="text-warn">In the story, but in no shot of this scene:</span>
          <ul className="m-0 pl-5">
            {draft.data.left_out.map((x) => (
              <li key={x}>{x}</li>
            ))}
          </ul>
        </div>
      )}
      {shot.card && (shot.card_stale || beside.length > 0) && (
        <TakeFit key={`fit-${shot.id}`} detail={detail} shot={shot} onSaved={refresh} />
      )}
      <Card
        key={shot.id}
        title={`Shot card, ${shot.code}`}
        fields={SHOT_CARD_FIELDS}
        card={shot.card ?? ShotCard.parse({})}
        save={(card) => api.patchShot(shot.id, { expected_revision: shot.revision, card })}
        onSaved={refresh}
      />
      {names && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
          <span role="status" className="min-w-0 flex-[1_1_300px] text-warn">
            This card has {names} in the frame, but the shot has no picture of {names}. H3 would
            make up a stranger.
          </span>
          <button
            type="button"
            className={btnQuiet}
            disabled={add.isPending}
            onClick={() => add.mutate()}
          >
            Add {names} to the pictures
          </button>
        </div>
      )}
      <ErrorText error={add.error} />
      <details className="rounded-lg border border-line px-3.5" open={!!scene?.card}>
        <summary className="flex min-h-11 cursor-pointer items-center text-sm">
          Scene card, {name}. Shared by {mine.length} shot{mine.length === 1 ? '' : 's'}
        </summary>
        <div className="pb-3.5">
          <Card
            key={shot.part}
            title={`Scene card, ${name}`}
            hideTitle
            fields={SCENE_CARD_FIELDS}
            card={scene?.card ?? SceneCard.parse({})}
            save={(card) => api.setSceneCard(pid, { part: shot.part, card })}
            onSaved={refresh}
          />
        </div>
      </details>
    </section>
  );
}

/**
 * How the shot card goes with the shots it is one take with: what they hand over, and a way to
 * have the card follow when that changed. Shots on the other side of a cut don't show.
 */
function TakeFit({
  detail,
  shot,
  onSaved,
}: {
  detail: ProjectDetail;
  shot: Shot;
  onSaved: () => Promise<unknown>;
}) {
  const all = detail.shots;
  const at = all.findIndex((s) => s.id === shot.id);
  const { prev, next } = takeSides(all, at);
  let [from, to] = [at, at];
  while (all[from]?.join) from--;
  while (all[to + 1]?.join) to++;
  const stale = all.slice(from, to + 1).filter((s) => s.part === shot.part && s.card_stale);
  const fit = useMutation({
    mutationFn: (ids: string[]) => api.draftCards(detail.project.id, { part: shot.part, fit: ids }),
    onSettled: onSaved,
  });
  const handed = [
    prev?.card?.ends.trim() && `${prev.code} ends with: ${prev.card.ends.trim()}`,
    next?.card?.starts.trim() && `${next.code} starts with: ${next.card.starts.trim()}`,
  ].filter((x): x is string => !!x);
  const names = nameList([prev, next].flatMap((s) => (s ? [s.code] : [])));
  const others = stale.some((s) => s.id !== shot.id);
  return (
    <div className="flex flex-col gap-1.5 text-sm">
      {names && <span>One unbroken take with {names}.</span>}
      {handed.map((x) => (
        <span key={x} className="text-[13px] text-muted">
          {x}
        </span>
      ))}
      {shot.card_stale && (
        <span role="status" className="text-warn">
          {shot.card_stale}
        </span>
      )}
      {fit.isPending ? (
        <div role="status" className="flex w-[240px] flex-col gap-2 text-[13px] text-muted">
          Updating {fit.variables.length === 1 ? 'the card' : `${fit.variables.length} cards`}
          <Working />
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <button
            type="button"
            className={shot.card_stale ? btnQuiet : btnLink}
            onClick={() => fit.mutate([shot.id])}
          >
            {names ? `Update this card to fit ${names}` : 'Update this card'}
          </button>
          {others && stale.length > 1 && (
            <button
              type="button"
              className={btnQuiet}
              onClick={() => fit.mutate(stale.map((s) => s.id))}
            >
              Update {nameList(stale.map((s) => s.code))} together
            </button>
          )}
        </div>
      )}
      {fit.data && !fit.data.shots.length && (
        <span role="status" className="text-warn">
          No card was changed. It may have been edited while the new one was written.
        </span>
      )}
      <ErrorText error={fit.error} />
    </div>
  );
}

function Card<K extends string>({
  title,
  hideTitle,
  fields,
  card,
  save,
  onSaved,
}: {
  title: string;
  hideTitle?: boolean;
  fields: readonly { key: K; label: string; hint: string }[];
  card: Record<K, string>;
  save: (card: Record<K, string>) => Promise<unknown>;
  /** Resolves once the saved card is on screen, so the next save starts from it. */
  onSaved: () => Promise<unknown>;
}) {
  /** Only what was typed, so a card drafted meanwhile shows in the other fields. */
  const [edit, setEdit] = useState<Partial<Record<K, string>>>({});
  /** Left the card with words to save; waits for a save that is still running. */
  const [leave, setLeave] = useState(false);
  const put = useMutation({
    mutationFn: (next: { card: Record<K, string>; typed: Partial<Record<K, string>> }) =>
      save(next.card),
    onMutate: () => setLeave(false),
    onSuccess: (_, { typed }) =>
      // Words typed since then stay, and are saved next time.
      setEdit((now) => {
        const left = { ...now };
        for (const f of fields) if (left[f.key] === typed[f.key]) delete left[f.key];
        return left;
      }),
    onSettled: onSaved,
  });
  const now = { ...card, ...edit };
  const dirty = fields.some((f) => now[f.key] !== card[f.key]);
  const { isPending, mutate } = put;
  useEffect(() => {
    if (leave && !isPending && dirty) mutate({ card: now, typed: edit });
  });
  return (
    <fieldset
      className="m-0 flex flex-col gap-2.5 border-0 p-0"
      onFocus={() => setLeave(false)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setLeave(true);
      }}
    >
      <legend className={hideTitle ? 'sr-only' : 'pb-1.5 text-sm'}>{title}</legend>
      <div className="grid gap-x-3 gap-y-2.5 sm:grid-cols-2">
        {fields.map((f) => (
          <label key={f.key} className="flex flex-col gap-1 text-[13px] text-muted">
            {f.label}
            <textarea
              rows={2}
              maxLength={1500}
              value={now[f.key]}
              placeholder={f.hint}
              onChange={(e) => setEdit((x) => ({ ...x, [f.key]: e.target.value }))}
              className="field-sizing-content min-h-16 w-full resize-y rounded-lg border border-transparent bg-[#232532] px-3 py-2 text-sm leading-normal text-ink placeholder:text-faint"
            />
          </label>
        ))}
      </div>
      {(dirty || put.isPending) && (
        <span role="status" className="text-[13px] text-muted">
          {put.isPending ? 'Saving' : 'Saves when you click outside the card'}
        </span>
      )}
      <ErrorText error={put.error} />
    </fieldset>
  );
}
