import { fetchSourceRead, systemEgressContext, type EgressContext, type EgressFetchResult } from './egress.js';
import type { Env } from './providers.js';

/**
 * MIEJSCE DOKUMENTÓW W CORE (przyrost 0.53.0-dokumenty, 2026-12-22) —
 * widok dokumentów ekosystemu w UI CORE (Wygląd 3).
 *
 * Decyzja właściciela (2026-12-22): każdy wzór dokumentu ma swoje
 * miejsce w aplikacji, która go używa — SALDO trzyma wzory firmowe,
 * LEGAL wzory z analizy umów, a CORE jest miejscem, z którego
 * właściciel widzi WSZYSTKIE rejestry naraz i w którym dokumenty
 * POWSTAJĄ — rozmową, nie formularzem (zasada ekosystemu: wszystko
 * wykonuje LLM przez rozmowę). Ten moduł jest więc wyłącznie
 * lustrem odczytowym rejestrów SALDO i LEGAL:
 *
 *   GET /v1/core/documents (scope core:read) → dla każdego źródła:
 *   status + pozycje katalogu wzorów (id, nazwa, kategoria,
 *   podstawa, liczba pól), pobrane na żywo przez bramę egress
 *   (source_read, zarejestrowane destynacje 'legal-templates'
 *   i 'saldo-templates' w src/egress.ts — żaden inny moduł nie
 *   woła fetch, jak wszędzie w tym Workerze).
 *
 * UCZCIWOŚĆ STATUSÓW (zero fikcji): status źródła mówi dokładnie,
 * co się stało przy odczycie:
 *   - 'live'          — katalog pobrany (2xx) i znormalizowany;
 *   - 'auth_required' — rejestr istnieje, ale wymaga sesji tej
 *                       aplikacji (401/403 bez poświadczeń CORE);
 *                       pozycji NIE wymyślamy — lista jest pusta,
 *                       a właściciel otwiera je w samej aplikacji;
 *   - 'error'         — odpowiedź inna niż powyższe;
 *   - 'unavailable'   — brak odpowiedzi (sieć/timeout/brama).
 * SALDO dziś zwraca 401 (rejestr za sesją organizacji), LEGAL
 * katalog publiczny — widok pokazuje ten stan wprost, zamiast
 * udawać pełną listę, której CORE nie ma prawa zobaczyć.
 *
 * Generowanie dokumentów NIE dzieje się tutaj: właściciel mówi
 * CORE, jaki dokument przygotować, a gdy wzór istnieje, dokument
 * powstaje w aplikacji rejestru (SALDO/LEGAL) jej własnym
 * generatorem. Dopiero BRAK pokrycia w tych katalogach otwiera
 * ścieżkę szkicu CORE (src/document-generation.ts) — ten moduł
 * dostarcza jej katalogi i kształt odpowiedzi widoku. Widok
 * dokumentów jest miejscem dokumentów — nie formularzem
 * i nie bramką.
 */

export type DocumentSourceId = 'legal' | 'saldo';
export type DocumentSourceStatus = 'live' | 'auth_required' | 'unavailable' | 'error';

export interface DocumentRegistryItem {
  source: DocumentSourceId;
  id: string;
  name: string;
  category: string | null;
  basis: string | null;
  fields_count: number | null;
}

export interface DocumentSourceDto {
  source: DocumentSourceId;
  app: string;
  app_url: string;
  catalog_url: string;
  status: DocumentSourceStatus;
  http_status: number | null;
  items: DocumentRegistryItem[];
  note: string;
}

export interface DocumentSourceDef {
  id: DocumentSourceId;
  app: string;
  appUrl: string;
  destinationId: string;
  catalogPath: string;
  baseUrl: (env: Env) => string;
}

function base(override: string | undefined, fallback: string): string {
  return (override ?? fallback).replace(/\/$/, '');
}

export const DOCUMENT_SOURCES: DocumentSourceDef[] = [
  {
    id: 'legal',
    app: 'LEGAL',
    appUrl: 'https://legal.axui.pl',
    destinationId: 'legal-templates',
    catalogPath: '/api/document-templates',
    baseUrl: (env) => base(env.LEGAL_TEMPLATES_BASE_URL, 'https://legal.axui.pl'),
  },
  {
    id: 'saldo',
    app: 'SALDO',
    appUrl: 'https://saldo.axui.pl',
    destinationId: 'saldo-templates',
    catalogPath: '/api/document-templates',
    baseUrl: (env) => base(env.SALDO_TEMPLATES_BASE_URL, 'https://saldo.axui.pl'),
  },
];

