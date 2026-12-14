import type { ExecutedSearch } from './search.js';
import { sha256 } from './http.js';

/**
 * Persistence for executed searches (Stage 5): searches, sources,
 * search_results, claims/citations and knowledge-graph entities, written
 * through a structural SQL executor so both the API and the worker share
 * exactly one implementation. Provenance is stored with every row.
 */

export interface SqlExecutor {
  query<R = Record<string, unknown>>(text: string, params?: unknown[]): Promise<{ rows: R[]; rowCount: number | null }>;
}

export interface PersistedSearch {
  searchId: string;
  resultIds: string[];
}

export async function persistExecutedSearch(
  db: SqlExecutor,
  input: {
    organizationId: string;
    userId: string;
    projectId?: string | null;
    missionId?: string | null;
    query: string;
    executed: ExecutedSearch;
  },
): Promise<PersistedSearch> {
  const { executed } = input;
  const anyOk = executed.outcomes.some((o) => o.status === 'ok');
  const search = await db.query<{ id: string }>(
    `INSERT INTO searches (organization_id, user_id, project_id, mission_id, query, intent, planner, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
    [
      input.organizationId,
      input.userId,
      input.projectId ?? null,
      input.missionId ?? null,
      input.query,
      executed.plan.kind,
      JSON.stringify({
        stage: 5,
        kind: executed.plan.kind,
        providers: executed.plan.providerIds,
        unavailable: executed.plan.unavailable,
        matched: executed.plan.matched,
        outcomes: executed.outcomes.map((o) => ({ provider: o.providerId, status: o.status, error: o.error ?? null, latency_ms: o.latencyMs })),
        duplicates_removed: executed.duplicatesRemoved,
      }),
      anyOk ? 'completed' : 'failed',
    ],
  );
  const searchId = search.rows[0]!.id;

  const providerIds = await providerIdMap(db);
  const resultIds: string[] = [];
  for (const result of executed.results) {
    const source = await db.query<{ id: string }>(
      `INSERT INTO sources (organization_id, provider_id, url, domain, title, published_at, fetch_method, content_hash, permission_status)
       VALUES ($1,$2,$3,$4,$5,$6,'provider_api',$7,'public_api') RETURNING id`,
      [
        input.organizationId,
        providerIds.get(result.providerId) ?? null,
        result.url,
        result.domain,
        result.title,
        result.publishedAt,
        sha256(`${result.title}\n${result.snippet}`),
      ],
    );
    const sourceId = source.rows[0]!.id;
    const inserted = await db.query<{ id: string }>(
      `INSERT INTO search_results (organization_id, search_id, provider_id, source_id, title, url, canonical_url, domain,
                                   published_at, snippet, category, verification_status, relevance_score, score_breakdown,
                                   is_primary_source, content_hash, structured)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
       ON CONFLICT (search_id, canonical_url) DO NOTHING RETURNING id`,
      [
        input.organizationId,
        searchId,
        providerIds.get(result.providerId) ?? null,
        sourceId,
        result.title,
        result.url,
        result.canonicalUrl,
        result.domain,
        result.publishedAt,
        result.snippet,
        result.category,
        result.verificationStatus,
        result.score,
        JSON.stringify(result.scoreBreakdown),
        result.isPrimarySource,
        sha256(`${result.title}\n${result.snippet}`),
        JSON.stringify({ ...result.structured, provider: result.providerId }),
      ],
    );
    resultIds.push(inserted.rows[0]?.id ?? '');
  }

  await persistClaims(db, {
    organizationId: input.organizationId,
    missionId: input.missionId ?? null,
    searchId,
    claims: executed.claims,
    resultIds,
    results: executed.results,
  });
  await upsertEntities(db, input.organizationId, executed);
  return { searchId, resultIds };
}

async function providerIdMap(db: SqlExecutor): Promise<Map<string, string>> {
  const rows = await db.query<{ id: string; code: string }>('SELECT id, code FROM providers');
  return new Map(rows.rows.map((r) => [r.code, r.id]));
}

export async function persistClaims(
  db: SqlExecutor,
  input: {
    organizationId: string;
    missionId: string | null;
    searchId: string | null;
    claims: ExecutedSearch['claims'];
    resultIds: string[];
    results: ExecutedSearch['results'];
  },
): Promise<string[]> {
  const claimIds: string[] = [];
  for (const claim of input.claims) {
    const inserted = await db.query<{ id: string }>(
      `INSERT INTO claims (organization_id, mission_id, search_id, statement, field_key, claim_type, status, confidence)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [input.organizationId, input.missionId, input.searchId, claim.statement, claim.fieldKey, claim.claimType, claim.status, claim.confidence],
    );
    const claimId = inserted.rows[0]!.id;
    claimIds.push(claimId);
    for (const citation of claim.citations) {
      const resultId = input.resultIds[citation.resultIndex] || null;
      const result = input.results[citation.resultIndex];
      await db.query(
        `INSERT INTO citations (organization_id, claim_id, search_result_id, fragment, fragment_hash, locator)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [input.organizationId, claimId, resultId, citation.fragment, sha256(citation.fragment), result?.url ?? null],
      );
    }
  }
  return claimIds;
}

/** Knowledge graph extraction (Stage 5 scope): companies from registry
 * results, their address as a place entity, and a document entity for the
 * source result linked to the company. Every node carries provenance. */
export async function upsertEntities(db: SqlExecutor, organizationId: string, executed: ExecutedSearch): Promise<void> {
  for (const result of executed.results) {
    const s = result.structured;
    if (!s || s['entity_type'] !== 'company' || !s['name']) continue;
    const identifiers = { nip: s['nip'] ?? null, krs: s['krs'] ?? null, regon: s['regon'] ?? null };
    const provenance = { provider: result.providerId, url: result.url, fetched_at: new Date().toISOString() };
    const existing = await db.query<{ id: string }>(
      `SELECT id FROM entities WHERE organization_id = $1 AND type = 'company'
         AND (identifiers->>'nip' = $2 OR identifiers->>'krs' = $3) LIMIT 1`,
      [organizationId, identifiers.nip ? String(identifiers.nip) : null, identifiers.krs ? String(identifiers.krs) : null],
    );
    let companyId: string;
    if (existing.rows[0]) {
      companyId = existing.rows[0].id;
      await db.query(
        `UPDATE entities SET attributes = attributes || $2, provenance = $3, updated_at = now() WHERE id = $1`,
        [companyId, JSON.stringify(s), JSON.stringify(provenance)],
      );
    } else {
      const inserted = await db.query<{ id: string }>(
        `INSERT INTO entities (organization_id, type, name, identifiers, attributes, provenance)
         VALUES ($1,'company',$2,$3,$4,$5) RETURNING id`,
        [organizationId, String(s['name']), JSON.stringify(identifiers), JSON.stringify(s), JSON.stringify(provenance)],
      );
      companyId = inserted.rows[0]!.id;
    }
    if (typeof s['address'] === 'string' && s['address']) {
      const place = await db.query<{ id: string }>(
        `INSERT INTO entities (organization_id, type, name, identifiers, attributes, provenance)
         VALUES ($1,'place',$2,'{}','{}',$3) RETURNING id`,
        [organizationId, s['address'], JSON.stringify(provenance)],
      ).catch(() => ({ rows: [] as { id: string }[] }));
      // Places are not deduplicated by a unique key; link only the first time.
      const placeId = place.rows[0]?.id;
      if (placeId) {
        await db.query(
          `INSERT INTO relations (organization_id, from_entity_id, to_entity_id, type, provenance, confidence)
           VALUES ($1,$2,$3,'located_at',$4,1) ON CONFLICT DO NOTHING`,
          [organizationId, companyId, placeId, JSON.stringify(provenance)],
        );
      }
    }
    const doc = await db.query<{ id: string }>(
      `INSERT INTO entities (organization_id, type, name, identifiers, attributes, provenance)
       VALUES ($1,'document',$2,$3,'{}',$4) RETURNING id`,
      [organizationId, result.title, JSON.stringify({ url: result.url }), JSON.stringify(provenance)],
    );
    await db.query(
      `INSERT INTO relations (organization_id, from_entity_id, to_entity_id, type, provenance, confidence)
       VALUES ($1,$2,$3,'about',$4,1) ON CONFLICT DO NOTHING`,
      [organizationId, doc.rows[0]!.id, companyId, JSON.stringify(provenance)],
    );
  }
}
