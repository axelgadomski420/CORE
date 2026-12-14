import { sha256 } from './http.js';

export function domainOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

/** Canonical URL for deduplication: lowercased host, no fragment, no
 * tracking parameters, trailing slash normalized. */
export function canonicalUrl(raw: string): string {
  try {
    const url = new URL(raw);
    url.hash = '';
    url.hostname = url.hostname.toLowerCase();
    for (const key of [...url.searchParams.keys()]) {
      if (/^(utm_|fbclid|gclid|ref$)/i.test(key)) url.searchParams.delete(key);
    }
    if (url.pathname.length > 1 && url.pathname.endsWith('/')) url.pathname = url.pathname.slice(0, -1);
    return url.toString();
  } catch {
    return raw.trim();
  }
}

export function tokenize(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((t) => t.length >= 2),
  );
}

/** Jaccard similarity of title token sets (deterministic dedupe signal). */
export function titleSimilarity(a: string, b: string): number {
  const ta = tokenize(a);
  const tb = tokenize(b);
  if (ta.size === 0 || tb.size === 0) return 0;
  let intersection = 0;
  for (const t of ta) if (tb.has(t)) intersection += 1;
  return intersection / (ta.size + tb.size - intersection);
}

const ENTITY_MAP: Record<string, string> = {
  '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&apos;': "'", '&nbsp;': ' ',
};
export function decodeEntities(text: string): string {
  return text
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&[a-z#0-9]+;/gi, (m) => ENTITY_MAP[m] ?? m);
}

/** Deterministic HTML → text extraction (no DOM dependency): drop
 * script/style, keep title, strip tags, collapse whitespace, cap length. */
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

/** Minimal RSS 2.0 / Atom parser (deterministic, no external dependency).
 * Feeds are untrusted data: fields are extracted as text only. */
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

export function contentHashOf(text: string): string {
  return sha256(text);
}
