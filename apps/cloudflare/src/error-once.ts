import { appendAudit, newId, nowIso } from './db.js';

/**
 * „BŁĄD RAZ" — the error-once guardians (przyrost PIRAMIDA,
 * polecenie właściciela 2026-12-16: „mają się uczyć na błędach
 * i popełnionego błędu nie popełniać").
 *
 * Technology choice, after reviewing what CORE already had: the
 * CF-7 Failure Memory + anti-repeat gate catches REPEATED
 * EXCEPTIONS of a strategy, but three gaps remained —
 *  1. anti-repeat lifts on a retry justification (a note), so the
 *     same road can be taken again on a promise;
 *  2. it sees only exceptions — a mission that "succeeds" with
 *     empty findings and producer_model = null, or a VERIFY that
 *     settles form instead of content, records no failure at all;
 *  3. nothing names the lesson: there is no registry an operator
 *     can read, audit and — only by a human act — retire.
 *
 * A GUARDIAN closes those gaps. It is a named, deterministic rule
 * in the error_guardians registry (migration 0032), minted from a
 * settled failure:
 *  - automatically, when a Failure Memory record reaches the
 *    anti-repeat threshold (recordFailure hook in learning.ts);
 *  - from an incident/verdict path by an explicit mint call;
 *  - by seeding the known, already-paid-for lessons.
 * Before a mission step or a model call executes, the executor
 * checks the registry (checkGuardians): an active guardian on the
 * subject means THIS road is closed — the step/call is blocked
 * and the caller must take another strategy or escalate. A
 * guardian is retired ONLY by a human admin act (retireGuardian,
 * wired to requireAdmin in index.ts); no timer, no justification
 * note and no automatic mechanism lifts one. That asymmetry is
 * the point: making the mistake is automatic, unlearning the
 * guard is a decision.
 */

export type GuardianKind =
  | 'strategy_repeat'
  | 'dead_model_route'
  | 'empty_result_success'
  | 'form_only_verify'
  | 'tool_step_required'
  | 'unparsed_deploy';

export interface ErrorGuardianRow {
  id: string;
  org_id: string;
  signature: string;
  guardian_kind: GuardianKind;
  subject_ref: string;
  domain: string | null;
  failure_id: string | null;
  rule_json: string;
  status: 'active' | 'retired';
  created_by: string;
  created_at: string;
  retired_by: string | null;
  retired_at: string | null;
  retire_reason: string | null;
}

export function guardianSignature(kind: GuardianKind, subjectRef: string, domain?: string | null): string {
  return `${kind}|${subjectRef}|${domain ?? ''}`;
}

export interface MintGuardianInput {
  organizationId: string;
  kind: GuardianKind;
  subjectRef: string;
  domain?: string | null;
  failureId?: string | null;
  rule?: Record<string, unknown>;
  createdBy?: string;
}

/** Mint a guardian. Idempotent per (org, signature): the same
 * lesson mints once, however many times the failure recurs —
 * that is the whole mechanism in one sentence. */
export async function mintGuardian(
  db: D1Database,
  input: MintGuardianInput,
): Promise<{ guardian: ErrorGuardianRow; created: boolean }> {
  const signature = guardianSignature(input.kind, input.subjectRef, input.domain ?? null);
  const existing = await db
    .prepare('SELECT * FROM error_guardians WHERE org_id = ? AND signature = ?')
    .bind(input.organizationId, signature)
    .first<ErrorGuardianRow>();
  if (existing) return { guardian: existing, created: false };
  const row: ErrorGuardianRow = {
    id: newId(),
    org_id: input.organizationId,
    signature,
    guardian_kind: input.kind,
    subject_ref: input.subjectRef,
    domain: input.domain ?? null,
    failure_id: input.failureId ?? null,
    rule_json: JSON.stringify(input.rule ?? {}),
    status: 'active',
    created_by: input.createdBy ?? 'system',
    created_at: nowIso(),
    retired_by: null,
    retired_at: null,
    retire_reason: null,
  };
  await db
    .prepare(
      `INSERT INTO error_guardians (id, org_id, signature, guardian_kind, subject_ref, domain, failure_id, rule_json, status, created_by, created_at, retired_by, retired_at, retire_reason)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, NULL, NULL, NULL)`,
    )
    .bind(
      row.id,
      row.org_id,
      row.signature,
      row.guardian_kind,
      row.subject_ref,
      row.domain,
      row.failure_id,
      row.rule_json,
      row.created_by,
      row.created_at,
    )
    .run();
  await appendAudit(db, {
    organizationId: input.organizationId,
    actorType: 'system',
    action: 'error_guardian.minted',
    entityType: 'error_guardian',
    entityId: row.id,
    metadata: { signature, guardian_kind: input.kind, subject_ref: input.subjectRef, domain: input.domain ?? null, failure_id: input.failureId ?? null },
  }).catch(() => undefined); // observability never breaks execution
  return { guardian: row, created: true };
}

