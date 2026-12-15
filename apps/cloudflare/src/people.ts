import { HttpError, type ApiKeyContext } from './auth.js';
import { appendAudit, newId, nowIso } from './db.js';
import type { Env } from './providers.js';

/**
 * CF-8c — learning about people (design: docs/CF8_BRAIN_DESIGN.md §2).
 *
 * People live strictly inside ONE organization: every query carries
 * organization_id, there is no cross-organization lookup, merge or
 * export, and profiles are never model payload material (the
 * ModelTaskPayload contract in src/egress.ts has no field for them).
 *
 * Provenance discipline:
 *  - every fact has a source_kind, source refs, observed/recorded
 *    times and a confidence CAPPED per source kind (table below) —
 *    a caller claiming more than the cap is refused, not clamped;
 *  - an explicit correction supersedes the previous value of the
 *    same predicate; an inference never supersedes anything and is
 *    always a candidate with a review date;
 *  - sensitive categories can only be asserted from an explicit
 *    statement or an authorized explicit correction — never from
 *    inference, a mission outcome or feedback;
 *  - reading sensitive facts additionally requires the application's
 *    people_sensitive_access capability and is audited.
 *
 * Deletion is a hard delete of the person and every child row; only
 * an HMAC tombstone of each external reference remains, so the same
 * person cannot silently re-appear through a re-import during the
 * suppression window. The audit entry for the deletion carries
 * record counts only — never values.
 */

export const FACT_SOURCE_KINDS = [
  'explicit_statement',
  'explicit_correction',
  'application_event',
  'mission_outcome',
  'feedback',
  'inference',
  'import',
] as const;
export type FactSourceKind = (typeof FACT_SOURCE_KINDS)[number];

/** Confidence caps by provenance (design §2.3). */
export const SOURCE_CONFIDENCE_CAPS: Record<FactSourceKind, number> = {
  explicit_correction: 1.0,
  explicit_statement: 0.95,
  application_event: 0.8,
  import: 0.7,
  mission_outcome: 0.65,
  feedback: 0.6,
  inference: 0.49,
};

/** Precedence for fact_precedence decisions (design §2.3): an
 * explicit correction beats everything; inference beats nothing. */
export const SOURCE_PRECEDENCE: Record<FactSourceKind, number> = {
  explicit_correction: 7,
  explicit_statement: 6,
  application_event: 5,
  import: 4,
  mission_outcome: 3,
  feedback: 2,
  inference: 1,
};

/** Categories that may only ever come from an explicit source
 * (design §2.1 pkt 5). */
export const SENSITIVE_CATEGORIES: ReadonlySet<string> = new Set([
  'health',
  'genetics',
  'biometrics',
  'racial_ethnic_origin',
  'political_opinions',
  'religion_beliefs',
  'union_membership',
  'sex_life',
  'sexual_orientation',
  'criminal_record',
  'precise_location',
  'personal_finances',
  'credentials',
]);

export interface BrainApplicationRow {
  id: string;
  organization_id: string;
  name: string;
  status: string;
  people_sensitive_access: number;
  can_assert_user_corrections: number;
  tasks_daily_limit: number | null;
}

export interface PersonRow {
  id: string;
  organization_id: string;
  display_name: string;
  status: string;
  created_at: string;
  updated_at: string;
  version: number;
}

export interface PersonFactRow {
  id: string;
  organization_id: string;
  person_id: string;
  category: string;
  predicate: string;
  value_json: string;
  sensitivity: string;
  assertion_state: string;
  status: string;
  confidence: number;
  source_kind: string;
  source_application_id: string | null;
  source_ref: string | null;
  observed_at: string;
  recorded_at: string;
  review_after: string | null;
  superseded_by: string | null;
}

// ------------------------------------------------------------ tombstones
async function hmacHex(env: Env, text: string): Promise<string> {
  // Production must set PEOPLE_HMAC_KEY (wrangler secret). The
  // fallback is a documented development constant — tombstones stay
  // functional in tests, but a deployment without the secret gets
  // tombstones that are forgeable by anyone who reads this code,
  // which the README names explicitly.
  const material = env.PEOPLE_HMAC_KEY ?? 'radar-cf-dev-tombstone-hmac-key';
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(material), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(text));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function isSuppressed(
  db: D1Database,
  env: Env,
  organizationId: string,
  applicationId: string,
  externalRef: string,
): Promise<boolean> {
  const digest = await hmacHex(env, externalRef);
  const row = await db
    .prepare('SELECT suppress_until FROM person_deletion_tombstones WHERE organization_id = ? AND application_id = ? AND external_ref_hmac = ?')
    .bind(organizationId, applicationId, digest)
    .first<{ suppress_until: string }>();
  return row !== null && new Date(row.suppress_until).getTime() > Date.now();
}

