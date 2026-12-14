import { z } from 'zod';

/**
 * Environment validation at startup (task Phase 2 §7): fail fast with a
 * readable error instead of running misconfigured. No secrets have defaults
 * in production; development defaults are explicit and local-only.
 */
const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  HOST: z.string().default('0.0.0.0'),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  SESSION_SECRET: z.string().min(32, 'SESSION_SECRET must be at least 32 characters'),
  CSRF_SECRET: z.string().min(32, 'CSRF_SECRET must be at least 32 characters'),
  ENCRYPTION_KEY_HEX: z
    .string()
    .regex(/^[0-9a-fA-F]{64}$/, 'ENCRYPTION_KEY_HEX must be 64 hex characters (32 bytes)'),
  WEB_ORIGIN: z.string().url().default('http://localhost:5173'),
  COOKIE_SECURE: z
    .union([z.literal('true'), z.literal('false')])
    .default('false')
    .transform((v) => v === 'true'),
  SESSION_TTL_DAYS: z.coerce.number().int().min(1).max(90).default(30),
});

export type Env = z.infer<typeof envSchema>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = envSchema.safeParse(source);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid environment configuration:\n${issues}\nSee .env.example for the full list.`);
  }
  if (parsed.data.NODE_ENV === 'production') {
    if (parsed.data.SESSION_SECRET.startsWith('change-me') || parsed.data.CSRF_SECRET.startsWith('change-me')) {
      throw new Error('Refusing to start in production with placeholder SESSION_SECRET/CSRF_SECRET.');
    }
    if (/^0{64}$/.test(parsed.data.ENCRYPTION_KEY_HEX)) {
      throw new Error('Refusing to start in production with a zero ENCRYPTION_KEY_HEX.');
    }
  }
  return parsed.data;
}
