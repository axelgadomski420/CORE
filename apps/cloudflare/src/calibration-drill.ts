import { nowIso } from './db.js';
import { modelCalibrationCapital, recordModelForecast, settleModelForecast } from './model-collective.js';
import type { PyramidTier } from './agents.js';
import { runModelStep, WORKERS_AI_MODELS, type ModelEnv } from './models.js';

/**
 * WIERTŁO KALIBRACYJNE (przyrost ARCYDZIEŁO 0.34, 2026-12-16).
 *
 * The audit found the CF-26 calibration loop complete in code but
 * EMPTY in production: model_forecasts held 0 records, so the
 * calibration capital — the number that is supposed to steer the
 * router — was computed from nothing. A mechanism that never runs
 * is decoration, not learning (docs/MODEL_COLLECTIVE.md §6).
 *
 * The drill closes the loop on the Workers AI floor with tasks
 * whose answers are known BY CONSTRUCTION: a seeded generator
 * builds arithmetic, date-offset and ordering tasks together
 * with their keys, so settlement is deterministic and never
 * depends on another model's judgement. Per task the loop is the
 * real one, end to end:
 *
 *   1. FORECAST — recorded in model_forecasts BEFORE the call.
 *      The probability is the model's own settled track record in
 *      this domain so far (Laplace-smoothed (correct+1)/(n+2),
 *      prior 0.5, clamped to [0.05, 0.95]) — including tasks
 *      settled earlier in the same drill run, so later forecasts
 *      in a run are genuinely informed by earlier outcomes.
 *   2. EXECUTION — through the real gated plane, runModelStep on
 *      the workers-ai track with NO task type, so the serving
 *      model is exactly the tier model under test.
 *   3. SETTLEMENT — outcome 1/0 by exact key match after a
 *      tolerant extraction from the model's text. A step that did
 *      not complete (budget, policy, provider failure) settles
 *      with outcome null: settled but never scored — a platform
 *      failure must not masquerade as a model error in the
 *      capital.
 *
 * The drill is admin-triggered (POST /v1/admin/calibration/drill)
 * and bounded per call: one tier, one domain, at most 12 tasks —
 * so a single HTTP request stays well inside platform limits,
 * and the operator composes a full sweep from a few calls.
 * Data class is 'public': the tasks are synthetic by construction
 * and carry no user or person data.
 */

export const DRILL_DOMAINS = ['arytmetyka', 'daty', 'porzadkowanie'] as const;
export type DrillDomain = (typeof DRILL_DOMAINS)[number];
export const DRILL_MAX_PER_CALL = 12;

// ------------------------------------------------------------ seeded generator
/** mulberry32 — tiny deterministic PRNG; the same seed always
 * builds the same task, so a drill run is reproducible and its
 * keys are auditable after the fact. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function seedFor(domain: DrillDomain, index: number): number {
  let h = 2166136261;
  const s = `calibration-drill:${domain}:${index}`;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export interface DrillTask {
  domain: DrillDomain;
  index: number;
  prompt: string;
  /** The deterministic key, in the exact extracted form grading compares. */
  key: string;
  /** Human-readable statement of the task, stored in the forecast claim. */
  statement: string;
}

function int(r: () => number, lo: number, hi: number): number {
  return lo + Math.floor(r() * (hi - lo + 1));
}

