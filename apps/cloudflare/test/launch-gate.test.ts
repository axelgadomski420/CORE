/**
 * Bramka uruchomienia CORE — lekcja z LUMLIST 2026-12-16.
 *
 * Co się stało: produkcyjny /app.js LUMLIST miał błąd składni i w ogóle
 * się nie parsował. Przeglądarka pokazywała sam statyczny szkielet HTML
 * („strona z lat 80" w ocenie właściciela), a cała suita testów była
 * zielona, bo żaden test nie sprawdzał, czy serwowany JavaScript da się
 * w ogóle skompilować. Testy API tego nie łapią: API działało poprawnie,
 * martwy był wyłącznie klient.
 *
 * Ta bramka przenosi tę lekcję do CORE, zanim wygląd „Muse × Apple"
 * przejdzie tu z LUMLIST (kolejność właściciela: LUMLIST → CORE → SALDO).
 * Sprawdza dwie rzeczy, których brakowało:
 *
 * 1. Każdy serwowany plik JS (app.js, legal.js, sw.js) parsuje się jako
 *    poprawny JavaScript — kompilacja przez `new Function` bez wykonania,
 *    czyli dokładnie to, co robi przeglądarka przed uruchomieniem.
 * 2. Wersja osadzona w Workerze (src/public-assets.ts, generowana z
 *    public/ przez scripts/build-public.mjs) jest bajt w bajt równa
 *    plikom źródłowym. Bez tego deploy mógłby serwować starą albo
 *    uszkodzoną kopię przy zielonych testach na świeżych plikach —
 *    ta sama klasa awarii, tylko o krok dalej.
 *
 * Jeśli test 2 padnie: uruchom `node scripts/build-public.mjs`
 * w apps/cloudflare i commituj wygenerowany plik razem ze zmianą.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  PUBLIC_APP_JS,
  PUBLIC_INDEX_HTML,
  PUBLIC_LEGAL_JS,
  PUBLIC_MANIFEST_JSON,
  PUBLIC_STYLE_CSS,
  PUBLIC_SW_JS,
} from '../src/public-assets.js';

const publicDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');
const readPublic = (name: string): string => readFileSync(join(publicDir, name), 'utf8');

describe('bramka uruchomienia CORE (lekcja LUMLIST 2026-12-16)', () => {
  it.each([
    ['app.js', PUBLIC_APP_JS],
    ['legal.js', PUBLIC_LEGAL_JS],
    ['sw.js', PUBLIC_SW_JS],
  ])('serwowany /%s parsuje się jako poprawny JavaScript', (_name, source) => {
    expect(() => new Function(source)).not.toThrow();
  });

  it.each([
    ['index.html', PUBLIC_INDEX_HTML],
    ['app.js', PUBLIC_APP_JS],
    ['legal.js', PUBLIC_LEGAL_JS],
    ['style.css', PUBLIC_STYLE_CSS],
    ['manifest.json', PUBLIC_MANIFEST_JSON],
    ['sw.js', PUBLIC_SW_JS],
  ])('osadzony %s jest identyczny z public/%s (brak przestarzałej kopii)', (name, embedded) => {
    expect(embedded).toBe(readPublic(name));
  });

  // AETHER (2026-12-16): deck centrum dowodzenia i ceremonia sygnatury
  // muszą istnieć w serwowanych plikach, a ciągi WGSL — mieć komplet
  // punktów wejścia i zbilansowane nawiasy klamrowe (zepsuty shader
  // nie może po cichu zabić ceremonii przy zielonej reszcie suity).
  it('AETHER: deck i ceremonia są w serwowanym HTML/JS', () => {
    expect(PUBLIC_INDEX_HTML).toContain('id="aetherDeck"');
    expect(PUBLIC_INDEX_HTML).toContain('id="aetherCeremony"');
    expect(PUBLIC_INDEX_HTML).toContain('id="aetherCanvas"');
    expect(PUBLIC_APP_JS).toContain('refreshAetherDeck');
    expect(PUBLIC_STYLE_CSS).toContain('.aether-deck');
  });

  it('AETHER: WGSL ceremonii ma punkty wejścia cs/vs/fs i zbilansowane klamry', () => {
    for (const name of ['AETHER_COMPUTE_WGSL', 'AETHER_RENDER_WGSL']) {
      const start = PUBLIC_APP_JS.indexOf('var ' + name);
      expect(start).toBeGreaterThan(-1);
      const block = PUBLIC_APP_JS.slice(start, PUBLIC_APP_JS.indexOf("].join('\\n');", start));
      const open = (block.match(/\{/g) || []).length;
      const close = (block.match(/\}/g) || []).length;
      expect(close).toBe(open);
    }
    expect(PUBLIC_APP_JS).toContain('fn cs(');
    expect(PUBLIC_APP_JS).toContain('fn vs(');
    expect(PUBLIC_APP_JS).toContain('fn fs(');
  });
});
