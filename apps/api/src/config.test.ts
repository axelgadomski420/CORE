import { describe, expect, it } from 'vitest';
import { loadEnv } from './config.js';

const base = {
  DATABASE_URL: 'postgres://radar:radar@localhost:55432/radar_test',
  SESSION_SECRET: 's'.repeat(32),
  CSRF_SECRET: 'c'.repeat(32),
  ENCRYPTION_KEY_HEX: 'a'.repeat(64),
};

describe('env validation (fail-fast)', () => {
  it('accepts a complete config', () => {
    const env = loadEnv({ ...base } as NodeJS.ProcessEnv);
    expect(env.PORT).toBe(4000);
    expect(env.COOKIE_SECURE).toBe(false);
  });
  it('rejects a missing DATABASE_URL with a readable error', () => {
    const { DATABASE_URL: _omit, ...rest } = base;
    expect(() => loadEnv(rest as NodeJS.ProcessEnv)).toThrow(/DATABASE_URL/);
  });
  it('rejects a short SESSION_SECRET', () => {
    expect(() => loadEnv({ ...base, SESSION_SECRET: 'short' } as NodeJS.ProcessEnv)).toThrow(/SESSION_SECRET/);
  });
  it('rejects placeholder secrets in production', () => {
    expect(() =>
      loadEnv({ ...base, NODE_ENV: 'production', SESSION_SECRET: 'change-me-at-least-32-chars-long' } as NodeJS.ProcessEnv),
    ).toThrow(/placeholder/);
  });
});
