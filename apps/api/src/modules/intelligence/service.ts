import {
  createProviders,
  envFromProcess,
  executeSearch,
  persistExecutedSearch,
  type ExecutedSearch,
  type Provider,
  type ProviderEnv,
} from '@radar/providers';
import type { Env } from '../../config.js';
import type { Db } from '../../db/pool.js';

/**
 * Stage 5 intelligence service: provider construction from environment,
 * live-verification evidence (provider_health) and registry status
 * updates. A provider becomes 'connected' ONLY on recorded live success;
 * a live failure marks it 'temporarily_unavailable' with the error kept
 * as evidence; an unconfigured keyed adapter stays 'disabled' and is
 * never called.
 */

export function providerEnv(env: Env): ProviderEnv {
  return {
    ...envFromProcess(),
    TAVILY_API_KEY: env.TAVILY_API_KEY,
    BRAVE_API_KEY: env.BRAVE_API_KEY,
    EXA_API_KEY: env.EXA_API_KEY,
    CEIDG_API_TOKEN: env.CEIDG_API_TOKEN,
    SEARXNG_BASE_URL: env.SEARXNG_BASE_URL,
  };
}

export function providersFor(env: Env): Provider[] {
  return createProviders(providerEnv(env));
}

export interface HealthRecord {
  provider: string;
  ok: boolean;
  status_after: string;
  latency_ms: number | null;
  error: string | null;
}

export async function recordHealth(
  db: Db,
  providerCode: string,
  outcome: { ok: boolean; statusAfter: string; latencyMs: number | null; error: string | null; detail?: Record<string, unknown> },
): Promise<void> {
  const provider = await db.query<{ id: string }>('SELECT id FROM providers WHERE code = $1', [providerCode]);
  if (!provider.rows[0]) return;
  await db.query(
    `INSERT INTO provider_health (provider_id, ok, status_after, latency_ms, error, detail) VALUES ($1,$2,$3,$4,$5,$6)`,
    [provider.rows[0].id, outcome.ok, outcome.statusAfter, outcome.latencyMs, outcome.error, JSON.stringify(outcome.detail ?? {})],
  );
  await db.query(
    `UPDATE providers SET status = $2, last_checked_at = now(),
            last_verified_at = CASE WHEN $3 THEN CURRENT_DATE ELSE last_verified_at END,
            metadata = metadata || $4
      WHERE code = $1`,
    [
      providerCode,
      outcome.statusAfter,
      outcome.ok,
      JSON.stringify(outcome.ok ? { stage5: 'live_verified' } : { stage5_last_error: outcome.error }),
    ],
  );
}

/** Record the outcome of a real search fan-out into provider health. */
export async function recordSearchOutcomes(db: Db, executed: ExecutedSearch): Promise<void> {
  for (const outcome of executed.outcomes) {
    if (outcome.status === 'ok') {
      await recordHealth(db, outcome.providerId, { ok: true, statusAfter: 'connected', latencyMs: outcome.latencyMs, error: null });
    } else if (outcome.status === 'error') {
      await recordHealth(db, outcome.providerId, {
        ok: false,
        statusAfter: 'temporarily_unavailable',
        latencyMs: outcome.latencyMs,
        error: outcome.error ?? 'unknown error',
      });
    }
  }
}

export async function runSearchExecution(
  db: Db,
  env: Env,
  input: { organizationId: string; userId: string; projectId?: string | null; missionId?: string | null; query: string },
): Promise<{ searchId: string; executed: ExecutedSearch }> {
  const executed = await executeSearch(providersFor(env), input.query);
  const persisted = await persistExecutedSearch(db as never, {
    organizationId: input.organizationId,
    userId: input.userId,
    projectId: input.projectId ?? null,
    missionId: input.missionId ?? null,
    query: input.query,
    executed,
  });
  await recordSearchOutcomes(db, executed);
  return { searchId: persisted.searchId, executed };
}

/**
 * Live verification probes. Keyless providers get a real, minimal call;
 * web-fetch is probed against the IANA example domain; rss is probed
 * against a public feed. Keyed adapters without keys are recorded as
 * unconfigured WITHOUT any HTTP call.
 */
const PROBES: Record<string, { query: string; nip?: string; krs?: string; url?: string }> = {
  krs: { query: 'ORLEN', krs: '0000028860' },
  'biala-lista': { query: 'ORLEN', nip: '7740001454' },
  eli: { query: 'Kodeks cywilny' },
  bzp: { query: 'sprzęt medyczny' },
};

export async function verifyProviders(db: Db, env: Env): Promise<HealthRecord[]> {
  const providers = providersFor(env);
  const records: HealthRecord[] = [];
  for (const provider of providers) {
    const id = provider.definition.id;
    if (provider.configuredStatus === 'unconfigured') {
      const rec = { provider: id, ok: false, status_after: 'disabled', latency_ms: null, error: provider.unconfiguredReason ?? 'unconfigured' };
      await recordHealth(db, id, { ok: false, statusAfter: 'disabled', latencyMs: null, error: rec.error, detail: { probe: 'none_unconfigured' } });
      records.push(rec);
      continue;
    }
    const started = Date.now();
    try {
      if (id === 'web-fetch') {
        await provider.fetch!('https://example.com/');
      } else if (id === 'rss') {
        await provider.fetch!('https://hnrss.org/frontpage');
      } else {
        const probe = PROBES[id] ?? { query: 'test' };
        const results = await provider.search({ ...probe, limit: 3 });
        if (results.length === 0) throw new Error('probe returned no results');
      }
      const rec = { provider: id, ok: true, status_after: 'connected', latency_ms: Date.now() - started, error: null };
      await recordHealth(db, id, { ok: true, statusAfter: 'connected', latencyMs: rec.latency_ms, error: null, detail: { probe: 'live' } });
      records.push(rec);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      const rec = { provider: id, ok: false, status_after: 'temporarily_unavailable', latency_ms: Date.now() - started, error: message };
      await recordHealth(db, id, { ok: false, statusAfter: 'temporarily_unavailable', latencyMs: rec.latency_ms, error: message, detail: { probe: 'live' } });
      records.push(rec);
    }
  }
  return records;
}
