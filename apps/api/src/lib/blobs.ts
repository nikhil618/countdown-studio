import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Transform, type Readable } from 'node:stream';

/**
 * Content-addressed file store under `<dataDir>/blobs/ab/<sha256>`. The same bytes are
 * stored once, however many assets or versions point at them.
 */
export class BlobStore {
  constructor(private root: string) {}

  pathOf(sha256: string): string {
    if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error('bad sha256');
    return path.join(this.root, sha256.slice(0, 2), sha256);
  }

  /** Streams `input` to disk while hashing it. Returns the hash and size. */
  async put(input: Readable): Promise<{ sha256: string; bytes: number }> {
    const tmpDir = path.join(this.root, 'tmp');
    await mkdir(tmpDir, { recursive: true });
    const tmp = path.join(tmpDir, randomBytes(8).toString('hex'));
    const hash = createHash('sha256');
    let bytes = 0;
    const tap = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        hash.update(chunk);
        bytes += chunk.length;
        cb(null, chunk);
      },
    });
    try {
      await pipeline(input, tap, createWriteStream(tmp));
      // A truncated multipart upload ends the stream without an error; the caller checks.
      const sha256 = hash.digest('hex');
      const dest = this.pathOf(sha256);
      await mkdir(path.dirname(dest), { recursive: true });
      if (await exists(dest)) await rm(tmp, { force: true });
      else await rename(tmp, dest);
      return { sha256, bytes };
    } catch (err) {
      await rm(tmp, { force: true });
      throw err;
    }
  }

  /** The file's bytes, or just `start` to `end` (both included). */
  read(sha256: string, range?: { start: number; end: number }) {
    return createReadStream(this.pathOf(sha256), range);
  }
}

async function exists(p: string) {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}
