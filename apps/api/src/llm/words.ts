import type Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import type {
  Attachment,
  BuildKind,
  CheckWordsBody,
  PromptPurpose,
  WordsCheck,
} from '@studio/shared';
import type { Db } from '../db/index.js';
import { attachmentBlock } from '../lib/attachments.js';
import { badRequest, HttpError } from '../lib/http.js';
import { picturesOf } from '../store/library.js';
import { callModel, describeLlmError, textOf } from './call.js';
import { getLlmSettings, type ClientFactory } from './settings.js';

const PURPOSE: Record<BuildKind, PromptPurpose> = {
  character: 'asset_character',
  scene: 'asset_scene',
  prop: 'asset_prop',
};

const WHAT: Record<BuildKind, string> = {
  character:
    'a character. The picture may be a reference sheet: the same character several times, from the front, the back and the sides, with a close-up of the face. Read it as one character',
  scene: 'a place',
  prop: 'an object',
};

const Answer = z.object({
  differences: z.array(z.object({ picture: z.string(), words: z.string() })),
  suggestion: z.string(),
});

const system = (kind: BuildKind) => `You check the reference words for ${WHAT[kind]}.

A video model gets this picture and these words together in every shot, so they have to agree. Compare them.

differences: one entry for each thing you can clearly see in the picture that the words get wrong or leave out, when a viewer would notice it changing between shots: ${
  kind === 'character'
    ? 'hair, face, build, each piece of clothing with its colour, footwear, headwear, things worn or carried, marks'
    : kind === 'scene'
      ? 'the layout, the main things in it, materials, colours and light'
      : 'shape, materials, colours, markings and wear'
}. "picture" says in a few plain words what the picture shows. "words" says what the words have instead, or "not mentioned". Skip anything you are not sure of, and anything the picture can't show or is too small to see: that stays in the words and is not a difference. An empty list when they agree.

suggestion: the words with only those differences put right. Keep every other phrase exactly as it is, in the same order and style, and about as short. With no differences, return the words unchanged. When there are no words yet, write them: one visual sentence of 25 to 60 words that starts with the name, if there is one, specific enough to tell it apart from everything else in a film. You may get the request the picture was made from: take from it what the picture bears out, and go by the picture where they disagree.

The words describe ${kind === 'scene' ? 'the place' : kind === 'prop' ? 'the object' : 'the person or creature'} only. Never mention the picture, a sheet, panels, views, the pose, the backdrop or the studio light: the video model would copy them into the shot. Say what is there, never what is missing.`;

/** Asks the model whether an asset's words describe its picture. Nothing is saved. */
export async function checkWords(
  db: Db,
  llm: ClientFactory,
  b: CheckWordsBody,
): Promise<WordsCheck> {
  const picture = picturesOf(db, [b.sha256])[0];
  if (!picture)
    throw badRequest({ code: 'FILE_MISSING', message: 'That picture is not stored any more.' });
  const schema = z.toJSONSchema(Answer) as Record<string, unknown>;
  delete schema.$schema;
  const content = [
    {
      type: 'text',
      text: `Name: ${b.name || '(not named yet)'}\nWords: ${b.words.trim() || '(none yet)'}${!b.words.trim() && b.about?.trim() ? `\nThe picture was made from this request: ${b.about.trim()}` : ''}`,
    },
    attachmentBlock({
      sha256: picture.sha256,
      name: b.name || 'the picture',
      mime: picture.mime as Attachment['mime'],
    }),
  ] as unknown as Anthropic.Beta.Messages.BetaContentBlockParam[];
  let raw: string;
  try {
    raw = textOf(
      await callModel(
        {
          db,
          llm,
          settings: getLlmSettings(db),
          purpose: PURPOSE[b.kind],
          promptVersion: 0,
          projectId: b.project_id,
        },
        {
          max_tokens: 8000,
          system: system(b.kind),
          messages: [{ role: 'user', content }],
          output_config: { format: { type: 'json_schema', schema } },
        },
      ),
    );
  } catch (e) {
    // Not every model takes pictures.
    const refused = [400, 404, 415, 422].includes((e as { status?: number })?.status ?? 0);
    throw new HttpError(502, {
      code: 'LLM_FAILED',
      message: refused
        ? `The model could not read the picture. Choose one that takes pictures in Settings. It said: ${describeLlmError(e)}`
        : describeLlmError(e),
    });
  }
  const answer = Answer.safeParse(parsed(raw));
  if (!answer.success)
    throw new HttpError(502, {
      code: 'LLM_FAILED',
      message: 'The model’s answer could not be read. Check the words again.',
    });
  const { differences } = answer.data;
  const suggestion = answer.data.suggestion.trim();
  return { differences, suggestion: suggestion || b.words.trim() };
}

function parsed(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}
