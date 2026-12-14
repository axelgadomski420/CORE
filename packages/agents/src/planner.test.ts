import { describe, expect, it } from 'vitest';
import {
  buildPlan,
  classifyIntent,
  missionPlanSchema,
  wantsExternalAction,
  DEFAULT_STRATEGY_CONFIG,
} from './planner.js';

describe('deterministic rule-based planner', () => {
  it('classifies a company goal to BUSINESS without any model', () => {
    const result = classifyIntent('Znajdź firmy, które finansują roczne spółki bez poręczenia zarządu');
    expect(result.intent).toBe('company_research');
    expect(result.agent).toBe('BUSINESS');
    expect(result.matched.length).toBeGreaterThan(0);
  });

  it('classifies price, monitoring and social goals', () => {
    expect(classifyIntent('Porównaj ceny karmy dla kota').intent).toBe('price_comparison');
    expect(classifyIntent('Monitoruj zmiany na tej stronie i wyślij alert').intent).toBe('monitoring');
    expect(classifyIntent('Sprawdź dyskusje na Facebooku o produkcie').intent).toBe('social_research');
    expect(classifyIntent('Cokolwiek wymyślonego bez słów kluczowych').intent).toBe('general_research');
  });

  it('builds a schema-valid plan stamped rule_based with local + provider steps', () => {
    const plan = buildPlan({ goal: 'Znajdź firmy finansujące roczne spółki i przygotuj raport' });
    expect(() => missionPlanSchema.parse(plan)).not.toThrow();
    expect(plan.provenance).toBe('rule_based');
    expect(plan.plan_approved).toBe(false);
    const kinds = plan.steps.map((s) => s.kind);
    expect(kinds).toContain('local');
    expect(kinds).toContain('provider');
    expect(plan.steps[0]!.agent_id).toBe('PLANNER');
    expect(plan.steps.at(-1)!.agent_id).toBe('MEMORY');
    expect(plan.steps.some((s) => s.agent_id === 'VERIFY')).toBe(true);
    expect(plan.steps.some((s) => s.agent_id === 'CRITIC')).toBe(true);
    // No step may fake an external execution: the only external kind is a draft.
    for (const step of plan.steps) {
      if (step.kind === 'external_draft') expect(step.requires_approval).toBe(true);
    }
  });

  it('adds an approval-gated external draft step when the goal asks to send/publish', () => {
    expect(wantsExternalAction('Przygotuj raport i wyślij go do zespołu')).toBe(true);
    const plan = buildPlan({ goal: 'Przygotuj raport i wyślij go do zespołu' });
    const draft = plan.steps.find((s) => s.kind === 'external_draft');
    expect(draft).toBeDefined();
    expect(draft!.requires_approval).toBe(true);
    const plain = buildPlan({ goal: 'Przygotuj raport o rynku' });
    expect(plain.steps.some((s) => s.kind === 'external_draft')).toBe(false);
  });

  it('strategy config changes the plan deterministically (controlled learning surface)', () => {
    const noCritic = buildPlan({
      goal: 'Zbadaj rynek',
      strategy: { ...DEFAULT_STRATEGY_CONFIG, critic_enabled: false, verify_enabled: false },
      strategyVersion: 2,
    });
    expect(noCritic.steps.some((s) => s.agent_id === 'CRITIC')).toBe(false);
    expect(noCritic.steps.some((s) => s.agent_id === 'VERIFY')).toBe(false);
    expect(noCritic.strategy_version).toBe(2);
    const capped = buildPlan({
      goal: 'Zbadaj rynek i firmy',
      strategy: { ...DEFAULT_STRATEGY_CONFIG, max_provider_steps: 0 },
    });
    expect(capped.steps.some((s) => s.kind === 'provider')).toBe(false);
  });

  it('model enrichment override is stamped with model provenance, never rule_based', () => {
    const plan = buildPlan({
      goal: 'Coś niejasnego',
      intentOverride: { intent: 'market_analysis', agent: 'MARKET', provenance: 'model:vendor/model-x' },
    });
    expect(plan.intent).toBe('market_analysis');
    expect(plan.provenance).toBe('model:vendor/model-x');
  });
});
