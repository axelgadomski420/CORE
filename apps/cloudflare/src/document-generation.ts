import { newId, nowIso } from './db.js';
import { runChatTurn, type ChatTurnResult } from './core-models.js';
import {
  getEcosystemDocuments,
  type CatalogFetcher,
  type DocumentRegistryItem,
  type DocumentSourceDto,
} from './documents.js';
import { systemEgressContext, type EgressContext } from './egress.js';
import type { Env } from './providers.js';

/**
 * GENEROWANIE DOKUMENTÓW ROZMOWĄ (przyrost 0.53.0-dokumenty,
 * część 2, polecenie właściciela 2026-12-22 19:16) — gdy żądanie
 * dokumentowe z czatu/misji CORE nie jest pokryte przez żaden wzór
 * z katalogów SALDO/LEGAL, CORE generuje profesjonalny szkic
 * dokumentu z opisu użytkownika.
 *
 * Warunek właściciela: „bez przesady, ma być profesjonalnie" —
 * profesjonalna struktura i język, zero wodolejstwa, zero
 * wymyślonych faktów. Przepływ (każdy krok uczciwy i testowalny):
 *
 *   1. WYKRYCIE ŻĄDANIA (detectDocumentRequest) — deterministyczna
 *      heurystyka PL: czasownik tworzenia + rzeczownik dokumentowy
 *      (albo sam silny rzeczownik typu „umowa o…"). Bez tego kroku
 *      zwykła rozmowa nie wchodzi na ścieżkę dokumentową.
 *   2. POKRYCIE (findCatalogCoverage) — te same katalogi, które
 *      pokazuje widok dokumentów (src/documents.ts, brama egress,
 *      destynacje legal-templates / saldo-templates). Dopasowanie
 *      po znormalizowanych tokenach nazwy/kategorii wzoru. TYLKO
 *      źródła o statusie 'live' mogą pokrywać: katalog za sesją
 *      (auth_required) albo niedostępny NIE jest dowodem braku
 *      wzoru — wtedy wynik mówi 'unknown_sources' wprost, a szkic
 *      i tak powstaje (właściciel prosił o dokument, nie o raport
 *      o katalogach), z notką o niepewnym pokryciu.
 *   3. GENEROWANIE (generateDocumentDraft) — kolektyw CORE przez
 *      runChatTurn (istniejący routing, tylko darmowe modele;
 *      głowa piramidy — Nemotron — tam, gdzie łańcuch czatu ją
 *      stawia). ŚCISŁY prompt systemowy: szkielet właściwy dla
 *      typu dokumentu, wyłącznie fakty z opisu użytkownika, luki
 *      jako [DO UZUPEŁNIENIA: …], zero dopisywania stron, kwot,
 *      dat, nazw i podstaw prawnych, których użytkownik nie podał.
 *   4. OZNACZENIE I ZAPIS — treść dostaje nagłówek
 *      GENERATED_DOCUMENT_MARKING (doklejany kodem, gdy model go
 *      pominie — oznaczenie nie zależy od posłuszeństwa modelu),
 *      luki są wyciągane do gaps_json, a szkic ląduje w D1
 *      (migracja 0042, tabela generated_documents) i wraca
 *      w GET /v1/core/documents polem `generated` ze statusem
 *      'generated' — obok pozycji katalogowych, wyraźnie od nich
 *      odróżniony (widok „Dokumenty", Wygląd 3).
 *
 * Porażka generowania (żaden dostawca nie odpowiada) NIE zapisuje
 * niczego i zwraca status 'generation_failed' z próbami łańcucha —
 * CORE nie udaje szkicu, którego nie ma.
 */

export const GENERATED_DOCUMENT_MARKING =
  'Wygenerowany z opisu — wzór roboczy do weryfikacji, nie porada prawna.';

export const GAP_PREFIX = 'DO UZUPEŁNIENIA';

// ------------------------------------------------------------ wykrywanie żądania

