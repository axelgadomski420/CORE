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

  // 0.64.0-nowa-powierzchnia (2026-12-23): deck AETHER i ceremonia
  // startu były częścią starej powłoki. Audyt właściciela wykazał
  // niespójny ekran startowy (karta powitalna znikała po
  // przeładowaniu), więc nowa powierzchnia ma JEDEN przewidywalny
  // start: widok rozmowy renderowany zawsze tak samo. Bramka
  // pilnuje teraz tego kontraktu zamiast ceremonii.
  it('0.64: start jest deterministyczny — widok rozmowy i hero, bez ceremonii', () => {
    expect(PUBLIC_INDEX_HTML).toContain('id="view-chat"');
    expect(PUBLIC_INDEX_HTML).toContain('data-look="concordia"');
    expect(PUBLIC_INDEX_HTML).not.toContain('aetherCeremony');
    expect(PUBLIC_INDEX_HTML).not.toContain('aetherDeck');
    expect(PUBLIC_APP_JS).toContain('function renderChat');
    expect(PUBLIC_APP_JS).toContain('function bootEcosystem');
    expect(PUBLIC_STYLE_CSS).toContain('.hero');
  });

  it('0.64: serwowany app.js nie ma martwych atrap starej powłoki', () => {
    expect(PUBLIC_APP_JS).not.toContain('AETHER_COMPUTE_WGSL');
    expect(PUBLIC_APP_JS).not.toContain('refreshAetherDeck');
    expect(PUBLIC_APP_JS).not.toContain('CENTRUM DOWODZENIA');
  });
});
