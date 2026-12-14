import { z } from 'zod';
import { agentRegistry } from './contracts.js';
import { missionPlanSchema, planStepSchema, type MissionPlan, type PlanStep } from './planner.js';

/**
 * Workflow templates (Core Engine, RADAR_AUTONOMY_AUDIT §7.1).
 *
 * A template is a versioned, Zod-validated step definition. A mission
 * created from a template keeps the template key + version on its record,
 * so a later template edit never rewrites a running mission's plan.
 * Definitions are data: every step names a registered agent, dependencies
 * reference existing step keys, conditions reference earlier steps.
 * Provider steps inside templates behave exactly like planner steps —
 * blocked with no_provider until adapters exist. Nothing is faked.
 */

export const workflowTemplateDefinitionSchema = z.object({
  intent: z.string().min(1),
  steps: z.array(planStepSchema).min(1).max(50),
});
export type WorkflowTemplateDefinition = z.infer<typeof workflowTemplateDefinitionSchema>;

export interface WorkflowTemplate {
  key: string;
  version: number;
  name: string;
  description: string;
  definition: WorkflowTemplateDefinition;
}

export class TemplateValidationError extends Error {
  constructor(
    public readonly templateKey: string,
    public readonly problems: string[],
  ) {
    super(`Workflow template '${templateKey}' rejected: ${problems.join('; ')}`);
    this.name = 'TemplateValidationError';
  }
}

export function validateTemplateDefinition(key: string, definition: WorkflowTemplateDefinition): void {
  const problems: string[] = [];
  const keys = new Set<string>();
  for (const step of definition.steps) {
    if (keys.has(step.key)) problems.push(`duplicate step key '${step.key}'`);
    keys.add(step.key);
    if (!agentRegistry.has(step.agent_id)) problems.push(`step '${step.key}' names unregistered agent '${step.agent_id}'`);
    if (step.kind === 'external_draft' && !step.requires_approval) {
      problems.push(`external_draft step '${step.key}' must require approval`);
    }
  }
  const order = new Map(definition.steps.map((s, i) => [s.key, i]));
  for (const step of definition.steps) {
    for (const dep of step.depends_on) {
      if (!keys.has(dep)) problems.push(`step '${step.key}' depends on unknown step '${dep}'`);
      else if ((order.get(dep) ?? 0) >= (order.get(step.key) ?? 0)) {
        problems.push(`step '${step.key}' depends on '${dep}', which is not an earlier step (cycles are not allowed)`);
      }
    }
    if (step.condition && !keys.has(step.condition.step_key)) {
      problems.push(`step '${step.key}' has a condition on unknown step '${step.condition.step_key}'`);
    }
  }
  if (problems.length > 0) throw new TemplateValidationError(key, problems);
}

const step = (
  partial: Pick<PlanStep, 'key' | 'agent_id' | 'kind' | 'title'> & Partial<PlanStep>,
): PlanStep => ({
  requires_approval: false,
  input: {},
  depends_on: [],
  condition: null,
  retry: partial.kind === 'local' ? { max_attempts: 3, backoff_ms: 50 } : { max_attempts: 1, backoff_ms: 0 },
  ...partial,
});

/**
 * Built-in system templates (seeded by migration 0004; the DB copy is the
 * runtime source, these constants are the seed source and the test fixture).
 * company-research implements the master prompt's example pipeline:
 * search -> business -> verify -> dedupe -> critic -> report, preceded by
 * the deterministic plan/policy steps every RADAR mission starts with.
 */
