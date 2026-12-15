/**
 * CF-16 — the provider-credential vault.
 *
 * The owner can paste provider API credentials (today: Zadarma)
 * into the admin panel instead of setting Worker secrets. Pasted
 * credentials are stored in D1 ENCRYPTED with AES-GCM; the
 * encryption key is derived per (organization, provider) by HKDF
 * from the PEOPLE_HMAC_KEY Worker secret, so the database alone
 * never contains a usable credential and a credential of one
 * organization cannot be decrypted under another's key. Without
 * PEOPLE_HMAC_KEY the vault refuses to store anything
 * (`vault_unconfigured`) — there is deliberately NO fallback key
 * for stored credentials.
 *
 * Resolution order (single source of truth, used by the egress
 * gateway and by status reporting):
 *   1. Worker env secrets (ZADARMA_API_KEY / ZADARMA_API_SECRET)
 *      — source 'env';
 *   2. the vault row for the organization — source 'panel';
 *   3. nothing — unconfigured.
 * Plaintext values are never written to audit metadata, logs or
 * API responses; the status surface exposes only the source and
 * the stored key's last 4 characters.
 */
import { appendAudit, nowIso } from './db.js';
import type { Env } from './providers.js';

export type CredentialSource = 'env' | 'panel';

export interface ResolvedCredentials {
  apiKey: string;
  apiSecret: string;
  source: CredentialSource;
}

