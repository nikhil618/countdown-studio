import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { build } from 'esbuild';
import puppeteer from 'puppeteer-core';
import type { FilmJob } from '@studio/blockout/job';
import { ToolError } from '../llm/tools.js';
import { ffmpegPath } from '../render/clipcheck.js';
import { browserPath } from './browser.js';

/** With no new frame for this long, the browser is stuck. */
const STALL_MS = 60_000;

/** Starts an ffmpeg that turns raw frames, bottom row first, into a clip. */
function encoder(file: string, w: number, h: number, fps: number, signal: AbortSignal) {
  const p = spawn(
    ffmpegPath(),
    [
      ...['-hide_banner', '-loglevel', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgba'],
      ...['-s', `${w}x${h}`, '-r', String(fps), '-i', '-'],
      ...['-vf', 'vflip', '-c:v', 'libx264', '-preset', 'veryfast'],
      ...['-crf', '16', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-f', 'mp4', file],
    ],
    { windowsHide: true, signal, stdio: ['pipe', 'ignore', 'pipe'] },
  );
  let log = '';
  p.stderr.on('data', (c: Buffer) => (log = (log + c.toString()).slice(-5000)));
  const done = new Promise<void>((resolve, reject) => {
    p.on('error', reject);
    p.on('close', (code) =>
      code === 0
        ? resolve()
        : reject(new Error(log.trim().split('\n').at(-1) || `ffmpeg stopped with code ${code}`)),
    );
  });
  // Seen by whoever waits for `done`; a pipe that breaks first must not end the studio.
  done.catch(() => {});
  p.stdin.on('error', () => {});
  return {
    async write(frame: Buffer) {
      if (!p.stdin.write(frame)) await Promise.race([once(p.stdin, 'drain'), done]);
    },
    end() {
      p.stdin.end();
      return done;
    },
  };
}

let bundled: Promise<string> | undefined;
/** The drawing page's script, with Three.js in it. Built once, on first use. */
function pageScript(): Promise<string> {
  bundled ??= build({
    entryPoints: [createRequire(import.meta.url).resolve('@studio/blockout/page')],
    ...{ bundle: true, write: false, minify: true, format: 'iife', logLevel: 'silent' },
  }).then((r) => r.outputFiles[0]!.text);
  bundled.catch(() => (bundled = undefined));
  return bundled;
}

async function body(req: IncomingMessage, limit: number): Promise<Buffer> {
  const parts: Buffer[] = [];
  let n = 0;
  for await (const c of req as AsyncIterable<Buffer>) {
    if ((n += c.length) > limit) throw new Error('too much');
    parts.push(c);
  }
  return Buffer.concat(parts);
}

export type DrawOptions = FilmJob & {
  color: string;
  depth: string;
  signal: AbortSignal;
  onProgress: (done: number) => void;
};

/**
 * Films a scene into two clips: the colored figures, and how far everything is. A hidden browser
 * draws it with Three.js and hands the frames to ffmpeg through a server only this computer can
 * reach, open for as long as the filming takes.
 */
export async function drawVideo(o: DrawOptions) {
  const executablePath = browserPath();
  if (!executablePath)
    throw new ToolError(
      'Drawing a blockout needs Chrome or Edge on this computer. Install one, or set BROWSER_PATH in .env, then press Draw it again.',
    );
  const script = await pageScript();
  const { w, h, fps, frames } = o;
  const job: FilmJob = { scene: o.scene, duration: o.duration, w, h, fps, frames, lead: o.lead };
  const stop = new AbortController();
  const signal = AbortSignal.any([o.signal, stop.signal]);
  signal.throwIfAborted();
  const size = w * h * 4;
  const secret = `/${randomBytes(16).toString('hex')}/`;
  let next = 0;
  let last = Date.now();
  let finish = () => {};
  let fail = (_: Error) => {};
  const filmed = new Promise<void>((resolve, reject) => ([finish, fail] = [resolve, reject]));
  filmed.catch(() => {});
  const aborted = () => fail(signal.reason as Error);
  signal.addEventListener('abort', aborted, { once: true });

  const color = encoder(o.color, w, h, fps, signal);
  const depth = encoder(o.depth, w, h, fps, signal);
  const server = createServer((req, res) => {
    const answer = async () => {
      const at = req.url?.startsWith(secret) ? req.url.slice(secret.length) : undefined;
      const send = (type: string, text: string) =>
        res.writeHead(200, { 'content-type': type }).end(text);
      if (at === '')
        return send(
          'text/html',
          '<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,"><body><script src="page.js"></script>',
        );
      if (at === 'page.js') return send('text/javascript', script);
      if (at === 'job') return send('application/json', JSON.stringify(job));
      if (at === 'error' && req.method === 'POST') {
        fail(new Error(`The browser could not draw it: ${await body(req, 10_000)}`));
        return send('text/plain', '');
      }
      if (at === `frame/${next}` && req.method === 'POST') {
        const px = await body(req, size * 2);
        if (px.length !== size * 2) throw new Error('a frame of another size');
        await Promise.all([color.write(px.subarray(0, size)), depth.write(px.subarray(size))]);
        next++;
        last = Date.now();
        o.onProgress(next / frames);
        send('text/plain', '');
        if (next === frames) finish();
        return;
      }
      res.writeHead(404).end();
    };
    answer().catch((e: Error) => {
      fail(e);
      res.destroy();
    });
  });
  let browser: Awaited<ReturnType<typeof puppeteer.launch>> | undefined;
  const watch = setInterval(() => {
    if (Date.now() - last > STALL_MS) fail(new Error('The browser stopped drawing.'));
  }, 1000);
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    browser = await puppeteer.launch({
      executablePath,
      headless: true,
      args: [
        '--mute-audio',
        // Draws on the processor where there is no graphics card to use.
        '--enable-unsafe-swiftshader',
        // Often not allowed on Linux servers. The browser only ever opens the studio's own page.
        ...(process.platform === 'linux' ? ['--no-sandbox'] : []),
      ],
    });
    browser.on('disconnected', () => fail(new Error('The browser closed before it was done.')));
    const page = await browser.newPage();
    page.on('pageerror', (e) => fail(new Error(`The browser could not draw it: ${String(e)}`)));
    const { port } = server.address() as AddressInfo;
    await Promise.race([page.goto(`http://127.0.0.1:${port}${secret}`), filmed]);
    await filmed;
    await Promise.all([color.end(), depth.end()]);
  } catch (err) {
    stop.abort();
    // A stop shows up as whatever it interrupted; say it was the stop.
    o.signal.throwIfAborted();
    throw err;
  } finally {
    clearInterval(watch);
    signal.removeEventListener('abort', aborted);
    await browser?.close().catch(() => {});
    server.closeAllConnections();
    server.close();
  }
}
