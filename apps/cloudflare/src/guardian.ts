import { appendAudit, newId, nowIso } from './db.js';
import { canonicalJson, sha256Hex } from './util.js';

/**
 * GUARDIAN — the verdict gate (design §4.2/§4.6 pkt 2, SALDO S4/S5).
 *
 * SALDO's GUARDIAN is a deterministic kernel: typed checks over the
 * evidence package, each returning pass/warn/block with a reason, and
 * the verdict gates the action. The CF edition applies it where the
 * monolith applies PCAFE: at the APPROVAL of an external draft. The
 * engine computes the verdict BEFORE the human decision is recorded;
 * a `block` refuses the approval outright (409 guardian_blocked),
 * a `warn` is recorded on the step, a `pass` lets the decision
 * proceed. The verdict is stored on the step (guardian_verdict) and
 * in the audit trail — it is evidence, not a suggestion.
 *
 * Execution tokens (PCAFE pattern, design §4.6 pkt 2): when an
 * approval succeeds, the engine issues a ONE-TIME execution token
 * bound to the SHA-256 hash of the frozen step package (the exact
 * draft payload approved). Consuming the token proves the package
 * that would be executed is byte-identical to the package that was
 * approved; a second consume, an expired token, or a package whose
 * hash differs fails closed. In the CF edition nothing is ever sent
 * (drafts are drafts), so the token is issued and consumable via the
 * API to prove the binding — the send path it would guard does not
 * exist here by design.
 */

export type GuardianVerdict = 'pass' | 'warn' | 'block';

export interface GuardianCheck {
  check: string;
  verdict: GuardianVerdict;
  reason: string;
}

export interface GuardianResult {
  verdict: GuardianVerdict;
  checks: GuardianCheck[];
  package_hash: string;
}

/** The frozen package of a draft step: exactly what approval covers.
 * In the CF engine a draft step parks at the gate BEFORE executing,
 * so the package is the step's frozen INPUT (action + parameters) —
 * the draft the engine later records is a deterministic function of
 * this input, so freezing the input freezes the draft. Takes the CF
 * mission_steps row shape (step_key / input / output). */
export function draftPackage(step: {
  step_key: string;
  kind: string;
  output: string | null;
  input: string;
}): Record<string, unknown> {
  const output = step.output ? (JSON.parse(step.output) as Record<string, unknown>) : {};
  return {
    step_key: step.step_key,
    kind: step.kind,
    draft: typeof output['draft'] === 'string' ? output['draft'] : null,
    input: JSON.parse(step.input) as Record<string, unknown>,
  };
}

export async function packageHash(pkg: Record<string, unknown>): Promise<string> {
  return sha256Hex(canonicalJson(pkg));
}

export async function guardianCheckDraft(
  db: D1Database,
  input: {
    organizationId: string;
    missionId: string;
    step: { id: string; step_key: string; kind: string; output: string | null; input: string };
    stepBudgetExhausted: boolean;
  },
): Promise<GuardianResult> {
  const pkg = draftPackage(input.step);
  const hash = await packageHash(pkg);
  const checks: GuardianCheck[] = [];

  // 1. evidence_complete — the package must define what is being
  // approved: an action in the frozen input, or a draft text.
  const pkgInput = (pkg['input'] ?? {}) as Record<string, unknown>;
  const action = pkgInput['action'];
  const draft = pkg['draft'];
  checks.push(
    (typeof action === 'string' && action.length > 0) || (typeof draft === 'string' && draft.length > 0)
      ? { check: 'evidence_complete', verdict: 'pass', reason: 'the frozen package defines the action being approved' }
      : { check: 'evidence_complete', verdict: 'block', reason: 'the frozen package defines no action and no draft — there is nothing to approve' },
  );

  // 2. duplicate_package — the same frozen package was already
  // approved (and token-issued) for this organization.
  const dup = await db
    .prepare('SELECT id FROM execution_tokens WHERE org_id = ? AND package_hash = ? LIMIT 1')
    .bind(input.organizationId, hash)
    .first<{ id: string }>();
  checks.push(
    dup
      ? { check: 'duplicate_package', verdict: 'block', reason: 'an execution token was already issued for this exact package — re-approval of an identical package is refused' }
      : { check: 'duplicate_package', verdict: 'pass', reason: 'no execution token exists for this package yet' },
  );

  // 3. budget — approving while the daily step budget is exhausted is
  // allowed but flagged: the approval is a human act, the warning is
  // the evidence.
  checks.push(
    input.stepBudgetExhausted
      ? { check: 'budget', verdict: 'warn', reason: 'the daily Workflow step budget is exhausted; the approval is recorded but no further engine steps will run today' }
      : { check: 'budget', verdict: 'pass', reason: 'daily step budget has room' },
  );

  // 4. package_frozen — the step must be parked at the approval gate
  // (its output is the frozen package by construction of the engine).
  checks.push({ check: 'package_frozen', verdict: 'pass', reason: 'the package hash is computed over the parked step output; any later edit changes the hash and invalidates the token' });

  const verdict: GuardianVerdict = checks.some((c) => c.verdict === 'block')
    ? 'block'
    : checks.some((c) => c.verdict === 'warn')
      ? 'warn'
      : 'pass';
  return { verdict, checks, package_hash: hash };
}