function b64encode(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function b64decode(text: string): Uint8Array {
  const bin = atob(text);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function vaultKey(env: Env, organizationId: string, provider: string): Promise<CryptoKey | null> {
  const master = env.PEOPLE_HMAC_KEY;
  if (!master) return null;
  const enc = new TextEncoder();
  const base = await crypto.subtle.importKey('raw', enc.encode(master), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: enc.encode('core-vault-v1'), info: enc.encode(`provider-creds:${organizationId}:${provider}`) },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

interface VaultRow {
  ciphertext: string;
  iv: string;
  key_last4: string;
  updated_at: string;
  updated_by: string;
}

async function vaultRow(db: D1Database, organizationId: string, provider: string): Promise<VaultRow | null> {
  return db
    .prepare('SELECT ciphertext, iv, key_last4, updated_at, updated_by FROM provider_credentials WHERE organization_id = ? AND provider = ?')
    .bind(organizationId, provider)
    .first<VaultRow>();
}

/** Store (or replace) the organization's Zadarma credentials,
 * encrypted. Audited WITHOUT any credential material. */
export async function setZadarmaCredentials(
  env: Env,
  organizationId: string,
  actorId: string,
  input: { apiKey: string; apiSecret: string },
): Promise<{ ok: true; key_last4: string } | { ok: false; code: string; message: string }> {
  const db = env.DB;
  const key = await vaultKey(env, organizationId, 'zadarma');
  if (!key) {
    return { ok: false, code: 'vault_unconfigured', message: 'PEOPLE_HMAC_KEY is not set on the Worker — the credential vault cannot encrypt, so nothing was stored. Set that secret, or set ZADARMA_API_KEY / ZADARMA_API_SECRET as Worker secrets instead.' };
  }
  const apiKey = input.apiKey.trim();
  const apiSecret = input.apiSecret.trim();
  if (apiKey.length < 4 || apiSecret.length < 4) {
    return { ok: false, code: 'invalid_credentials', message: 'Both the API key and the API secret are required (min. 4 characters each).' };
  }
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = new TextEncoder().encode(JSON.stringify({ apiKey, apiSecret }));
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintext));
  const keyLast4 = apiKey.slice(-4);
  await db
    .prepare(
      `INSERT INTO provider_credentials (organization_id, provider, ciphertext, iv, key_last4, updated_at, updated_by)
       VALUES (?, 'zadarma', ?, ?, ?, ?, ?)
       ON CONFLICT (organization_id, provider) DO UPDATE SET ciphertext = excluded.ciphertext, iv = excluded.iv, key_last4 = excluded.key_last4, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
    )
    .bind(organizationId, b64encode(cipher), b64encode(iv), keyLast4, nowIso(), actorId)
    .run();
  await appendAudit(db, {
    organizationId,
    actorType: 'api_key',
    action: 'admin.credentials_set',
    entityType: 'provider_credentials',
    entityId: 'zadarma',
    metadata: { actor: actorId, provider: 'zadarma', key_last4: keyLast4 },
  }).catch(() => undefined);
  return { ok: true, key_last4: keyLast4 };
}

/** Remove the panel-stored Zadarma credentials (env secrets, when
 * set, are the owner's wrangler-side concern and stay untouched). */
export async function clearZadarmaCredentials(env: Env, organizationId: string, actorId: string): Promise<{ removed: boolean }> {
  const db = env.DB;
  const res = await db.prepare("DELETE FROM provider_credentials WHERE organization_id = ? AND provider = 'zadarma'").bind(organizationId).run();
  const removed = (res.meta?.changes ?? 0) > 0;
  if (removed) {
    await appendAudit(db, {
      organizationId,
      actorType: 'api_key',
      action: 'admin.credentials_cleared',
      entityType: 'provider_credentials',
      entityId: 'zadarma',
      metadata: { actor: actorId, provider: 'zadarma' },
    }).catch(() => undefined);
  }
  return { removed };
}

/** Resolve the effective Zadarma credentials for an organization:
 * env secrets first, then the encrypted vault. Decryption failure
 * (wrong master key, corrupted row) resolves to null — the caller
 * reports unconfigured rather than leaking an error with material. */
export async function resolveZadarmaCredentials(env: Env, organizationId: string | null): Promise<ResolvedCredentials | null> {
  if (env.ZADARMA_API_KEY && env.ZADARMA_API_SECRET) {
    return { apiKey: env.ZADARMA_API_KEY, apiSecret: env.ZADARMA_API_SECRET, source: 'env' };
  }
  if (!organizationId || !env.DB) return null;
  const row = await vaultRow(env.DB, organizationId, 'zadarma');
  if (!row) return null;
  const key = await vaultKey(env, organizationId, 'zadarma');
  if (!key) return null;
  try {
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64decode(row.iv) as BufferSource }, key, b64decode(row.ciphertext) as BufferSource);
    const parsed = JSON.parse(new TextDecoder().decode(plain)) as { apiKey?: string; apiSecret?: string };
    if (parsed.apiKey && parsed.apiSecret) return { apiKey: parsed.apiKey, apiSecret: parsed.apiSecret, source: 'panel' };
  } catch {
    /* undecryptable row: treated as unconfigured, never surfaced */
  }
  return null;
}

/** Cheap configured check (no decryption): env pair present, or a
 * vault row exists for the organization. */
export async function zadarmaConfiguredFor(env: Env, organizationId: string | null): Promise<boolean> {
  if (env.ZADARMA_API_KEY && env.ZADARMA_API_SECRET) return true;
  if (!organizationId || !env.DB) return false;
  const row = await env.DB
    .prepare("SELECT 1 AS x FROM provider_credentials WHERE organization_id = ? AND provider = 'zadarma'")
    .bind(organizationId)
    .first<{ x: number }>();
  return Boolean(row);
}

/** The status surface for the admin panel: source, display-safe
 * key tail, and whether the vault itself can accept credentials.
 * Never returns credential values. */
export async function zadarmaCredentialStatus(
  env: Env,
  organizationId: string,
): Promise<{ configured: boolean; source: CredentialSource | null; key_last4: string | null; vault_available: boolean; updated_at: string | null }> {
  const vaultAvailable = Boolean(env.PEOPLE_HMAC_KEY);
  if (env.ZADARMA_API_KEY && env.ZADARMA_API_SECRET) {
    return { configured: true, source: 'env', key_last4: env.ZADARMA_API_KEY.slice(-4), vault_available: vaultAvailable, updated_at: null };
  }
  const row = env.DB ? await vaultRow(env.DB, organizationId, 'zadarma') : null;
  if (row) {
    return { configured: true, source: 'panel', key_last4: row.key_last4, vault_available: vaultAvailable, updated_at: row.updated_at };
  }
  return { configured: false, source: null, key_last4: null, vault_available: vaultAvailable, updated_at: null };
}
