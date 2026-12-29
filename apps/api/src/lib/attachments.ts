import { readFileSync } from 'node:fs';
import type { Attachment } from '@studio/shared';
import type { BlobStore } from './blobs.js';
import { smallPicture } from './smallpicture.js';

/**
 * Chat attachments are stored as `{ type: 'attachment', sha256, name, mime }` blocks, so the
 * saved chat stays small. Right before a model call they become real image, document or text
 * blocks read from the blob store.
 */
export type AttachmentBlock = { type: 'attachment' } & Attachment & {
    /** Always send a shrunken copy: a 16 megapixel library picture is over the size limits. */
    small?: boolean;
  };

let store: BlobStore | null = null;
export function setAttachmentStore(blobs: BlobStore) {
  store = blobs;
}

export const attachmentStore = () => store;

/** Longest text file sent as is; longer ones are cut with a note. */
const MAX_TEXT = 200_000;

export const attachmentBlock = (a: Attachment & { small?: boolean }): AttachmentBlock => ({
  type: 'attachment',
  sha256: a.sha256,
  name: a.name,
  mime: a.mime,
  ...(a.small && { small: true }),
});

type Block = { type: string; [k: string]: unknown };

async function expandOne(a: AttachmentBlock, small: boolean): Promise<Block[]> {
  if (!store) return [{ type: 'text', text: `[Attached ${a.name}, but it could not be read.]` }];
  let data: Buffer;
  try {
    data = readFileSync(store.pathOf(a.sha256));
  } catch {
    return [{ type: 'text', text: `[Attached ${a.name}, but the file is missing.]` }];
  }
  if (a.mime.startsWith('image/')) {
    const copy = small || a.small ? await smallPicture(store.pathOf(a.sha256)) : null;
    return [
      { type: 'text', text: `Attached picture: ${a.name}` },
      {
        type: 'image',
        source: {
          type: 'base64',
          media_type: copy ? 'image/jpeg' : a.mime,
          data: (copy ?? data).toString('base64'),
        },
      },
    ];
  }
  if (a.mime === 'application/pdf')
    return [
      {
        type: 'document',
        title: a.name,
        source: { type: 'base64', media_type: 'application/pdf', data: data.toString('base64') },
      },
    ];
  let text = data.toString('utf8');
  if (text.length > MAX_TEXT) text = `${text.slice(0, MAX_TEXT)}\n[Cut off: the file is longer.]`;
  return [{ type: 'text', text: `Attached file: ${a.name}\n\n${text}` }];
}

/**
 * The messages with every attachment block turned into what the model reads. With
 * `smallPictures`, big pictures go as a shrunken copy; the saved file stays as it is.
 */
export async function expandAttachments<M>(
  messages: M[],
  opts: { smallPictures?: boolean } = {},
): Promise<M[]> {
  const small = !!opts.smallPictures;
  const one = async (m: M): Promise<M> => {
    const content = (m as { content?: unknown }).content;
    if (!Array.isArray(content) || !content.some(isAttachment)) return m;
    const blocks = await Promise.all(
      (content as Block[]).map((b) =>
        isAttachment(b) ? expandOne(b as AttachmentBlock, small) : [b],
      ),
    );
    return { ...m, content: blocks.flat() };
  };
  return Promise.all(messages.map(one));
}

const isAttachment = (b: unknown) => (b as { type?: string })?.type === 'attachment';
