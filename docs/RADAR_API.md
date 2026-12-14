# RADAR — API

| Pole | Wartość |
|---|---|
| Status | FAZA 1 — BLUEPRINT, do zatwierdzenia właściciela, 2026-12-14 |
| Powiązane | [ARCHITECTURE](RADAR_ARCHITECTURE.md) · [DATABASE](RADAR_DATABASE.md) · [SECURITY](RADAR_SECURITY.md) · [CONNECTORS](RADAR_CONNECTORS.md) |

## Spis treści
1. Zasady kontraktów
2. Autoryzacja, limity, idempotencja, błędy, audyt
3. Endpointy /v1 (mapa)
4. Kontrakty kluczowe (przykłady)
5. SSE — postęp misji
6. Webhooki przychodzące
7. Wersjonowanie i OpenAPI
8. Ograniczenia

To jest projekt kontraktów, nie implementacja. Każdy endpoint w Fazie implementacji dostaje: metodę, schemat wejścia, schemat wyjścia, autoryzację, walidację, limity, idempotency gdzie potrzebne, kody błędów, audyt, testy.

## 1. Zasady kontraktów

- REST JSON, prefiks `/v1`, OpenAPI generowane ze schematów w `packages/contracts` (jedno źródło prawdy; walidacja runtime tym samym schematem).
- Tenant z sesji/tokenu, nigdy z body/query. ID w URL nie daje dostępu bez sprawdzenia tenanta (testy cross-tenant).
- Paginacja kursorowa (`cursor`, `limit` z capem), sortowanie jawne, filtry allowlistowane.
- Kwoty: `{amount: string (decimal), currency}`; czas ISO 8601 UTC; `null` dla nieznanej daty publikacji — nie zgadujemy.
- Odpowiedzi błędów bez stack trace i bez danych innych tenantów; szczegóły walidacji per pole.
- Każda funkcja API ma odpowiednik w UI (zasada master promptu); API bez UI tylko dla webhooków i health.

## 2. Autoryzacja, limity, idempotencja, błędy, audyt

| Temat | Projekt |
|---|---|
| Auth użytkownika | sesja httpOnly cookie (PWA same-site) + CSRF token dla mutacji; MFA TOTP; opcjonalnie tokeny API per organizacja (hash w bazie, scopes, rotacja) — Faza 7 lub wcześniej wg potrzeb |
| RBAC | role: owner/admin/member/viewer; uprawnienia per endpoint w kontrakcie |
| Rate limiting | per użytkownik/tenant/IP na edge + w API; osobne limity dla search/misji (kosztowe) |
| Idempotency | nagłówek `Idempotency-Key` wymagany dla: tworzenie misji, operacje zewnętrzne, wysyłki ASSIST; odpowiedź odtwarzana dla tego samego klucza+tenanta |
| Błędy | `{error: {code, message, details?, request_id}}`; kody: `validation_error`, `unauthorized`, `forbidden`, `not_found`, `conflict`, `rate_limited`, `budget_exceeded`, `provider_unavailable`, `provider_not_configured`, `approval_required`, `internal_error` |
| Audyt | mutacje i operacje zewnętrzne → `audit_logs` (aktor, akcja, encja, metadane bez sekretów) |
| Koszt | odpowiedzi operacji kosztowych zawierają `cost_estimate` przed i `cost_actual` po; przekroczenie budżetu = `budget_exceeded`, nie ciche wykonanie |

## 3. Endpointy /v1 (mapa)

### Search i źródła (Faza 4)
| Metoda i ścieżka | Opis | Auth |
|---|---|---|
| POST /v1/search | szybkie wyszukiwanie (Query Planner, providerzy, ranking) | member |
| GET /v1/search/:id | wynik z provenance i składowymi rankingu | member |
| GET /v1/sources | lista źródeł projektu/tenanta | member |
| GET /v1/sources/:id | źródło: provenance, hash, status uprawnień, historia | member |
| POST /v1/sources/capture | manual capture URL/dokumentu (walidacja SSRF) | member |
| GET /v1/connectors | konektory i statusy Source Network | member |
| POST /v1/connectors/:provider/connect | rozpoczęcie OAuth/konfiguracji klucza (BYOK) | admin |
| DELETE /v1/connectors/:id | odłączenie, usunięcie poświadczeń | admin |

