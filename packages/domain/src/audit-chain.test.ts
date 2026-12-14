import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  AUDIT_CHAIN_GENESIS_HASH,
  AUDIT_CHAIN_GENESIS_SEED,
  auditCanonicalBody,
  auditEntryHash,
  buildChainedAuditInsert,
  canonicalJson,
} from './audit-chain.js';

describe('audit hash chain (domain)', () => {
  it('genesis hash is the sha256 of the seed and matches the migration 0010 seed value', () => {
    expect(AUDIT_CHAIN_GENESIS_HASH).toBe(createHash('sha256').update(AUDIT_CHAIN_GENESIS_SEED).digest('hex'));
    expect(AUDIT_CHAIN_GENESIS_HASH).toMatch(/^[0-9a-f]{64}$/);
  });

  it('canonicalJson is key-order independent, including nested objects', () => {
    const a = canonicalJson({ b: 1, a: { d: [1, 2], c: 'x' } });
    const b = canonicalJson({ a: { c: 'x', d: [1, 2] }, b: 1 });
    expect(a).toBe(b);
    expect(a).toBe('{"a":{"c":"x","d":[1,2]},"b":1}');
  });

  it('canonicalJson normalizes like a jsonb round-trip (undefined dropped, Dates as ISO strings)', () => {
    const withExtras = canonicalJson({ keep: 1, drop: undefined, when: new Date('2026-01-01T00:00:00.000Z') });
    const roundTripped = canonicalJson(JSON.parse('{"keep":1,"when":"2026-01-01T00:00:00.000Z"}'));
    expect(withExtras).toBe(roundTripped);
  });

  it('auditEntryHash commits to prev hash and every field', () => {
    const base = {
      organizationId: 'org-1',
      userId: 'user-1',
      actorType: 'user',
      action: 'mission.create',
      entityType: 'mission',
      entityId: 'm-1',
      metadata: { via: 'api_key' },
      ipHash: null,
    };
    const h = auditEntryHash(AUDIT_CHAIN_GENESIS_HASH, base);
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(auditEntryHash('0'.repeat(64), base)).not.toBe(h);
    expect(auditEntryHash(AUDIT_CHAIN_GENESIS_HASH, { ...base, action: 'mission.cancel' })).not.toBe(h);
    expect(auditEntryHash(AUDIT_CHAIN_GENESIS_HASH, { ...base, metadata: { via: 'session' } })).not.toBe(h);
    // Field order in metadata must not matter (jsonb does not preserve it).
    expect(auditEntryHash(AUDIT_CHAIN_GENESIS_HASH, { ...base, metadata: { a: 1, via: 'api_key' } })).toBe(
      auditEntryHash(AUDIT_CHAIN_GENESIS_HASH, { ...base, metadata: { via: 'api_key', a: 1 } }),
    );
  });

  it('buildChainedAuditInsert passes the canonical body as $9 and defaults like the old insert', () => {
    const { text, values } = buildChainedAuditInsert({ actorType: 'system', action: 'x.y' });
    expect(text).toContain('audit_chain_head');
    expect(text).toContain('FOR UPDATE');
    expect(values[2]).toBe('system');
    expect(values[4]).toBe('');
    expect(values[8]).toBe(auditCanonicalBody({ actorType: 'system', action: 'x.y' }));
  });
});
