import { describe, expect, it } from 'vitest';
import { loadWorkerEnv, workerIntegrationStatuses } from './config.js';

const base = {
  DATABASE_URL: 'postgres://radar:radar@localhost:55432/radar_test',
};

describe('worker env validation (Stage 9, fail-fast)', () => {
  it('accepts a minimal complete config and reports unconfigured optionals', () => {
    const env = loadWorkerEnv({ ...base } as NodeJS.ProcessEnv);
    expect(env.WORKER_POLL_MS).toBe(1000);
    expect(workerIntegrationStatuses(env)).toEqual([
      { name: 'web_push', status: 'unconfigured' },
      { name: 'webhook_signing', status: 'unconfigured' },
    ]);
  });

  it('refuses to start without DATABASE_URL and names it', () => {
    expect(() => loadWorkerEnv({} as NodeJS.ProcessEnv)).toThrow(/Invalid worker environment configuration:[\s\S]*DATABASE_URL/);
  });

  it('rejects a half-configured VAPID pair', () => {
    expect(() =>
      loadWorkerEnv({ ...base, VAPID_PUBLIC_KEY: 'x'.repeat(20) } as NodeJS.ProcessEnv),
    ).toThrow(/VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY must be set together/);
  });

  it('requires a real ENCRYPTION_KEY_HEX in production', () => {
    expect(() => loadWorkerEnv({ ...base, NODE_ENV: 'production' } as NodeJS.ProcessEnv)).toThrow(
      /ENCRYPTION_KEY_HEX is required in production/,
    );
    expect(() =>
      loadWorkerEnv({ ...base, NODE_ENV: 'production', ENCRYPTION_KEY_HEX: '0'.repeat(64) } as NodeJS.ProcessEnv),
    ).toThrow(/zero ENCRYPTION_KEY_HEX/);
    const env = loadWorkerEnv({
      ...base,
      NODE_ENV: 'production',
      ENCRYPTION_KEY_HEX: 'a'.repeat(64),
    } as NodeJS.ProcessEnv);
    expect(workerIntegrationStatuses(env)).toContainEqual({ name: 'webhook_signing', status: 'configured' });
  });
});
