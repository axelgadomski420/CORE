import { describe, expect, it } from 'vitest';
import {
  DOCUMENT_SOURCES,
  classifySourceStatus,
  fetchDocumentSource,
  getEcosystemDocuments,
  normalizeCatalog,
  type CatalogFetcher,
} from '../src/documents.js';
import { resolveSourceDestination, systemEgressContext } from '../src/egress.js';
import type { Env } from '../src/providers.js';

/**
 * MIEJSCE DOKUMENTÓW W CORE (0.53.0-dokumenty) — testy lustra
 * rejestrów wzorów SALDO i LEGAL (src/documents.ts). Sieć: brak —
 * odczyty katalogów idą przez wstrzyknięty fetcher; testy dowodzą:
 *  (1) normalizacja kształtu LEGAL ({items:[{id,name,basis,
 *      category,fields[]}]}) — komplet pól, fields_count z tablicy;
 *  (2) normalizacja kształtów tolerowanych (goła tablica,
 *      {templates:[…]}, pola key/title) oraz odrzucanie pozycji
 *      bez id albo nazwy (nie da się ich uczciwie pokazać);
 *  (3) klasyfikacja statusów: 2xx=live, 401/403=auth_required,
 *      reszta=error; wyjątek fetchera = unavailable z pustą listą
 *      (żadnych wymyślonych pozycji przy awarii);
 *  (4) auth_required NIE niesie pozycji (rejestr za sesją tamtej
 *      aplikacji — CORE nie udaje, że widzi katalog);
 *  (5) obie destynacje egress dokumentów są zarejestrowane
 *      w rejestrze bramy (legal-templates → legal.axui.pl,
 *      saldo-templates → saldo.axui.pl) — bez tego odczyt na żywo
 *      byłby blokowany przez bramę;
 *  (6) getEcosystemDocuments zwraca oba źródła w kolejności
 *      rejestru i stempel czasu.
 */

const env = {} as Env;
const ctx = systemEgressContext('documents_test');

const legalPayload = {
  items: [
    {
      id: 'aneks-do-umowy',
      name: 'Aneks do umowy',
      basis: 'Kodeks cywilny, art. 77',
      category: 'Z analizy umowy',
      delegate: null,
      fields: [{ key: 'strona_a' }, { key: 'strona_b' }, { key: 'data' }],
    },
    { id: 'pelnomocnictwo-procesowe', name: 'Pełnomocnictwo procesowe', category: 'Pisma', fields: [] },
    { name: 'Pozycja bez id', category: 'X' },
    { id: 'bez-nazwy' },
    'smiec',
  ],
};

describe('normalizeCatalog', () => {
  it('normalizuje kształt LEGAL i liczy pola', () => {
    const items = normalizeCatalog('legal', legalPayload);
    expect(items).toHaveLength(2);
    expect(items[0]).toEqual({
      source: 'legal',
      id: 'aneks-do-umowy',
      name: 'Aneks do umowy',
      category: 'Z analizy umowy',
      basis: 'Kodeks cywilny, art. 77',
      fields_count: 3,
    });
    expect(items[1]?.fields_count).toBe(0);
    expect(items[1]?.basis).toBeNull();
  });

  it('toleruje gołą tablicę i {templates} oraz pola key/title', () => {
    expect(normalizeCatalog('saldo', [{ key: 'faktura', title: 'Faktura VAT' }])).toEqual([
      { source: 'saldo', id: 'faktura', name: 'Faktura VAT', category: null, basis: null, fields_count: null },
    ]);
    const viaTemplates = normalizeCatalog('saldo', { templates: [{ id: 'umowa', name: 'Umowa', category: 'Umowy' }] });
    expect(viaTemplates).toHaveLength(1);
    expect(viaTemplates[0]?.category).toBe('Umowy');
  });

  it('śmieci dają pustą listę, nie wyjątek', () => {
    expect(normalizeCatalog('legal', null)).toEqual([]);
    expect(normalizeCatalog('legal', 42)).toEqual([]);
    expect(normalizeCatalog('legal', { items: 'nie-tablica' })).toEqual([]);
  });
});

describe('classifySourceStatus', () => {
  it('mapuje kody HTTP na uczciwe statusy', () => {
    expect(classifySourceStatus(200)).toBe('live');
    expect(classifySourceStatus(204)).toBe('live');
    expect(classifySourceStatus(401)).toBe('auth_required');
    expect(classifySourceStatus(403)).toBe('auth_required');
    expect(classifySourceStatus(404)).toBe('error');
    expect(classifySourceStatus(500)).toBe('error');
  });
});

describe('fetchDocumentSource / getEcosystemDocuments', () => {
  const legalDef = DOCUMENT_SOURCES.find((d) => d.id === 'legal')!;
  const saldoDef = DOCUMENT_SOURCES.find((d) => d.id === 'saldo')!;

  it('live: pobrany katalog jest znormalizowany i ostemplowany źródłem', async () => {
    const fetcher: CatalogFetcher = async () => ({ status: 200, text: JSON.stringify(legalPayload) });
    const dto = await fetchDocumentSource(env, ctx, legalDef, fetcher);
    expect(dto.status).toBe('live');
    expect(dto.http_status).toBe(200);
    expect(dto.items).toHaveLength(2);
    expect(dto.app).toBe('LEGAL');
    expect(dto.catalog_url).toBe('https://legal.axui.pl/api/document-templates');
  });

  it('auth_required: brak pozycji i uczciwa notka', async () => {
    const fetcher: CatalogFetcher = async () => ({ status: 401, text: '{"error":"unauthorized"}' });
    const dto = await fetchDocumentSource(env, ctx, saldoDef, fetcher);
    expect(dto.status).toBe('auth_required');
    expect(dto.items).toEqual([]);
    expect(dto.note).toContain('wymaga zalogowania');
  });

  it('wyjątek fetchera daje unavailable bez wymyślonych pozycji', async () => {
    const fetcher: CatalogFetcher = async () => {
      throw new Error('network down');
    };
    const dto = await fetchDocumentSource(env, ctx, legalDef, fetcher);
    expect(dto.status).toBe('unavailable');
    expect(dto.http_status).toBeNull();
    expect(dto.items).toEqual([]);
  });

  it('getEcosystemDocuments zwraca oba źródła i generated_at', async () => {
    const fetcher: CatalogFetcher = async (_env, _ctx, def) =>
      def.id === 'legal'
        ? { status: 200, text: JSON.stringify(legalPayload) }
        : { status: 401, text: '{}' };
    const data = await getEcosystemDocuments(env, ctx, fetcher);
    expect(data.sources.map((s) => s.source)).toEqual(['legal', 'saldo']);
    expect(data.sources[0]?.status).toBe('live');
    expect(data.sources[1]?.status).toBe('auth_required');
    expect(typeof data.generated_at).toBe('string');
  });
});

describe('rejestr destynacji egress', () => {
  it('legal-templates i saldo-templates są zarejestrowane na właściwe hosty', () => {
    const legal = resolveSourceDestination(env, 'legal-templates');
    const saldo = resolveSourceDestination(env, 'saldo-templates');
    expect(legal?.rule).toEqual({ kind: 'fixed', host: 'legal.axui.pl' });
    expect(saldo?.rule).toEqual({ kind: 'fixed', host: 'saldo.axui.pl' });
  });
});