const CREATION_VERBS = [
  'przygotuj', 'przygotować', 'napisz', 'napisać', 'wygeneruj', 'wygenerować',
  'sporządź', 'sporządzić', 'sporządz', 'stwórz', 'stworzyć', 'utwórz', 'utworzyć',
  'zrób', 'zrob', 'opracuj', 'opracować', 'sformułuj', 'potrzebuję', 'potrzebuje',
  'chcę', 'chce', 'proszę o', 'prosze o',
];

const DOCUMENT_NOUNS: { pattern: RegExp; type: string }[] = [
  // Kolejność = pierwszeństwo typu: rzeczowniki SZCZEGÓŁOWE przed
  // ogólnymi — „aneks do umowy" jest aneksem, nie umową, więc
  // /umow/ stoi niemal na końcu listy, przed samym „dokument".
  { pattern: /aneks/i, type: 'aneks' },
  { pattern: /pełnomocnictw|pelnomocnictw/i, type: 'pełnomocnictwo' },
  { pattern: /oświadczen|oswiadczen/i, type: 'oświadczenie' },
  { pattern: /wniosk/i, type: 'wniosek' },
  { pattern: /regulamin/i, type: 'regulamin' },
  { pattern: /protok/i, type: 'protokół' },
  { pattern: /wezwan/i, type: 'wezwanie' },
  { pattern: /odwołan|odwolan/i, type: 'odwołanie' },
  { pattern: /reklamac/i, type: 'reklamacja' },
  { pattern: /wypowiedzen/i, type: 'wypowiedzenie' },
  { pattern: /porozumien/i, type: 'porozumienie' },
  { pattern: /uchwał|uchwal/i, type: 'uchwała' },
  { pattern: /faktur/i, type: 'faktura' },
  { pattern: /zaświadczen|zaswiadczen/i, type: 'zaświadczenie' },
  { pattern: /zgod[ęeay]/i, type: 'zgoda' },
  { pattern: /pismo|piśmie|pismie/i, type: 'pismo' },
  { pattern: /umow/i, type: 'umowa' },
  { pattern: /kontrakt/i, type: 'kontrakt' },
  { pattern: /dokument/i, type: 'dokument' },
];

export interface DocumentRequestDetection {
  is_document_request: boolean;
  doc_type: string | null;
  /** Znaczące tokeny żądania (po normalizacji) — wejście dopasowania pokrycia. */
  tokens: string[];
}

const STOPWORDS = new Set([
  'przygotuj', 'napisz', 'wygeneruj', 'sporządź', 'sporządz', 'stwórz', 'utwórz', 'zrób',
  'proszę', 'prosze', 'chcę', 'chce', 'potrzebuję', 'potrzebuje', 'dokument', 'dokumentu',
  'dla', 'mnie', 'mi', 'się', 'sie', 'jest', 'nie', 'tak', 'jak', 'co', 'do', 'na', 'po',
  'od', 'za', 'że', 'ze', 'aby', 'lub', 'albo', 'oraz', 'też', 'tez', 'bardzo', 'nowy',
  'nowa', 'nowe', 'nową', 'nowa', 'prosty', 'proste', 'krótki', 'krotki',
]);

