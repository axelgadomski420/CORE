import { describe, expect, it } from 'vitest';
import {
  base32Decode,
  base32Encode,
  checkPasswordPolicy,
  decryptSecret,
  encryptSecret,
  generateRecoveryCodes,
  generateSessionToken,
  hashPassword,
  hashToken,
  recoveryCodeHash,
  roleAtLeast,
  totpCode,
  verifyPassword,
  verifyTotp,
} from './index.js';

const KEY = 'a'.repeat(64); // 32 bytes hex

describe('password (scrypt)', () => {
  it('hashes and verifies, rejects wrong password', async () => {
    const hash = await hashPassword('correct horse battery staple');
    expect(hash.startsWith('scrypt$')).toBe(true);
    await expect(verifyPassword('correct horse battery staple', hash)).resolves.toBe(true);
    await expect(verifyPassword('wrong password here', hash)).resolves.toBe(false);
  });
  it('policy: min 12 chars', () => {
    expect(checkPasswordPolicy('short').ok).toBe(false);
    expect(checkPasswordPolicy('long-enough-password').ok).toBe(true);
  });
});

describe('totp (RFC 6238)', () => {
  it('matches RFC 6238 test vector (SHA-1, secret "12345678901234567890")', () => {
    const secret = base32Encode(Buffer.from('12345678901234567890', 'ascii'));
    // T=59s -> 94287082 in 8 digits; 6-digit truncation is 287082
    expect(totpCode(secret, 59_000)).toBe('287082');
  });
  it('verifies within window and rejects garbage', () => {
    const secret = base32Encode(Buffer.from('12345678901234567890', 'ascii'));
    expect(verifyTotp(secret, totpCode(secret, 1_700_000_000_000), 1_700_000_000_000)).toBe(true);
    expect(verifyTotp(secret, '000000', 1_700_000_000_000)).toBe(false);
    expect(verifyTotp(secret, 'abcdef', 1_700_000_000_000)).toBe(false);
  });
  it('base32 round-trips', () => {
    const buf = Buffer.from('radar-secret-material');
    expect(base32Decode(base32Encode(buf)).equals(buf)).toBe(true);
  });
});

describe('tokens & recovery codes', () => {
  it('session token hash matches stored-hash lookup', () => {
    const { raw, hash } = generateSessionToken();
    expect(hashToken(raw)).toBe(hash);
    expect(raw.length).toBeGreaterThan(20);
  });
  it('recovery codes verify via hash and are single-format', () => {
    const { plain, hashes } = generateRecoveryCodes(10);
    expect(plain).toHaveLength(10);
    expect(hashes).toContain(recoveryCodeHash(plain[0]!));
    expect(hashes).toContain(recoveryCodeHash(plain[0]!.toLowerCase()));
  });
});

describe('encryption (AES-256-GCM)', () => {
  it('round-trips and detects tampering', () => {
    const enc = encryptSecret('totp-secret', KEY);
    expect(decryptSecret(enc, KEY)).toBe('totp-secret');
    const tampered = enc.slice(0, -4) + 'AAAA';
    expect(() => decryptSecret(tampered, KEY)).toThrow();
  });
  it('rejects bad key length', () => {
    expect(() => encryptSecret('x', 'abcd')).toThrow();
  });
});

describe('roles', () => {
  it('ranks owner > admin > member > viewer', () => {
    expect(roleAtLeast('owner', 'admin')).toBe(true);
    expect(roleAtLeast('member', 'admin')).toBe(false);
    expect(roleAtLeast('viewer', 'viewer')).toBe(true);
  });
});
