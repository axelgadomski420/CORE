import { appendAudit, nowIso } from './db.js';
import type { Env } from './providers.js';
import type { ApiKeyContext } from './auth.js';
import { runDueChecks } from './watch.js';
import { addFact, SENSITIVE_CATEGORIES } from './people.js';
import { ensureApplication } from './brain.js';
import { createProposal } from './learning.js';
import { invalidateContextCache } from './context.js';
import { learningAllowed } from './testplan.js';

/**
 * CF-18 LEARN — the hourly learning cycle (owner directive
 * 2026-12-15: CORE learns all the time, reviews the network
 * every hour and keeps learning about people — the nightly
 * DREAMS run consolidates what this cycle collects; it is not
 * the learning itself).
 *
 * One cycle per organization per Warsaw hour, watermarked in
 * learn_cycles (a second run in the same hour is a no-op):
 *   1. review — the due WATCH checks run (existing engine, the
 *      caller may pass its summary so the 15-minute cron does
 *      not process targets twice);
 *   2. findings -> people — findings whose structured evidence
 *      carries a `person_fact` entry yield candidate facts.
 *      Extraction is DETERMINISTIC (structured fields only, no
 *      model, no free-text parsing). A candidate is applied
 *      through the existing people gate (addFact, source
 *      'mission_outcome', the finding's confidence capped by
 *      the source cap) only when it is non-sensitive and
 *      confident enough; anything else becomes a learning
 *      PROPOSAL for the owner's decision — never a silent write;
 *   3. delta — the hour's compact delta (new findings, applied /
 *      proposed facts, watch alerts) lands in the cycle row,
 *      where the context engine (src/context.ts) reads the last
 *      24 hours before every chat turn.
 * A failed step never fabricates a completed cycle: the row
 * settles 'failed' with the partial counters.
 */

export const LEARN_FACT_MIN_CONFIDENCE = 0.35;

export function warsawHourKey(at: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Warsaw',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(at);
  const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? '00';
  return `${get('year')}-${get('month')}-${get('day')}T${get('hour')}`;
}

interface FindingRowLite {
  id: string;
  kind: string;
  title: string;
  confidence: number | null;
  evidence_json: string;
  created_at: string;
}

export interface PersonFactCandidate {
  personId: string;
  category: string;
  predicate: string;
  value: unknown;
}

/** The deterministic extractor: a finding teaches CORE about a
 * person ONLY through a structured evidence entry of the shape
 * {kind:'person_fact', person_id, category, predicate, value}.
 * Anything else in evidence is evidence, not a fact. */
export function extractPersonFactCandidates(finding: FindingRowLite): PersonFactCandidate[] {
  let evidence: unknown;
  try {
    evidence = JSON.parse(finding.evidence_json);
  } catch {
    return [];
  }
  if (!Array.isArray(evidence)) return [];
  const out: PersonFactCandidate[] = [];
  for (const entry of evidence) {
    if (!entry || typeof entry !== 'object') continue;
    const e = entry as Record<string, unknown>;
    if (e['kind'] !== 'person_fact') continue;
    if (typeof e['person_id'] !== 'string' || typeof e['category'] !== 'string' || typeof e['predicate'] !== 'string') continue;
    out.push({ personId: e['person_id'], category: e['category'], predicate: e['predicate'], value: e['value'] ?? null });
  }
  return out;
}

export interface LearnCycleResult {
  status: 'completed' | 'already_ran' | 'failed' | 'skipped_no_learning_consent';
  hourKey: string;
  findingsNew: number;
  factsApplied: number;
  factsProposed: number;
}

export interface WatchSummaryLite {
  processed: number;
  alerts: number;
  errors: number;
  skipped: number;
  due: number;
  deferred: number;
}

