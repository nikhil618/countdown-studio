import type Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import type { Attachment } from '@studio/shared';
import { attachmentBlock } from '../lib/attachments.js';
import { callModel, textOf, type CallContext } from './call.js';
import { retryBusy } from './places.js';

/** The views end up being made without the model's words when it takes longer than this. */
const TIMEOUT_MS = 180_000;

const Written = z.object({
  layout: z.string(),
  views: z.array(z.object({ name: z.string(), shows: z.string() })),
});

const SYSTEM = `You plan new camera positions in a film location. You get the approved picture of the place and the words it was made from. A picture model then makes each new view from your words and the picture. It copies the picture, or mirrors it, unless your words say plainly what stands where in the new view.

First write layout: a short floor plan. Where the camera stands and where it points, then what is along the left side, along the right side, at the far end, in the middle, and behind the camera. Trust the picture where the words disagree with it. The words may name things behind the camera; if they don't, choose something plain that belongs in this place.

Then write each view you are asked for:
- Reverse angle: the camera stands at the far end of what the picture shows and looks back toward the spot the picture was taken from. What was on the left is now on the right, and what was on the right is now on the left. What was far away is now close to the lens, and what was close is now in the distance, seen from its other side. What was behind the first camera is now the background. If the picture looks straight up or down, the camera looks the opposite way instead.
- From the left: the camera stands against the left side of the place and looks straight across it. The right side is now the background. What was far away is now on the left of the frame, and what was close to the first camera is now on the right. Whatever is on the left side itself is behind the lens.

How to write shows:
- One paragraph of plain sentences, at most 900 characters, starting with "the camera now stands".
- Say the camera's place and height, then the left of the frame, the right, the foreground, the middle and the background, and where the light comes from in this view.
- Name the landmarks that prove the camera moved, each with its new place in the frame.
- Leave out everything the new camera can't see, without saying that it is left out.
- Describe the finished picture. Don't give turns in degrees, and don't say "same", "mirror", "flip" or "reverse".
- No people, unless the picture has them.`;

/**
 * What each asked-for view of a place shows, written from its approved picture. A view the model
 * leaves out is not in the answer.
 */
export async function writeViews(
  call: Omit<CallContext, 'purpose' | 'promptVersion' | 'onText' | 'signal'>,
  place: { name: string; prompt: string; picture: Attachment },
  views: { name: string; note: string }[],
): Promise<Map<string, string>> {
  const schema = z.toJSONSchema(Written) as Record<string, unknown>;
  delete schema.$schema;
  const list = views
    .map((v) => `- ${v.name}${v.note ? `. The filmmaker asks for this change: ${v.note}` : ''}`)
    .join('\n');
  const content = [
    {
      type: 'text',
      text: `The place: ${place.name || 'not named yet'}\n\nThe words its picture was made from:\n${place.prompt}\n\nWrite these views:\n${list}`,
    },
    attachmentBlock({ ...place.picture, small: true }),
  ] as unknown as Anthropic.Beta.Messages.BetaContentBlockParam[];
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  const msg = await retryBusy(
    () =>
      callModel(
        { ...call, purpose: 'asset_scene', promptVersion: 0, signal },
        {
          max_tokens: 8000,
          system: SYSTEM,
          messages: [{ role: 'user', content }],
          output_config: { format: { type: 'json_schema', schema } },
        },
      ),
    signal,
  );
  const answer = Written.parse(JSON.parse(textOf(msg)));
  const out = new Map<string, string>();
  for (const v of views) {
    const said = answer.views.find((x) => x.name.trim().toLowerCase() === v.name.toLowerCase());
    const shows = said?.shows.trim().replace(/\.$/, '');
    if (shows) out.set(v.name, shows);
  }
  return out;
}
