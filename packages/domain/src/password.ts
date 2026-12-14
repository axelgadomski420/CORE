import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify(scrypt) as unknown as (
  password: string,
  salt: Buffer,
  keylen: number,
  options: { N: number; r: number; p: number; maxmem: number },
) => Promise<Buffer>;

/**
 * Password hashing: scrypt (Node built-in, no native dependencies).
 * Chosen over argon2 in Phase 2 because argon2 requires a native addon build
 * on ARM64/Oracle Always Free; scrypt with these parameters is memory-hard
 * and is the same choice SALDO uses. Stored format is versioned so the
 * algorithm/parameters can be rotated later:
 *   scrypt$N$r$p$saltB64$hashB64
 */
export const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1, keylen: 64, saltBytes: 16 } as const;

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SCRYPT_PARAMS.saltBytes);
  const derived = (await scryptAsync(password, salt, SCRYPT_PARAMS.keylen, {
    N: SCRYPT_PARAMS.N,
    r: SCRYPT_PARAMS.r,
    p: SCRYPT_PARAMS.p,
    maxmem: 64 * 1024 * 1024,
  }));
  return [
    'scrypt',
    String(SCRYPT_PARAMS.N),
    String(SCRYPT_PARAMS.r),
    String(SCRYPT_PARAMS.p),
    salt.toString('base64'),
    derived.toString('base64'),
  ].join('$');
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const N = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  if (!Number.isInteger(N) || !Number.isInteger(r) || !Number.isInteger(p)) return false;
  const salt = Buffer.from(parts[4]!, 'base64');
  const expected = Buffer.from(parts[5]!, 'base64');
  const derived = (await scryptAsync(password, salt, expected.length, {
    N, r, p, maxmem: 64 * 1024 * 1024,
  }));
  return derived.length === expected.length && timingSafeEqual(derived, expected);
}

export interface PasswordPolicyResult {
  ok: boolean;
  errors: string[];
}

/** Minimum 12 characters (SECURITY.md: length policy), no composition theatre. */
export function checkPasswordPolicy(password: string): PasswordPolicyResult {
  const errors: string[] = [];
  if (typeof password !== 'string' || password.length < 12) {
    errors.push('password_too_short');
  }
  if (typeof password === 'string' && password.length > 256) {
    errors.push('password_too_long');
  }
  return { ok: errors.length === 0, errors };
}
