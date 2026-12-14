import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/**
 * Envelope-style symmetric encryption for secrets at rest (MFA secrets,
 * provider credentials). Phase 2: AES-256-GCM with a single master key from
 * env (ENCRYPTION_KEY_HEX, 32 bytes). The key never lives in the database;
 * per-record data keys are a Phase 7 hardening item (SECURITY.md §3).
 * Stored format: v1:ivB64:tagB64:cipherB64
 */
export function encryptSecret(plaintext: string, keyHex: string): string {
  const key = Buffer.from(keyHex, 'hex');
  if (key.length !== 32) throw new Error('encryption_key_must_be_32_bytes');
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('base64')}:${tag.toString('base64')}:${enc.toString('base64')}`;
}

export function decryptSecret(stored: string, keyHex: string): string {
  const key = Buffer.from(keyHex, 'hex');
  if (key.length !== 32) throw new Error('encryption_key_must_be_32_bytes');
  const parts = stored.split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') throw new Error('invalid_ciphertext_format');
  const iv = Buffer.from(parts[1]!, 'base64');
  const tag = Buffer.from(parts[2]!, 'base64');
  const data = Buffer.from(parts[3]!, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}
