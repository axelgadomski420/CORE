import { newId, nowIso } from './db.js';
import { priorityAdjustment } from './learning.js';

/**
 * Findings — the ONE result semantics of the CF-7 pyramid
 * (design §4.6 pkt 6): a claim is a finding, a finding is the unit of
 * work everywhere. Findings are produced by mission steps (provider
 * outputs, model outputs, critique), verified by VERIFY, stored by
 * MEMORY, synthesized by the ORCHESTRATOR in CEO mode and composed
 * into reports by REPORT. Deduplication is by a deterministic rule
 * key per (organization, mission) — the UNIQUE constraint is the
 * mechanism (DUPLICATE agent semantics), so re-running a step can
 * never duplicate a finding.
 */

export type FindingSeverity = 'info' | 'low' | 'medium' | 'high' | 'critical';
export type FindingStatus = 'proposed' | 'verified' | 'rejected' | 'conflicted';

export interface FindingInput {
  organizationId: string;
  missionId: string;
  stepId?: string | null;
  agentId: string;
  kind: string;
  title: string;
  detail?: string | null;
  severity?: FindingSeverity;
  confidence?: number | null;
  evidence: Record<string, unknown>[];
  dedupeKey: string;
  /** The step output's claim text, when the finding restates one
   * (claim <-> finding traceability, design §4.6 pkt 6). */
  claim?: string;
  producerModel?: string | null;
  producerTier?: string | null;
}

export interface FindingRow {
  id: string;
  org_id: string;
  mission_id: string;
  step_id: string | null;
  agent_id: string;
  kind: string;
  title: string;
  detail: string | null;
  severity: string;
  confidence: number | null;
  status: string;
  evidence_json: string;
  dedupe_key: string;
  claim: string | null;
  producer_model: string | null;
  producer_tier: string | null;
  created_at: string;
  updated_at: string;
}

export function findingDto(f: FindingRow): Record<string, unknown> {
  return {
    id: f.id,
    mission_id: f.mission_id,
    step_id: f.step_id,
    agent_id: f.agent_id,
    kind: f.kind,
    title: f.title,
    detail: f.detail,
    severity: f.severity,
    confidence: f.confidence,
    status: f.status,
    evidence: JSON.parse(f.evidence_json) as unknown[],
    dedupe_key: f.dedupe_key,
    claim: f.claim,
    producer_model: f.producer_model,
    producer_tier: f.producer_tier,
    created_at: f.created_at,
    updated_at: f.updated_at,
  };
}

/** Insert a finding; a duplicate dedupe_key in the same mission is a
 * no-op returning the existing row (INSERT OR IGNORE + select). */
