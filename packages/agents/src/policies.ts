/**
 * Per-model data policies (Stage 6, MODEL_ROUTING §2/§6, audit §7.5, SALDO
 * pattern S11 keep+improve — own implementation).
 *
 * Every model that may receive organization data has a policy row decided
 * by an operator (admin/owner) with a recorded basis (DPA verified or not).
 * The defaults are restrictive and honest:
 * - no policy row, or a row that is not `approved`, means the model may
 *   receive PUBLIC data only;
 * - `internal` data (the API's historical `user` class) requires an
 *   approved policy whose max_data_class covers it;
 * - `confidential` data additionally requires max_data_class =
 *   'confidential' AND a verified DPA basis on the policy — and free
 *   models NEVER receive confidential data (router rule since Phase 3).
 * Policies are enforced in the backend before any call; an agent can
 * never create or approve its own policy (the API restricts writes to
 * admin/owner and audits every change).
 */
import type { DataClass, StrategyStage } from './router.js';

export type PolicyDataClass = 'public' | 'internal' | 'confidential';
export type PolicyDecision = 'approved' | 'denied' | 'pending';

export interface ModelPolicy {
  provider: string;
  modelRef: string;
  decision: PolicyDecision;
  maxDataClass: PolicyDataClass;
  dpaVerified: boolean;
  allowedStages: StrategyStage[];
  active: boolean;
}

/** Normalize the API's data classes: 'user' is the internal class. */
export function normalizeDataClass(dataClass: DataClass | undefined): PolicyDataClass {
  switch (dataClass ?? 'public') {
    case 'confidential':
      return 'confidential';
    case 'internal':
    case 'user':
      return 'internal';
    default:
      return 'public';
  }
}

export function dataClassLevel(dataClass: PolicyDataClass): number {
  return dataClass === 'public' ? 0 : dataClass === 'internal' ? 1 : 2;
}

export interface PolicyEvaluation {
  allowed: boolean;
  /** Machine-stable reason when denied (also written to the ledger). */
  reason?: string;
  /** Highest data class the model may effectively receive right now. */
  effectiveMaxClass: PolicyDataClass;
}

export function evaluateModelPolicy(
  policy: ModelPolicy | null,
  model: { provider: string; id: string; free: boolean },
  dataClass: DataClass | undefined,
  stage: StrategyStage,
): PolicyEvaluation {
  const wanted = normalizeDataClass(dataClass);
  const effectiveMaxClass: PolicyDataClass =
    policy && policy.decision === 'approved' ? policy.maxDataClass : 'public';
  const deny = (reason: string): PolicyEvaluation => ({ allowed: false, reason, effectiveMaxClass });

  if (model.free && wanted === 'confidential') {
    return deny('free models never receive confidential data (no verified DPA for the free tier)');
  }
  if (policy && !policy.active) return deny(`model policy for ${model.provider}/${model.id} is inactive`);
  if (policy?.decision === 'denied') return deny(`model policy for ${model.provider}/${model.id} is denied by the operator`);
  if (dataClassLevel(wanted) > dataClassLevel(effectiveMaxClass)) {
    return deny(
      wanted === 'confidential'
        ? `confidential data requires an approved model policy with max_data_class=confidential for ${model.provider}/${model.id}`
        : `internal data requires an approved model policy for ${model.provider}/${model.id} (current decision: ${policy?.decision ?? 'unregistered'})`,
    );
  }
  if (wanted === 'confidential' && policy && !policy.dpaVerified) {
    return deny(`confidential data requires a verified DPA basis on the model policy for ${model.provider}/${model.id}`);
  }
  if (policy && policy.allowedStages.length > 0 && !policy.allowedStages.includes(stage)) {
    return deny(`stage ${stage} is not allowed by the model policy for ${model.provider}/${model.id}`);
  }
  return { allowed: true, effectiveMaxClass };
}
