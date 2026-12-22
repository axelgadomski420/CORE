import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Miniflare } from 'miniflare';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  GENERATED_DOCUMENT_MARKING,
  buildDocumentDraftSystemPrompt,
  detectDocumentRequest,
  ensureDraftMarking,
  extractGaps,
  findCatalogCoverage,
  generateDocumentFromConversation,
  listGeneratedDocuments,
  type DocumentDraftRunner,
} from '../src/document-generation.js';
import { getEcosystemDocuments, type CatalogFetcher, type DocumentSourceDto } from '../src/documents.js';
import { generatedDocumentDto } from '../src/document-generation.js';
import { systemEgressContext } from '../src/egress.js';
import type { Env } from '../src/providers.js';

/**
 * GENEROWANIE DOKUMENTÓW ROZMOWĄ (0.53.0-dokumenty, część 2) —
 * testy src/document-generation.ts. Dowodzone wprost:
 *  (1) wykrywanie żądania dokumentowego (czasownik + rzeczownik;
 *      zwykła rozmowa NIE jest żądaniem dokumentowym);
 *  (2) pokrycie: żądanie zgodne ze wzorem 'live' z katalogu LEGAL
 *      daje 'covered' — runner NIE jest wołany i NIC nie ląduje
 *      w magazynie szkiców;
 *  (3) brak pokrycia: zamockowany model generuje szkic; szkic jest
 *      zapisany w D1 (migracja 0042), ma status 'generated',
 *      oznaczenie wzoru roboczego i wyciągnięte luki
 *      [DO UZUPEŁNIENIA: …];
 *  (4) oznaczenie jest wymuszane kodem także wtedy, gdy model je
 *      pominie (ensureDraftMarking + ścieżka generowania);
 *  (5) zapisany szkic jest widoczny w kształcie odpowiedzi
 *      GET /v1/core/documents (getEcosystemDocuments z polem
 *      `generated`, DTO ze statusem 'generated');
 *  (6) porażka kolektywu = 'generation_failed' i ZERO zapisów
 *      (CORE nie udaje szkicu, którego nie ma);
 *  (7) prompt systemowy niesie twarde zasady właściciela: tylko
 *      fakty użytkownika, luki jako znaczniki, oznaczenie, brak
 *      wymyślonych podstaw prawnych.
 * Sieć: brak — katalogi przez wstrzyknięty fetcher, model przez
 * wstrzyknięty runner (runChatTurn nie jest wołany).
 */

const here = dirname(fileURLToPath(import.meta.url));
const appDir = join(here, '..');

let mf: Miniflare | undefined;
let db: D1Database;
let persistDir = '';

function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let current = '';
  let inString = false;
  let inLineComment = false;
  let inBlockComment = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i]!;
    const next = sql[i + 1] ?? '';
    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i++;
        continue;
      }
    }
    if (inString) {
      current += ch;
      if (ch === "'") {
        if (next === "'") {
          current += next;
          i++;
        } else {
          inString = false;
        }
      }
      continue;
    }
    if (ch === '-' && next === '-') {
      inLineComment = true;
      i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i++;
      continue;
    }
    if (ch === "'") {
      inString = true;
      current += ch;
      continue;
    }
    if (ch === ';') {
      if (/^\s*CREATE\s+TRIGGER/i.test(current) && !/\bEND\s*$/i.test(current.trim())) {
        current += ch;
        continue;
      }
      const trimmed = current.trim();
      if (trimmed) statements.push(trimmed);
      current = '';
      continue;
    }
    current += ch;
  }
  const tail = current.trim();
  if (tail) statements.push(tail);
  return statements;
}

beforeAll(async () => {
  persistDir = mkdtempSync(join(tmpdir(), 'core-docgen-'));
  mf = new Miniflare({
    workers: [
      {
        config: {
          name: 'docgen-harness',
          compatibilityDate: '2025-09-01',
          env: { DB: { type: 'd1', id: 'docgen-test' } },
          manifest: {
            mainModule: 'harness.mjs',
            modulesRoot: persistDir,
            modules: { 'harness.mjs': { type: 'esm', contents: 'export default { fetch: () => new Response("ok") };' } },
          },
        },
      },
    ],
    resourcePersistencePath: persistDir,
    isolatedResourcePersistencePath: persistDir,
    enableDevRegistry: false,
    logRequests: false,
  });
  await mf.ready;
  db = await mf.getD1Database('DB');
  const migrationsDir = join(appDir, 'migrations');
  for (const file of readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort()) {
    for (const statement of splitSqlStatements(readFileSync(join(migrationsDir, file), 'utf8'))) {
      await db.prepare(statement).run();
    }
  }
}, 120_000);

afterAll(async () => {
  await mf?.dispose();
  if (persistDir) rmSync(persistDir, { recursive: true, force: true });
});