export const BUILTIN_TEMPLATES: WorkflowTemplate[] = [
  {
    key: 'company-research',
    version: 1,
    name: 'Badanie firmy / kontrahenta',
    description:
      'Wyszukiwanie -> analiza biznesowa i rejestry -> weryfikacja -> deduplikacja -> krytyka -> raport. Kroki providerowe (SEARCH, BUSINESS) pozostają blocked/no_provider do czasu adapterów z Etapu 5 — szablon niczego nie udaje.',
    definition: {
      intent: 'company_research',
      steps: [
        step({ key: 'plan', agent_id: 'PLANNER', kind: 'local', title: 'Plan misji i klasyfikacja celu (szablon company-research v1)' }),
        step({ key: 'policy', agent_id: 'SECURITY', kind: 'local', title: 'Kontrola polityki: uprawnienia, budżet, działania zewnętrzne', depends_on: ['plan'] }),
        step({ key: 'search', agent_id: 'SEARCH', kind: 'provider', title: 'Wyszukiwanie wieloźródłowe o firmie (providerzy — Etap 5)', depends_on: ['policy'] }),
        step({ key: 'business', agent_id: 'BUSINESS', kind: 'provider', title: 'Analiza firmy i rejestrów (KRS/CEIDG/Biała Lista — Etap 5)', depends_on: ['search'] }),
        step({ key: 'verify', agent_id: 'VERIFY', kind: 'local', title: 'Weryfikacja wyników kroków (szkielet VERIFY)', depends_on: ['business'] }),
        step({ key: 'dedupe', agent_id: 'DUPLICATE', kind: 'local', title: 'Deduplikacja wyników kroków (szkielet DUPLICATE)', depends_on: ['verify'] }),
        step({ key: 'critic', agent_id: 'CRITIC', kind: 'local', title: 'Krytyka wyniku: braki, blokady, sprzeczności', depends_on: ['dedupe'] }),
        step({ key: 'report', agent_id: 'REPORT', kind: 'local', title: 'Składanie raportu z wyników kroków (szkielet REPORT)', depends_on: ['critic'] }),
      ],
    },
  },
  {
    key: 'market-scan',
    version: 1,
    name: 'Skan rynku',
    description:
      'Wyszukiwanie -> analiza rynku -> weryfikacja -> krytyka -> raport. Kroki providerowe pozostają blocked/no_provider do Etapu 5.',
    definition: {
      intent: 'market_analysis',
      steps: [
        step({ key: 'plan', agent_id: 'PLANNER', kind: 'local', title: 'Plan misji i klasyfikacja celu (szablon market-scan v1)' }),
        step({ key: 'policy', agent_id: 'SECURITY', kind: 'local', title: 'Kontrola polityki: uprawnienia, budżet, działania zewnętrzne', depends_on: ['plan'] }),
        step({ key: 'search', agent_id: 'SEARCH', kind: 'provider', title: 'Wyszukiwanie wieloźródłowe (providerzy — Etap 5)', depends_on: ['policy'] }),
        step({ key: 'market', agent_id: 'MARKET', kind: 'provider', title: 'Analiza rynku i konkurencji (providerzy — Etap 5)', depends_on: ['search'] }),
        step({ key: 'verify', agent_id: 'VERIFY', kind: 'local', title: 'Weryfikacja wyników kroków (szkielet VERIFY)', depends_on: ['market'] }),
        step({ key: 'critic', agent_id: 'CRITIC', kind: 'local', title: 'Krytyka wyniku: braki, blokady, sprzeczności', depends_on: ['verify'] }),
        step({ key: 'report', agent_id: 'REPORT', kind: 'local', title: 'Składanie raportu z wyników kroków (szkielet REPORT)', depends_on: ['critic'] }),
      ],
    },
  },
];

for (const template of BUILTIN_TEMPLATES) {
  validateTemplateDefinition(template.key, template.definition);
}

/** Build a mission plan from a template definition. The plan keeps the
 * template's steps verbatim (validated); provenance is stamped by the
 * caller as `template:<key>@<version>`. */
export function buildPlanFromTemplate(input: {
  goal: string;
  template: WorkflowTemplate;
  strategyVersion?: number;
}): MissionPlan {
  validateTemplateDefinition(input.template.key, input.template.definition);
  return missionPlanSchema.parse({
    version: 1,
    intent: input.template.definition.intent,
    intent_agent: input.template.definition.steps.find((s) => s.kind === 'provider')?.agent_id ?? 'ORCHESTRATOR',
    matched_keywords: [],
    provenance: `template:${input.template.key}@${input.template.version}`,
    strategy_version: input.strategyVersion ?? 1,
    plan_approved: false,
    cost_estimate: { amount: '0.00', currency: 'USD' },
    steps: input.template.definition.steps.map((s) => ({ ...s, input: { ...s.input, goal: input.goal } })),
  });
}
