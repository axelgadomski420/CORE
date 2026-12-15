/**
 * CF-10b — CONSENSUS + SOURCE REDUNDANCY (design §1, §6).
 *
 * Parallel production over a CLOSED result space (classification,
 * field extraction, yes/no, recomputed numbers): producers return
 * structured findings, never prose to be "compared". Votes are
 * recorded — a consensus without recorded votes does not exist.
 *
 * Honest limits, enforced in code (§1.2):
 * - consensus measures agreement between models, not truth;
 * - producers of ONE model family with no deterministic validator
 *   among the voices can never yield a `verified` critical result
 *   (the same-family discount);
 * - full (3-voice) consensus is rationed per organization per day;
 *   past the cap the step degrades to the reduced variant with a
 *   recorded note, never silently to a single production;
 * - disagreement on a critical finding escalates once (a higher
 *   voice), then abstains — never a coin flip, never an average.
 */
import { appendAudit, newId, nowIso } from './db.js';
import { sha256Hex } from './util.js';
import { getReliabilityPolicy } from './reliability.js';

export interface ProducerFinding {
  key: string;
  value: string;
  critical?: boolean;
}

export interface ProducerResult {
  findings: ProducerFinding[];
  neurons?: number;
}

export interface ProducerSpec {
  kind: 'model' | 'validator';
  id: string;
  model?: string;
  tier?: string;
  family?: string;
  run: () => Promise<ProducerResult>;
}

export interface ConsensusResult {
  run_id: string;
  mode: 'reduced' | 'full';
  outcome: 'unanimous' | 'majority' | 'escalated' | 'abstain';
  verified: boolean;
  note: string | null;
  minority: { key: string; values: string[] }[];
  agreed: ProducerFinding[];
}

function canonicalFindings(findings: ProducerFinding[]): string {
  const sorted = [...findings].sort((a, b) => a.key.localeCompare(b.key));
  return JSON.stringify(sorted.map((f) => [f.key, f.value, f.critical ? 1 : 0]));
}