const envBase = (): Env => ({ DB: db, ALLOW_PRIVATE_TARGETS: 'true', CF_TEST_MODE: '1' }) as unknown as Env;
const ORG = 'org-docgen-test';

const legalCatalog = {
  items: [
    { id: 'aneks-do-umowy', name: 'Aneks do umowy', category: 'Z analizy umowy', basis: 'Kodeks cywilny', fields: [{ key: 'a' }] },
    { id: 'pelnomocnictwo-procesowe', name: 'Pełnomocnictwo procesowe', category: 'Pisma', fields: [] },
  ],
};

const fetcherBoth: CatalogFetcher = async (_env, _ctx, def) =>
  def.id === 'legal' ? { status: 200, text: JSON.stringify(legalCatalog) } : { status: 401, text: '{}' };

const draftText = [
  GENERATED_DOCUMENT_MARKING,
  '',
  'REGULAMIN KONKURSU FOTOGRAFICZNEGO',
  '',
  '§ 1. Organizatorem konkursu jest [DO UZUPEŁNIENIA: nazwa organizatora].',
  '§ 2. Konkurs trwa od [DO UZUPEŁNIENIA: data rozpoczęcia] do [DO UZUPEŁNIENIA: data zakończenia].',
  '§ 3. Uczestnikiem może być osoba pełnoletnia.',
  '',
  'Podpisy: [DO UZUPEŁNIENIA: imię i nazwisko organizatora]',
].join('\n');

const okRunner: DocumentDraftRunner = async () => ({
  status: 'completed',
  text: draftText,
  provider: 'nvidia',
  model: 'nvidia/nemotron-3-ultra-550b-a55b',
  attempts: [{ provider: 'nvidia', model: 'nvidia/nemotron-3-ultra-550b-a55b', status: 'ok' }],
  served_by: 'model',
});

describe('detectDocumentRequest', () => {
  it('wykrywa żądanie z czasownikiem i typem dokumentu', () => {
    const d = detectDocumentRequest('Przygotuj aneks do umowy najmu lokalu');
    expect(d.is_document_request).toBe(true);
    expect(d.doc_type).toBe('aneks');
  });

  it('zwykła rozmowa nie jest żądaniem dokumentowym', () => {
    expect(detectDocumentRequest('Jaka jest pogoda w Kraśniku?').is_document_request).toBe(false);
    expect(detectDocumentRequest('Opowiedz mi o umowach w prawie rzymskim').doc_type).toBe('umowa');
    expect(detectDocumentRequest('Opowiedz mi o umowach w prawie rzymskim').is_document_request).toBe(false);
    expect(detectDocumentRequest('').is_document_request).toBe(false);
  });
});

describe('findCatalogCoverage', () => {
  const liveLegal: DocumentSourceDto = {
    source: 'legal',
    app: 'LEGAL',
    app_url: 'https://legal.axui.pl',
    catalog_url: 'https://legal.axui.pl/api/document-templates',
    status: 'live',
    http_status: 200,
    items: [
      { source: 'legal', id: 'aneks-do-umowy', name: 'Aneks do umowy', category: 'Z analizy umowy', basis: null, fields_count: 1 },
    ],
    note: '',
  };

  it('pokrycie: typ + przedmiot zgodne ze wzorem live', () => {
    const cov = findCatalogCoverage(detectDocumentRequest('Przygotuj aneks do umowy najmu'), [liveLegal]);
    expect(cov.covered).toBe(true);
    expect(cov.matches[0]?.item.id).toBe('aneks-do-umowy');
  });

  it('brak pokrycia: inny typ dokumentu niż wszystkie wzory', () => {
    const cov = findCatalogCoverage(detectDocumentRequest('Przygotuj regulamin konkursu fotograficznego'), [liveLegal]);
    expect(cov.covered).toBe(false);
    expect(cov.unknown_sources).toEqual([]);
  });

  it('katalog nielive nie pokrywa i jest raportowany jako nieznany', () => {
    const authLegal = { ...liveLegal, status: 'auth_required' as const, items: [] };
    const cov = findCatalogCoverage(detectDocumentRequest('Przygotuj aneks do umowy najmu'), [authLegal]);
    expect(cov.covered).toBe(false);
    expect(cov.unknown_sources).toEqual(['legal']);
  });
});

describe('prompt i postprocessing', () => {
  it('prompt niesie twarde zasady: tylko fakty użytkownika, luki, oznaczenie', () => {
    const p = buildDocumentDraftSystemPrompt('umowa');
    expect(p).toContain('WYŁĄCZNIE faktów z opisu użytkownika');
    expect(p).toContain('[DO UZUPEŁNIENIA:');
    expect(p).toContain(GENERATED_DOCUMENT_MARKING);
    expect(p).toContain('nie powołuj się na przepisy, których użytkownik nie wskazał');
  });

  it('extractGaps wyciąga unikalne luki w kolejności wystąpienia', () => {
    expect(extractGaps(draftText)).toEqual([
      'nazwa organizatora',
      'data rozpoczęcia',
      'data zakończenia',
      'imię i nazwisko organizatora',
    ]);
    expect(extractGaps('brak luk')).toEqual([]);
  });

  it('ensureDraftMarking dokleja oznaczenie, gdy model je pominie', () => {
    const marked = ensureDraftMarking('UMOWA\n\n§ 1. Treść.');
    expect(marked.startsWith(GENERATED_DOCUMENT_MARKING)).toBe(true);
    expect(ensureDraftMarking(draftText)).toBe(draftText.trim());
  });
});