export async function recordFinding(
  db: D1Database,
  input: FindingInput,
): Promise<{ finding: FindingRow; created: boolean }> {
  const now = nowIso();
  const id = newId();
  await db
    .prepare(
      `INSERT OR IGNORE INTO findings (id, org_id, mission_id, step_id, agent_id, kind, title, detail, severity,
         confidence, status, evidence_json, dedupe_key, claim, producer_model, producer_tier, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'proposed', ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      id,
      input.organizationId,
      input.missionId,
      input.stepId ?? null,
      input.agentId,
      input.kind,
      input.title,
      input.detail ?? null,
      input.severity ?? 'info',
      input.confidence ?? null,
      JSON.stringify(input.evidence ?? []),
      input.dedupeKey,
      input.claim ?? null,
      input.producerModel ?? null,
      input.producerTier ?? null,
      now,
      now,
    )
    .run();
  const row = await db
    .prepare('SELECT * FROM findings WHERE org_id = ? AND mission_id = ? AND dedupe_key = ?')
    .bind(input.organizationId, input.missionId, input.dedupeKey)
    .first<FindingRow>();
  if (!row) throw new Error('recordFinding: row missing after insert');
  return { finding: row, created: row.id === id };
}

export async function listFindings(
  db: D1Database,
  orgId: string,
  missionId?: string,
  limit = 200,
): Promise<FindingRow[]> {
  const { results } = missionId
    ? await db
        .prepare('SELECT * FROM findings WHERE org_id = ? AND mission_id = ? ORDER BY created_at ASC LIMIT ?')
        .bind(orgId, missionId, limit)
        .all<FindingRow>()
    : await db
        .prepare('SELECT * FROM findings WHERE org_id = ? ORDER BY created_at DESC LIMIT ?')
        .bind(orgId, limit)
        .all<FindingRow>();
  return results;
}

export async function setFindingStatus(db: D1Database, id: string, status: FindingStatus): Promise<void> {
  await db
    .prepare('UPDATE findings SET status = ?, updated_at = ? WHERE id = ?')
    .bind(status, nowIso(), id)
    .run();
}

/** Extract findings from a step output — the deterministic bridge
 * between the CF-2 provider engine and the pyramid semantics. */
export function extractFindingsFromStepOutput(input: {
  organizationId: string;
  missionId: string;
  stepId: string;
  agentId: string;
  kind: string;
  output: Record<string, unknown>;
}): FindingInput[] {
  const out: FindingInput[] = [];
  const base = { organizationId: input.organizationId, missionId: input.missionId, stepId: input.stepId, agentId: input.agentId };
  const errors = Array.isArray(input.output['errors']) ? (input.output['errors'] as Record<string, unknown>[]) : [];
  errors.forEach((e, i) => {
    out.push({
      ...base,
      kind: 'step_error',
      title: `Step error (${String(e['provider'] ?? 'provider')}): ${String(e['error'] ?? 'unknown')}`,
      severity: 'medium',
      evidence: [{ type: 'step_output', provider: e['provider'], error: e['error'] }],
      dedupeKey: `step_error:${input.stepId}:${i}`,
    });
  });
  const itemCount = typeof input.output['item_count'] === 'number' ? input.output['item_count'] : undefined;
  const count = typeof input.output['count'] === 'number' ? input.output['count'] : undefined;
  if (itemCount !== undefined || count !== undefined) {
    const provider = typeof input.output['provider'] === 'string' ? input.output['provider'] : input.kind;
    const n = itemCount ?? count ?? 0;
    out.push({
      ...base,
      kind: 'provider_result',
      title: `${provider}: ${n} item(s)`,
      detail: typeof input.output['query'] === 'string' ? `query: ${input.output['query']}` : null,
      severity: 'info',
      confidence: typeof input.output['confidence'] === 'number' ? input.output['confidence'] : null,
      evidence: [{ type: 'step_output', provider, item_count: n }],
      dedupeKey: `provider_result:${input.stepId}:${provider}`,
    });
  }
  if (input.output['drafted'] === true) {
    const action = typeof input.output['action'] === 'string' ? input.output['action'] : 'external_action';
    out.push({
      ...base,
      kind: 'draft',
      title: `External action draft (not sent): ${action}`,
      detail: typeof input.output['note'] === 'string' ? input.output['note'] : null,
      severity: 'low',
      evidence: [{ type: 'step_output', drafted: true, sent: false, action }],
      dedupeKey: `draft:${input.stepId}`,
    });
  }
  return out;
}

// ------------------------------------------------------------ CEO synthesis
export interface CeoSynthesis {
  findings_total: number;
  duplicates_removed: number;
  conflicts: { dedupe_key: string; finding_ids: string[]; severities: string[] }[];
  top3: { id: string; title: string; severity: string; agent_id: string; score: number; priority_adjustment: number }[];
  active_strategies: string[];
  decision_package: string;
}

const SEVERITY_SCORE: Record<string, number> = { info: 10, low: 25, medium: 50, high: 75, critical: 100 };

/**
 * CEO mode of the ORCHESTRATOR (design §4.6): dedupe (counted from
 * the findings table — duplicates never reached it), conflict
 * detection (same dedupe prefix, different severities), Top 3 by
 * severity x status with the bounded experience adjustment applied
 * (critical is NEVER lowered), and a decision package text. The
 * active strategy versions the synthesis ran under are named, so the
 * decision is attributable to a strategy version.
 */
export async function synthesizeCeo(
  db: D1Database,
  orgId: string,
  missionId: string,
  activeStrategies: string[],
): Promise<CeoSynthesis> {
  const findings = await listFindings(db, orgId, missionId, 500);
  const conflicts: CeoSynthesis['conflicts'] = [];
  const byPrefix = new Map<string, FindingRow[]>();
  for (const f of findings) {
    const prefix = f.dedupe_key.split(':')[0] ?? f.dedupe_key;
    const arr = byPrefix.get(prefix) ?? [];
    arr.push(f);
    byPrefix.set(prefix, arr);
  }
  for (const [prefix, group] of byPrefix) {
    const severities = [...new Set(group.map((g) => g.severity))];
    if (group.length > 1 && severities.length > 1) {
      conflicts.push({ dedupe_key: prefix, finding_ids: group.map((g) => g.id), severities });
      for (const g of group) {
        if (g.status === 'proposed') await setFindingStatus(db, g.id, 'conflicted');
      }
    }
  }
  const adjustments = new Map<string, number>();
  const scored: CeoSynthesis['top3'] = [];
  for (const f of findings) {
    if (!adjustments.has(f.agent_id)) adjustments.set(f.agent_id, await priorityAdjustment(db, orgId, f.agent_id));
    const adj = adjustments.get(f.agent_id)!;
    const base = SEVERITY_SCORE[f.severity] ?? 10;
    const statusBonus = f.status === 'verified' ? 5 : f.status === 'rejected' ? -20 : 0;
    const score = f.severity === 'critical' ? Math.max(base, base + adj + statusBonus) : base + adj + statusBonus;
    scored.push({ id: f.id, title: f.title, severity: f.severity, agent_id: f.agent_id, score, priority_adjustment: adj });
  }
  scored.sort((a, b) => b.score - a.score);
  const top3 = scored.slice(0, 3);
  const duplicatesRemoved = findings.filter((f) => f.kind === 'duplicate_note').length;
  const decisionPackage = [
    `Mission synthesis: ${findings.length} finding(s), ${conflicts.length} conflict group(s), ${duplicatesRemoved} duplicate note(s).`,
    top3.length > 0
      ? `Top priorities: ${top3.map((t, i) => `${i + 1}. [${t.severity}] ${t.title} (score ${t.score})`).join('; ')}`
      : 'No findings to prioritize.',
    conflicts.length > 0
      ? `Conflicts needing a human decision: ${conflicts.map((c) => c.dedupe_key).join(', ')}.`
      : 'No conflicts detected.',
    activeStrategies.length > 0
      ? `Synthesis ran under active strategies: ${activeStrategies.join(', ')}.`
      : 'No deployed learning strategies influenced this synthesis.',
  ].join('\n');
  return {
    findings_total: findings.length,
    duplicates_removed: duplicatesRemoved,
    conflicts,
    top3,
    active_strategies: activeStrategies,
    decision_package: decisionPackage,
  };
}