export async function runConsensus(
  db: D1Database,
  input: {
    orgId: string;
    missionId?: string | null;
    stepId?: string | null;
    taskType: string;
    mode: 'reduced' | 'full';
    producers: ProducerSpec[];
    escalator?: ProducerSpec;
  },
): Promise<ConsensusResult> {
  const policy = await getReliabilityPolicy(db, input.orgId, input.taskType);
  let mode = input.mode;
  let note: string | null = null;
  let producers = input.producers;

  if (mode === 'full') {
    const day = nowIso().slice(0, 10);
    const usage = await db.prepare('SELECT full_consensus_used FROM consensus_day WHERE day = ? AND org_id = ?').bind(day, input.orgId).first<{ full_consensus_used: number }>();
    if ((usage?.full_consensus_used ?? 0) >= policy.full_consensus_daily_limit) {
      // Degrade to the reduced variant: two model voices plus the
      // validator when present — with the degradation RECORDED.
      mode = 'reduced';
      note = 'degraded_from_full: daily full-consensus limit reached';
      const models = producers.filter((p) => p.kind === 'model').slice(0, 2);
      const validators = producers.filter((p) => p.kind === 'validator').slice(0, 1);
      producers = [...models, ...validators];
    } else {
      await db
        .prepare('INSERT INTO consensus_day (day, org_id, full_consensus_used) VALUES (?, ?, 1) ON CONFLICT (day, org_id) DO UPDATE SET full_consensus_used = full_consensus_used + 1')
        .bind(day, input.orgId)
        .run();
    }
  }

  const runId = newId();
  const settled = await Promise.all(
    producers.map(async (spec) => {
      const result = await spec.run();
      return { spec, result };
    }),
  );

  // Normalize: key -> value -> producer indexes; critical flags.
  const byKey = new Map<string, { values: Map<string, number[]>; critical: boolean }>();
  settled.forEach(({ result }, idx) => {
    for (const f of result.findings) {
      const entry = byKey.get(f.key) ?? { values: new Map<string, number[]>(), critical: false };
      const list = entry.values.get(f.value) ?? [];
      list.push(idx);
      entry.values.set(f.value, list);
      if (f.critical) entry.critical = true;
      byKey.set(f.key, entry);
    }
  });

  const agreed: ProducerFinding[] = [];
  const minority: { key: string; values: string[] }[] = [];
  let criticalDivergence = false;
  let nonCriticalDivergence = false;
  for (const [key, entry] of byKey) {
    if (entry.values.size === 1) {
      agreed.push({ key, value: [...entry.values.keys()][0]!, critical: entry.critical });
    } else {
      minority.push({ key, values: [...entry.values.keys()] });
      if (entry.critical) criticalDivergence = true;
      else nonCriticalDivergence = true;
    }
  }

  let outcome: ConsensusResult['outcome'];
  if (!criticalDivergence && !nonCriticalDivergence) {
    outcome = 'unanimous';
  } else if (!criticalDivergence) {
    outcome = 'majority';
    // Majority agreement on the divergent non-critical keys: the
    // value held by the most producers joins the agreed set; the
    // minority values stay recorded above (calibration material).
    for (const [key, entry] of byKey) {
      if (entry.values.size > 1 && !entry.critical) {
        const winner = [...entry.values.entries()].sort((a, b) => b[1].length - a[1].length)[0]!;
        agreed.push({ key, value: winner[0], critical: false });
      }
    }
  } else if (input.escalator) {
    const escResult = await input.escalator.run();
    const escMap = new Map(escResult.findings.map((f) => [f.key, f.value]));
    let resolved = true;
    for (const [key, entry] of byKey) {
      if (!entry.critical || entry.values.size === 1) continue;
      const escValue = escMap.get(key);
      if (escValue === undefined || !entry.values.has(escValue)) {
        resolved = false;
        break;
      }
      agreed.push({ key, value: escValue, critical: true });
    }
    outcome = resolved ? 'escalated' : 'abstain';
    if (resolved) {
      // The escalator's vote is a vote: record it with the run.
      settled.push({ spec: input.escalator, result: escResult });
    }
  } else {
    outcome = 'abstain';
  }

  // The same-family discount (§1.2): model voices of one family
  // and no deterministic validator among them cannot verify a
  // critical result, however unanimous they are.
  const modelFamilies = new Set(settled.filter((s) => s.spec.kind === 'model').map((s) => s.spec.family ?? s.spec.id));
  const hasValidator = settled.some((s) => s.spec.kind === 'validator');
  const hasCritical = agreed.some((f) => f.critical) || criticalDivergence;
  let verified = outcome === 'unanimous' || outcome === 'majority' || outcome === 'escalated';
  if (verified && hasCritical && modelFamilies.size <= 1 && !hasValidator) {
    verified = false;
    note = [note, 'same_family_no_validator: critical result cannot be verified by one model family alone'].filter(Boolean).join('; ');
  }
  if (outcome === 'abstain') verified = false;

  const now = nowIso();
  await db
    .prepare('INSERT INTO consensus_runs (id, org_id, mission_id, step_id, task_type, mode, outcome, verified, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(runId, input.orgId, input.missionId ?? null, input.stepId ?? null, input.taskType, mode, outcome, verified ? 1 : 0, note, now)
    .run();
  for (const { spec, result } of settled) {
    const findingsCanonical = canonicalFindings(result.findings);
    await db
      .prepare('INSERT INTO consensus_votes (id, consensus_run_id, producer_kind, producer_id, model, tier, family, result_hash, findings_hash, neurons, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(newId(), runId, spec.kind, spec.id, spec.model ?? null, spec.tier ?? null, spec.family ?? null, await sha256Hex(findingsCanonical), await sha256Hex(findingsCanonical), result.neurons ?? 0, now)
      .run();
  }
  await appendAudit(db, {
    organizationId: input.orgId,
    actorType: 'system',
    action: 'reliability.consensus_run',
    entityType: 'consensus_run',
    entityId: runId,
    metadata: { mode, outcome, verified, producers: settled.length, note },
  }).catch(() => undefined);

  return { run_id: runId, mode, outcome, verified, note, minority, agreed };
}

// ------------------------------------------------------------ source redundancy (§6)
export async function setSourceOrigin(db: D1Database, sourceId: string, originGroup: string, authority: 'standard' | 'authoritative_single' = 'standard'): Promise<void> {
  await db
    .prepare('INSERT INTO source_origins (source_id, origin_group, authority) VALUES (?, ?, ?) ON CONFLICT (source_id) DO UPDATE SET origin_group = excluded.origin_group, authority = excluded.authority')
    .bind(sourceId, originGroup, authority)
    .run();
}

export type ClaimSourceStatus = 'verified' | 'fact_single_source' | 'contradicted' | 'no_sources';

/**
 * The two-source rule for critical claims. Independence is by
 * origin_group: two mirrors of one origin are ONE source.
 * Contradiction keeps BOTH versions — the result carries every
 * value, never a silently chosen one.
 */
export async function assessClaimSources(
  db: D1Database,
  citations: { source_id: string; value: string }[],
): Promise<{ status: ClaimSourceStatus; independent_sources: number; values: string[]; authoritative_single: boolean }> {
  const values = [...new Set(citations.map((c) => c.value))];
  if (citations.length === 0) return { status: 'no_sources', independent_sources: 0, values: [], authoritative_single: false };
  const groups = new Set<string>();
  let authoritativeSingle = false;
  for (const c of citations) {
    const origin = await db.prepare('SELECT origin_group, authority FROM source_origins WHERE source_id = ?').bind(c.source_id).first<{ origin_group: string; authority: string }>();
    groups.add(origin?.origin_group ?? `unregistered:${c.source_id}`);
    if (origin?.authority === 'authoritative_single') authoritativeSingle = true;
  }
  if (values.length > 1) return { status: 'contradicted', independent_sources: groups.size, values, authoritative_single: authoritativeSingle };
  if (groups.size >= 2) return { status: 'verified', independent_sources: groups.size, values, authoritative_single: authoritativeSingle };
  if (authoritativeSingle) return { status: 'verified', independent_sources: 1, values, authoritative_single: true };
  return { status: 'fact_single_source', independent_sources: 1, values, authoritative_single: false };
}
