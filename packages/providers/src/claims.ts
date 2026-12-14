import type { RankedResult } from './ranking.js';

/**
 * Claim construction + NEXUS VERIFY rules (Stage 5, deterministic):
 *  - claims are built ONLY from structured fields of provider results
 *    (never from free text generation);
 *  - a claim supported by >= 2 INDEPENDENT domains is 'fact_corroborated';
 *  - one source = 'fact_single_source';
 *  - two independent sources giving DIFFERENT values for the same
 *    structured field = 'contradicted' — both versions are kept as
 *    citations; VERIFY never silently picks the convenient one;
 *  - confidence follows explicit rules (source count + primacy), stored
 *    with the claim.
 */

export type ClaimType =
  | 'fact_single_source'
  | 'fact_corroborated'
  | 'inference'
  | 'hypothesis'
  | 'outdated'
  | 'contradicted'
  | 'no_data';

export interface ClaimCitation {
  resultIndex: number;
  fragment: string;
  domain: string;
}

export interface BuiltClaim {
  statement: string;
  fieldKey: string | null;
  claimType: ClaimType;
  status: 'verified' | 'partially_verified' | 'unverified' | 'contradicted';
  confidence: number;
  citations: ClaimCitation[];
}

/** Structured company/legal fields that become claims, with labels. */
const FIELD_LABELS: Record<string, string> = {
  name: 'Nazwa podmiotu',
  nip: 'NIP',
  regon: 'REGON',
  krs: 'Numer KRS',
  legal_form: 'Forma prawna',
  registry_status: 'Status w rejestrze',
  vat_status: 'Status VAT',
  address: 'Adres',
  status: 'Status aktu',
  in_force: 'Obowiązywanie aktu',
};

interface FieldObservation {
  value: string;
  resultIndex: number;
  domain: string;
  isPrimary: boolean;
  title: string;
}

export function buildClaims(results: RankedResult[]): BuiltClaim[] {
  // Group structured field observations by (entity key, field).
  const byField = new Map<string, FieldObservation[]>();
  results.forEach((result, index) => {
    const s = result.structured;
    if (!s || typeof s !== 'object') return;
    const entityKey = String(s['nip'] ?? s['krs'] ?? s['name'] ?? result.title);
    for (const [field, label] of Object.entries(FIELD_LABELS)) {
      const raw = s[field];
      if (raw === null || raw === undefined || raw === '') continue;
      const key = `${entityKey}::${field}`;
      const list = byField.get(key) ?? [];
      list.push({ value: String(raw), resultIndex: index, domain: result.domain, isPrimary: result.isPrimarySource, title: `${label}: ${String(raw)}` });
      byField.set(key, list);
    }
  });

  const claims: BuiltClaim[] = [];
  for (const [key, observations] of byField) {
    const field = key.split('::')[1]!;
    const label = FIELD_LABELS[field] ?? field;
    const distinctValues = new Map<string, FieldObservation[]>();
    for (const obs of observations) {
      const list = distinctValues.get(obs.value) ?? [];
      list.push(obs);
      distinctValues.set(obs.value, list);
    }
    if (distinctValues.size > 1) {
      // Contradiction: keep every version with its own citations.
      const allCitations = observations.map((o) => ({ resultIndex: o.resultIndex, fragment: o.title, domain: o.domain }));
      const versions = [...distinctValues.entries()].map(([v, obs]) => `${v} (${[...new Set(obs.map((o) => o.domain))].join(', ')})`);
      claims.push({
        statement: `${label}: sprzeczne wartości — ${versions.join(' vs ')}`,
        fieldKey: field,
        claimType: 'contradicted',
        status: 'contradicted',
        confidence: 0.2,
        citations: allCitations,
      });
      continue;
    }
    const [value, obs] = [...distinctValues.entries()][0]!;
    const independentDomains = new Set(obs.map((o) => o.domain));
    const corroborated = independentDomains.size >= 2;
    const anyPrimary = obs.some((o) => o.isPrimary);
    claims.push({
      statement: `${label}: ${value}`,
      fieldKey: field,
      claimType: corroborated ? 'fact_corroborated' : 'fact_single_source',
      status: corroborated ? 'verified' : anyPrimary ? 'partially_verified' : 'unverified',
      confidence: corroborated ? 0.9 : anyPrimary ? 0.7 : 0.4,
      citations: obs.map((o) => ({ resultIndex: o.resultIndex, fragment: o.title, domain: o.domain })),
    });
  }
  return claims;
}

/** CRITIC input: claims with no supporting citation must be flagged in the
 * report (they may exist as no_data markers, never as facts). */
export function claimsWithoutSources(claims: BuiltClaim[]): BuiltClaim[] {
  return claims.filter((c) => c.citations.length === 0 && c.claimType !== 'no_data');
}

export function noDataClaim(subject: string): BuiltClaim {
  return {
    statement: `Brak danych: ${subject}`,
    fieldKey: null,
    claimType: 'no_data',
    status: 'unverified',
    confidence: 0,
    citations: [],
  };
}