export function normalizeText(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/ł/g, 'l')
    .replace(/[^a-z0-9\s-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function meaningfulTokens(text: string): string[] {
  const out: string[] = [];
  for (const tok of normalizeText(text).split(' ')) {
    if (tok.length < 4) continue;
    if (STOPWORDS.has(tok)) continue;
    if (!out.includes(tok)) out.push(tok);
  }
  return out;
}

export function detectDocumentRequest(text: string): DocumentRequestDetection {
  const trimmed = text.trim();
  const tokens = meaningfulTokens(trimmed);
  if (!trimmed) return { is_document_request: false, doc_type: null, tokens };
  const lower = trimmed.toLowerCase();
  const noun = DOCUMENT_NOUNS.find((n) => n.pattern.test(lower));
  if (!noun) return { is_document_request: false, doc_type: null, tokens };
  const hasVerb = CREATION_VERBS.some((v) => lower.includes(v));
  // Sam rzeczownik dokumentowy NA POCZĄTKU wypowiedzi („Umowa
  // najmu lokalu dla…") też jest żądaniem — rozmowa z CORE nie
  // zawsze zaczyna się czasownikiem. Rzeczownik w środku zdania
  // („opowiedz mi o umowach…") żądaniem NIE jest — to rozmowa
  // o dokumencie, nie prośba o jego przygotowanie.
  const rawTokens = normalizeText(trimmed).split(' ');
  const nounEarly = rawTokens.slice(0, 2).some((tok) => noun.pattern.test(tok));
  return {
    is_document_request: hasVerb || nounEarly,
    doc_type: noun.type,
    tokens,
  };
}

// ------------------------------------------------------------ pokrycie katalogów

export interface CoverageMatch {
  item: DocumentRegistryItem;
  matched_tokens: string[];
}

export interface CoverageResult {
  covered: boolean;
  matches: CoverageMatch[];
  /** Źródła, których katalogu nie udało się odczytać na żywo —
   * pokrycie jest wtedy niepewne, a nie „udowodniony brak". */
  unknown_sources: DocumentSourceDto['source'][];
}

function tokensShareRoot(a: string, b: string): boolean {
  if (a === b) return true;
  const shorter = a.length <= b.length ? a : b;
  const longer = a.length <= b.length ? b : a;
  // Odmiana polska: wspólny rdzeń = krótszy token bez ostatniej
  // litery (umowy/umowa, najmu/najem, aneksu/aneks), min. 4 znaki.
  if (shorter.length < 5) return false;
  return longer.startsWith(shorter.slice(0, shorter.length - 1));
}

export function findCatalogCoverage(detection: DocumentRequestDetection, sources: DocumentSourceDto[]): CoverageResult {
  const unknown_sources = sources.filter((s) => s.status !== 'live').map((s) => s.source);
  const matches: CoverageMatch[] = [];
  for (const source of sources) {
    if (source.status !== 'live') continue;
    for (const item of source.items) {
      const itemTokens = meaningfulTokens(`${item.name} ${item.category ?? ''} ${item.id.replace(/-/g, ' ')}`);
      const matched = detection.tokens.filter((t) => itemTokens.some((it) => tokensShareRoot(t, it)));
      // Próg pokrycia: typ dokumentu + co najmniej jeden token
      // przedmiotu, albo (krótkie żądanie) sam typ dokumentu.
      const typeHit = detection.doc_type !== null && matched.some((t) => tokensShareRoot(t, normalizeText(detection.doc_type!)));
      const coveredHere = typeHit && (matched.length >= 2 || detection.tokens.length <= 2);
      if (coveredHere) matches.push({ item, matched_tokens: matched });
    }
  }
  return { covered: matches.length > 0, matches, unknown_sources };
}

// ------------------------------------------------------------ prompt i postprocessing

export function buildDocumentDraftSystemPrompt(docType: string): string {
  return [
    'Jesteś CORE — przygotowujesz profesjonalny szkic dokumentu na podstawie opisu użytkownika.',
    'ZASADY BEZWZGLĘDNE:',
    '1. Używaj WYŁĄCZNIE faktów z opisu użytkownika (strony, przedmiot, kwoty, daty, terminy, nazwy). Niczego nie dopisuj z własnej wiedzy ani z wyobraźni — żadnych wymyślonych stron, kwot, dat, numerów, adresów ani podstaw prawnych.',
    '2. Każdą informację potrzebną w dokumencie, której użytkownik NIE podał, zapisz jako osobny znacznik: [DO UZUPEŁNIENIA: czego brakuje]. Nie zgaduj jej wartości.',
    '3. Struktura właściwa dla typu dokumentu: tytuł, oznaczenie stron (albo znaczniki luk), przedmiot, postanowienia w paragrafach (§ 1, § 2, …), terminy i warunki, postanowienia końcowe, miejsce na podpisy. Dla pism: nagłówek, adresat (albo luka), treść, zakończenie, podpis.',
    '4. Język formalny, precyzyjny, bez wodolejstwa: krótkie, jednoznaczne zdania; bez ozdobników, bez wstępów o znaczeniu dokumentu, bez komentarzy o sobie.',
    `5. Pierwsza linia odpowiedzi to dokładnie: „${GENERATED_DOCUMENT_MARKING}" — potem tytuł dokumentu. Żadnego tekstu przed ani po dokumencie (żadnych wyjaśnień, żadnego „Oto dokument:").`,
    `6. Typ dokumentu z żądania: ${docType}. Jeśli opis nie pasuje do tego typu, trzymaj się opisu użytkownika, nie typu.`,
    '7. Szkic jest wzorem roboczym do weryfikacji przez użytkownika — nie powołuj się na przepisy, których użytkownik nie wskazał.',
  ].join('\n');
}

export function extractGaps(content: string): string[] {
  const gaps: string[] = [];
  const re = /\[DO UZUPEŁNIENIA:\s*([^\]]+)\]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(content)) !== null) {
    const gap = m[1]!.trim();
    if (gap && !gaps.includes(gap)) gaps.push(gap);
  }
  return gaps;
}