### Misje i agenci (Faza 3)
| Metoda i ścieżka | Opis | Auth |
|---|---|---|
| POST /v1/missions | utwórz misję (cel, projekt, budżet, autonomia) → plan do zatwierdzenia | member |
| GET /v1/missions / GET /v1/missions/:id | lista / szczegóły z postępem i kosztem | member |
| POST /v1/missions/:id/approve-plan | zatwierdzenie planu/budżetu | owner/member wg polityki |
| POST /v1/missions/:id/cancel | anulowanie (kooperatywne) | member |
| GET /v1/missions/:id/events | SSE postępu | member |
| GET /v1/missions/:id/report | raport z cytowaniami i statusami weryfikacji | member |
| GET /v1/agents | rejestr agentów i kontrakty | member |
| GET /v1/agents/:id/runs | historia uruchomień (bez treści prywatnej) | admin |

### Modele (Faza 3)
| Metoda i ścieżka | Opis | Auth |
|---|---|---|
| GET /v1/models | katalog z providerów (dynamiczny, np. OpenRouter /api/v1/models), capabilities, ceny, status | member |
| GET /v1/model-arena | porównanie: jakość/koszt/latency/benchmarki | member |
| POST /v1/model-arena/benchmarks | uruchom benchmark (budżet, approval jeśli kosztowny) | admin |
| GET/PUT /v1/usage/budgets | budżety org/user/mission i zużycie | admin (PUT), member (GET własnego) |

### Knowledge / Verify / Research (Faza 5)
| Metoda i ścieżka | Opis | Auth |
|---|---|---|
| GET/POST /v1/knowledge/memories | pamięć typowana z provenance | member |
| GET /v1/knowledge/search | FTS + semantyczne | member |
| DELETE /v1/knowledge/memories/:id | usunięcie (RODO) | owner/member-właściciel |
| POST /v1/verify | weryfikacja claimu wobec źródeł | member |
| GET /v1/verify/:id | status, sprzeczności, cytowania, confidence | member |
| GET /v1/research/reports / POST /v1/research/reports/:id/export | raporty i eksport | member |

### Watch / Social / Onion (Faza 6)
| Metoda i ścieżka | Opis | Auth |
|---|---|---|
| GET/POST /v1/watch | monitoringi z harmonogramem i kosztem | member |
| GET /v1/watch/:id/alerts | alerty z diff | member |
| POST /v1/watch/:id/pause | pauza/resume | member |
| GET /v1/meta/accounts | własne konta Meta i uprawnienia | admin |
| POST /v1/social/drafts | draft ASSIST | member |
| POST /v1/social/drafts/:id/approve-send | akceptacja i wysyłka (approval + audyt) | owner/admin |
| GET /v1/onion/sources | publiczne źródła onion, klasyfikacja | member |
| POST /v1/onion/search | zadanie do onion-runtime (limity, audyt) | member wg polityki org |
| POST /v1/onion/kill-switch | natychmiastowe zatrzymanie onion-runtime | admin |

### Approvals, usage, security, sync (Faza 2–7)
| Metoda i ścieżka | Opis | Auth |
|---|---|---|
| GET /v1/approvals / POST /v1/approvals/:id/decide | kolejka zatwierdzeń operacji zewnętrznych | owner/admin |
| GET /v1/usage | zużycie i koszty per provider/model/okres | member/admin |
| GET /v1/security/sessions / DELETE /v1/security/sessions/:id | sesje i urządzenia, unieważnienie | user |
| POST /v1/security/mfa/enroll / confirm | MFA TOTP | user |
| POST /v1/security/kill-switch | globalny stop agentów/operacji zewnętrznych | owner |
| GET /v1/sync/changes?since= / POST /v1/sync/push | foreground sync PWA, kolejka offline | user |
| GET /v1/health / GET /v1/status/providers | zdrowie usług i status źródeł (do HOME) | public health minimalny; status member |