/** The signature of a DEAD route: the provider says the model
 * does not exist (404 model_not_found, 410 gone). Only this
 * class of model failure mints a route guardian — a transient
 * provider error or a timeout is weather, and weather is what
 * the CF-26 demotion and the CF-27 circuit breakers are for;
 * a guardian is for a MISTAKE, and routing to a model that does
 * not exist is one. (This is exactly the failure the ecosystem
 * paid for three times: Qwen3-30B 410, Groq llama-3.3 and
 * qwen3-32b 404.) */
export const CATALOG_DEATH_RE = /model_not_found|not found|http 404|http 410|\b404\b|\b410\b|does not exist|unknown model/i;

/** Mint the guardian a settled Failure Memory record has earned.
 * Called from recordFailure when the occurrence counter reaches
 * the anti-repeat threshold — the failure has repeated, so the
 * lesson graduates from a statistic to a named guard. Returns
 * null when the record earns no guardian (a model failure whose
 * template is not a catalog death — see CATALOG_DEATH_RE). */
export async function mintGuardianFromFailure(
  db: D1Database,
  failure: {
    id: string;
    org_id: string;
    kind: string;
    strategy_key: string;
    model_ref: string | null;
    error_class: string;
    error_template?: string;
    context_json: string;
  },
): Promise<{ guardian: ErrorGuardianRow; created: boolean } | null> {
  if (failure.kind === 'model_call' && failure.model_ref) {
    if (!CATALOG_DEATH_RE.test(failure.error_template ?? '')) return null;
    let domain: string | null = null;
    try {
      const ctx = JSON.parse(failure.context_json) as Record<string, unknown>;
      if (typeof ctx['domain'] === 'string') domain = ctx['domain'];
    } catch {
      /* a malformed context carries no domain — the guard then covers every domain */
    }
    return mintGuardian(db, {
      organizationId: failure.org_id,
      kind: 'dead_model_route',
      subjectRef: failure.model_ref,
      domain,
      failureId: failure.id,
      rule: { check: 'route_closed_after_repeated_failure', error_class: failure.error_class },
    });
  }
  return mintGuardian(db, {
    organizationId: failure.org_id,
    kind: 'strategy_repeat',
    subjectRef: failure.strategy_key,
    failureId: failure.id,
    rule: { check: 'strategy_closed_after_repeated_failure', error_class: failure.error_class },
  });
}

export interface GuardianCheck {
  blocked: boolean;
  guardians: ErrorGuardianRow[];
  reason?: string;
}

/** The pre-execution check: an ACTIVE guardian on the subject
 * (in this domain, or domain-less) closes the road. Retired
 * guardians never block — retirement is the human promotion
 * that reopens a road, and it is the only thing that does. */
export async function checkGuardians(
  db: D1Database,
  input: { organizationId: string; subjectRef: string; domain?: string | null },
): Promise<GuardianCheck> {
  const { results } = await db
    .prepare(
      `SELECT * FROM error_guardians
        WHERE org_id = ? AND subject_ref = ? AND status = 'active'
          AND (domain IS NULL OR domain = ?)
        ORDER BY created_at ASC`,
    )
    .bind(input.organizationId, input.subjectRef, input.domain ?? '')
    .all<ErrorGuardianRow>()
    .catch(() => ({ results: [] as ErrorGuardianRow[] }));
  if (results.length === 0) return { blocked: false, guardians: [] };
  const g = results[0]!;
  return {
    blocked: true,
    guardians: results,
    reason:
      `error_once: strażnik '${g.guardian_kind}' (${g.signature}) zamyka tę drogę od ${g.created_at} — ` +
      'ten błąd już się wydarzył i nie wydarzy się drugi raz tą samą drogą. Wybierz inną strategię albo eskaluj; ' +
      'strażnika zdejmuje wyłącznie człowiek (POST /v1/admin/guardians/:id/retire).',
  };
}

export async function listGuardians(db: D1Database, organizationId: string, status?: 'active' | 'retired'): Promise<ErrorGuardianRow[]> {
  const query = status
    ? db.prepare('SELECT * FROM error_guardians WHERE org_id = ? AND status = ? ORDER BY created_at ASC').bind(organizationId, status)
    : db.prepare('SELECT * FROM error_guardians WHERE org_id = ? ORDER BY created_at ASC').bind(organizationId);
  const { results } = await query.all<ErrorGuardianRow>();
  return results;
}

/** Retire a guardian — the human promotion. `retiredBy` must
 * name the deciding human/admin key; a system caller is refused
 * in code, not by convention. */
