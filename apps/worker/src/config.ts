import { z } from 'zod';

/**
 * Worker environment validation (Stage 9): same fail-fast contract as the
 * API — refuse to start with a readable list of what is missing instead of
 * failing later inside a job. The worker has no session/CSRF surface; its
 * required secret is the encryption key used to decrypt webhook signing
 * secrets at delivery time (Stage 8), mandatory in production.
 */
const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  WORKER_POLL_MS: z.coerce.number().int().min(100).max(60_000).default(1000),
  // Web Push (Stage 7): without VAPID keys delivery is skipped (unconfigured).
  VAPID_PUBLIC_KEY: z.string().min(16).optional(),
  VAPID_PRIVATE_KEY: z.string().min(16).optional(),
  VAPID_SUBJECT: z.string().min(3).max(256).optional(),
  // Webhooks (Stage 8): decrypts per-webhook signing secrets at delivery
  // time. Without it, deliveries fail honestly with a named error.
  ENCRYPTION_KEY_HEX: z
    .string()
    .regex(/^[0-9a-fA-F]{64}$/, 'ENCRYPTION_KEY_HEX must be 64 hex characters (32 bytes)')
    .optional(),
  // Build identity for the startup line (injected at deploy time).
  GIT_SHA: z.string().min(1).default('dev'),
});

export type WorkerEnv = z.infer<typeof envSchema>;

export function loadWorkerEnv(source: NodeJS.ProcessEnv = process.env): WorkerEnv {
  const parsed = envSchema.safeParse(source);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid worker environment configuration:\n${issues}\nSee .env.example for the full list.`);
  }
  const env = parsed.data;
  const problems: string[] = [];
  if ((env.VAPID_PUBLIC_KEY && !env.VAPID_PRIVATE_KEY) || (!env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY)) {
    problems.push('VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY must be set together (or both omitted)');
  }
  if (env.NODE_ENV === 'production') {
    if (!env.ENCRYPTION_KEY_HEX) {
      problems.push('ENCRYPTION_KEY_HEX is required in production (webhook secret decryption)');
    } else if (/^0{64}$/.test(env.ENCRYPTION_KEY_HEX)) {
      problems.push('zero ENCRYPTION_KEY_HEX (value copied from an example file)');
    }
    if (env.DATABASE_URL.includes('CHANGE_ME') || env.DATABASE_URL.startsWith('change-me')) {
      problems.push('placeholder DATABASE_URL (value copied from an example file)');
    }
  }
  if (problems.length > 0) {
    throw new Error(`Refusing to start worker:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
  }
  return env;
}

/** Optional integrations the worker reports at boot (never boot errors). */
export function workerIntegrationStatuses(env: WorkerEnv): { name: string; status: 'configured' | 'unconfigured' }[] {
  return [
    {
      name: 'web_push',
      status: env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY ? 'configured' : 'unconfigured',
    },
    {
      name: 'webhook_signing',
      status: env.ENCRYPTION_KEY_HEX ? 'configured' : 'unconfigured',
    },
  ];
}
