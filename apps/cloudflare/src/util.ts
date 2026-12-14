/**
 * Utilities ported from the main stack (@radar/providers util.ts/http.ts,
 * @radar/domain audit-chain.ts) to WebCrypto/Workers APIs. Behaviour is
 * kept identical where the algorithm matters (feed parsing, HTML text
 * extraction, diff ratios, audit canonicalization); hashing is async
 * because WebCrypto is async.
 */

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Constant-time comparison of two equal-length hex strings (Workers
 * also exposes crypto.subtle.timingSafeEqual; this manual version keeps
 * the code identical in Miniflare tests and production). */
export function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// ------------------------------------------------------------ audit canon
// Copied verbatim in behaviour from @radar/domain audit-chain.ts so the
// CF chain and the PostgreSQL chain verify with the same rules:
// entry_hash = sha256(prev_hash || '|' || canonical body), canonical body
// = fields joined with '|' and metadata as canonical JSON (JSON-normalized,
// recursively sorted keys).

export const AUDIT_CHAIN_GENESIS_SEED = 'radar:audit-chain:genesis:v1';

export function canonicalJson(value: unknown): string {
  const normalized: unknown = JSON.parse(JSON.stringify(value ?? null));
  return stableStringify(normalized);
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(record[k])}`).join(',')}}`;
}

export interface AuditChainFields {
  organizationId?: string | null;
  userId?: string | null;
  actorType: string;
  action: string;
  entityType?: string | null;
  entityId?: string | null;
  metadata?: Record<string, unknown> | null;
  ipHash?: string | null;
}

export function auditCanonicalBody(fields: AuditChainFields): string {
  return [
    fields.organizationId ?? '',
    fields.userId ?? '',
    fields.actorType,
    fields.action,
    fields.entityType ?? '',
    fields.entityId ?? '',
    canonicalJson(fields.metadata ?? {}),
    fields.ipHash ?? '',
  ].join('|');
}

export async function auditGenesisHash(): Promise<string> {
  return sha256Hex(AUDIT_CHAIN_GENESIS_SEED);
}

export async function auditEntryHash(prevHash: string, fields: AuditChainFields): Promise<string> {
  return sha256Hex(`${prevHash}|${auditCanonicalBody(fields)}`);
}

// ------------------------------------------------------------ text tools
// Ported from @radar/providers util.ts (deterministic, no DOM).

const ENTITY_MAP: Record<string, string> = {
  '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&apos;': "'", '&nbsp;': ' ',
};
export function decodeEntities(text: string): string {
  return text
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&[a-z#0-9]+;/gi, (m) => ENTITY_MAP[m] ?? m);
}

export function extractHtml(html: string, maxChars = 20_000): { title: string | null; text: string } {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? decodeEntities(titleMatch[1]!.replace(/\s+/g, ' ').trim()) || null : null;
  const text = decodeEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<[^>]+>/g, ' '),
  )
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxChars);
  return { title, text };
}

export interface FeedItem {
  title: string;
  link: string;
  description: string;
  publishedAt: string | null;
  guid: string | null;
}

export function parseFeed(xml: string): FeedItem[] {
  const items: FeedItem[] = [];
  const itemBlocks = xml.match(/<item[\s>][\s\S]*?<\/item>/gi) ?? xml.match(/<entry[\s>][\s\S]*?<\/entry>/gi) ?? [];
  for (const block of itemBlocks.slice(0, 100)) {
    const pick = (tag: string): string | null => {
      const m = block.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'i'));
      if (!m) return null;
      return decodeEntities(m[1]!.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/<[^>]+>/g, '').trim()) || null;
    };
    const link =
      pick('link') ??
      (() => {
        const m = block.match(/<link[^>]*href="([^"]+)"[^>]*\/?>/i);
        return m ? m[1]! : null;
      })();
    const title = pick('title');
    if (!title || !link) continue;
    const dateRaw = pick('pubDate') ?? pick('published') ?? pick('updated') ?? pick('dc:date');
    const parsed = dateRaw ? new Date(dateRaw) : null;
    items.push({
      title,
      link,
      description: pick('description') ?? pick('summary') ?? '',
      publishedAt: parsed && !Number.isNaN(parsed.getTime()) ? parsed.toISOString() : null,
      guid: pick('guid') ?? pick('id'),
    });
  }
  return items;
}

// ------------------------------------------------------------ diff
// Ported verbatim from apps/worker/src/watch.ts (Stage 5 rules).

export function lineDiff(previous: string, next: string): { added: string[]; removed: string[]; ratio: number } {
  const prevLines = previous.split('\n').filter((l) => l.trim() !== '');
  const nextLines = next.split('\n').filter((l) => l.trim() !== '');
  const prevSet = new Set(prevLines);
  const nextSet = new Set(nextLines);
  const added = nextLines.filter((l) => !prevSet.has(l));
  const removed = prevLines.filter((l) => !nextSet.has(l));
  const total = Math.max(prevLines.length, nextLines.length, 1);
  return { added: added.slice(0, 50), removed: removed.slice(0, 50), ratio: (added.length + removed.length) / (2 * total) };
}

export function structuredDiff(
  previous: string,
  next: string,
): { changed_fields: { field: string; before: unknown; after: unknown }[]; ratio: number } | null {
  try {
    const a = JSON.parse(previous) as Record<string, unknown>;
    const b = JSON.parse(next) as Record<string, unknown>;
    if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return null;
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    const changed: { field: string; before: unknown; after: unknown }[] = [];
    for (const key of keys) {
      if (JSON.stringify(a[key]) !== JSON.stringify(b[key])) {
        changed.push({ field: key, before: a[key] ?? null, after: b[key] ?? null });
      }
    }
    return { changed_fields: changed, ratio: keys.size ? changed.length / keys.size : 0 };
  } catch {
    return null;
  }
}

/** JSON.stringify with sorted top-level keys — the exact serialization
 * the main stack uses for registry watch content. */
export function stringifySorted(record: Record<string, unknown>): string {
  return JSON.stringify(record, Object.keys(record).sort());
}