// ------------------------------------------------------------ persons
export async function loadPerson(db: D1Database, organizationId: string, personId: string): Promise<PersonRow> {
  const row = await db
    .prepare('SELECT * FROM persons WHERE organization_id = ? AND id = ?')
    .bind(organizationId, personId)
    .first<PersonRow>();
  if (!row) throw new HttpError(404, 'not_found', 'Person not found');
  return row;
}

export async function personDto(db: D1Database, person: PersonRow): Promise<Record<string, unknown>> {
  const { results } = await db
    .prepare('SELECT application_id, external_ref, is_primary FROM person_external_ids WHERE organization_id = ? AND person_id = ? ORDER BY created_at ASC')
    .bind(person.organization_id, person.id)
    .all<{ application_id: string; external_ref: string; is_primary: number }>();
  return {
    id: person.id,
    display_name: person.display_name,
    status: person.status,
    external_ids: results.map((r) => ({ application_id: r.application_id, external_ref: r.external_ref, is_primary: r.is_primary === 1 })),
    created_at: person.created_at,
    updated_at: person.updated_at,
  };
}

export async function createPerson(
  env: Env,
  key: ApiKeyContext,
  app: BrainApplicationRow,
  input: { displayName: string; externalIds: { external_ref: string; is_primary?: boolean }[] },
): Promise<PersonRow> {
  const db = env.DB;
  if (!input.displayName.trim()) throw new HttpError(400, 'invalid_person', 'display_name is required');
  if (input.externalIds.length === 0) {
    throw new HttpError(400, 'invalid_person', 'at least one external id is required (application-scoped identity, design §2.3)');
  }
  for (const ext of input.externalIds) {
    if (await isSuppressed(db, env, key.organizationId, app.id, ext.external_ref)) {
      throw new HttpError(
        409,
        'person_deleted_suppressed',
        'This external reference belongs to a deleted person and is inside the suppression window — re-import is refused (design §2.7)',
      );
    }
    const existing = await db
      .prepare('SELECT person_id FROM person_external_ids WHERE organization_id = ? AND application_id = ? AND external_ref = ?')
      .bind(key.organizationId, app.id, ext.external_ref)
      .first<{ person_id: string }>();
    if (existing) throw new HttpError(409, 'external_ref_exists', 'This external reference is already attached to a person in this application');
  }
  const id = newId();
  const now = nowIso();
  await db
    .prepare('INSERT INTO persons (id, organization_id, display_name, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(id, key.organizationId, input.displayName.trim(), 'active', now, now)
    .run();
  for (const ext of input.externalIds) {
    await db
      .prepare(
        'INSERT INTO person_external_ids (id, organization_id, application_id, person_id, external_ref, is_primary, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .bind(newId(), key.organizationId, app.id, id, ext.external_ref, ext.is_primary ? 1 : 0, now)
      .run();
  }
  await appendAudit(db, {
    organizationId: key.organizationId,
    actorType: 'api_key',
    action: 'brain.person.created',
    entityType: 'person',
    entityId: id,
    metadata: { application_id: app.id, external_ids: input.externalIds.length },
  });
  return loadPerson(db, key.organizationId, id);
}

// ------------------------------------------------------------ facts
export interface FactInput {
  category: string;
  predicate: string;
  value: unknown;
  sourceKind: string;
  confidence?: number;
  sourceRef?: string | null;
  sourceEventId?: string | null;
  observedAt?: string;
  reviewAfter?: string | null;
  assertionState?: string;
  inferenceMethod?: string | null;
}

/** Validate a fact WITHOUT writing it (feedback validates its
 * person_updates before recording anything). Throws HttpError. */
export function validateFactInput(input: FactInput): { sourceKind: FactSourceKind; sensitivity: 'standard' | 'sensitive'; confidence: number } {
  if (!FACT_SOURCE_KINDS.includes(input.sourceKind as FactSourceKind)) {
    throw new HttpError(422, 'invalid_source_kind', `source_kind must be one of: ${FACT_SOURCE_KINDS.join(', ')}`);
  }
  const sourceKind = input.sourceKind as FactSourceKind;
  if (!input.category || !input.predicate) {
    throw new HttpError(422, 'invalid_fact', 'category and predicate are required');
  }
  const sensitivity = SENSITIVE_CATEGORIES.has(input.category) ? 'sensitive' : 'standard';
  if (sensitivity === 'sensitive' && sourceKind !== 'explicit_statement' && sourceKind !== 'explicit_correction') {
    throw new HttpError(
      422,
      'sensitive_fact_requires_explicit_source',
      `Category '${input.category}' is sensitive: it can only be asserted from an explicit statement or an authorized explicit correction, never from '${sourceKind}' (design §2.1)`,
    );
  }
  const cap = SOURCE_CONFIDENCE_CAPS[sourceKind];
  const confidence = input.confidence ?? cap;
  if (typeof confidence !== 'number' || Number.isNaN(confidence) || confidence < 0 || confidence > 1) {
    throw new HttpError(422, 'invalid_confidence', 'confidence must be a number in [0, 1]');
  }
  if (confidence > cap) {
    throw new HttpError(
      422,
      'confidence_exceeds_source_cap',
      `confidence ${confidence} exceeds the cap ${cap} for source_kind '${sourceKind}' — provenance sets the ceiling, not the caller (design §2.3)`,
    );
  }
  return { sourceKind, sensitivity, confidence };
}

export function factDto(f: PersonFactRow, includeValue: boolean): Record<string, unknown> {
  return {
    id: f.id,
    person_id: f.person_id,
    category: f.category,
    predicate: f.predicate,
    ...(includeValue ? { value: JSON.parse(f.value_json) as unknown } : { value: null, value_hidden: 'sensitive category — the calling application lacks people_sensitive_access' }),
    sensitivity: f.sensitivity,
    assertion_state: f.assertion_state,
    status: f.status,
    confidence: f.confidence,
    provenance: {
      source_kind: f.source_kind,
      source_application_id: f.source_application_id,
      source_ref: f.source_ref,
      observed_at: f.observed_at,
      recorded_at: f.recorded_at,
    },
    review_after: f.review_after,
    superseded_by: f.superseded_by,
  };
}

export async function addFact(
  env: Env,
  key: ApiKeyContext,
  app: BrainApplicationRow,
  personId: string,
  input: FactInput,
): Promise<PersonFactRow> {
  const db = env.DB;
  const person = await loadPerson(db, key.organizationId, personId);
  if (person.status === 'deletion_pending') throw new HttpError(409, 'person_deletion_pending', 'This person is being deleted; learning is stopped');
  const { sourceKind, sensitivity, confidence } = validateFactInput(input);
  if (sourceKind === 'explicit_correction' && app.can_assert_user_corrections !== 1) {
    throw new HttpError(
      403,
      'correction_not_allowed',
      'This application may not assert user corrections (can_assert_user_corrections is off) — a correction is the strongest provenance there is',
    );
  }
  const now = nowIso();
  const id = newId();
  const assertionState =
    sourceKind === 'inference' ? 'candidate' : input.assertionState === 'contested' ? 'contested' : 'asserted';
  const reviewAfter =
    sourceKind === 'inference'
      ? (input.reviewAfter ?? new Date(Date.now() + 30 * 24 * 3600_000).toISOString())
      : (input.reviewAfter ?? null);
  await db
    .prepare(
      `INSERT INTO person_facts (id, organization_id, person_id, category, predicate, value_json, normalized_value,
         sensitivity, assertion_state, status, confidence, source_kind, source_application_id, source_actor_id,
         source_ref, source_event_id, evidence_json, observed_at, recorded_at, review_after, inference_method,
         inference_version, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, '[]', ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      id,
      key.organizationId,
      personId,
      input.category,
      input.predicate,
      JSON.stringify(input.value ?? null),
      typeof input.value === 'string' ? input.value : JSON.stringify(input.value ?? null),
      sensitivity,
      assertionState,
      confidence,
      sourceKind,
      app.id,
      key.keyId,
      input.sourceRef ?? null,
      input.sourceEventId ?? null,
      input.observedAt ?? now,
      now,
      reviewAfter,
      input.inferenceMethod ?? null,
      sourceKind === 'inference' ? 'people-rules/1' : null,
      now,
      now,
    )
    .run();
  // Supersede AFTER the insert (superseded_by is an FK to the new
  // fact): an explicit source replaces the active values of the same
  // predicate. Inference never supersedes (it is a candidate next to
  // whatever is asserted), and neither do weaker sources.
  if (sourceKind === 'explicit_correction' || sourceKind === 'explicit_statement') {
    await db
      .prepare(
        `UPDATE person_facts SET status = 'superseded', superseded_by = ?, updated_at = ?
          WHERE organization_id = ? AND person_id = ? AND predicate = ? AND status = 'active' AND id <> ?`,
      )
      .bind(id, now, key.organizationId, personId, input.predicate, id)
      .run();
  }
  await appendAudit(db, {
    organizationId: key.organizationId,
    actorType: 'api_key',
    action: 'brain.person.fact_added',
    entityType: 'person',
    entityId: personId,
    metadata: { fact_id: id, category: input.category, predicate: input.predicate, source_kind: sourceKind, sensitivity },
  });
  const row = await db.prepare('SELECT * FROM person_facts WHERE id = ?').bind(id).first<PersonFactRow>();
  if (!row) throw new HttpError(500, 'internal_error', 'fact insert returned no row');
  return row;
}

export async function listFacts(
  db: D1Database,
  organizationId: string,
  personId: string,
  filters: { status?: string; category?: string } = {},
): Promise<PersonFactRow[]> {
  await loadPerson(db, organizationId, personId);
  const clauses = ['organization_id = ?', 'person_id = ?'];
  const binds: unknown[] = [organizationId, personId];
  if (filters.status) {
    clauses.push('status = ?');
    binds.push(filters.status);
  }
  if (filters.category) {
    clauses.push('category = ?');
    binds.push(filters.category);
  }
  const { results } = await db
    .prepare(`SELECT * FROM person_facts WHERE ${clauses.join(' AND ')} ORDER BY recorded_at DESC LIMIT 200`)
    .bind(...binds)
    .all<PersonFactRow>();
  return results;
}

/** Read facts with the sensitive-access rule applied: without the
 * application's capability, sensitive values are hidden and the read
 * is still answered (existence + provenance are metadata, the VALUE
 * is the protected part). With the capability, the read is audited. */
export async function readFactsForApp(
  env: Env,
  key: ApiKeyContext,
  app: BrainApplicationRow,
  personId: string,
  filters: { status?: string; category?: string } = {},
): Promise<Record<string, unknown>[]> {
  const facts = await listFacts(env.DB, key.organizationId, personId, filters);
  const sensitiveVisible = app.people_sensitive_access === 1;
  if (sensitiveVisible && facts.some((f) => f.sensitivity === 'sensitive')) {
    await appendAudit(env.DB, {
      organizationId: key.organizationId,
      actorType: 'api_key',
      action: 'brain.person.sensitive_read',
      entityType: 'person',
      entityId: personId,
      metadata: { application_id: app.id, sensitive_facts: facts.filter((f) => f.sensitivity === 'sensitive').length },
    });
  }
  return facts.map((f) => factDto(f, f.sensitivity !== 'sensitive' || sensitiveVisible));
}

// ------------------------------------------------------------ preferences
export interface PreferenceRow {
  id: string;
  preference_key: string;
  value_json: string;
  is_explicit: number;
  confidence: number;
  source_kind: string;
  status: string;
  review_after: string | null;
}

export async function addPreference(
  env: Env,
  key: ApiKeyContext,
  app: BrainApplicationRow,
  personId: string,
  input: { preferenceKey: string; value: unknown; sourceKind: string; confidence?: number },
): Promise<PreferenceRow> {
  const db = env.DB;
  await loadPerson(db, key.organizationId, personId);
  // Named narrowing of design §2.3: a preference becomes active only
  // from an explicit source. Inferred preferences need repeated,
  // independent observations — a single API call must not manufacture
  // one; they are produced by the learning cycle, not by this
  // endpoint.
  if (input.sourceKind !== 'explicit_statement' && input.sourceKind !== 'explicit_correction') {
    throw new HttpError(
      422,
      'preference_requires_explicit_source',
      'An active preference requires an explicit source; inferred preferences need repeated observations and are produced by the learning cycle, not a single call (design §2.3)',
    );
  }
  const sourceKind = input.sourceKind as FactSourceKind;
  const cap = SOURCE_CONFIDENCE_CAPS[sourceKind];
  const confidence = input.confidence ?? cap;
  if (confidence > cap) {
    throw new HttpError(422, 'confidence_exceeds_source_cap', `confidence ${confidence} exceeds the cap ${cap} for source_kind '${sourceKind}'`);
  }
  const now = nowIso();
  const id = newId();
  // Two-step supersede, as in brain memories: status first (the
  // one-active partial index), the superseded_by FK after the insert.
  const previous = await db
    .prepare(
      `SELECT id FROM person_preferences WHERE organization_id = ? AND person_id = ? AND preference_key = ? AND status = 'active'`,
    )
    .bind(key.organizationId, personId, input.preferenceKey)
    .first<{ id: string }>();
  if (previous) {
    await db.prepare("UPDATE person_preferences SET status = 'superseded' WHERE id = ?").bind(previous.id).run();
  }
  await db
    .prepare(
      `INSERT INTO person_preferences (id, organization_id, person_id, preference_key, value_json, is_explicit,
         confidence, source_kind, source_application_id, status, observed_at, recorded_at)
       VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, 'active', ?, ?)`,
    )
    .bind(id, key.organizationId, personId, input.preferenceKey, JSON.stringify(input.value ?? null), confidence, sourceKind, app.id, now, now)
    .run();
  if (previous) {
    await db.prepare('UPDATE person_preferences SET superseded_by = ? WHERE id = ?').bind(id, previous.id).run();
  }
  await appendAudit(db, {
    organizationId: key.organizationId,
    actorType: 'api_key',
    action: 'brain.person.preference_set',
    entityType: 'person',
    entityId: personId,
    metadata: { preference_key: input.preferenceKey, source_kind: sourceKind },
  });
  const row = await db.prepare('SELECT * FROM person_preferences WHERE id = ?').bind(id).first<PreferenceRow>();
  if (!row) throw new HttpError(500, 'internal_error', 'preference insert returned no row');
  return row;
}

// ------------------------------------------------------------ interactions
export async function addInteraction(
  env: Env,
  key: ApiKeyContext,
  app: BrainApplicationRow,
  personId: string,
  input: { eventType: string; relatedType?: string | null; relatedId?: string | null; details?: Record<string, unknown>; sourceKind: string; occurredAt?: string },
): Promise<{ id: string }> {
  const db = env.DB;
  await loadPerson(db, key.organizationId, personId);
  const id = newId();
  await db
    .prepare(
      `INSERT INTO person_interactions (id, organization_id, person_id, application_id, api_key_id, event_type,
         related_type, related_id, details_json, source_kind, occurred_at, recorded_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      id,
      key.organizationId,
      personId,
      app.id,
      key.keyId,
      input.eventType,
      input.relatedType ?? null,
      input.relatedId ?? null,
      JSON.stringify(input.details ?? {}),
      input.sourceKind,
      input.occurredAt ?? nowIso(),
      nowIso(),
    )
    .run();
  return { id };
}

// ------------------------------------------------------------ export + delete
export async function exportPerson(
  env: Env,
  key: ApiKeyContext,
  app: BrainApplicationRow,
  personId: string,
): Promise<Record<string, unknown>> {
  const db = env.DB;
  const person = await loadPerson(db, key.organizationId, personId);
  const dto = await personDto(db, person);
  const facts = await listFacts(db, key.organizationId, personId);
  const { results: prefs } = await db
    .prepare('SELECT * FROM person_preferences WHERE organization_id = ? AND person_id = ? ORDER BY recorded_at DESC')
    .bind(key.organizationId, personId)
    .all<PreferenceRow>();
  const { results: interactions } = await db
    .prepare('SELECT * FROM person_interactions WHERE organization_id = ? AND person_id = ? ORDER BY occurred_at DESC LIMIT 500')
    .bind(key.organizationId, personId)
    .all<Record<string, unknown>>();
  const counts = {
    external_ids: (dto['external_ids'] as unknown[]).length,
    facts: facts.length,
    preferences: prefs.length,
    interactions: interactions.length,
  };
  // The export request is accounted with counts only — the export is
  // generated in this response and never stored as a second copy.
  await db
    .prepare(
      `INSERT INTO person_export_requests (id, organization_id, person_id, requested_by_application_id, requested_by_key_id, status, record_counts_json, created_at)
       VALUES (?, ?, ?, ?, ?, 'completed', ?, ?)`,
    )
    .bind(newId(), key.organizationId, personId, app.id, key.keyId, JSON.stringify(counts), nowIso())
    .run();
  await appendAudit(db, {
    organizationId: key.organizationId,
    actorType: 'api_key',
    action: 'brain.person.exported',
    entityType: 'person',
    entityId: personId,
    metadata: { application_id: app.id, counts },
  });
  const sensitiveVisible = app.people_sensitive_access === 1;
  return {
    person: dto,
    facts: facts.map((f) => factDto(f, f.sensitivity !== 'sensitive' || sensitiveVisible)),
    preferences: prefs.map((p) => ({
      preference_key: p.preference_key,
      value: JSON.parse(p.value_json) as unknown,
      is_explicit: p.is_explicit === 1,
      confidence: p.confidence,
      source_kind: p.source_kind,
      status: p.status,
    })),
    interactions,
    record_counts: counts,
  };
}

export const TOMBSTONE_SUPPRESSION_DAYS = 365;

export async function deletePerson(
  env: Env,
  key: ApiKeyContext,
  app: BrainApplicationRow,
  personId: string,
): Promise<{ deleted: boolean; counts?: Record<string, number>; reason?: string }> {
  const db = env.DB;
  const person = await db
    .prepare('SELECT * FROM persons WHERE organization_id = ? AND id = ?')
    .bind(key.organizationId, personId)
    .first<PersonRow>();
  if (!person) {
    // Idempotent re-delete (design §2.7): a missing person on DELETE
    // is answered, not treated as an error — and nothing is revealed
    // about whether the person ever existed.
    return { deleted: false, reason: 'not_found_or_already_deleted' };
  }
  const count = async (table: string): Promise<number> => {
    const row = await db
      .prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE organization_id = ? AND person_id = ?`)
      .bind(key.organizationId, personId)
      .first<{ n: number }>();
    return row?.n ?? 0;
  };
  const { results: externalIds } = await db
    .prepare('SELECT application_id, external_ref FROM person_external_ids WHERE organization_id = ? AND person_id = ?')
    .bind(key.organizationId, personId)
    .all<{ application_id: string; external_ref: string }>();
  const counts: Record<string, number> = {
    external_ids: externalIds.length,
    aliases: await count('person_aliases'),
    facts: await count('person_facts'),
    preferences: await count('person_preferences'),
    interactions: await count('person_interactions'),
  };
  await db
    .prepare("UPDATE persons SET status = 'deletion_pending', updated_at = ? WHERE id = ?")
    .bind(nowIso(), personId)
    .run();
  // Tombstones first (HMAC only — no name, no raw external_ref), so
  // a crash mid-delete still leaves the suppression in place.
  const suppressUntil = new Date(Date.now() + TOMBSTONE_SUPPRESSION_DAYS * 24 * 3600_000).toISOString();
  for (const ext of externalIds) {
    const digest = await hmacHex(env, ext.external_ref);
    await db
      .prepare(
        `INSERT OR REPLACE INTO person_deletion_tombstones (id, organization_id, application_id, external_ref_hmac, deleted_at, suppress_until)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .bind(newId(), key.organizationId, ext.application_id, digest, nowIso(), suppressUntil)
      .run();
  }
  await db.batch([
    db.prepare('DELETE FROM person_facts WHERE organization_id = ? AND person_id = ?').bind(key.organizationId, personId),
    db.prepare('DELETE FROM person_preferences WHERE organization_id = ? AND person_id = ?').bind(key.organizationId, personId),
    db.prepare('DELETE FROM person_interactions WHERE organization_id = ? AND person_id = ?').bind(key.organizationId, personId),
    db.prepare('DELETE FROM person_aliases WHERE organization_id = ? AND person_id = ?').bind(key.organizationId, personId),
    db.prepare('DELETE FROM person_external_ids WHERE organization_id = ? AND person_id = ?').bind(key.organizationId, personId),
    db.prepare('DELETE FROM persons WHERE organization_id = ? AND id = ?').bind(key.organizationId, personId),
  ]);
  // Brain tasks keep their accounting row, but the person link is
  // scrubbed — a deleted person must not be reachable from a task.
  const { results: linkedTasks } = await db
    .prepare("SELECT id, person_links_json FROM brain_tasks WHERE organization_id = ? AND person_links_json LIKE ?")
    .bind(key.organizationId, `%${personId}%`)
    .all<{ id: string; person_links_json: string }>();
  for (const task of linkedTasks) {
    const links = (JSON.parse(task.person_links_json) as string[]).filter((l) => l !== personId);
    await db
      .prepare('UPDATE brain_tasks SET person_links_json = ?, updated_at = ? WHERE id = ?')
      .bind(JSON.stringify(links), nowIso(), task.id)
      .run();
  }
  await appendAudit(db, {
    organizationId: key.organizationId,
    actorType: 'api_key',
    action: 'brain.person.deleted',
    entityType: 'person',
    entityId: personId,
    metadata: { application_id: app.id, counts, tombstones: externalIds.length },
  });
  return { deleted: true, counts };
}
