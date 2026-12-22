import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * 0.46 — pas uczenia w rozmowie (bramka CORE 2026-12-22: 5/5
 * propozycji przyjętych, 1 i 4 z poprawkami). Testy pilnują
 * kontraktu powierzchni: pas decyzji istnieje w serwowanym HTML/JS,
 * odświeżanie ma debounce bramki (~300 ms), zapis miejsca wisi na
 * zdarzeniu scroll (nie na turach), chipsy uczenia idą tą samą drogą
 * rozmowy, a linia pochodzenia używa pól endpointu tury.
 */

const here = dirname(fileURLToPath(import.meta.url));
const pub = (f: string) => readFileSync(join(here, '..', 'public', f), 'utf8');

describe('0.46 pas uczenia w rozmowie', () => {
  it('HTML ma pas decyzji, kotwicę powrotu i chipsy uczenia', () => {
    const html = pub('index.html');
    expect(html).toContain('id="learningBelt"');
    expect(html).toContain('Czeka na Twoją decyzję');
    expect(html).toContain('id="resumeAnchor"');
    expect(html).toContain('data-chip="learnlist"');
    expect(html).toContain('data-chip="gate"');
    expect(html).toContain('data-chip="summary"');
  });

  it('pas czyta istniejące endpointy propozycji (pamięć proposed + uczenie)', () => {
    const js = pub('app.js');
    expect(js).toContain("/v1/brain/memory?status=proposed&limit=20");
    expect(js).toContain("/v1/learning/proposals");
    // Tylko odczyt: pas nie woła żadnych endpointów decyzji/transycji
    // (sprawdzane na wycinku kodu pasa, nie na całym pliku).
    const start = js.indexOf('0.46 pas uczenia w rozmowie');
    const belt = js.slice(start, js.indexOf("$('btnBarge')", start));
    expect(belt).not.toContain('/transition');
    expect(belt).not.toContain("method: 'POST'");
  });

  it('poprawki bramki: debounce ~300 ms pasa i zapis miejsca na scrollu', () => {
    const js = pub('app.js');
    expect(js).toContain('setTimeout(refreshLearningBelt, 300)');
    expect(js).toContain("window.addEventListener('scroll'");
    expect(js).toContain("sessionStorage.setItem('core_chat_place'");
  });

  it('linia pochodzenia odpowiedzi używa served_by i failoveru z tury', () => {
    const js = pub('app.js');
    expect(js).toContain('r.body.served_by');
    expect(js).toContain('po przełączeniu na dostawcę zapasowego');
    expect(js).toContain('odpowiedź z reguł (bez modelu)');
  });

  it('podsumowanie uczenia sesji liczy przyrost wobec punktu startu', () => {
    const js = pub('app.js');
    expect(js).toContain('learningState.sessionBaseline');
    expect(js).toContain('w tej sesji przybyło');
  });

  it('style pasa jadą na tokenach Wyglądu 3 i szanują reduced-motion', () => {
    const css = pub('style.css');
    expect(css).toContain('.learning-belt');
    expect(css).toContain('var(--glass-lo)');
    expect(css).toContain('prefers-reduced-motion: no-preference');
  });
});
