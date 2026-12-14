import { describe, expect, it } from 'vitest';
import { buildOpenApiSpec, createSearchSchema, decodeCursor, encodeCursor, loginSchema, registerSchema } from './index.js';

describe('contracts', () => {
  it('register requires a valid email and 12+ char password', () => {
    expect(registerSchema.safeParse({ email: 'a@b.pl', password: 'short', display_name: 'A' }).success).toBe(false);
    expect(registerSchema.safeParse({ email: 'a@b.pl', password: 'long-enough-1', display_name: 'A' }).success).toBe(true);
    expect(registerSchema.safeParse({ email: 'nope', password: 'long-enough-1', display_name: 'A' }).success).toBe(false);
  });
  it('login accepts optional totp code only as 6 digits', () => {
    expect(loginSchema.safeParse({ email: 'a@b.pl', password: 'x', totp_code: '123456' }).success).toBe(true);
    expect(loginSchema.safeParse({ email: 'a@b.pl', password: 'x', totp_code: 'abcdef' }).success).toBe(false);
  });
  it('search query must be non-empty', () => {
    expect(createSearchSchema.safeParse({ query: '' }).success).toBe(false);
    expect(createSearchSchema.safeParse({ query: 'krs spółka' }).success).toBe(true);
  });
  it('cursor round-trips and rejects garbage', () => {
    const c = encodeCursor('2026-12-14T00:00:00.000Z', 'abc');
    expect(decodeCursor(c)).toEqual({ c: '2026-12-14T00:00:00.000Z', i: 'abc' });
    expect(decodeCursor('!!!not-a-cursor')).toBeNull();
  });
  it('OpenAPI spec is generated from contracts and lists Phase 2 paths only', () => {
    const spec = buildOpenApiSpec() as { paths: Record<string, unknown>; openapi: string };
    expect(spec.openapi).toBe('3.1.0');
    expect(spec.paths['/missions']).toBeDefined();
    expect(spec.paths['/onion/search']).toBeUndefined();
  });
});
