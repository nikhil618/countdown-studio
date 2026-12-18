import { describe, expect, it } from 'vitest';
import { HealthResponse } from './health.js';

describe('HealthResponse', () => {
  it('accepts a valid health body', () => {
    const body = {
      ok: true,
      service: 'countdown-studio',
      version: '0.0.0',
      uptime_s: 1.5,
      pods: { total: 0, working: 0 },
    };
    expect(HealthResponse.parse(body)).toEqual(body);
  });
  it('rejects negative pod counts', () => {
    const body = {
      ok: true,
      service: 'countdown-studio',
      version: '0.0.0',
      uptime_s: 0,
      pods: { total: -1, working: 0 },
    };
    expect(HealthResponse.safeParse(body).success).toBe(false);
  });
});
