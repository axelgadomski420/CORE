import { describe, expect, it } from 'vitest';
import { loadEnv, optionalIntegrationStatuses } from './config.js';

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

  it('lists every missing required variable at once (Stage 9)', () => {
    try {
      loadEnv({} as NodeJS.ProcessEnv);
      expect.unreachable('loadEnv must throw');
    } catch (e) {
      const msg = (e as Error).message;
      expect(msg).toMatch(/DATABASE_URL/);
      expect(msg).toMatch(/SESSION_SECRET/);
      expect(msg).toMatch(/CSRF_SECRET/);
      expect(msg).toMatch(/ENCRYPTION_KEY_HEX/);
    }
  });

  it('production requires HTTPS WEB_ORIGIN and secure cookies (Stage 9)', () => {
    const prod = { ...base, NODE_ENV: 'production', WEB_ORIGIN: 'https://radar.example.com', COOKIE_SECURE: 'true' };
    expect(loadEnv(prod as NodeJS.ProcessEnv).NODE_ENV).toBe('production');
    expect(() => loadEnv({ ...prod, WEB_ORIGIN: 'http://radar.example.com' } as NodeJS.ProcessEnv)).toThrow(
      /WEB_ORIGIN must be an https/,
    );
    expect(() => loadEnv({ ...prod, COOKIE_SECURE: 'false' } as NodeJS.ProcessEnv)).toThrow(/COOKIE_SECURE/);
    expect(() =>
      loadEnv({ ...prod, DATABASE_URL: 'postgres://radar:CHANGE_ME@db:5432/radar' } as NodeJS.ProcessEnv),
    ).toThrow(/placeholder DATABASE_URL/);
  });

  it('optional integrations report unconfigured without keys, configured with (Stage 9)', () => {
    const bare = optionalIntegrationStatuses(loadEnv({ ...base } as NodeJS.ProcessEnv));
    expect(bare.every((s) => s.status === 'unconfigured')).toBe(true);
    expect(bare.map((s) => s.name)).toContain('meta_muse');
    const withKeys = optionalIntegrationStatuses(
      loadEnv({ ...base, MODEL_API_KEY: 'sk-test', VAPID_PUBLIC_KEY: 'p'.repeat(20), VAPID_PRIVATE_KEY: 'q'.repeat(20) } as NodeJS.ProcessEnv),
    );
    expect(withKeys.find((s) => s.name === 'meta_muse')?.status).toBe('configured');
    expect(withKeys.find((s) => s.name === 'web_push')?.status).toBe('configured');
    expect(withKeys.find((s) => s.name === 'openrouter')?.status).toBe('unconfigured');
  });
});
