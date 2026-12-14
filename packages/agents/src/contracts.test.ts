import { describe, expect, it } from 'vitest';
import {
  AGENT_CONTRACTS,
  AgentRegistry,
  ContractValidationError,
  agentRegistry,
  validateAgentContract,
  type AgentContract,
} from './contracts.js';

describe('agent contracts (Phase 3)', () => {
  it('registers exactly the 17 blueprint agents', () => {
    const ids = agentRegistry.list().map((c) => c.id);
    expect(ids).toHaveLength(17);
    expect(new Set(ids).size).toBe(17);
    for (const id of [
      'ORCHESTRATOR', 'PLANNER', 'SEARCH', 'WEB', 'SOCIAL', 'BUSINESS', 'MARKET', 'PRICE',
      'DEEP_RESEARCH', 'DOCUMENTS', 'VISION', 'VERIFY', 'CRITIC', 'MEMORY', 'WATCH', 'LEARNING', 'SECURITY',
    ]) {
      expect(ids).toContain(id);
    }
  });

  it('every registered contract is versioned with limits and success criteria', () => {
    for (const contract of AGENT_CONTRACTS) {
      expect(contract.version).toMatch(/^\d+\.\d+\.\d+$/);
      expect(contract.timeoutMs).toBeGreaterThan(0);
      expect(contract.maxIterations).toBeGreaterThanOrEqual(1);
      expect(contract.costLimit.amount).toBeGreaterThanOrEqual(0);
      expect(contract.successCriteria.length).toBeGreaterThan(0);
      expect(() => validateAgentContract(contract)).not.toThrow();
    }
  });

  it('honest runtime statuses follow ROADMAP Phase 3 (active core, skeletons, planned)', () => {
    const byId = new Map(agentRegistry.list().map((c) => [c.id, c.runtimeStatus]));
    expect(byId.get('ORCHESTRATOR')).toBe('active');
    expect(byId.get('PLANNER')).toBe('active');
    expect(byId.get('CRITIC')).toBe('active');
    expect(byId.get('SECURITY')).toBe('active');
    expect(byId.get('SEARCH')).toBe('skeleton');
    expect(byId.get('VERIFY')).toBe('skeleton');
    expect(byId.get('MEMORY')).toBe('skeleton');
    expect(byId.get('BUSINESS')).toBe('planned');
    expect(byId.get('ONION' as never)).toBeUndefined();
  });

  it('rejects a contract with a forbidden permission at registration', () => {
    const evil: AgentContract = {
      ...agentRegistry.get('SEARCH'),
      id: 'SEARCH',
      permissions: ['search:read', 'external:execute'],
    };
    expect(() => validateAgentContract(evil)).toThrow(ContractValidationError);
    expect(() => new AgentRegistry([evil])).toThrow(/forbidden permission 'external:execute'/);
  });

  it('rejects budget-raising and approval-deciding permissions', () => {
    for (const permission of ['budget:increase', 'approval:decide', 'security:weaken', 'payment:execute']) {
      const contract: AgentContract = { ...agentRegistry.get('LEARNING'), id: 'LEARNING', permissions: [permission] };
      expect(() => validateAgentContract(contract)).toThrow(/forbidden permission/);
    }
  });

  it('rejects unknown tools and unknown permissions', () => {
    const badTool = { ...agentRegistry.get('WEB'), id: 'WEB' as const, tools: ['teleport' as never] };
    expect(() => validateAgentContract(badTool)).toThrow(/unknown tool/);
    const badPerm = { ...agentRegistry.get('WEB'), id: 'WEB' as const, permissions: ['everything:all'] };
    expect(() => validateAgentContract(badPerm)).toThrow(/unknown permission/);
  });

  it('no agent contract holds an external-execution tool or permission', () => {
    for (const contract of AGENT_CONTRACTS) {
      expect(contract.permissions).not.toContain('external:execute');
      expect(contract.permissions).not.toContain('budget:increase');
    }
  });
});