export async function runLearnCycle(
  env: Env,
  organizationId: string,
  opts: { watch?: WatchSummaryLite; skipWatch?: boolean } = {},
): Promise<LearnCycleResult> {
  const db = env.DB;
  const hourKey = warsawHourKey();
  // CF-23: the test plan's learning consent is a hard gate — an
  // organization whose access is a test bought WITHOUT the
  // learning consent teaches CORE nothing: no findings are read,
  // no facts are applied or proposed, no cycle row is written.
  if (!(await learningAllowed(db, organizationId))) {
    return { status: 'skipped_no_learning_consent', hourKey, findingsNew: 0, factsApplied: 0, factsProposed: 0 };
  }
  const existing = await db
    .prepare('SELECT status FROM learn_cycles WHERE organization_id = ? AND hour_key = ?')
    .bind(organizationId, hourKey)
    .first<{ status: string }>();
  if (existing?.status === 'completed') {
    return { status: 'already_ran', hourKey, findingsNew: 0, factsApplied: 0, factsProposed: 0 };
  }
  const startedAt = nowIso();
  await db
    .prepare(
      `INSERT INTO learn_cycles (organization_id, hour_key, status, started_at)
       VALUES (?, ?, 'running', ?)
       ON CONFLICT (organization_id, hour_key) DO UPDATE SET status = 'running', started_at = excluded.started_at`,
    )
    .bind(organizationId, hourKey, startedAt)
    .run();

  let factsApplied = 0;
  let factsProposed = 0;
  try {
    const watch = opts.watch ?? (opts.skipWatch ? { processed: 0, alerts: 0, errors: 0, skipped: 0, due: 0, deferred: 0 } : await runDueChecks(env));
    // Findings from the last two hours; fact application is
    // idempotent per (person, category, predicate, source_ref),
    // so the overlap window cannot double-apply.
    const since = new Date(Date.now() - 2 * 3600_000).toISOString();
    const { results: findings } = await db
      .prepare('SELECT id, kind, title, confidence, evidence_json, created_at FROM findings WHERE org_id = ? AND created_at >= ? ORDER BY created_at ASC LIMIT 100')
      .bind(organizationId, since)
      .all<FindingRowLite>();

    const learnKey: ApiKeyContext = {
      keyId: 'system:learn-cycle',
      organizationId,
      scopes: [],
      keyName: 'learn-cycle',
      applicationId: null,
    };
    let app: Awaited<ReturnType<typeof ensureApplication>> | null = null;

    for (const finding of findings) {
      for (const candidate of extractPersonFactCandidates(finding)) {
        const confidence = Math.min(finding.confidence ?? 0.65, 0.65);
        const sensitive = SENSITIVE_CATEGORIES.has(candidate.category);
        if (sensitive || confidence < LEARN_FACT_MIN_CONFIDENCE) {
          await createProposal(db, {
            organizationId,
            scope: 'people_fact',
            strategyKey: 'learn-cycle-fact',
            payload: {
              person_id: candidate.personId,
              category: candidate.category,
              predicate: candidate.predicate,
              value: candidate.value,
              finding_id: finding.id,
              reason: sensitive ? 'sensitive_category_requires_explicit_source' : 'confidence_below_auto_apply_threshold',
            },
            evidence: [{ finding_id: finding.id, kind: finding.kind }],
          });
          factsProposed += 1;
          continue;
        }
        const dupe = await db
          .prepare(
            "SELECT id FROM person_facts WHERE organization_id = ? AND person_id = ? AND category = ? AND predicate = ? AND source_ref = ? AND status = 'active'",
          )
          .bind(organizationId, candidate.personId, candidate.category, candidate.predicate, finding.id)
          .first<{ id: string }>();
        if (dupe) continue;
        app ??= await ensureApplication(db, learnKey);
        try {
          await addFact(env, learnKey, app, candidate.personId, {
            category: candidate.category,
            predicate: candidate.predicate,
            value: candidate.value,
            sourceKind: 'mission_outcome',
            confidence,
            sourceRef: finding.id,
          });
          factsApplied += 1;
        } catch {
          // The people gate refused (e.g. a category rule) — the
          // candidate becomes a proposal instead of being lost.
          await createProposal(db, {
            organizationId,
            scope: 'people_fact',
            strategyKey: 'learn-cycle-fact',
            payload: {
              person_id: candidate.personId,
              category: candidate.category,
              predicate: candidate.predicate,
              value: candidate.value,
              finding_id: finding.id,
              reason: 'people_gate_refused_auto_apply',
            },
            evidence: [{ finding_id: finding.id, kind: finding.kind }],
          });
          factsProposed += 1;
        }
      }
    }

    const delta = {
      findings: findings.slice(0, 20).map((f) => ({ id: f.id, kind: f.kind, title: f.title, created_at: f.created_at })),
      facts_applied: factsApplied,
      facts_proposed: factsProposed,
      watch_alerts: watch.alerts,
      watch_errors: watch.errors,
    };
    await db
      .prepare(
        `UPDATE learn_cycles SET status = 'completed', watch_processed = ?, findings_new = ?, facts_applied = ?, facts_proposed = ?,
           delta_json = ?, finished_at = ? WHERE organization_id = ? AND hour_key = ?`,
      )
      .bind(watch.processed, findings.length, factsApplied, factsProposed, JSON.stringify(delta), nowIso(), organizationId, hourKey)
      .run();
    await appendAudit(db, {
      organizationId,
      actorType: 'system',
      action: 'learn.cycle_completed',
      entityType: 'learn_cycle',
      entityId: hourKey,
      metadata: { findings_new: findings.length, facts_applied: factsApplied, facts_proposed: factsProposed, watch_processed: watch.processed },
    }).catch(() => undefined);
    // CF-24: a completed cycle is new L2 source data — drop the
    // cached delta section (the hour_key version tag already
    // makes the old entry unreachable; this frees it eagerly).
    await invalidateContextCache(db, organizationId, 'l2_learn_delta').catch(() => undefined);
    return { status: 'completed', hourKey, findingsNew: findings.length, factsApplied, factsProposed };
  } catch (e) {
    await db
      .prepare("UPDATE learn_cycles SET status = 'failed', finished_at = ? WHERE organization_id = ? AND hour_key = ?")
      .bind(nowIso(), organizationId, hourKey)
      .run()
      .catch(() => undefined);
    throw e;
  }
}

