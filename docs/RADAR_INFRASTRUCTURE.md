# RADAR — Infrastruktura (zero-cost first)

| Pole | Wartość |
|---|---|
| Status | FAZA 1 — BLUEPRINT, do zatwierdzenia właściciela, 2026-12-14 |
| Powiązane | [BLUEPRINT](RADAR_PRODUCTION_BLUEPRINT.md) · [ARCHITECTURE](RADAR_ARCHITECTURE.md) · [COST_ANALYSIS](RADAR_COST_ANALYSIS.md) · [SECURITY](RADAR_SECURITY.md) |

## Spis treści
1. Topologia docelowa
2. Limity zweryfikowane 2026-12-14
3. Podział: co na edge, co na rdzeniu
4. Docker Compose i usługi
5. Sieć, TLS, domena
6. CI/CD
7. Backup, recovery, runbooki
8. Monitoring i alerting
9. Skalowanie bez przepisywania
10. Ryzyka i plan B

## 1. Topologia docelowa

```text
Użytkownik (PWA)
  → Cloudflare: DNS, TLS edge, statyczny PWA, rate-limit, cache, webhook ingress, R2
    → Oracle Always Free ARM (home region UE): Docker Compose
        reverse proxy → api (Node/TS) ; worker ; postgres+pgvector ; onion-runtime (Faza 6, izolacja)
  → Providerzy zewnętrzni z workera (search, rejestry, LLM, Meta) przez egress z limitami
```

## 2. Limity zweryfikowane 2026-12-14

