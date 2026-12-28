import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

/**
 * A mark that changes when an update means open pages have to reload: the built studio and web
 * app, or, when run from source, what the API and the pages agree on (a dev server reloads the
 * rest by itself).
 */
export function buildMark(webDist: string, self = import.meta.filename): string {
  let files = [self, path.join(webDist, 'index.html')];
  if (self.endsWith('.ts')) {
    const src = path.dirname(createRequire(import.meta.url).resolve('@studio/shared'));
    files = readdirSync(src)
      .filter((f) => !f.includes('.test.'))
      .sort()
      .map((f) => path.join(src, f));
  }
  const hash = createHash('sha256');
  for (const f of files) if (existsSync(f)) hash.update(readFileSync(f));
  return hash.digest('hex').slice(0, 12);
}
