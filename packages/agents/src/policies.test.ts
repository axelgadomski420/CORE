import { describe, expect, it } from 'vitest';
import { evaluateModelPolicy, normalizeDataClass, type ModelPolicy } from './policies.js';

const FREE = { provider: 'openrouter', id: 'vendor/free:free', free: true };
const PAID = { provider: 'openrouter', id: 'vendor/paid', free: false };

function policy(over: Partial<ModelPolicy> = {}): ModelPolicy {
  return {
    provider: 'openrouter',
    modelRef: 'vendor/paid',
    decision: 'approved',
    maxDataClass: 'internal',
    dpaVerified: false,
    allowedStages: ['free', 'validation', 'critic', 'premium'],
    active: true,
    ...over,
  };
}

describe('model policies (Stage 6)', () => {
  it('normalizes the historical user class to internal', () => {
    expect(normalizeDataClass('user')).toBe('internal');
    expect(normalizeDataClass('internal')).toBe('internal');
    expect(normalizeDataClass(undefined)).toBe('public');
  });

  it('no policy: public allowed, internal and confidential denied', () => {
    expect(evaluateModelPolicy(null, PAID, 'public', 'free').allowed).toBe(true);
    const internal = evaluateModelPolicy(null, PAID, 'internal', 'free');
    expect(internal.allowed).toBe(false);
    expect(internal.effectiveMaxClass).toBe('public');
    expect(evaluateModelPolicy(null, PAID, 'confidential', 'premium').allowed).toBe(false);
  });

  it('pending policy does not unlock internal data', () => {
    expect(evaluateModelPolicy(policy({ decision: 'pending' }), PAID, 'internal', 'free').allowed).toBe(false);
  });

  it('approved policy unlocks internal up to its max class', () => {
    expect(evaluateModelPolicy(policy(), PAID, 'internal', 'free').allowed).toBe(true);
    expect(evaluateModelPolicy(policy(), PAID, 'user', 'free').allowed).toBe(true);
    expect(evaluateModelPolicy(policy(), PAID, 'confidential', 'premium').allowed).toBe(false);
  });

  it('confidential requires max class confidential AND a verified DPA basis', () => {
    const noDpa = evaluateModelPolicy(policy({ maxDataClass: 'confidential' }), PAID, 'confidential', 'premium');
    expect(noDpa.allowed).toBe(false);
    expect(noDpa.reason).toContain('DPA');
    expect(evaluateModelPolicy(policy({ maxDataClass: 'confidential', dpaVerified: true }), PAID, 'confidential', 'premium').allowed).toBe(true);
  });

  it('free models never receive confidential data, even with an approved policy', () => {
    const p = policy({ modelRef: FREE.id, maxDataClass: 'confidential', dpaVerified: true });
    expect(evaluateModelPolicy(p, FREE, 'confidential', 'free').allowed).toBe(false);
  });

  it('denied / inactive policies and stage restrictions block', () => {
    expect(evaluateModelPolicy(policy({ decision: 'denied' }), PAID, 'public', 'free').allowed).toBe(false);
    expect(evaluateModelPolicy(policy({ active: false }), PAID, 'public', 'free').allowed).toBe(false);
    expect(evaluateModelPolicy(policy({ allowedStages: ['free'] }), PAID, 'internal', 'critic').allowed).toBe(false);
    expect(evaluateModelPolicy(policy({ allowedStages: ['free'] }), PAID, 'internal', 'free').allowed).toBe(true);
  });
});
