import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream, readdirSync, statSync } from 'node:fs';
import { mkdir, rename, rm, stat, utimes } from 'node:fs/promises';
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
      if (await exists(dest)) {
        // In use again from now, so a clean up doesn't take it for an old file.
        const at = new Date();
        await utimes(dest, at, at);
        await rm(tmp, { force: true });
      } else await rename(tmp, dest);
      return { sha256, bytes };
    } catch (err) {
      await rm(tmp, { force: true });
      throw err;
    }
  }

  /** Every stored file, with its size and when it was last stored. */
  list(): { sha256: string; bytes: number; at: number }[] {
    const names = (dir: string) => {
      try {
        return readdirSync(dir);
      } catch {
        return [];
      }
    };
    return names(this.root)
      .filter((d) => /^[0-9a-f]{2}$/.test(d))
      .flatMap((d) => names(path.join(this.root, d)))
      .filter((n) => /^[0-9a-f]{64}$/.test(n))
      .flatMap((sha256) => {
        const s = statSync(this.pathOf(sha256), { throwIfNoEntry: false });
        return s ? [{ sha256, bytes: s.size, at: s.mtimeMs }] : [];
      });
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
