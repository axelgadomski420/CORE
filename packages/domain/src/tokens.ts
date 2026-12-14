import { createHash, randomBytes, randomUUID } from 'node:crypto';

/** Opaque session token: raw value goes to the cookie, only its hash is stored. */
export function generateSessionToken(): { raw: string; hash: string } {
  const raw = randomBytes(32).toString('base64url');
  return { raw, hash: hashToken(raw) };
}

export function hashToken(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

/** One-time recovery codes: shown once, stored as hashes. Format XXXX-XXXX-XXXX. */
export function generateRecoveryCodes(count = 10): { plain: string[]; hashes: string[] } {
  const plain: string[] = [];
  const hashes: string[] = [];
  for (let i = 0; i < count; i++) {
    const code = randomBytes(8).toString('hex').toUpperCase();
    const formatted = `${code.slice(0, 4)}-${code.slice(4, 8)}-${code.slice(8, 12)}-${code.slice(12, 16)}`;
    plain.push(formatted);
    hashes.push(hashToken(normalizeRecoveryCode(formatted)));
  }
  return { plain, hashes };
}

export function normalizeRecoveryCode(code: string): string {
  return code.replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
}

export function recoveryCodeHash(code: string): string {
  return hashToken(normalizeRecoveryCode(code));
}

export function newId(): string {
  return randomUUID();
}
