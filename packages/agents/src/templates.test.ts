import { describe, expect, it } from 'vitest';
import {
  BUILTIN_TEMPLATES,
  TemplateValidationError,
  buildPlanFromTemplate,
  validateTemplateDefinition,
  workflowTemplateDefinitionSchema,
} from './templates.js';

describe('workflow templates (Core Engine)', () => {
  it('builtin templates validate and include the prompt example pipeline', () => {
    const company = BUILTIN_TEMPLATES.find((t) => t.key === 'company-research');
    expect(company).toBeDefined();
    const agents = company!.definition.steps.map((s) => s.agent_id);
    // Master prompt example: search -> business -> verify -> dedupe -> critic -> report
    expect(agents).toEqual(['PLANNER', 'SECURITY', 'SEARCH', 'BUSINESS', 'VERIFY', 'DUPLICATE', 'CRITIC', 'REPORT']);
    for (const template of BUILTIN_TEMPLATES) {
      expect(() => validateTemplateDefinition(template.key, template.definition)).not.toThrow();
      expect(() => workflowTemplateDefinitionSchema.parse(template.definition)).not.toThrow();
    }
  });

  it('buildPlanFromTemplate stamps template provenance and keeps step graph', () => {
    const template = BUILTIN_TEMPLATES[0]!;
    const plan = buildPlanFromTemplate({ goal: 'Zbadaj firmę Acme', template });
    expect(plan.provenance).toBe('template:company-research@1');
    expect(plan.intent).toBe('company_research');
    const dedupe = plan.steps.find((s) => s.key === 'dedupe');
    expect(dedupe?.depends_on).toEqual(['verify']);
    expect(plan.steps.find((s) => s.key === 'search')?.kind).toBe('provider');
  });

  it('rejects templates with unknown agents, dangling dependencies and cycles', () => {
    const base = BUILTIN_TEMPLATES[0]!.definition;
    const unknownAgent = {
      ...base,
      steps: base.steps.map((s, i) => (i === 0 ? { ...s, agent_id: 'NOPE' } : s)),
    };
    expect(() => validateTemplateDefinition('x', unknownAgent)).toThrow(TemplateValidationError);
    const dangling = {
      ...base,
      steps: base.steps.map((s, i) => (i === 1 ? { ...s, depends_on: ['missing'] } : s)),
    };
    expect(() => validateTemplateDefinition('x', dangling)).toThrow(/unknown step 'missing'/);
    const cyclic = {
      ...base,
      steps: base.steps.map((s, i) => (i === 0 ? { ...s, depends_on: ['report'] } : s)),
    };
    expect(() => validateTemplateDefinition('x', cyclic)).toThrow(/not an earlier step/);
  });

  it('rejects an external_draft step that does not require approval', () => {
    const definition = {
      intent: 'general_research',
      steps: [
        {
          key: 'send',
          agent_id: 'ORCHESTRATOR',
          kind: 'external_draft' as const,
          title: 'Send something',
          requires_approval: false,
          input: {},
          depends_on: [],
          condition: null,
          retry: { max_attempts: 1, backoff_ms: 0 },
        },
      ],
    };
    expect(() => validateTemplateDefinition('x', definition)).toThrow(/must require approval/);
  });
});
