import type { PageErrorBody } from '@studio/shared';

/** Reports per page load, so an error in a loop can't flood the studio. */
const MAX_REPORTS = 20;
const sent = new Set<string>();

/** Tells the studio about an error in the web app, once per message. Never throws. */
export function reportPageError(raw: unknown) {
  const e = raw instanceof Error ? raw : new Error(String(raw));
  // Failed requests are already recorded by the API; canceled ones and lost connections are not errors here.
  if (e.name === 'ApiError' || e.name === 'AbortError' || /failed to fetch/i.test(e.message))
    return;
  // Browsers raise this harmless one while panels resize.
  if (e.message.startsWith('ResizeObserver loop')) return;
  // Shot ids and the like would make one screen look like many.
  const path = location.pathname.replace(/\/[a-z]+_[\w-]{8,}/g, '/:id');
  const key = `${path} ${e.message}`;
  if (sent.has(key) || sent.size >= MAX_REPORTS) return;
  sent.add(key);
  const body: PageErrorBody = {
    message: `${e.name}: ${e.message}`.slice(0, 2000),
    stack: e.stack?.slice(0, 8000),
    path,
  };
  void fetch('/api/issues/page', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }).catch(() => undefined);
}

/** Reports errors nothing else caught. */
export function watchPageErrors() {
  window.addEventListener('error', (e) => reportPageError(e.error ?? e.message));
  window.addEventListener('unhandledrejection', (e) => reportPageError(e.reason));
}