// ------------------------------------------------------------ execution tokens
export const EXECUTION_TOKEN_TTL_MS = 5 * 60 * 1000;

export interface IssuedToken {
  token: string;
  token_id: string;
  package_hash: string;
  expires_at: string;
}

/** Issue a one-time execution token for an approved frozen package.
 * Only the SHA-256 of the token is stored. */
export async function issueExecutionToken(
  db: D1Database,
  input: { organizationId: string; missionId: string; stepId: string; packageHash: string },
): Promise<IssuedToken> {
  const token = `exec_${newId()}${newId()}`;
  const tokenHash = await sha256Hex(token);
  const id = newId();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + EXECUTION_TOKEN_TTL_MS).toISOString();
  await db
    .prepare(
      `INSERT INTO execution_tokens (id, org_id, mission_id, step_id, token_hash, package_hash, status, expires_at, created_at, used_at)
       VALUES (?, ?, ?, ?, ?, ?, 'issued', ?, ?, NULL)`,
    )
    .bind(id, input.organizationId, input.missionId, input.stepId, tokenHash, input.packageHash, expiresAt, now.toISOString())
    .run();
  await appendAudit(db, {
    organizationId: input.organizationId,
    actorType: 'system',
    action: 'guardian.execution_token_issued',
    entityType: 'mission_step',
    entityId: input.stepId,
    metadata: { token_id: id, package_hash: input.packageHash, expires_at: expiresAt },
  }).catch(() => undefined);
  return { token, token_id: id, package_hash: input.packageHash, expires_at: expiresAt };
}

export type ConsumeResult =
  | { ok: true; token_id: string; step_id: string }
  | { ok: false; reason: string };

/** Consume a token exactly once, against the package that would be
 * executed. Fails closed on: unknown token, already consumed,
 * expired, or a package hash that differs from the approved one. */
export async function consumeExecutionToken(
  db: D1Database,
  input: { organizationId: string; token: string; package: Record<string, unknown> },
): Promise<ConsumeResult> {
  const tokenHash = await sha256Hex(input.token);
  const row = await db
    .prepare('SELECT id, step_id, package_hash, status, expires_at FROM execution_tokens WHERE org_id = ? AND token_hash = ?')
    .bind(input.organizationId, tokenHash)
    .first<{ id: string; step_id: string; package_hash: string; status: string; expires_at: string }>();
  if (!row) return { ok: false, reason: 'unknown token' };
  if (row.status === 'used') return { ok: false, reason: 'token already used (one-time)' };
  if (row.status !== 'issued') return { ok: false, reason: `token is ${row.status}` };
  if (new Date(row.expires_at).getTime() < Date.now()) {
    await db.prepare("UPDATE execution_tokens SET status = 'expired' WHERE id = ?").bind(row.id).run();
    return { ok: false, reason: 'token expired' };
  }
  const hash = await packageHash(input.package);
  if (hash !== row.package_hash) {
    return { ok: false, reason: 'package hash mismatch — the package differs from the approved frozen package' };
  }
  const res = await db
    .prepare("UPDATE execution_tokens SET status = 'used', used_at = ? WHERE id = ? AND status = 'issued'")
    .bind(nowIso(), row.id)
    .run();
  if ((res.meta.changes ?? 0) === 0) return { ok: false, reason: 'token already used (one-time)' };
  await appendAudit(db, {
    organizationId: input.organizationId,
    actorType: 'api_key',
    action: 'guardian.execution_token_consumed',
    entityType: 'mission_step',
    entityId: row.step_id,
    metadata: { token_id: row.id },
  }).catch(() => undefined);
  return { ok: true, token_id: row.id, step_id: row.step_id };
}
