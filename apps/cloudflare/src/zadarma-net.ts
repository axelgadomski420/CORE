import type { Env } from './providers.js';

/**
 * CF-14 stage 1 closure — the Zadarma webhook's sender-IP
 * allowlist: a SECOND layer next to the HMAC signature, never a
 * replacement for it (enforcement lives in src/telephony.ts).
 *
 * Configuration is the Worker var ZADARMA_WEBHOOK_IP_ALLOWLIST
 * (comma-separated CIDRs):
 *   unset/empty   → the provider's documented notification
 *                   range 185.45.152.40/30;
 *   'off'         → layer disabled (the signature gates alone);
 *   anything else → that list, wholesale.
 * A value with no parseable CIDR is 'misconfigured': the layer
 * disables itself rather than locking the webhook shut on a
 * typo, and the status surface names the state — the signature
 * gate is unaffected either way. Kept in its own module so both
 * telephony.ts (enforcement) and numbers.ts (status) can use it
 * without an import cycle.
 */
export const ZADARMA_WEBHOOK_DEFAULT_IP_ALLOWLIST: readonly string[] = ['185.45.152.40/30'];

export interface ZadarmaIpAllowlist {
  enabled: boolean;
  cidrs: string[];
  source: 'default' | 'custom' | 'off' | 'misconfigured';
}

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    value = value * 256 + n;
  }
  return value;
}

/** Is `ip` inside `cidr`? IPv4 CIDRs and bare IPv4 addresses
 * (treated as /32); an IPv6 (or any non-IPv4) address matches
 * only an identical literal entry — the provider's documented
 * notification range is IPv4. */
export function ipMatchesCidr(ip: string, cidr: string): boolean {
  const entry = cidr.trim();
  if (!entry) return false;
  if (!entry.includes('/')) return ip === entry;
  const [base, prefixRaw] = entry.split('/');
  const prefix = Number(prefixRaw);
  const ipInt = ipv4ToInt(ip);
  const baseInt = base !== undefined ? ipv4ToInt(base) : null;
  if (ipInt === null || baseInt === null || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) return false;
  if (prefix === 0) return true;
  const mask = (0xffffffff << (32 - prefix)) >>> 0;
  return (ipInt & mask) === (baseInt & mask);
}

function isValidCidr(entry: string): boolean {
  if (!entry.includes('/')) return ipv4ToInt(entry) !== null;
  const [base, prefixRaw] = entry.split('/');
  const prefix = Number(prefixRaw);
  return base !== undefined && ipv4ToInt(base) !== null && Number.isInteger(prefix) && prefix >= 0 && prefix <= 32;
}

export function zadarmaWebhookIpAllowlist(env: Env): ZadarmaIpAllowlist {
  const raw = (env.ZADARMA_WEBHOOK_IP_ALLOWLIST ?? '').trim();
  if (raw === '') return { enabled: true, cidrs: [...ZADARMA_WEBHOOK_DEFAULT_IP_ALLOWLIST], source: 'default' };
  if (raw.toLowerCase() === 'off') return { enabled: false, cidrs: [], source: 'off' };
  const cidrs = raw.split(',').map((s) => s.trim()).filter((s) => s !== '' && isValidCidr(s));
  if (cidrs.length === 0) return { enabled: false, cidrs: [], source: 'misconfigured' };
  return { enabled: true, cidrs, source: 'custom' };
}

/** Gate decision for one request. `checked` is false when the
 * layer is disabled or the platform did not supply a connecting
 * IP (no CF-Connecting-IP header — local harness, non-Cloudflare
 * test rigs) — in both cases the request proceeds to the
 * signature gate untouched. */
export function zadarmaSenderIpGate(env: Env, req: Request): { checked: boolean; allowed: boolean } {
  const list = zadarmaWebhookIpAllowlist(env);
  if (!list.enabled) return { checked: false, allowed: true };
  const ip = req.headers.get('CF-Connecting-IP');
  if (!ip) return { checked: false, allowed: true };
  return { checked: true, allowed: list.cidrs.some((cidr) => ipMatchesCidr(ip, cidr)) };
}