export function buildDrillTask(domain: DrillDomain, index: number): DrillTask {
  const r = rng(seedFor(domain, index));
  if (domain === 'arytmetyka') {
    const a = int(r, 3, 19);
    const b = int(r, 2, 12);
    const c = int(r, 2, 9);
    const d = int(r, 1, 20);
    const form = index % 3;
    let expr: string;
    let value: number;
    if (form === 0) {
      expr = `(${a} + ${b}) * ${c} - ${d}`;
      value = (a + b) * c - d;
    } else if (form === 1) {
      expr = `${a} * ${b} + ${c} * ${d}`;
      value = a * b + c * d;
    } else {
      expr = `${a * c} / ${c} + ${b} - ${d}`;
      value = a + b - d;
    }
    return {
      domain,
      index,
      prompt: `Oblicz dokładną wartość wyrażenia: ${expr}. Odpowiedz wyłącznie samą liczbą całkowitą, bez żadnych dodatkowych słów, znaków ani wyjaśnień.`,
      key: String(value),
      statement: `wartość wyrażenia ${expr}`,
    };
  }
  if (domain === 'daty') {
    const base = new Date(Date.UTC(2026, 0, 15 + int(r, 0, 200)));
    const days = int(r, 5, 120);
    const target = new Date(base.getTime() + days * 86_400_000);
    const fmt = (x: Date) => x.toISOString().slice(0, 10);
    return {
      domain,
      index,
      prompt: `Jaka data wypadnie dokładnie ${days} dni po ${fmt(base)}? Odpowiedz wyłącznie datą w formacie RRRR-MM-DD, bez żadnych dodatkowych słów ani wyjaśnień.`,
      key: fmt(target),
      statement: `data ${days} dni po ${fmt(base)}`,
    };
  }
  const nums = new Set<number>();
  while (nums.size < 4) nums.add(int(r, 2, 99));
  const list = [...nums];
  const sorted = [...list].sort((x, y) => x - y);
  return {
    domain,
    index,
    prompt: `Uporządkuj rosnąco liczby: ${list.join(', ')}. Odpowiedz wyłącznie tymi liczbami w uporządkowanej kolejności, rozdzielonymi przecinkami, bez żadnych dodatkowych słów ani wyjaśnień.`,
    key: sorted.join(','),
    statement: `rosnące uporządkowanie liczb ${list.join(', ')}`,
  };
}

/** Tolerant extraction of the graded form from the model's raw
 * text. Returns null when the text carries nothing gradeable —
 * which grades as WRONG (the instruction demanded the bare form),
 * never as undecidable. */
export function extractAnswer(domain: DrillDomain, text: string): string | null {
  if (domain === 'daty') {
    const m = /(\d{4})-(\d{2})-(\d{2})/.exec(text);
    return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
  }
  if (domain === 'porzadkowanie') {
    const found = text.match(/-?\d+/g);
    if (!found || found.length < 4) return null;
    return found.slice(0, 4).join(',');
  }
  // Arithmetic answers arrive in two honest shapes: a bare number
  // (Qwen: "38") and a worked equation (Llama: "162 + 120 = 282").
  // The graded value is the number after the last '=' when the
  // model shows its work, otherwise the LAST integer in the text —
  // the final-answer position. Taking the first integer graded the
  // equation's operand instead of its result (0.34.1 live run:
  // supervisor scored 0/4 on equations it computed correctly).
  const compact = text.replace(/\s/g, '');
  const eq = compact.lastIndexOf('=');
  if (eq >= 0) {
    const m = /-?\d+/.exec(compact.slice(eq + 1));
    return m ? String(parseInt(m[0], 10)) : null;
  }
  const found = compact.match(/-?\d+/g);
  if (!found || found.length === 0) return null;
  return String(parseInt(found[found.length - 1]!, 10));
}

// ------------------------------------------------------------ the drill run
export interface DrillTaskResult {
  index: number;
  probability: number;
  forecast_id: string;
  step_status: string;
  extracted: string | null;
  key: string;
  outcome: 0 | 1 | null;
  error?: string;
}

export interface DrillRunResult {
  provider: 'workers-ai';
  model: string;
  tier: PyramidTier;
  domain: DrillDomain;
  requested: number;
  results: DrillTaskResult[];
  scored: number;
  correct: number;
  /** Excerpt of the first non-empty step text of the run — the
   * operator's direct evidence of what the model actually said
   * (added after the first live run returned empty texts). */
  sample_text: string | null;
  capital_before: unknown;
  capital_after: unknown;
}

