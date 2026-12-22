import type Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import type { Attachment, Shot, ShotStaging } from '@studio/shared';
import { attachmentBlock } from '../lib/attachments.js';
import { projectPlaces, savePlaceShows } from '../store/places.js';
import { setStaging } from '../store/shots.js';
import { callModel, textOf, type CallContext } from './call.js';

/** Most place pictures looked at in one call. Ones already described go as text. */
const MAX_LOOKS = 8;

const Verdicts = z.object({
  places: z.array(
    z.object({ number: z.number().int(), shows: z.string(), fits: z.boolean(), why: z.string() }),
  ),
});

const SYSTEM = `You check location pictures for an animated film. A location picture given to the video model becomes the background of the clip, seen from the picture's own viewpoint.

For each numbered place:
- shows: one sentence on what is in the picture and where it is seen from, like "A brick sewer tunnel at eye level, looking along it to a far opening." If the place comes with a description instead of a picture, repeat the description.
- fits: true only if the picture could be the background of this shot: the same surroundings the camera sees, from a similar direction. A picture of the room the camera stands in does not fit when the camera points out of it.
- why: one short, plain sentence.`;

/**
 * Compares every place picture in the project with what the shot's camera sees, and saves the
 * plan on the shot. If the model can't do it, the plan is saved without a verdict.
 */
export async function planShot(
  env: {
    db: CallContext['db'];
    projectId: string;
    call: Omit<CallContext, 'purpose' | 'promptVersion' | 'onText'>;
  },
  shot: Shot,
  plan: Pick<ShotStaging, 'action_in' | 'camera_in' | 'camera_sees'>,
): Promise<Shot> {
  const { db } = env;
  let looks = 0;
  const all = projectPlaces(db, env.projectId).filter((p) => p.shows || looks++ < MAX_LOOKS);
  if (!all.length) return setStaging(db, shot.id, { ...plan, places: [] });

  const schema = z.toJSONSchema(Verdicts) as Record<string, unknown>;
  delete schema.$schema;
  const content = [
    {
      type: 'text',
      text: `The shot: ${shot.description}\nThe action happens in: ${plan.action_in}\nThe camera is in: ${plan.camera_in}\nThe camera sees: ${plan.camera_sees}`,
    },
    ...all.flatMap((p, i) => [
      { type: 'text', text: `Place ${i + 1}, ${p.name}${p.shows ? `: ${p.shows}` : ''}` },
      ...(p.shows
        ? []
        : [
            attachmentBlock({ sha256: p.sha256, name: p.name, mime: p.mime as Attachment['mime'] }),
          ]),
    ]),
  ] as unknown as Anthropic.Beta.Messages.BetaContentBlockParam[];

  let places: ShotStaging['places'] = null;
  try {
    const msg = await callModel(
      { ...env.call, purpose: 'director', promptVersion: 0, shotId: shot.id },
      {
        max_tokens: 8000,
        system: SYSTEM,
        messages: [{ role: 'user', content }],
        output_config: { format: { type: 'json_schema', schema } },
      },
    );
    const got = Verdicts.parse(JSON.parse(textOf(msg))).places;
    places = all.flatMap((p, i) => {
      const v = got.find((x) => x.number === i + 1);
      if (!v) return [];
      if (!p.shows && v.shows.trim()) savePlaceShows(db, p.asset_id, p.version, v.shows.trim());
      const { asset_id, version, name } = p;
      return [{ asset_id, version, name, fits: v.fits, why: v.why.trim() }];
    });
  } catch (e) {
    if (env.call.signal?.aborted) throw e;
  }
  return setStaging(db, shot.id, { ...plan, places });
}
