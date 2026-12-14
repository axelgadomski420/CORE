import { z } from 'zod';
import { agentRegistry, type AgentId } from './contracts.js';

/**
 * Deterministic, rule-based PLANNER (ADR-4: the deterministic core decides,
 * an LLM may only propose). The planner works with no AI configured: intent
 * is classified by explicit keyword rules (PL/EN), steps are selected from
 * the agent registry, and the plan is stamped provenance: 'rule_based'.
 * When the model router is configured the API layer may enrich the intent
 * classification; the enriched plan is stamped provenance: 'model:<id>' and
 * the rule-based plan remains the fallback on any router error.
 */

export const INTENTS = [
  'company_research',
  'price_comparison',
  'market_analysis',
  'document_analysis',
  'monitoring',
  'social_research',
  'deep_research',
  'general_research',
] as const;
export type Intent = (typeof INTENTS)[number];

interface IntentRule {
  intent: Intent;
  agent: AgentId;
  keywords: string[];
}

const INTENT_RULES: IntentRule[] = [
  {
    intent: 'company_research',
    agent: 'BUSINESS',
    keywords: ['firm', 'spółk', 'spolk', 'krs', 'ceidg', 'kontrahent', 'company', 'companies', 'przedsiębior', 'przedsiebior'],
  },
  {
    intent: 'price_comparison',
    agent: 'PRICE',
    keywords: ['cen', 'price', 'kosztuj', 'najtań', 'najtan', 'porównaj cen', 'porownaj cen'],
  },
  {
    intent: 'market_analysis',
    agent: 'MARKET',
    keywords: ['rynek', 'rynku', 'konkurenc', 'market', 'trend', 'branż', 'branz'],
  },
  {
    intent: 'document_analysis',
    agent: 'DOCUMENTS',
    keywords: ['dokument', 'umow', 'pdf', 'załącznik', 'zalacznik', 'document', 'contract'],
  },
  {
    intent: 'monitoring',
    agent: 'WATCH',
    keywords: ['monitoruj', 'śledź', 'sledz', 'alert', 'zmian', 'watch', 'monitor'],
  },
  {
    intent: 'social_research',
    agent: 'SOCIAL',
    keywords: ['facebook', 'instagram', 'social', 'linkedin', 'tiktok'],
  },
  {
    intent: 'deep_research',
    agent: 'DEEP_RESEARCH',
    keywords: ['raport', 'zbadaj', 'research', 'analiz', 'analysis', 'sprawdź', 'sprawdz', 'find', 'znajdź', 'znajdz'],
  },
];

const EXTERNAL_ACTION_KEYWORDS = [
  'wyślij',
  'wyslij',
  'opublikuj',
  'send ',
  'publish',
  'kup ',
  'zamów',
  'zamow',
  'zapłać',
  'zaplac',
];

/** Canonical intent -> primary agent mapping (also used to validate
 * model-proposed intents during optional router enrichment). */
export const INTENT_AGENTS: Record<Intent, AgentId> = {
  company_research: 'BUSINESS',
  price_comparison: 'PRICE',
  market_analysis: 'MARKET',
  document_analysis: 'DOCUMENTS',
  monitoring: 'WATCH',
  social_research: 'SOCIAL',
  deep_research: 'DEEP_RESEARCH',
  general_research: 'DEEP_RESEARCH',
};

export function classifyIntent(goal: string): { intent: Intent; agent: AgentId; matched: string[] } {
  const text = ` ${goal.toLowerCase()} `;
  for (const rule of INTENT_RULES) {
    const matched = rule.keywords.filter((k) => text.includes(k));
    if (matched.length > 0) return { intent: rule.intent, agent: rule.agent, matched };
  }
  return { intent: 'general_research', agent: 'DEEP_RESEARCH', matched: [] };
}

export function wantsExternalAction(goal: string): boolean {
  const text = ` ${goal.toLowerCase()} `;
  return EXTERNAL_ACTION_KEYWORDS.some((k) => text.includes(k));
}

