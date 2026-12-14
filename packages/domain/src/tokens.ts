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

// ---------- API keys (Stage 8 integrations) ----------

/**
 * Integration API key: raw value is shown ONCE at creation; only its
 * SHA-256 hash and a non-secret lookup prefix are stored. Format:
 * `rdr_<8 hex id>.<32-byte base64url secret>` — the prefix identifies the
 * key row without revealing any secret material.
 */
export function generateApiKey(): { raw: string; prefix: string; hash: string } {
  const idPart = randomBytes(4).toString('hex');
  const secret = randomBytes(32).toString('base64url');
  const raw = `rdr_${idPart}.${secret}`;
  return { raw, prefix: `rdr_${idPart}`, hash: hashToken(raw) };
}

export function apiKeyPrefix(raw: string): string | null {
  const match = /^rdr_([0-9a-f]{8})\./.exec(raw);
  return match ? `rdr_${match[1]}` : null;
}

/** Webhook signing secret: shown once at webhook creation, stored only
 * AES-256-GCM encrypted (the worker must recover it to sign deliveries). */
export function generateWebhookSecret(): string {
  return `whsec_${randomBytes(24).toString('base64url')}`;
}
