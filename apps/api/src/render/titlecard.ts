import { copyFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

/** The card's font. src/render/ is one folder deeper than dist/, so look from both. */
const FONTS = [
  path.join(import.meta.dirname, '../../assets/Inter-Regular.ttf'),
  path.join(import.meta.dirname, '../assets/Inter-Regular.ttf'),
];
/** Average letter width as a share of the letter size, a little wide so lines never run out. */
const LETTER = 0.56;
const MAX_LINES = 5;

/** Breaks text into lines of at most `max` letters, and ends the last one with … if cut short. */
export function wrap(text: string, max: number, lines: number): string[] {
  const out: string[] = [];
  let line = '';
  for (let word of text.split(/\s+/).filter(Boolean)) {
    if (line && line.length + 1 + word.length > max) {
      out.push(line);
      line = '';
    }
    for (; word.length > max; word = word.slice(max)) out.push(word.slice(0, max));
    line = line ? `${line} ${word}` : word;
  }
  if (line) out.push(line);
  if (out.length <= lines) return out;
  const last = out[lines - 1]!.slice(0, max - 1).replace(/[\s.,;:]+$/, '');
  return [...out.slice(0, lines - 1), `${last}…`];
}

/**
 * An ffmpeg filter that writes a missing shot's code, title and description on the picture. Text
 * and font go in files in the work folder, named without a path, because the filter's own rules
 * for quotes, percent signs and Windows drive letters are easy to trip over.
 */
export async function titleCard(
  dir: string,
  size: { width: number; height: number },
  text: { code: string; title: string; description: string },
): Promise<string> {
  await copyFont(dir);
  const unit = Math.min(size.width, size.height) / 720;
  const width = size.width * 0.86;
  const row = (px: number, color: string, gap: number, words: string, lines: number) => {
    const letters = Math.floor(width / (px * unit * LETTER));
    return wrap(words, letters, lines).map((line, i) => ({
      line,
      color,
      px: Math.round(px * unit),
      down: Math.round((px * 1.35 + (i === 0 ? gap : 0)) * unit),
    }));
  };
  const rows = [
    ...row(24, '0xb5abfc', 0, `${text.code} · Not rendered yet`, 1),
    ...row(48, '0xe9ebf5', 12, text.title, 2),
    ...row(26, '0xcfd3e5', 16, text.description, MAX_LINES),
  ];
  let y = Math.round((size.height - rows.reduce((a, r) => a + r.down, 0)) / 2);
  const filters: string[] = [];
  for (const [i, r] of rows.entries()) {
    y += r.down;
    await writeFile(path.join(dir, `line${i}.txt`), r.line);
    filters.push(
      // Lines sit on `y` whatever letters they have.
      `drawtext=fontfile=font.ttf:textfile=line${i}.txt:expansion=none:fontsize=${r.px}:fontcolor=${r.color}:x=${Math.round(size.width * 0.07)}:y=${y}-ascent`,
    );
  }
  return filters.join(',');
}

async function copyFont(dir: string) {
  for (const f of FONTS) {
    try {
      return await copyFile(f, path.join(dir, 'font.ttf'));
    } catch {
      // Look in the next place.
    }
  }
  throw new Error('The title card font is missing. Run git pull and pnpm install again.');
}
