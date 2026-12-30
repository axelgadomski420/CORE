import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * 0.64.0-nowa-powierzchnia — kontrakt powierzchni CORE
 * przepisanej od zera (decyzja właściciela 2026-12-23):
 * motyw Concordia domyślny przy zachowanych dawnych wyglądach,
 * gość bez komunikatów maszynowych, pasek kontekstu sprawy,
 * licznik samouczka z jednego indeksu, dokumenty prawne bez
 * not redakcyjnych i placeholderów na powierzchni publicznej.
 */

const here = dirname(fileURLToPath(import.meta.url));
const pub = (f: string) => readFileSync(join(here, '..', 'public', f), 'utf8');

function loadLegalDocs(): Record<string, string> {
  const code = pub('legal.js');
  const win: Record<string, unknown> = {};
  new Function('window', code)(win);
  return win['LEGAL_DOCS'] as Record<string, string>;
}
function loadSanitizer(): (html: string) => string {
  const js = pub('app.js');
  const begin = js.indexOf('/* LEGAL_SANITIZER_BEGIN */');
  const end = js.indexOf('/* LEGAL_SANITIZER_END */');
  expect(begin).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(begin);
  const fn = new Function(js.slice(begin, end) + '; return sanitizeLegalHtml;')() as (html: string) => string;
  return fn;
}

describe('0.64 powłoka: motyw Concordia domyślny, dawne wyglądy zostają', () => {
  it('HTML startuje w motywie concordia i ma wszystkie widoki nowej powierzchni', () => {
    const html = pub('index.html');
    expect(html).toContain('data-look="concordia"');
    for (const v of ['chat', 'ecosystem', 'tutorial', 'approvals', 'profile', 'admin', 'help', 'legal']) {
      expect(html).toContain('id="view-' + v + '"');
    }
    expect(html).toContain('id="caseBar"');
    expect(html).toContain('id="telephonyBox"');
    // 0.71.0: panel admina w sekcjach; liczby numerów pokazuje
    // blok „Numery i rozmowy" w sekcji Zużycie API.
    expect(html).toContain('id="adminUsagePhonesBox"');
    expect(html).not.toContain('id="numbersBox"');
    expect(html).not.toContain('id="view-settings"');
    expect(html).not.toContain('id="apiKey"');
    expect(html).not.toContain('id="themeLookSel"');
  });

  it('CSS definiuje pięć wyglądów, w tym jasny i ciemny Wygląd 3', () => {
    const css = pub('style.css');
    for (const look of ['concordia', 'w3-jasny', 'w3-ciemny', 'minimalistyczny', 'gamingowy']) {
      expect(css).toContain('html[data-look="' + look + '"]');
    }
    expect(css).toContain('--acc: #3d348b');
    expect(css).toContain('prefers-reduced-motion');
    expect(css).toContain('prefers-contrast');
  });

  it('wybór wyglądu zapisuje się lokalnie i lustrzanie na koncie (PUT /v1/theme)', () => {
    const js = pub('app.js');
    expect(js).toContain("const LOOK_KEY = 'axui.look.core'");
    expect(js).toContain("const LEGACY_LOOK_KEY = 'core.look.v1'");
    expect(js).toContain('localStorage.setItem(LOOK_KEY');
    expect(js).toContain("api('/v1/theme', { method: 'PUT'");
    for (const name of ['PRO', 'Meta Muse Apple — jasny', 'Meta Muse Apple — ciemny', 'Minimalistyczny', 'Gamingowy']) {
      expect(js).toContain(name);
    }
  });

  it('service worker ma nową nazwę cache z rodziny core-shell', () => {
    expect(pub('sw.js')).toContain("core-shell-v33-multimodalny-czat");
  });
});

describe('0.64 gość bez komunikatów maszynowych', () => {
  it('app.js nie zawiera surowych komunikatów o kluczu API i ma filtr humanMsg', () => {
    const js = pub('app.js');
    expect(js).not.toContain('API key required');
    expect(js).not.toContain('sprawdź klucz API');
    expect(js).toContain('function humanMsg');
    expect(js).toContain('Ta część działa po zalogowaniu kontem AXUI');
    expect(js).not.toContain('LUMLIST');
  });

  it('żaden widok nie ma pola klucza ani doku głosowego nad treścią', () => {
    const html = pub('index.html');
    const css = pub('style.css');
    expect(html).not.toContain('voiceDock');
    expect(css).not.toContain('.dock');
    expect(js0()).toContain('Załóż darmowe konto');
  });
  function js0() { return pub('app.js'); }
});