/**
 * Planning strategy config — versioned per organization (controlled
 * learning). A LEARNING proposal may only change these fields; budgets,
 * permissions and security policy are NOT part of the strategy config, so
 * approving a proposal can never raise a budget or grant a permission.
 */
export const planningStrategyConfigSchema = z.object({
  critic_enabled: z.boolean().default(true),
  verify_enabled: z.boolean().default(true),
  include_search_step: z.boolean().default(true),
  max_provider_steps: z.number().int().min(0).max(10).default(4),
});
export type PlanningStrategyConfig = z.infer<typeof planningStrategyConfigSchema>;

export const DEFAULT_STRATEGY_CONFIG: PlanningStrategyConfig = {
  critic_enabled: true,
  verify_enabled: true,
  include_search_step: true,
  max_provider_steps: 4,
};

/** Per-step retry policy (Core Engine): bounded attempts, exponential
 * backoff with jitter applied by the engine, error classification decides
 * whether a retry happens at all. */
export const stepRetryPolicySchema = z.object({
  max_attempts: z.number().int().min(1).max(5).default(1),
  backoff_ms: z.number().int().min(0).max(60_000).default(0),
});
export type StepRetryPolicy = z.infer<typeof stepRetryPolicySchema>;

/** Conditional branching: the step runs only when the referenced step's
 * terminal status is in outcome_in; otherwise it is skipped with the reason
 * recorded in the audit trail. */
export const stepConditionSchema = z.object({
  step_key: z.string().min(1),
  outcome_in: z.array(z.string().min(1)).min(1),
});
export type StepCondition = z.infer<typeof stepConditionSchema>;

export const planStepSchema = z.object({
  key: z.string().min(1),
  agent_id: z.string(),
  kind: z.enum(['local', 'provider', 'external_draft']),
  title: z.string().min(1),
  requires_approval: z.boolean().default(false),
  input: z.record(z.string(), z.unknown()).default({}),
  /** Step keys that must reach a terminal status before this step is ready.
   * Empty = no dependencies. Plans built before Core Engine default to a
   * linear chain at task-creation time (see buildPlan). */
  depends_on: z.array(z.string()).default([]),
  condition: stepConditionSchema.nullable().default(null),
  retry: stepRetryPolicySchema.default({ max_attempts: 1, backoff_ms: 0 }),
});
export type PlanStep = z.infer<typeof planStepSchema>;
export type PlanStepInput = z.input<typeof planStepSchema>;

/** Default retry policy by step kind: local deterministic steps may retry
 * transient failures; provider steps are blocked (not failed) without an
 * adapter, so retrying them is meaningless; drafts never auto-retry. */
export function defaultRetryPolicy(kind: PlanStep['kind']): StepRetryPolicy {
  return kind === 'local' ? { max_attempts: 3, backoff_ms: 50 } : { max_attempts: 1, backoff_ms: 0 };
}

export const missionPlanSchema = z.object({
  version: z.literal(1),
  intent: z.string(),
  intent_agent: z.string(),
  matched_keywords: z.array(z.string()),
  provenance: z.string(), // 'rule_based' | 'model:<model_ref>'
  strategy_version: z.number().int().min(1),
  plan_approved: z.boolean().default(false),
  cost_estimate: z.object({ amount: z.string(), currency: z.string() }),
  steps: z.array(planStepSchema),
});
export type MissionPlan = z.infer<typeof missionPlanSchema>;

export interface BuildPlanInput {
  goal: string;
  strategy?: PlanningStrategyConfig;
  strategyVersion?: number;
  /** Set by the API layer when the router enriched the classification. */
  intentOverride?: { intent: Intent; agent: AgentId; provenance: string };
}

