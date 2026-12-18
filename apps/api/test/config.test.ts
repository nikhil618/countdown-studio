import { describe, expect, it } from 'vitest';
import { loadConfig, readSecret } from '../src/config.js';

describe('loadConfig', () => {
  it('applies defaults', () => {
    const c = loadConfig({});
    expect(c.host).toBe('127.0.0.1');
    expect(c.port).toBe(8790);
  });
  it('rejects a bad port', () => {
    expect(() => loadConfig({ PORT: 'abc' })).toThrow(/PORT/);
  });
});

describe('readSecret', () => {
  it('reads a secret by name', () => {
    expect(readSecret('POD_1_PASSWORD', { POD_1_PASSWORD: 'x' })).toBe('x');
    expect(readSecret('POD_2_PASSWORD', {})).toBeUndefined();
  });
  it('refuses names that are not env-variable shaped', () => {
    expect(() => readSecret('../etc', {})).toThrow();
  });
});