describe('0.64 pasek kontekstu sprawy (kontrakt ekosystemu)', () => {
  it('CORE czyta parametr sprawa, pokazuje pasek i dokleja etykietę do przejść', () => {
    const js = pub('app.js');
    expect(js).toContain("params.get('sprawa')");
    expect(js).toContain('Jesteś tu w sprawie:');
    expect(js).toContain('Wróć do rozmowy');
    expect(js).toContain("sessionStorage.setItem(CASE_KEY");
    expect(js).toContain("'sprawa=' + encodeURIComponent(label)");
    expect(js).toContain('caseBarMs: 8000');
    expect(js).toContain('setTimeout(hideCaseBar, CASE_BAR_MS)');
    expect(js).toContain('withCase(app.url)');
    expect(js).toContain('withCase(r.url)');
  });
});

describe('0.64 samouczek: licznik i treść z jednego indeksu', () => {
  it('TUT_STEPS ma 15 kroków, a etykieta kroku liczy się z tego samego idx co treść', () => {
    const js = pub('app.js');
    const block = js.slice(js.indexOf('var TUT_STEPS = ['), js.indexOf('function tutInitialIndex'));
    expect((block.match(/\{ title: '/g) || []).length).toBe(15);
    expect(js).toContain("'Krok ' + (idx + 1) + ' z ' + TUT_STEPS.length");
    expect(js).toContain('const step = TUT_STEPS[idx];');
  });
});

describe('0.64 dokumenty prawne bez not redakcyjnych i placeholderów', () => {
  it('sanityzacja usuwa NOTA REDAKCYJNA, PROJEKT i [DO UZUPEŁNIENIA] z każdego dokumentu', () => {
    const sanitize = loadSanitizer();
    const docs = loadLegalDocs();
    expect(Object.keys(docs).sort()).toEqual(['cookies', 'klauzula-ai', 'prywatnosc', 'regulamin']);
    for (const key of Object.keys(docs)) {
      const out = sanitize(docs[key]!);
      expect(out, key).not.toContain('NOTA REDAKCYJNA');
      expect(out, key).not.toContain('DO UZUPEŁNIENIA');
      expect(out, key).not.toContain('PROJEKT');
      expect(out.length, key).toBeGreaterThan(2000);
    }
  });

  it('braki uzupełnia wyłącznie prawdziwymi danymi: brak IOD i kontakt axui@axui.pl', () => {
    const sanitize = loadSanitizer();
    const docs = loadLegalDocs();
    const priv = sanitize(docs['prywatnosc']!);
    expect(priv).toContain('nie powołał inspektora ochrony danych');
    expect(priv).toContain('axui@axui.pl');
    expect(priv).toContain('Polityka prywatności');
  });
});

describe('0.66 System UI AXUI: wspólne kontrakty wykonania CORE', () => {
  it('pasek sprawy i wczytywanie mają jedną liczbę kontraktu: 8 s i 10 s', () => {
    const js = pub('app.js');
    expect(js).toContain('const UI_CONTRACT = Object.freeze({ caseBarMs: 8000, loadingTimeoutMs: 10000 })');
    expect(js).toContain("err.code === 'loading_timeout'");
    expect(js).toContain('przekroczono limit 10 sekund');
    expect(js).toContain('Ponów wczytywanie');
  });

  it('odczyty GET mają limit przez AbortController, a akcje zapisu nie są wczytywaniem widoku', () => {
    const js = pub('app.js');
    expect(js).toContain("method === 'GET' ? LOAD_TIMEOUT_MS : 0");
    expect(js).toContain('new AbortController()');
    expect(js).toContain('controller.signal');
    expect(js).toContain('function loadingSkeleton');
    expect(js).toContain('function loadErrorState');
    expect(js).toContain('function setButtonBusy');
  });

  it('rejestr motywów CORE używa puli identyfikatorów i nowego klucza zapisu', () => {
    const raw = readFileSync(join(here, '..', 'motywy.json'), 'utf8');
    const registry = JSON.parse(raw) as {
      app: string;
      storageKey: string;
      legacyStorageKeys: string[];
      defaultLook: string;
      savedChoiceWins: boolean;
      selectorLocation: string;
      looks: Array<{ id: string }>;
    };
    expect(registry.app).toBe('core');
    expect(registry.storageKey).toBe('axui.look.core');
    expect(registry.legacyStorageKeys).toEqual(['core.look.v1']);
    expect(registry.defaultLook).toBe('concordia');
    expect(registry.savedChoiceWins).toBe(true);
    expect(registry.selectorLocation).toBe('profile');
    expect(registry.looks.map((look) => look.id)).toEqual([
      'concordia', 'w3-jasny', 'w3-ciemny', 'minimalistyczny', 'gamingowy',
    ]);
  });

  it('tokeny geometrii i cele dotykowe są zgodne z systemem', () => {
    const css = pub('style.css');
    expect(css).toContain('--radius: 20px');
    expect(css).toContain('--radius-window: 24px');
    expect(css).toContain('--touch-min: 44px');
    expect(css).toContain('min-height: var(--touch-min)');
    expect(css).toContain('.skeleton-card');
    expect(css).toContain('.load-error');
  });
});