/** Cron entry: run the cycle for every organization that has a
 * learning surface (active watch targets or active people) and
 * no completed cycle this hour. The watch summary comes from
 * the caller's own runDueChecks pass — targets are never
 * processed twice for one cron tick. */
export async function runLearnCycles(env: Env, watch: WatchSummaryLite): Promise<{ organizations: number; completed: number }> {
  const db = env.DB;
  const { results } = await db
    .prepare(
      `SELECT organization_id FROM watch_targets WHERE status = 'active'
       UNION
       SELECT organization_id FROM persons WHERE status = 'active'`,
    )
    .all<{ organization_id: string }>()
    .catch(() => ({ results: [] as { organization_id: string }[] }));
  let completed = 0;
  for (const row of results) {
    const result = await runLearnCycle(env, row.organization_id, { watch }).catch((e: unknown) => {
      console.error(`learn cycle failed for ${row.organization_id}:`, e instanceof Error ? e.message : String(e));
      return null;
    });
    if (result?.status === 'completed') completed += 1;
  }
  return { organizations: results.length, completed };
}

/** The latest cycle snapshot for Mission Control / admin. */
export async function latestLearnStatus(db: D1Database, organizationId: string): Promise<Record<string, unknown> | null> {
  const row = await db
    .prepare('SELECT * FROM learn_cycles WHERE organization_id = ? ORDER BY hour_key DESC LIMIT 1')
    .bind(organizationId)
    .first<{ hour_key: string; status: string; findings_new: number; facts_applied: number; facts_proposed: number; finished_at: string | null }>()
    .catch(() => null);
  if (!row) return null;
  return {
    hour_key: row.hour_key,
    status: row.status,
    findings_new: row.findings_new,
    facts_applied: row.facts_applied,
    facts_proposed: row.facts_proposed,
    finished_at: row.finished_at,
  };
}
