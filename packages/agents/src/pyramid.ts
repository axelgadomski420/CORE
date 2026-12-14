import { AGENT_PYRAMID_TIERS, type AgentId, type PyramidTier } from './contracts.js';
import type { ModelInfo } from './router.js';

/**
 * MUSE PYRAMID (PIRAMIDA-MUSE.md) — the tier logic of the Meta Model API
 * connector, kept as pure data + pure functions so it is fully testable
 * without a key or a database.
 *
 * Three verified Meta Model API models (dev.meta.ai, Standard pricing)
 * form the pyramid:
 * - worker      -> muse-ember-1.1  (cheap execution)
 * - supervisor  -> muse-spark-1.3  (verification, synthesis, analysis)
 * - coordinator -> muse-wonder-1.0 (decomposition, CRITIC/RED TEAM, finals)
 *
 * Rules enforced here and in the router:
 * - a step's model comes from the tier of the agent that owns the step;
 * - on failure / low confidence the NEXT attempt escalates one tier up —
 *   the escalation is recorded as a solution attempt in Failure Memory
 *   and NEVER bypasses the paid gate, budgets or per-model data policies
 *   (the router applies all gates again for the escalated model);
 * - producer != verifier: a verification (VERIFY/CRITIC) call may not use
 *   the model — nor the tier — that produced the verified output; the
 *   verifier must sit strictly above the producer in the pyramid. A
 *   coordinator-tier output therefore has NO eligible model verifier in
 *   the pyramid (Wonder does not verify its own report) and must fall
 *   back to deterministic verification or a human.
 */

export type { PyramidTier };

export const PYRAMID_TIER_RANK: Record<PyramidTier, number> = {
  worker: 0,
  supervisor: 1,
  coordinator: 2,
};

export const PYRAMID_TIER_MODELS: Record<PyramidTier, { provider: 'meta-muse'; model: string }> = {
  worker: { provider: 'meta-muse', model: 'muse-ember-1.1' },
  supervisor: { provider: 'meta-muse', model: 'muse-spark-1.3' },
  coordinator: { provider: 'meta-muse', model: 'muse-wonder-1.0' },
};

/** Pyramid tier of an agent contract (contract data, contracts.ts). */
export function pyramidTierForAgent(agentId: AgentId): PyramidTier {
  return AGENT_PYRAMID_TIERS[agentId];
}

/**
 * Pyramid tier of a catalog model, or null when the model is not part of
 * the pyramid. Only the three verified meta-muse Standard models belong;
 * Contributor variants train on prompt content and are blocked entirely
 * (router.ts), so they resolve to null here as well.
 */
export function pyramidTierForModel(model: { provider: string; id: string }): PyramidTier | null {
  if (model.provider !== 'meta-muse') return null;
  for (const tier of Object.keys(PYRAMID_TIER_MODELS) as PyramidTier[]) {
    if (PYRAMID_TIER_MODELS[tier].model === model.id) return tier;
  }
  return null;
}

/** One step up the pyramid, or null at the top (coordinator). */
export function escalateTier(tier: PyramidTier): PyramidTier | null {
  if (tier === 'worker') return 'supervisor';
  if (tier === 'supervisor') return 'coordinator';
  return null;
}

/** Human/ledger-readable note recorded with a tier-escalation attempt. */
export function tierEscalationNote(from: PyramidTier, to: PyramidTier): string {
  return `tier_escalation:${from}->${to}`;
}

/** Reference to the model (and tier) that produced an output. */
export interface ProducerRef {
  provider?: string;
  model: string;
  tier?: PyramidTier | null;
}

/**
 * Producer != verifier (PIRAMIDA-MUSE.md): a candidate may verify an
 * output only when it is a DIFFERENT model AND — whenever the producer's
 * tier is known — it sits STRICTLY ABOVE the producer's tier. A candidate
 * without a pyramid tier cannot prove it is above the producer, so it is
 * not eligible when the producer tier is known. When the producer tier is
 * unknown, only the same-model exclusion applies.
 */
export function isVerificationCandidate(
  candidate: Pick<ModelInfo, 'provider' | 'id'>,
  producer: ProducerRef,
): boolean {
  if (producer.provider && candidate.provider === producer.provider && candidate.id === producer.model) return false;
  if (!producer.provider && candidate.id === producer.model) return false;
  if (producer.tier) {
    const candidateTier = pyramidTierForModel(candidate);
    if (!candidateTier) return false;
    return PYRAMID_TIER_RANK[candidateTier] > PYRAMID_TIER_RANK[producer.tier];
  }
  return true;
}

/** The verification pool for a producer: eligible models only. */
export function verificationPool<T extends Pick<ModelInfo, 'provider' | 'id'>>(models: T[], producer: ProducerRef): T[] {
  return models.filter((m) => isVerificationCandidate(m, producer));
}