**Cloudflare Free** (https://developers.cloudflare.com/workers/platform/pricing/ , aktualizacja 2026-12-08):

| Usługa | Limit Free | Rola w RADAR |
|---|---|---|
| Workers | 100 000 req/dzień, 10 ms CPU/invocation, 50 subrequestów | tylko lekki edge: routing, rate-limit, nagłówki, webhook ingress |
| Queues | 10 000 operacji/dzień, retencja 24 h | nie jako kolejka misji; co najwyżej opcjonalne powiadomienia |
| Workflows | 3 000 kroków/dzień, requesty współdzielone z Workers | nie rdzeń misji |
| R2 | 10 GB-month, 1M Class A, 10M Class B/mies., egress free | pliki, eksporty, backup |

**Oracle Always Free A1** (https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm ): od czerwca 2026 **1 500 OCPU-h + 9 000 GB-h/mies. = 2 OCPU i 12 GB RAM łącznie**, 200 GB block storage łącznie, 10 TB egress/mies., home region. Ryzyka: reclamation idle (7 dni <20% CPU/network/memory p95), capacity A1.

**GitHub Actions:** repo publiczne — standardowe runnery free; prywatne GitHub Free — 12 USD included usage/mies. (~2 000 min Linux). Muse GitHub App bez uprawnienia Workflows — `ci.yml` wymaga ręcznego dodania/uprawnienia (D1).

Ceny/limity niezweryfikowane (Workers Paid, domena, płatny VPS planu B): **do weryfikacji przed zakupem/Fazą 2**, nie wpisujemy ich jako faktów poza oznaczeniem w [COST_ANALYSIS](RADAR_COST_ANALYSIS.md).

## 3. Podział: co na edge, co na rdzeniu

| Edge (Cloudflare) | Rdzeń (Oracle/Docker) |
|---|---|
| statyczny PWA + cache, TLS, DNS | API modular monolith, worker misji/watch |
| rate-limit per IP, bot mitigation w zakresie Free | PostgreSQL + pgvector, kolejka jobs |
| webhook ingress (weryfikacja w API) | egress do providerów z budżetami i circuit breaker |
| R2: dokumenty, eksporty, backup | onion-runtime (osobny kontener/sieć) |

Uzasadnienie: 10 ms CPU Workers Free wyklucza monolit; edge daje globalny cache PWA i ochronę wejścia bez kosztu.

## 4. Docker Compose i usługi

Usługi: `proxy` (reverse proxy, TLS origin), `api`, `worker`, `postgres` (pgvector), opcjonalnie `onion-runtime` (profil compose, wyłączony domyślnie do Fazy 6). Limity zasobów per kontener sumujące się do 2 OCPU/12 GB z rezerwą dla systemu; healthchecki; restart policy; logi rotowane; wolumeny: dane Postgres, backup staging. Obrazy budowane w CI, tagowane wersją, skanowane pod podatności i licencje. Konfiguracja przez env/vault, sekrety poza repo i poza obrazem.

Budżet RAM (punkt startowy, strojenie pomiarami): Postgres ~4 GB, api ~2 GB, worker ~3 GB, proxy/system ~1 GB, rezerwa ~2 GB. Redis nieobecny do czasu uzasadnienia pomiarem.

## 5. Sieć, TLS, domena

Domena: decyzja D2. DNS w Cloudflare, TLS edge + origin certyfikat, HSTS. Origin przyjmuje ruch tylko z Cloudflare (allowlist zakresów / mTLS jeśli dostępne w planie — do weryfikacji) i SSH tylko kluczem z ograniczeniem źródła; brak publicznych portów bazy. Egress workera: allowlist domen providerów + egress proxy dla fetch źródeł (SSRF, [SECURITY](RADAR_SECURITY.md)); onion-runtime osobna sieć i egress wyłącznie Tor.

## 6. CI/CD

CI: lint, typy, unit/integration, build PWA+API, skan sekretów/zależności/licencji, test migracji, budżet rozmiaru PWA. E2E na środowisku testowym (kontenery w CI). CD: ręczne zatwierdzenie właściciela przed produkcją (zasada master promptu); deploy = pull obrazu + migracje + healthcheck + rollback do poprzedniego tagu. Brak auto-deployu na produkcję w zero-cost starcie.

## 7. Backup, recovery, runbooki

- Backup: codzienny szyfrowany dump Postgres do R2, retencja liczona pod 10 GB-month (np. 7 dziennych + 4 tygodniowe, zależnie od rozmiaru), kopia eksportów użytkowników wg retencji.
- Restore: test w Fazie 7 i okresowo; runbook odtworzenia na nowym hoście (Oracle lub plan B) z pomiarem czasu.
- Runbooki: brak capacity/reclamation Oracle, awaria providera (circuit breaker, status w UI), wyczerpanie budżetu, rotacja kluczy, incydent RODO, kill switch.
- Dane poza Oracle: backup w R2 + repo na GitHubie = odtworzalność bez hosta.

## 8. Monitoring i alerting

OpenTelemetry traces/metrics z api/worker, structured logs, dashboard Control Center: kolejki, misje, błędy providerów, zużycie budżetów, dysk/RAM/CPU hosta, wiek backupu. Alerty: backup starszy niż 26 h, dysk >80%, kolejka rosnąca, budżet >80%, provider down, certyfikat/TLS. Kanał alertów: e-mail/push właściciela (konfiguracja Faza 2/7). Admin nie widzi zbędnej treści prywatnej użytkowników.

## 9. Skalowanie bez przepisywania

Kolejność skalowania, gdy pomiary wykażą potrzebę: 1) strojenie Postgres/cache, 2) większy host / płatny VPS UE, 3) wydzielenie workera, 4) osobna baza, 5) Workers Paid dla edge (cena do potwierdzenia). Modular monolith i abstrakcje providerów pozwalają na to bez zmiany kontraktów API. SLO dopiero po benchmarkach ([TEST_PLAN](RADAR_TEST_PLAN.md)).

## 10. Ryzyka i plan B

| Ryzyko | Plan |
|---|---|
| Oracle capacity/reclamation | backup w R2, runbook migracji, płatny VPS UE jako plan B (koszt do weryfikacji), realne obciążenie zamiast sztucznego keep-alive |
| Cloudflare Free limity (100k req/dzień) | cache PWA, rate-limit, monitoring zużycia; przekroczenie = degradacja edge, rdzeń dalej działa przez bezpośredni origin tylko awaryjnie |
| Jednoosobowy ops | automatyzacja backup/alertów, proste Compose, brak Kubernetes w zero-cost |
| Egress 10 TB/mies. Oracle | monitoring; fetch źródeł z limitami rozmiaru |
