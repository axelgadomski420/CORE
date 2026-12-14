import { describe, expect, it } from 'vitest';
import {
  ANTI_REPEAT_EXEMPT_AGENTS,
  failureFingerprint,
  modelFailureFingerprint,
  modelStepKey,
  normalizeErrorTemplate,
  sanitizeContext,
  strategyKeyFor,
} from './learning.js';

describe('sanitizeContext (Failure Memory hygiene)', () => {
  it('drops sensitive keys entirely and redacts values', () => {
    const out = sanitizeContext({
      step: 'plan',
      password: 'hunter2',
      api_key: 'sk-123',
      contact_email: 'jan.kowalski@example.com',
      note: 'mail me at jan@example.com or use token abcdefghijklmnopqrstuvwxyz0123456789',
      nested: { authorization: 'Bearer xyz', keep: 'yes' },
    }) as Record<string, unknown>;
    const blob = JSON.stringify(out);
    expect(blob).not.toContain('hunter2');
    expect(blob).not.toContain('sk-123');
    expect(blob).not.toContain('jan@example.com');
    expect(blob).not.toContain('jan.kowalski@example.com');
    expect(blob).not.toContain('abcdefghijklmnopqrstuvwxyz');
    expect(out.step).toBe('plan');
    expect((out.nested as Record<string, unknown>).keep).toBe('yes');
    expect((out.nested as Record<string, unknown>).authorization).toBeUndefined();
  });

  it('bounds depth, breadth and string length', () => {
    const deep: Record<string, unknown> = {};
    let cursor = deep;
    for (let i = 0; i < 10; i += 1) {
      cursor.next = {};
      cursor = cursor.next as Record<string, unknown>;
    }
    const out = sanitizeContext(deep);
    expect(JSON.stringify(out)).toContain('[truncated]');
    const long = sanitizeContext({ text: 'x'.repeat(500) }) as Record<string, unknown>;
    expect(String(long.text).length).toBeLessThanOrEqual(200);
  });
});

describe('normalizeErrorTemplate + failureFingerprint', () => {
  it('normalizes numbers, ids and quoted text so the same class matches', () => {
    const a = normalizeErrorTemplate("Step 'plan' timed out after 3000 ms for mission 123e4567-e89b-12d3-a456-426614174000");
    const b = normalizeErrorTemplate("Step 'other' timed out after 4500 ms for mission 999e4567-e89b-12d3-a456-426614174999");
    expect(a).toBe(b);
    expect(a).not.toContain('3000');
  });

  it('fingerprint is deterministic and context-sensitive only via key names', () => {
    const base = { agentId: 'PLANNER', stepKey: 'plan', errorClass: 'non_retryable', errorMessage: 'validation failed permanently: bad input shape' };
    const f1 = failureFingerprint({ ...base, context: { attempt: 1 } });
    const f2 = failureFingerprint({ ...base, context: { attempt: 99 } });
    // Same key names -> same fingerprint (values are not fingerprinted).
    expect(f1).toBe(f2);
    const f3 = failureFingerprint({ ...base, context: { other_key: 1 } });
    expect(f3).not.toBe(f1);
    const f4 = failureFingerprint({ ...base, errorClass: 'retryable' });
    expect(f4).not.toBe(f1);
    expect(f1).toMatch(/^[0-9a-f]{64}$/);
  });

  it('fingerprint never contains raw user content', () => {
    const f = failureFingerprint({
      agentId: 'CRITIC',
      stepKey: 'critic',
      errorClass: 'validation_rejected',
      errorMessage: 'report for user jan@example.com rejected',
      context: { goal: 'Sekretny cel użytkownika', password: 'hunter2' },
    });
    expect(f).not.toContain('jan@example.com');
    expect(f).not.toContain('Sekretny');
    expect(f).not.toContain('hunter2');
  });
});

describe('model failure fingerprints (Muse pyramid)', () => {
  const base = {
    provider: 'meta-muse',
    model: 'muse-ember-1.1',
    tier: 'worker',
    errorClass: 'provider_unavailable',
    errorMessage: 'meta-muse chat returned HTTP 503',
  };

  it('step key and fingerprint are deterministic and include provider/model/tier as values', () => {
    expect(modelStepKey('meta-muse', 'muse-ember-1.1')).toBe('model:meta-muse/muse-ember-1.1');
    const f1 = modelFailureFingerprint(base);
    expect(modelFailureFingerprint(base)).toBe(f1);
    expect(f1).toMatch(/^[0-9a-f]{64}$/);
    // Same error on a different tier or model is a DIFFERENT failure.
    expect(modelFailureFingerprint({ ...base, tier: 'supervisor' })).not.toBe(f1);
    expect(modelFailureFingerprint({ ...base, model: 'muse-spark-1.3' })).not.toBe(f1);
    expect(modelFailureFingerprint({ ...base, provider: 'openrouter' })).not.toBe(f1);
    expect(modelFailureFingerprint({ ...base, errorClass: 'timeout' })).not.toBe(f1);
    // Numbers in the message are normalized (same class, same fingerprint).
    expect(modelFailureFingerprint({ ...base, errorMessage: 'meta-muse chat returned HTTP 503 after 1200 ms' })).not.toBe(f1);
    expect(modelFailureFingerprint({ ...base, errorMessage: 'meta-muse chat returned HTTP 503' })).toBe(f1);
  });
});

describe('strategy keys + anti-repeat exemptions', () => {
  it('strategy key is agent + step + kind', () => {
    expect(strategyKeyFor('PLANNER', 'plan', 'local')).toBe('PLANNER:plan:local');
  });

  it('SECURITY is exempt from anti-repeat blocking', () => {
    expect(ANTI_REPEAT_EXEMPT_AGENTS).toContain('SECURITY');
  });
});