export const DOCUMENT_STATUS_NOTES: Record<DocumentSourceStatus, string> = {
  live: 'Katalog pobrany na żywo z aplikacji.',
  auth_required: 'Rejestr wymaga zalogowania w tej aplikacji — CORE bez jej sesji widzi tylko, że rejestr istnieje. Dokumenty otworzysz i utworzysz w samej aplikacji.',
  unavailable: 'Brak odpowiedzi aplikacji przy tym odczycie — spróbuj ponownie za chwilę.',
  error: 'Aplikacja odpowiedziała błędem przy odczycie katalogu.',
};

export function classifySourceStatus(httpStatus: number): DocumentSourceStatus {
  if (httpStatus >= 200 && httpStatus < 300) return 'live';
  if (httpStatus === 401 || httpStatus === 403) return 'auth_required';
  return 'error';
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : null;
}

function strOrNull(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v : null;
}

/**
 * Normalizacja katalogu wzorów do wspólnego kształtu. Toleruje
 * kształty {items:[…]}, {templates:[…]} i gołą tablicę; pozycja bez
 * id albo nazwy jest pomijana (nie da się jej uczciwie pokazać).
 * Żadne pole nie jest wymyślane: brak = null.
 */
export function normalizeCatalog(source: DocumentSourceId, payload: unknown): DocumentRegistryItem[] {
  const rec = asRecord(payload);
  const rawItems: unknown[] = Array.isArray(payload)
    ? payload
    : rec && Array.isArray(rec.items)
      ? (rec.items as unknown[])
      : rec && Array.isArray(rec.templates)
        ? (rec.templates as unknown[])
        : [];
  const items: DocumentRegistryItem[] = [];
  for (const raw of rawItems) {
    const r = asRecord(raw);
    if (!r) continue;
    const id = strOrNull(r.id) ?? strOrNull(r.key);
    const name = strOrNull(r.name) ?? strOrNull(r.title);
    if (!id || !name) continue;
    items.push({
      source,
      id,
      name,
      category: strOrNull(r.category),
      basis: strOrNull(r.basis),
      fields_count: Array.isArray(r.fields) ? r.fields.length : null,
    });
  }
  return items;
}

export type CatalogFetcher = (
  env: Env,
  ctx: EgressContext,
  def: DocumentSourceDef,
) => Promise<{ status: number; text: string }>;

const defaultFetcher: CatalogFetcher = async (env, ctx, def) => {
  const res: EgressFetchResult = await fetchSourceRead(env, ctx, {
    destinationId: def.destinationId,
    url: `${def.baseUrl(env)}${def.catalogPath}`,
    timeoutMs: 10_000,
    headers: { accept: 'application/json' },
  });
  return { status: res.status, text: res.text };
};

export async function fetchDocumentSource(
  env: Env,
  ctx: EgressContext,
  def: DocumentSourceDef,
  fetcher: CatalogFetcher = defaultFetcher,
): Promise<DocumentSourceDto> {
  const catalogUrl = `${def.baseUrl(env)}${def.catalogPath}`;
  const head: Omit<DocumentSourceDto, 'status' | 'http_status' | 'items' | 'note'> = {
    source: def.id,
    app: def.app,
    app_url: def.appUrl,
    catalog_url: catalogUrl,
  };
  try {
    const res = await fetcher(env, ctx, def);
    const status = classifySourceStatus(res.status);
    let items: DocumentRegistryItem[] = [];
    if (status === 'live') {
      try {
        items = normalizeCatalog(def.id, JSON.parse(res.text) as unknown);
      } catch {
        items = [];
      }
    }
    return { ...head, status, http_status: res.status, items, note: DOCUMENT_STATUS_NOTES[status] };
  } catch {
    return { ...head, status: 'unavailable', http_status: null, items: [], note: DOCUMENT_STATUS_NOTES.unavailable };
  }
}

export async function getEcosystemDocuments(
  env: Env,
  ctx?: EgressContext,
  fetcher: CatalogFetcher = defaultFetcher,
  generated: unknown[] = [],
): Promise<{ sources: DocumentSourceDto[]; generated: unknown[]; generated_at: string }> {
  const context = ctx ?? systemEgressContext('documents_registry_read');
  const sources = await Promise.all(DOCUMENT_SOURCES.map((def) => fetchDocumentSource(env, context, def, fetcher)));
  // Szkice wygenerowane rozmową (src/document-generation.ts,
  // migracja 0042) wracają TYM samym odczytem, ale osobnym polem
  // `generated` i statusem 'generated' — nigdy wmieszane w pozycje
  // katalogowe SALDO/LEGAL, żeby widok nie pomylił szkicu CORE
  // ze wzorem rejestru. Wywołujący (index.ts) ładuje je z D1;
  // brak tabeli/wierszy = pusta lista, nie błąd odczytu katalogów.
  return { sources, generated, generated_at: new Date().toISOString() };
}
