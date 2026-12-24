import { existsSync } from 'node:fs';
import path from 'node:path';

const under = (dirs: (string | undefined)[], files: string[]) =>
  dirs.flatMap((d) => (d ? files.map((f) => path.join(d, f)) : []));

/** Where Edge, Chrome and Chromium live. Every Windows 10 and 11 comes with Edge. */
function places(env: NodeJS.ProcessEnv): string[] {
  if (process.platform === 'win32')
    return under(
      [env['ProgramFiles(x86)'], env.ProgramFiles, env.LOCALAPPDATA],
      ['Microsoft\\Edge\\Application\\msedge.exe', 'Google\\Chrome\\Application\\chrome.exe'],
    );
  if (process.platform === 'darwin')
    return under(
      ['/Applications', env.HOME && path.join(env.HOME, 'Applications')],
      [
        'Google Chrome.app/Contents/MacOS/Google Chrome',
        'Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
        'Chromium.app/Contents/MacOS/Chromium',
      ],
    );
  return under(
    [...(env.PATH ?? '').split(':'), '/opt/pw-browsers'],
    ['google-chrome', 'google-chrome-stable', 'microsoft-edge', 'chromium', 'chromium-browser'],
  );
}

/** BROWSER_PATH, or the first browser on this computer that can draw a blockout. */
export const browserPath = (env: NodeJS.ProcessEnv = process.env): string | undefined =>
  env.BROWSER_PATH || places(env).find((p) => existsSync(p));