Auth (Faza 2): `POST /v1/auth/register|login|logout`, weryfikacja e-mail, reset hasła (tokeny jednorazowe, anti-enumeration), zaproszenia do organizacji. Szczegóły bezpieczeństwa: [SECURITY](RADAR_SECURITY.md).

## 4. Kontrakty kluczowe (przykłady)

### POST /v1/search
```json
// request
{ "query": "finansowanie dla rocznych spółek bez poręczenia zarządu",
  "project_id": "uuid|null", "categories": ["business","web","news"],
  "region": "PL", "languages": ["pl","en"], "date_from": null,
  "providers": ["auto"], "budget": {"amount":"0.10","currency":"USD"} }
// 200
{ "search_id": "uuid", "intent": "business_financing",
  "planner": {"expanded_queries": ["..."], "providers_used": ["krs","tavily"],
              "providers_skipped": [{"code":"brave","reason":"provider_not_configured"}]},
  "results": [{ "title": "...", "url": "https://...", "domain": "...",
    "published_at": null, "fetched_at": "2026-12-14T17:00:00Z",
    "snippet": "...", "category": "business", "provider": "krs",
    "verification_status": "unverified", "relevance_score": 0.82,
    "score_breakdown": {"relevance":0.9,"authority":1.0,"primary":1.0},
    "is_primary_source": true, "content_hash": "sha256:..." }],
  "cost_actual": {"amount":"0.008","currency":"USD"} }
```
Provider bez klucza pojawia się w `providers_skipped` z powodem — nie udajemy, że szukał.

### POST /v1/missions
```json
{ "goal": "Znajdź firmy finansujące roczne spółki bez poręczenia zarządu; warunki, opinie, BIK, osoby do współpracy. Raport.",
  "project_id": "uuid", "budget": {"amount":"2.00","currency":"USD"},
  "autonomy": "high_research" }
// 201 { "mission_id":"uuid", "status":"planned",
//       "plan": {"agents":["PLANNER","BUSINESS","SEARCH","VERIFY","CRITIC"],
//                "sources":["krs","ceidg","web"], "steps":[...],
//                "cost_estimate":{"amount":"0.40","currency":"USD"}},
//       "requires_approval": true }
```

### Błąd budżetu
```json
{ "error": { "code": "budget_exceeded",
  "message": "Budżet misji wyczerpany; misja wstrzymana.",
  "details": {"spent":"2.00","limit":"2.00","currency":"USD"},
  "request_id": "uuid" } }
```

## 5. SSE — postęp misji

`GET /v1/missions/:id/events`: zdarzenia `mission.status`, `task.started|finished|failed`, `cost.updated`, `approval.required`, `report.ready`. Heartbeat, `Last-Event-ID` do wznowienia, po rozłączeniu klient dociąga stan REST. SSE nie niesie treści prywatnej ponad to, co widzi właściciel misji.

## 6. Webhooki przychodzące

Ingress na edge (Cloudflare) → weryfikacja podpisu providera w API → dedupe po ID zdarzenia → kolejka jobs. Provider bez podpisu: allowlist IP/sekret w ścieżce tylko jako ostateczność, oznaczona w rejestrze konektorów. Webhook nigdy nie wykonuje operacji zewnętrznej bez approval engine.

## 7. Wersjonowanie i OpenAPI

`/v1` stabilne; zmiany łamiące = `/v2` z okresem przejściowym. OpenAPI publikowane z builda kontraktów; test kontraktu w CI (schemat ↔ implementacja). Deprecation z nagłówkiem i datą końca.

## 8. Ograniczenia

- Brak publicznego API dla stron trzecich w MVP; tokeny API dopiero z decyzją właściciela.
- Limity kosztowe oznaczają, że część wywołań zwróci `budget_exceeded`/`provider_not_configured` — to poprawne zachowanie, UI wyjaśnia prostym językiem.
- Endpointy social/onion istnieją w kontrakcie od blueprintu, ale implementowane w Fazie 6; wcześniej zwracają `404`/`501` z jawnym statusem w UI modułu „niedostępny w tej fazie”, nie atrapę.