export function buildPlan(input: BuildPlanInput): MissionPlan {
  const strategy = input.strategy ?? DEFAULT_STRATEGY_CONFIG;
  const classified = classifyIntent(input.goal);
  const intent = input.intentOverride?.intent ?? classified.intent;
  const intentAgent = input.intentOverride?.agent ?? classified.agent;
  const provenance = input.intentOverride?.provenance ?? 'rule_based';

  const steps: PlanStepInput[] = [];
  steps.push({
    key: 'plan',
    agent_id: 'PLANNER',
    kind: 'local',
    title: 'Plan misji i klasyfikacja celu (reguły deterministyczne)',
    requires_approval: false,
    input: { goal: input.goal },
  });
  steps.push({
    key: 'policy',
    agent_id: 'SECURITY',
    kind: 'local',
    title: 'Kontrola polityki: uprawnienia, budżet, działania zewnętrzne',
    requires_approval: false,
    input: { goal: input.goal },
  });

  let providerSteps = 0;
  const addProviderStep = (agent: AgentId, title: string) => {
    if (providerSteps >= strategy.max_provider_steps) return;
    providerSteps += 1;
    steps.push({
      key: `provider-${agent.toLowerCase()}`,
      agent_id: agent,
      kind: 'provider',
      title,
      requires_approval: false,
      input: { goal: input.goal },
    });
  };

  if (strategy.include_search_step && intentAgent !== 'SEARCH') {
    addProviderStep('SEARCH', 'Wyszukiwanie wieloźródłowe (providerzy — Faza 4)');
  }
  addProviderStep(intentAgent, `Zadanie główne: ${intent} (${intentAgent})`);

  if (wantsExternalAction(input.goal)) {
    steps.push({
      key: 'external-draft',
      agent_id: 'ORCHESTRATOR',
      kind: 'external_draft',
      title: 'Przygotowanie działania zewnętrznego jako SZKIC (wysyłka tylko po zatwierdzeniu; w Fazie 3 nic nie jest wysyłane)',
      requires_approval: true,
      input: { goal: input.goal },
    });
  }

  if (strategy.verify_enabled) {
    steps.push({
      key: 'verify',
      agent_id: 'VERIFY',
      kind: 'local',
      title: 'Walidacja wyników kroków (szkielet VERIFY; weryfikacja źródeł — Faza 4/5)',
      requires_approval: false,
      input: {},
    });
  }
  if (strategy.critic_enabled) {
    steps.push({
      key: 'critic',
      agent_id: 'CRITIC',
      kind: 'local',
      title: 'Krytyka wyniku: braki, blokady, sprzeczności',
      requires_approval: false,
      input: {},
    });
  }
  steps.push({
    key: 'report',
    agent_id: 'MEMORY',
    kind: 'local',
    title: 'Raport misji i zapis do pamięci misji (provenance)',
    requires_approval: false,
    input: {},
  });

  // Every step must name a registered agent — planner output is validated.
  for (const step of steps) {
    if (!agentRegistry.has(step.agent_id)) throw new Error(`Planner produced a step for unregistered agent ${step.agent_id}`);
  }

  // Core Engine: the rule-based plan is a linear dependency chain (each step
  // depends on the previous one) with the default retry policy per kind.
  // Templates may declare richer graphs (parallel branches, conditions).
  steps.forEach((step, index) => {
    step.depends_on = index === 0 ? [] : [steps[index - 1]!.key];
    step.retry = defaultRetryPolicy(step.kind);
  });

  return missionPlanSchema.parse({
    version: 1,
    intent,
    intent_agent: intentAgent,
    matched_keywords: classified.matched,
    provenance,
    strategy_version: input.strategyVersion ?? 1,
    plan_approved: false,
    // Phase 3 local steps cost 0; provider steps are blocked before any
    // cost. Model enrichment (if configured) is accounted separately in
    // model_calls, never hidden inside the estimate.
    cost_estimate: { amount: '0.00', currency: 'USD' },
    steps,
  });
}
