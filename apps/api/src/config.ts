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
  // Model providers (Phase 3, MODEL_ROUTING): both optional. Without a key
  // the router is `unconfigured` and missions run in no-AI mode — the API
  // must start and say so, never invent a key.
  OPENROUTER_API_KEY: z.string().min(1).optional(),
  OPENROUTER_BASE_URL: z.string().url().default('https://openrouter.ai/api/v1'),
  OPENAI_API_KEY: z.string().min(1).optional(),
  OPENAI_BASE_URL: z.string().url().default('https://api.openai.com/v1'),
  MODEL_CATALOG_TTL_MS: z.coerce.number().int().min(0).max(3_600_000).default(300_000),
  // Search providers (Stage 5): all optional. Without keys the keyed
  // adapters report 'unconfigured' and are never called; keyless Polish
  // registries (KRS, Biała Lista, ELI, BZP) need no configuration.
  TAVILY_API_KEY: z.string().min(1).optional(),
  BRAVE_API_KEY: z.string().min(1).optional(),
  EXA_API_KEY: z.string().min(1).optional(),
  CEIDG_API_TOKEN: z.string().optional(),
  SEARXNG_BASE_URL: z.string().url().optional(),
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
