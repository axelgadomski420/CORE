import {
  createProviders,
  envFromProcess,
  executeSearch,
  persistExecutedSearch,
  type ExecutedSearch,
  type Provider,
} from '@radar/providers';
import type { ExecuteProviderStepFn, MissionRow } from '@radar/agents';
import type pg from 'pg';

/**
 * Stage 5 provider-step executor for the worker: SEARCH / BUSINESS / WEB
 * (and LEGAL / PUBLIC_RECORDS via the registries) run REAL searches and
 * fetches through @radar/providers and persist results + claims as step
 * artifacts. Categories without any provider stay blocked with a reason —
 * nothing is fabricated. Fetched content is marked untrusted and is never
 * fed back into planning (the planner is rule-based and reads only the
 * user's query).
 */

export function workerProviders(): Provider[] {
  return createProviders(envFromProcess());
}

interface SlimResult {
  title: string;
  url: string;
  provider: string;
  structured: Record<string, unknown> | null;
}

function claimsWithIds(executed: ExecutedSearch, resultIds: string[]) {
  return executed.claims.map((claim) => ({
    statement: claim.statement,
    field_key: claim.fieldKey,
    claim_type: claim.claimType,
    status: claim.status,
    confidence: claim.confidence,
    citations: claim.citations.map((c) => ({
      fragment: c.fragment,
      domain: executed.results[c.resultIndex]?.domain ?? '',
      search_result_id: resultIds[c.resultIndex] || null,
    })),
  }));
}

async function runAndPersist(
  db: pg.Pool,
  providers: Provider[],
  mission: MissionRow,
  query: string,
): Promise<Record<string, unknown>> {
  const executed = await executeSearch(providers, query);
  const persisted = await persistExecutedSearch(db as never, {
    organizationId: mission.organization_id,
    userId: mission.user_id,
    missionId: mission.id,
    query,
    executed,
  });
  const base = {
    executed: true,
    untrusted_content: true,
    search_id: persisted.searchId,
    providers: executed.outcomes.map((o) => ({ provider: o.providerId, status: o.status, error: o.error ?? null })),
    unavailable: executed.plan.unavailable,
    results_count: executed.results.length,
    duplicates_removed: executed.duplicatesRemoved,
    results: executed.results.slice(0, 10).map(
      (r): SlimResult => ({ title: r.title, url: r.url, provider: r.providerId, structured: r.structured }),
    ),
    claims: claimsWithIds(executed, persisted.resultIds),
  };
  if (executed.results.length === 0) {
    return {
      ...base,
      blocked: true,
      reason_code:
        executed.plan.providerIds.length === 0
          ? 'no_provider'
          : executed.outcomes.some((o) => o.status === 'error')
            ? 'provider_error'
            : 'no_results',
      note:
        executed.plan.unavailable.length > 0
          ? `No provider could serve this query: ${executed.plan.unavailable.map((u) => `${u.providerId} (${u.reason})`).join('; ')}`
          : 'Providers answered but returned no results for this query.',
    };
  }
  return base;
}

type PriorList = { output: Record<string, unknown> | null }[];

function priorOutputs(prior: PriorList): Record<string, unknown>[] {
  return prior.map((p) => p.output).filter((o): o is Record<string, unknown> => o !== null);
}

function firstCompany(prior: PriorList): Record<string, unknown> | null {
  for (const output of priorOutputs(prior)) {
    const results = output['results'];
    if (Array.isArray(results)) {
      for (const r of results as SlimResult[]) {
        if (r.structured && r.structured['entity_type'] === 'company') return r.structured;
      }
    }
  }
  return null;
}

function priorClaims(prior: PriorList): unknown[] {
  const claims: unknown[] = [];
  for (const output of priorOutputs(prior)) {
    if (Array.isArray(output['claims'])) claims.push(...(output['claims'] as unknown[]));
  }
  return claims;
}

function firstResultUrl(prior: PriorList): string | null {
  for (const output of priorOutputs(prior)) {
    const results = output['results'];
    if (Array.isArray(results) && results[0] && typeof (results[0] as SlimResult).url === 'string') {
      return (results[0] as SlimResult).url;
    }
  }
  return null;
}

export function makeProviderStepExecutor(db: pg.Pool): ExecuteProviderStepFn {
  const providers = workerProviders();
  return async (step, mission, prior) => {
    const agent = step.agent_id;
    if (agent === 'SEARCH' || agent === 'DEEP_RESEARCH' || agent === 'LEGAL' || agent === 'PUBLIC_RECORDS') {
      return runAndPersist(db, providers, mission, mission.goal);
    }
    if (agent === 'BUSINESS') {
      const company = firstCompany(prior);
      if (company) {
        return {
          executed: true,
          untrusted_content: true,
          company,
          claims: priorClaims(prior),
          note: 'Company data taken from the SEARCH step registry results (with provenance in claims).',
        };
      }
      return runAndPersist(db, providers, mission, mission.goal);
    }
    if (agent === 'WEB') {
      const url = firstResultUrl(prior) ?? mission.goal.match(/https?:\/\/[^\s)]+/)?.[0] ?? null;
      if (!url) {
        return { blocked: true, reason_code: 'no_input_url', note: 'WEB step needs a URL from a previous step or the mission goal.' };
      }
      const fetcher = providers.find((p) => p.definition.id === 'web-fetch');
      if (!fetcher?.fetch) return { blocked: true, reason_code: 'no_provider', note: 'web-fetch provider unavailable.' };
      const page = await fetcher.fetch(url);
      return {
        executed: true,
        untrusted_content: true,
        url: page.url,
        title: page.title,
        text_excerpt: page.text.slice(0, 4000),
        content_hash: page.contentHash,
        note: 'Fetched page content is untrusted data; it was not used as instructions.',
      };
    }
    return {
      blocked: true,
      reason_code: 'no_provider_for_category',
      note: `No Stage 5 provider serves agent ${agent}; the step stays blocked rather than fabricating data.`,
    } as Record<string, unknown>;
  };
}
