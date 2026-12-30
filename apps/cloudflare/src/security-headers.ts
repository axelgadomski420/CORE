/**
 * Bezpieczeństwo „jak w bankach" (2026-12-18): jeden zestaw nagłówków
 * na KAŻDEJ odpowiedzi Workera CORE (API, powłoka PWA, assety, AppLink,
 * audio, błędy) — dokładany w otoczce fetch eksportu domyślnego
 * w index.ts, więc żaden handler nie może go ominąć. Wcześniej CORE
 * nie wysyłał standardowych nagłówków bezpieczeństwa w ogóle.
 * CSP: powłoka ładuje wyłącznie własne skrypty (/app.js, /legal.js)
 * i style z tego samego źródła; style atrybutowe wymagają
 * 'unsafe-inline' tylko dla style-src. Mikrofon zostaje dla tego
 * samego źródła (dok głosowy); kamera zamknięta.
 * Moduł jest celowo wolny od importów środowiska Workers, żeby dał
 * się testować poza workerd.
 */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; media-src 'self' blob:; connect-src 'self'; worker-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'",
  'strict-transport-security': 'max-age=31536000; includeSubDomains',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'permissions-policy': 'camera=(), microphone=(self), geolocation=(), payment=(), usb=()',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
};

export function withSecurityHeaders(res: Response): Response {
  // Odpowiedzi protokołowych nie wolno odtwarzać przez
  // `new Response(...)`: status 101 (upgrade WebSocket trasy
  // /v1/calls/ws) jest poza zakresem 200–599 konstruktora Response
  // i rekonstrukcja rzucała RangeError — KAŻDY handshake WS kończył
  // się 500/1101, klient web nigdy nie rejestrował obecności
  // w obiekcie sygnalizacji i połączenia przychodzące (w tym
  // testowe) zawsze lądowały jako nieodebrane (wada z weryfikacji
  // przeglądarkowej 0.70.2, 2026-12-30). Odpowiedź 101 i tak nie
  // niesie treści, którą nagłówki bezpieczeństwa miałyby chronić —
  // przepuszczamy ją (i każdą odpowiedź z uchwytem webSocket)
  // bez zmian.
  if (res.status === 101 || (res as { webSocket?: unknown }).webSocket) return res;
  const headers = new Headers(res.headers);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    if (!headers.has(name)) headers.set(name, value);
  }
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}
