import { describe, expect, it } from 'vitest';
import { SECURITY_HEADERS, withSecurityHeaders } from '../src/security-headers.js';

/**
 * Bezpieczeństwo „jak w bankach" (2026-12-18): CORE nie wysyłał
 * standardowych nagłówków bezpieczeństwa. Zestaw jest dokładany
 * w otoczce fetch eksportu domyślnego (withSecurityHeaders), więc
 * obejmuje API, powłokę PWA, assety, AppLink i błędy. Tu testujemy
 * sam mechanizm otoczki i treść polityki; pełne przejście przez
 * Workera pokrywa suita worker.test.ts.
 */
describe('nagłówki bezpieczeństwa CORE', () => {
  it('polityka jest zamknięta: CSP bez unsafe-inline dla skryptów, brak iframowania i obiektów', () => {
    const csp = SECURITY_HEADERS['content-security-policy'];
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).not.toContain("script-src 'self' 'unsafe-inline'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(SECURITY_HEADERS['x-frame-options']).toBe('DENY');
    expect(SECURITY_HEADERS['strict-transport-security']).toContain('max-age=31536000');
    expect(SECURITY_HEADERS['x-content-type-options']).toBe('nosniff');
    // Mikrofon tylko dla tego samego źródła (dok głosowy), kamera zamknięta.
    expect(SECURITY_HEADERS['permissions-policy']).toContain('microphone=(self)');
    expect(SECURITY_HEADERS['permissions-policy']).toContain('camera=()');
  });

  it('otoczka dokłada nagłówki do każdej odpowiedzi i nie nadpisuje istniejących', async () => {
    const res = withSecurityHeaders(new Response('ok', {
      status: 200,
      headers: { 'content-type': 'text/plain', 'referrer-policy': 'no-referrer' },
    }));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ok');
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
      if (name === 'referrer-policy') continue; // istniejąca wartość wygrywa
      expect(res.headers.get(name), `nagłówek ${name}`).toBe(value);
    }
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    expect(res.headers.get('content-type')).toBe('text/plain');
  });

  it('otoczka przepuszcza odpowiedź 101 (upgrade WebSocket) bez rekonstrukcji', () => {
    // Regresja wady 1 z weryfikacji przeglądarkowej 0.70.2
    // (2026-12-30): rekonstrukcja odpowiedzi 101 przez
    // `new Response(body, { status: 101 })` rzuca RangeError (status
    // poza 200–599) — handshake WS trasy /v1/calls/ws zawsze kończył
    // się 500/1101, klient web nigdy nie rejestrował obecności
    // w sygnalizacji, a połączenia przychodzące (też testowe)
    // lądowały jako nieodebrane mimo otwartej aplikacji. Prawdziwej
    // odpowiedzi 101 nie da się zbudować poza workerd, więc
    // testujemy na namiastce o kształcie, którego dotyka otoczka.
    const res101 = {
      status: 101,
      statusText: 'Switching Protocols',
      headers: new Headers({ upgrade: 'websocket', connection: 'Upgrade' }),
      body: null,
    } as unknown as Response;
    expect(withSecurityHeaders(res101)).toBe(res101);
    const resWs = { ...res101, webSocket: {} } as unknown as Response;
    expect(withSecurityHeaders(resWs)).toBe(resWs);
  });

  it('otoczka działa też na odpowiedzi błędu (500)', () => {
    const res = withSecurityHeaders(new Response('{}', { status: 500 }));
    expect(res.status).toBe(500);
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
  });
});