export async function runCalibrationDrill(
  db: D1Database,
  env: ModelEnv,
  input: { organizationId: string; tier: PyramidTier; domain: DrillDomain; count: number; startIndex?: number },
): Promise<DrillRunResult> {
  const count = Math.max(1, Math.min(DRILL_MAX_PER_CALL, Math.floor(input.count) || 1));
  const start = Math.max(0, Math.floor(input.startIndex ?? 0));
  const model = WORKERS_AI_MODELS[input.tier].id;
  const provider = 'workers-ai' as const;
  const ref = `${provider}/${model}`;
  const domainKey = `${ref}|${input.domain}`;

  const before = await modelCalibrationCapital(db, input.organizationId);
  // The model's settled track record in this domain seeds the
  // sequential probabilities (and keeps informing them as this
  // run settles its own tasks). The capital view does not carry
  // the correct count, so it is read exactly from settled rows.
  let settled = 0;
  let correctSoFar = 0;
  {
    const row = await db
      .prepare(
        `SELECT COUNT(*) AS n, SUM(CASE WHEN outcome = 1 THEN 1 ELSE 0 END) AS c
           FROM model_forecasts
          WHERE org_id = ? AND provider = ? AND model = ? AND domain = ? AND status = 'settled' AND outcome IS NOT NULL`,
      )
      .bind(input.organizationId, provider, model, input.domain)
      .first<{ n: number; c: number | null }>()
      .catch(() => null);
    settled = Number(row?.n ?? 0);
    correctSoFar = Number(row?.c ?? 0);
  }

  const results: DrillTaskResult[] = [];
  let sampleText: string | null = null;
  const runStamp = nowIso().replace(/[^0-9]/g, '').slice(0, 14);
  for (let i = 0; i < count; i++) {
    const task = buildDrillTask(input.domain, start + i);
    const probability = Math.min(0.95, Math.max(0.05, (correctSoFar + 1) / (settled + 2)));
    const forecast = await recordModelForecast(db, {
      organizationId: input.organizationId,
      provider,
      model,
      domain: input.domain,
      claim: `Model ${ref} poda poprawną odpowiedź na zadanie kalibracyjne: ${task.statement}.`,
      probability,
      dueAt: new Date(Date.now() + 3_600_000).toISOString(),
      criterion: 'deterministic_key_match: odpowiedź modelu po ekstrakcji jest identyczna z kluczem generatora zadania (klucz znany przy generacji, seed odtwarzalny).',
    });
    const step = await runModelStep(db, env, {
      organizationId: input.organizationId,
      missionId: `calibration-drill-${runStamp}`,
      stepId: `drill-${input.domain}-${start + i}`,
      agentId: 'LEARNING',
      tier: input.tier,
      prompt: task.prompt,
      dataClass: 'public',
    });
    let outcome: 0 | 1 | null = null;
    let extracted: string | null = null;
    if (step.status === 'completed' && typeof step.text === 'string') {
      if (step.text.trim() === '') {
        // A completed step with NO text at all is a platform/pipeline
        // outcome (the 0.34 live run: the Workers AI envelope shape
        // was misread and every step came back empty). Settling it
        // as a model error would teach the capital a lie, so — like
        // a failed step — it settles as null and stays out of the
        // model's Brier score.
        outcome = null;
      } else {
        extracted = extractAnswer(input.domain, step.text);
        outcome = extracted === task.key ? 1 : 0;
      }
    }
    if (sampleText === null && typeof step.text === 'string' && step.text.length > 0) {
      sampleText = step.text.slice(0, 240);
    }
    await settleModelForecast(db, { organizationId: input.organizationId, forecastId: forecast.id, outcome });
    if (outcome !== null) {
      settled += 1;
      if (outcome === 1) correctSoFar += 1;
    }
    results.push({
      index: start + i,
      probability,
      forecast_id: forecast.id,
      step_status: step.status,
      extracted,
      key: task.key,
      outcome,
      ...(step.error ? { error: step.error.slice(0, 300) } : {}),
    });
  }

  const after = await modelCalibrationCapital(db, input.organizationId);
  return {
    provider,
    model,
    tier: input.tier,
    domain: input.domain,
    requested: count,
    results,
    scored: results.filter((r) => r.outcome !== null).length,
    correct: results.filter((r) => r.outcome === 1).length,
    sample_text: sampleText,
    capital_before: before.by_model_domain[domainKey] ?? null,
    capital_after: after.by_model_domain[domainKey] ?? null,
  };
}
