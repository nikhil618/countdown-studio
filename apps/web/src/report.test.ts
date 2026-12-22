import { afterEach, expect, it, vi } from 'vitest';
import { reportPageError } from './report';
import { ApiError } from './api';

afterEach(() => vi.unstubAllGlobals());

it('reports a page error once, and leaves failed requests to the API', () => {
  const fetch = vi.fn(async () => new Response(null, { status: 204 }));
  vi.stubGlobal('fetch', fetch);
  reportPageError(new TypeError('x is undefined'));
  reportPageError(new TypeError('x is undefined'));
  reportPageError(new ApiError(404, 'Build not found'));
  reportPageError(new TypeError('Failed to fetch'));
  expect(fetch).toHaveBeenCalledTimes(1);
  const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
  expect(url).toBe('/api/issues/page');
  expect(JSON.parse(init.body as string)).toMatchObject({
    message: 'TypeError: x is undefined',
    path: '/',
  });
});
