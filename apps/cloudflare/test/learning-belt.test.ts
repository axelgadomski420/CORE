import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * 0.64.0-nowa-powierzchnia (decyzja właściciela 2026-12-23:
 * powierzchnia CORE przepisana od zera) — ten plik pilnował
 * wcześniej „pasa uczenia" 0.46 w starej rozmowie. Pas był
 * elementem starej powłoki i nie wrócił; jego miejsce zajęła
 * rozmowa nowej powierzchni. Z intencji pasa zostaje to, co
 * nadal jest kontraktem rozmowy: linia pochodzenia odpowiedzi
 * z pól tury (served_by, failover, tryb reguł). Reszta pliku
 * to kontrakt nowej rozmowy: dymek użytkownika zawsze, tryb
 * wprowadzenia nazwany wprost, zero komunikatów maszynowych.
 */

const here = dirname(fileURLToPath(import.meta.url));
const pub = (f: string) => readFileSync(join(here, '..', 'public', f), 'utf8');

describe('0.64 rozmowa nowej powierzchni (po pasie uczenia 0.46)', () => {
  it('linia pochodzenia odpowiedzi używa served_by i failoveru z tury', () => {
    const js = pub('app.js');
    expect(js).toContain('r.served_by');
    expect(js).toContain('po przełączeniu na dostawcę zapasowego');
    expect(js).toContain('odpowiedź z reguł (bez modelu)');
  });

  it('dymek użytkownika jest dodawany po wyczyszczeniu pola, przed odpowiedzią', () => {
    const js = pub('app.js');
    const send = js.slice(js.indexOf('async function sendChat()'), js.indexOf('function guideReply'));
    // 0.72.0: dymek niesie metadane załączników, gdy są dodane
    // (addMsg('user', text, { attachments })), bez załączników —
    // jak dawniej pusty obiekt opcji.
    expect(send).toContain("addMsg('user', text, atts.length ? { attachments:");
    expect(send).toContain("ta.value = ''");
    expect(send.indexOf("ta.value = ''")).toBeLessThan(send.indexOf("addMsg('user', text, atts.length"));
  });

  it('tryb wprowadzenia jest nazwany wprost i nie udaje pełnego modelu', () => {
    const js = pub('app.js');
    expect(js).toContain('function guideReply');
    expect(js).toContain('Tryb wprowadzenia');
    expect(js).toContain('pełną rozmowę odblokowuje pełne konto');
  });

  it('rozmowa pełnego konta idzie prawdziwym API sesji CORE', () => {
    const js = pub('app.js');
    expect(js).toContain("api('/v1/core/sessions'");
    expect(js).toContain("/turns'");
    expect(js).toContain('newConversation');
  });
});
