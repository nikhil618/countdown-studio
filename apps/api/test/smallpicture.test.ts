import { spawnSync } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { mkdtemp, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { attachmentBlock, expandAttachments, setAttachmentStore } from '../src/lib/attachments.js';
import { BlobStore } from '../src/lib/blobs.js';
import { MAX_INLINE_BYTES, smallPicture } from '../src/lib/smallpicture.js';
import { ffmpegPath } from '../src/render/clipcheck.js';

const dir = () => mkdtemp(path.join(os.tmpdir(), 'studio-'));

/** A noisy PNG, the worst case for making it small. */
async function noisy(w: number, h: number) {
  const file = path.join(await dir(), 'big.png');
  const src = `nullsrc=s=${w}x${h},geq=random(1)*255:128:128`;
  const r = spawnSync(ffmpegPath(), ['-f', 'lavfi', '-i', src, '-frames:v', '1', '-y', file]);
  expect(r.status).toBe(0);
  return file;
}
type Sent = { content: { type: string; source?: { media_type: string; data: string } }[] };

describe('small pictures', () => {
  it('sends a big picture as a small JPEG only when asked, and keeps the file', async () => {
    const file = await noisy(1344, 768);
    const before = (await stat(file)).size;
    expect(before).toBeGreaterThan(MAX_INLINE_BYTES);
    const store = new BlobStore(await dir());
    const { sha256 } = await store.put(createReadStream(file));
    setAttachmentStore(store);
    const block = attachmentBlock({ sha256, name: 'Sewer Tunnel', mime: 'image/png' });
    const ask = async (smallPictures: boolean) => {
      const [m] = await expandAttachments([{ role: 'user', content: [block] }], { smallPictures });
      return (m as unknown as Sent).content[1]!.source!;
    };

    const small = await ask(true);
    const bytes = Buffer.from(small.data, 'base64');
    expect(small.media_type).toBe('image/jpeg');
    expect(bytes.length).toBeLessThanOrEqual(MAX_INLINE_BYTES);
    expect([...bytes.subarray(0, 2)]).toEqual([0xff, 0xd8]);

    const full = await ask(false);
    expect(full.media_type).toBe('image/png');
    expect(Buffer.from(full.data, 'base64')).toHaveLength(before);
    expect((await stat(store.pathOf(sha256))).size).toBe(before);
  });

  it('leaves small and unreadable files alone', async () => {
    const d = await dir();
    const tiny = path.join(d, 'tiny');
    await writeFile(tiny, 'x');
    expect(await smallPicture(tiny)).toBeNull();
    const broken = path.join(d, 'broken');
    await writeFile(broken, Buffer.alloc(MAX_INLINE_BYTES + 1, 7));
    expect(await smallPicture(broken)).toBeNull();
  });
});
