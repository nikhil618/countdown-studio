import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  REWRITE_CODES,
  joinPromptSections,
  missingCast,
  nameList,
  wrongPlaces,
  type ProjectDetail,
  type Shot,
} from '@studio/shared';
import { api } from '../api';
import { ErrorText, btnLink, btnQuiet } from './ui';

/** Checks that a new prompt settles, whether or not they stop the render. */
const STALE_PROMPT = ['JOIN_PROMPT', 'CARD_PROMPT', 'BLOCKOUT_PROMPT'];
/** Settled by changing which pictures are on the shot. */
const PICTURES = ['JOIN_PLACE', 'PLACE_MISMATCH', 'CAST_MISSING'];

/** Settled by having the shot card follow the shots it is one take with. */
const CARD = 'CARD_JOIN';

/** What was put aside with Not now, by shot, so opening another shot doesn't bring it back. */
const later = new Map<string, string>();

/**
 * What the checks found on a shot that a press can put right, at the end of the shot's chat.
 * Pictures change first, because the prompt names them in order and has to follow.
 */
export function ShotFixes({
  detail,
  shot,
  onSend,
  onShown,
}: {
  detail: ProjectDetail;
  shot: Shot;
  onSend: (text: string) => void;
  /** It turned up or says something new, after the chat had already scrolled to its end. */
  onShown?: () => void;
}) {
  const qc = useQueryClient();
  const [hidden, setHidden] = useState(() => later.get(shot.id));
  const found = useQuery({
    queryKey: ['preflight', shot.id, shot.revision],
    queryFn: () => api.preflight(shot.id),
  }).data;
  const problems = found?.problems ?? [];
  const issues = [
    // Only what stops the render: a new prompt may well raise the same small warning again.
    ...problems.filter(
      (p) =>
        REWRITE_CODES.has(p.code) || ['REF_ORDER_MISMATCH', 'PROMPT_TOO_LONG'].includes(p.code),
    ),
    ...[...problems, ...(found?.warnings ?? [])].filter((p) =>
      [...STALE_PROMPT, ...PICTURES, CARD].includes(p.code),
    ),
  ];
  const has = (code: string) => issues.some((p) => p.code === code);
  const written = !!joinPromptSections(shot.prompt_sections);
  const rewrite = written && issues.some((p) => ![...PICTURES, CARD].includes(p.code));
  const refit = has(CARD);

  const wrong = new Set(has('PLACE_MISMATCH') ? wrongPlaces(shot).map((p) => p.asset_id) : []);
  const off = shot.refs.filter(
    (r) =>
      r.role === 'picture' && (wrong.has(r.asset_id) || (has('JOIN_PLACE') && r.kind === 'scene')),
  );
  const beside = detail.shots.filter(
    (s) => s.id === shot.join?.prev_shot_id || s.join?.prev_shot_id === shot.id,
  );
  const add = has('CAST_MISSING') ? missingCast(shot, detail.assets, beside) : [];
  const names = nameList(add.map((a) => a.name));

  const ask = `Write a new prompt for ${shot.code} from scratch, with no notes for the writer. Keep its pictures as they are.`;
  const swap = useMutation({
    mutationFn: async () => {
      if (swaps)
        await api.setMaterials(shot.id, {
          expected_revision: shot.revision,
          refs: [
            ...shot.refs
              .filter((r) => !off.includes(r))
              .map((r) => ({ asset_id: r.asset_id, role: r.role })),
            ...add.map((a) => ({ asset_id: a.asset_id, role: 'picture' as const })),
          ],
        });
      // The prompt is written from the card, so the card comes first.
      if (refit) await api.draftCards(shot.project_id, { part: shot.part, fit: [shot.id] });
    },
    onSuccess: () => {
      if (written) onSend(ask);
    },
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ['preflight'] });
      void qc.invalidateQueries({ queryKey: ['render'] });
      return qc.invalidateQueries({ queryKey: ['project', shot.project_id] });
    },
  });

  const swaps = off.length + add.length > 0;
  const now = issues.map((p) => p.message).join('\n');
  const shown = (swaps || rewrite || refit) && hidden !== now;
  const tell = useRef(onShown);
  useEffect(() => {
    tell.current = onShown;
  });
  useEffect(() => {
    if (shown) tell.current?.();
  }, [shown, now]);
  if (!shown) return null;
  const changes = [
    off.length && `take ${nameList(off.map((r) => r.name))} off`,
    add.length && `add ${names}`,
    refit && 'update the card',
    written && 'write the prompt again',
  ].filter((x) => !!x) as string[];
  const label = nameList(changes);
  return (
    <section
      aria-label={`Fixes for ${shot.code}`}
      className="flex flex-col gap-2.5 rounded-lg border border-warn/45 bg-[#272431] p-3.5"
    >
      <h3 className="m-0 text-sm font-medium">
        {problems.some((p) => issues.includes(p))
          ? `Fix this before ${shot.code} renders`
          : `Worth fixing on ${shot.code}`}
      </h3>
      <ul className="m-0 flex list-none flex-col gap-1.5 p-0 text-[13px] text-muted">
        {issues.map((p, i) => (
          <li key={i}>{p.message}</li>
        ))}
      </ul>
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          className={btnQuiet}
          disabled={swap.isPending}
          onClick={() => (swaps || refit ? swap.mutate() : onSend(ask))}
        >
          {label.charAt(0).toUpperCase() + label.slice(1)}
        </button>
        {swaps && rewrite && (
          <button
            type="button"
            className={btnLink}
            disabled={swap.isPending}
            onClick={() => onSend(names ? `${ask} Leave ${names} out of the frame.` : ask)}
          >
            {names ? `Write it again without ${names}` : 'Keep the picture and write it again'}
          </button>
        )}
        <button
          type="button"
          className={btnLink}
          disabled={swap.isPending}
          onClick={() => {
            later.set(shot.id, now);
            setHidden(now);
          }}
        >
          Not now
        </button>
      </div>
      {swap.isPending && refit && (
        <span role="status" className="text-[13px] text-muted">
          Updating the card. This can take a minute.
        </span>
      )}
      <ErrorText error={swap.error} />
    </section>
  );
}