export async function retireGuardian(
  db: D1Database,
  input: { organizationId: string; guardianId: string; retiredBy: string; reason: string },
): Promise<ErrorGuardianRow> {
  if (!input.retiredBy || input.retiredBy === 'system') {
    throw new Error('guardian_retire: retiredBy must name the human/admin who decided — a guardian is lifted by a person, never by the system');
  }
  if (!input.reason || input.reason.trim().length < 10) {
    throw new Error('guardian_retire: reason must explain what changed (>= 10 chars) — the guard lifts on evidence, not on a click');
  }
  const row = await db
    .prepare('SELECT * FROM error_guardians WHERE org_id = ? AND id = ?')
    .bind(input.organizationId, input.guardianId)
    .first<ErrorGuardianRow>();
  if (!row) throw new Error('guardian_retire: guardian not found');
  if (row.status !== 'active') throw new Error('guardian_retire: guardian is already retired');
  const now = nowIso();
  await db
    .prepare("UPDATE error_guardians SET status = 'retired', retired_by = ?, retired_at = ?, retire_reason = ? WHERE id = ? AND status = 'active'")
    .bind(input.retiredBy, now, input.reason.trim(), row.id)
    .run();
  await appendAudit(db, {
    organizationId: input.organizationId,
    actorType: 'api_key',
    action: 'error_guardian.retired',
    entityType: 'error_guardian',
    entityId: row.id,
    metadata: { signature: row.signature, retired_by: input.retiredBy, reason: input.reason.trim() },
  }).catch(() => undefined);
  return { ...row, status: 'retired', retired_by: input.retiredBy, retired_at: now, retire_reason: input.reason.trim() };
}

/** The lessons this ecosystem already paid for (noc 2026-12-15/16).
 * Seeding is idempotent — these guardians are the regression
 * suite of the ORGANIZATION, written in the registry's language:
 * each one names a failure class that must never pass silently
 * again. */
export const KNOWN_GUARDIAN_SEEDS: readonly { kind: GuardianKind; subjectRef: string; rule: Record<string, unknown> }[] = [
  {
    kind: 'empty_result_success',
    subjectRef: 'brain:task-result',
    rule: {
      check: 'producer_model_required',
      detail: 'Zadanie Brain zaliczone jako done przy samych step_error i producer_model=null NIE jest sukcesem (delegacja UI-UNIF, 2026-12-16): wynik bez producenta jest porażką, nie wynikiem.',
    },
  },
  {
    kind: 'form_only_verify',
    subjectRef: 'mission:verify',
    rule: {
      check: 'content_evidence_required',
      detail: 'VERIFY rozliczał formę, nie treść (avg_quality 1.0 przy producer_model=null — audyt rodziny 2026-12-15): werdykt wymaga dowodu treści, nie samej struktury.',
    },
  },
  {
    kind: 'dead_model_route',
    subjectRef: 'model:catalog',
    rule: {
      check: 'live_catalog_required',
      detail: 'Martwe identyfikatory w łańcuchach (Qwen3-30B Workers AI = 410; Groq llama-3.3-70b i qwen3-32b = 404): identyfikator wchodzi do łańcucha tylko, gdy istnieje w żywym katalogu dostawcy.',
    },
  },
  {
    kind: 'unparsed_deploy',
    subjectRef: 'deploy:ship',
    rule: {
      check: 'served_js_parse_test_required',
      detail: 'Deploy LUMLIST 0.2.0 martwy na produkcji przy zielonych testach: żaden ship bez testu parsowania SERWOWANEGO JS i bramki zrzutu przed wdrożeniem.',
    },
  },
  {
    kind: 'tool_step_required',
    subjectRef: 'brain:task-template',
    rule: {
      check: 'tool_step_required_for_computation',
      detail: 'Szablon market-scan nie ma kroku rachunkowego (lekcja UI-UNIF): zadanie rachunkowe bez kroku narzędziowego nie udaje analizy — zwraca błąd klasy, nie puste findings.',
    },
  },
];

export async function seedKnownGuardians(
  db: D1Database,
  organizationId: string,
): Promise<{ minted: number; existing: number; guardians: ErrorGuardianRow[] }> {
  let minted = 0;
  let existing = 0;
  const guardians: ErrorGuardianRow[] = [];
  for (const seed of KNOWN_GUARDIAN_SEEDS) {
    const res = await mintGuardian(db, {
      organizationId,
      kind: seed.kind,
      subjectRef: seed.subjectRef,
      rule: seed.rule,
      createdBy: 'seed:known-lessons-2026-12-16',
    });
    if (res.created) minted += 1;
    else existing += 1;
    guardians.push(res.guardian);
  }
  return { minted, existing, guardians };
}