describe('generateDocumentFromConversation', () => {
  it('pokryte żądanie: covered, runner nietknięty, magazyn pusty', async () => {
    let runnerCalls = 0;
    const countingRunner: DocumentDraftRunner = async (...args) => {
      runnerCalls++;
      return okRunner(...args);
    };
    const outcome = await generateDocumentFromConversation(envBase(), {
      organizationId: ORG,
      requestText: 'Przygotuj aneks do umowy',
      fetcher: fetcherBoth,
      runner: countingRunner,
    });
    expect(outcome.status).toBe('covered');
    expect(runnerCalls).toBe(0);
    expect(await listGeneratedDocuments(db, ORG)).toEqual([]);
  });

  it('brak pokrycia: szkic generowany, zapisany i widoczny w /v1/core/documents', async () => {
    const outcome = await generateDocumentFromConversation(envBase(), {
      organizationId: ORG,
      requestText: 'Przygotuj regulamin konkursu fotograficznego dla hodowców psów',
      fetcher: fetcherBoth,
      runner: okRunner,
    });
    expect(outcome.status).toBe('generated');
    if (outcome.status !== 'generated') throw new Error('unreachable');
    expect(outcome.document.status).toBe('generated');
    expect(outcome.document.title).toBe('REGULAMIN KONKURSU FOTOGRAFICZNEGO');
    expect(outcome.document.provider).toBe('nvidia');
    expect(outcome.document.gaps).toContain('nazwa organizatora');
    expect(outcome.document.content.startsWith(GENERATED_DOCUMENT_MARKING)).toBe(true);
    // SALDO było auth_required — pokrycie niepewne, raportowane wprost.
    expect(outcome.coverage.unknown_sources).toEqual(['saldo']);

    const rows = await listGeneratedDocuments(db, ORG);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe('generated');

    const view = await getEcosystemDocuments(
      envBase(),
      systemEgressContext('documents_test'),
      fetcherBoth,
      rows.map(generatedDocumentDto),
    );
    expect(view.generated).toHaveLength(1);
    expect((view.generated[0] as { status: string }).status).toBe('generated');
    expect(view.sources.map((s) => s.source)).toEqual(['legal', 'saldo']);
  });

  it('model bez oznaczenia: zapis i tak niesie oznaczenie (wymuszenie kodem)', async () => {
    const bareRunner: DocumentDraftRunner = async () => ({
      status: 'completed',
      text: 'OŚWIADCZENIE\n\nOświadczam, że [DO UZUPEŁNIENIA: treść oświadczenia].',
      provider: 'groq',
      model: 'llama-test',
      attempts: [],
      served_by: 'model',
    });
    const outcome = await generateDocumentFromConversation(envBase(), {
      organizationId: `${ORG}-2`,
      requestText: 'Napisz oświadczenie o zachowaniu poufności w projekcie',
      fetcher: fetcherBoth,
      runner: bareRunner,
    });
    expect(outcome.status).toBe('generated');
    if (outcome.status !== 'generated') throw new Error('unreachable');
    expect(outcome.document.content.startsWith(GENERATED_DOCUMENT_MARKING)).toBe(true);
    expect(outcome.document.gaps).toEqual(['treść oświadczenia']);
  });

  it('porażka kolektywu: generation_failed i zero zapisów', async () => {
    const failRunner: DocumentDraftRunner = async () => ({
      status: 'failed',
      attempts: [{ provider: 'groq', model: 'x', status: 'failed', error_code: 'http_500' }],
      error: 'all_providers_failed',
    });
    const outcome = await generateDocumentFromConversation(envBase(), {
      organizationId: `${ORG}-3`,
      requestText: 'Sporządź protokół zdawczo-odbiorczy lokalu mieszkalnego',
      fetcher: fetcherBoth,
      runner: failRunner,
    });
    expect(outcome.status).toBe('generation_failed');
    expect(await listGeneratedDocuments(db, `${ORG}-3`)).toEqual([]);
  });

  it('nie-żądanie dokumentowe nie wchodzi na ścieżkę generowania', async () => {
    const outcome = await generateDocumentFromConversation(envBase(), {
      organizationId: ORG,
      requestText: 'Jaka jest pogoda?',
      fetcher: fetcherBoth,
      runner: okRunner,
    });
    expect(outcome.status).toBe('not_document_request');
  });
});