/** Oznaczenie szkicu jest wymuszane kodem, nie grzecznością
 * modelu: gdy model pominie pierwszą linię, doklejamy ją. */
export function ensureDraftMarking(content: string): string {
  const trimmed = content.trim();
  if (trimmed.startsWith(GENERATED_DOCUMENT_MARKING)) return trimmed;
  return `${GENERATED_DOCUMENT_MARKING}\n\n${trimmed}`;
}

export function draftTitle(content: string, docType: string, requestText: string): string {
  const lines = content.split('\n').map((l) => l.trim()).filter(Boolean);
  const afterMarking = lines.find((l) => l !== GENERATED_DOCUMENT_MARKING && !l.startsWith('Wygenerowany z opisu'));
  if (afterMarking && afterMarking.length <= 120) return afterMarking.replace(/^#+\s*/, '');
  const req = requestText.trim().replace(/\s+/g, ' ');
  return `${docType}: ${req.length > 80 ? `${req.slice(0, 80)}…` : req}`;
}

// ------------------------------------------------------------ magazyn D1 (migracja 0042)

export interface GeneratedDocumentRow {
  id: string;
  organization_id: string;
  title: string;
  doc_type: string;
  request_text: string;
  content: string;
  gaps_json: string;
  provider: string | null;
  model: string | null;
  session_id: string | null;
  actor_id: string | null;
  status: 'generated';
  created_at: string;
  updated_at: string;
}

export interface GeneratedDocumentDto {
  id: string;
  source: 'core';
  status: 'generated';
  title: string;
  doc_type: string;
  gaps: string[];
  provider: string | null;
  model: string | null;
  marking: string;
  created_at: string;
  content: string;
}

export function generatedDocumentDto(row: GeneratedDocumentRow): GeneratedDocumentDto {
  let gaps: string[] = [];
  try {
    const parsed = JSON.parse(row.gaps_json) as unknown;
    if (Array.isArray(parsed)) gaps = parsed.filter((g): g is string => typeof g === 'string');
  } catch {
    gaps = [];
  }
  return {
    id: row.id,
    source: 'core',
    status: 'generated',
    title: row.title,
    doc_type: row.doc_type,
    gaps,
    provider: row.provider,
    model: row.model,
    marking: GENERATED_DOCUMENT_MARKING,
    created_at: row.created_at,
    content: row.content,
  };
}

export async function saveGeneratedDocument(
  db: D1Database,
  input: {
    organizationId: string;
    title: string;
    docType: string;
    requestText: string;
    content: string;
    provider?: string | null;
    model?: string | null;
    sessionId?: string | null;
    actorId?: string | null;
  },
): Promise<GeneratedDocumentRow> {
  const now = nowIso();
  const row: GeneratedDocumentRow = {
    id: newId(),
    organization_id: input.organizationId,
    title: input.title,
    doc_type: input.docType,
    request_text: input.requestText,
    content: input.content,
    gaps_json: JSON.stringify(extractGaps(input.content)),
    provider: input.provider ?? null,
    model: input.model ?? null,
    session_id: input.sessionId ?? null,
    actor_id: input.actorId ?? null,
    status: 'generated',
    created_at: now,
    updated_at: now,
  };
  await db
    .prepare(
      `INSERT INTO generated_documents (id, organization_id, title, doc_type, request_text, content,
         gaps_json, provider, model, session_id, actor_id, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'generated', ?, ?)`,
    )
    .bind(
      row.id, row.organization_id, row.title, row.doc_type, row.request_text, row.content,
      row.gaps_json, row.provider, row.model, row.session_id, row.actor_id, row.created_at, row.updated_at,
    )
    .run();
  return row;
}

export async function listGeneratedDocuments(
  db: D1Database,
  organizationId: string,
  limit = 50,
): Promise<GeneratedDocumentRow[]> {
  const { results } = await db
    .prepare('SELECT * FROM generated_documents WHERE organization_id = ? ORDER BY created_at DESC LIMIT ?')
    .bind(organizationId, Math.max(1, Math.min(limit, 200)))
    .all<GeneratedDocumentRow>();
  return results;
}

// ------------------------------------------------------------ orkiestracja

export type DocumentDraftRunner = (
  env: Env,
  input: { organizationId: string; sessionId: string; docType: string; requestText: string },
) => Promise<ChatTurnResult>;

export const defaultDocumentDraftRunner: DocumentDraftRunner = async (env, input) => {
  return runChatTurn(env, {
    organizationId: input.organizationId,
    sessionId: input.sessionId,
    generation: 0,
    messages: [
      { role: 'system', content: buildDocumentDraftSystemPrompt(input.docType) },
      { role: 'user', content: input.requestText },
    ],
  });
};

export type DocumentGenerationOutcome =
  | { status: 'not_document_request'; detection: DocumentRequestDetection }
  | { status: 'covered'; detection: DocumentRequestDetection; coverage: CoverageResult }
  | { status: 'generation_failed'; detection: DocumentRequestDetection; coverage: CoverageResult; attempts: ChatTurnResult['attempts']; error: string | null }
  | { status: 'generated'; detection: DocumentRequestDetection; coverage: CoverageResult; document: GeneratedDocumentDto };

export async function generateDocumentFromConversation(
  env: Env,
  input: {
    organizationId: string;
    requestText: string;
    sessionId?: string | null;
    actorId?: string | null;
    egressCtx?: EgressContext;
    fetcher?: CatalogFetcher;
    runner?: DocumentDraftRunner;
  },
): Promise<DocumentGenerationOutcome> {
  const detection = detectDocumentRequest(input.requestText);
  if (!detection.is_document_request || !detection.doc_type) {
    return { status: 'not_document_request', detection };
  }
  const { sources } = await getEcosystemDocuments(
    env,
    input.egressCtx ?? systemEgressContext('documents_coverage_check', { organizationId: input.organizationId }),
    input.fetcher,
  );
  const coverage = findCatalogCoverage(detection, sources);
  if (coverage.covered) {
    return { status: 'covered', detection, coverage };
  }
  const sessionId = input.sessionId ?? `docgen:${newId()}`;
  const runner = input.runner ?? defaultDocumentDraftRunner;
  const result = await runner(env, {
    organizationId: input.organizationId,
    sessionId,
    docType: detection.doc_type,
    requestText: input.requestText,
  });
  if (result.status !== 'completed' || !result.text || (result.served_by && result.served_by !== 'model')) {
    return {
      status: 'generation_failed',
      detection,
      coverage,
      attempts: result.attempts,
      error: result.error ?? (result.served_by ? `served_by_${result.served_by}` : `turn_${result.status}`),
    };
  }
  const content = ensureDraftMarking(result.text);
  const row = await saveGeneratedDocument(env.DB, {
    organizationId: input.organizationId,
    title: draftTitle(content, detection.doc_type, input.requestText),
    docType: detection.doc_type,
    requestText: input.requestText,
    content,
    provider: result.provider ?? null,
    model: result.model ?? null,
    sessionId,
    actorId: input.actorId ?? null,
  });
  return { status: 'generated', detection, coverage, document: generatedDocumentDto(row) };
}
