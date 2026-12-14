# RADAR — Baza danych

| Pole | Wartość |
|---|---|
| Status | FAZA 1 — BLUEPRINT, do zatwierdzenia właściciela, 2026-12-14 |
| Powiązane | [ARCHITECTURE](RADAR_ARCHITECTURE.md) · [API](RADAR_API.md) · [SECURITY](RADAR_SECURITY.md) · [INFRASTRUCTURE](RADAR_INFRASTRUCTURE.md) |

## Spis treści
1. Zasady
2. Domeny i tabele (pełna lista z master promptu §16)
3. Klucze, indeksy, constraints
4. Tenant isolation i RLS — decyzja
5. Embeddingi i FTS
6. Kolejka zadań, idempotencja, audyt
7. Retencja, eksport, usuwanie
8. Migracje, backup, recovery
9. Ograniczenia

## 1. Zasady

- PostgreSQL + pgvector, jeden magazyn stanu (ADR-3 w [ARCHITECTURE](RADAR_ARCHITECTURE.md)).
- Każda tabela tenantowa ma `organization_id` (lub `user_id` dla danych osobistych) i indeks złożony zaczynający się od tenanta.
- Pieniądze/koszty: `numeric` + waluta, nigdy float. Czas: `timestamptz` UTC. ID: UUID (generowane w aplikacji lub bazie — decyzja w Fazie 2, konsekwentnie).
- Provenance obowiązkowe dla źródeł, wyników, claims, pamięci: kto/co, kiedy, skąd, hash.
- Sekrety nie trafiają do bazy wprost: tokeny providerów szyfrowane (envelope, klucz poza bazą), w bazie tylko ciphertext + metadane rotacji. Hasła: hash silną funkcją (np. Argon2id/scrypt — wybór w Fazie 2 wg aktualnych rekomendacji), sesje: hash tokenu.
- Brak nadmiarowych tabel: tabela powstaje w fazie, która jej używa (kolumna Faza poniżej), migracja razem z funkcją i testem.

## 2. Domeny i tabele

### 2.1 Identity i tenancy (Faza 2)
| Tabela | Kluczowe pola | Uwagi |
|---|---|---|
| users | id, email (unique, citext/lower), password_hash, display_name, locale, theme, mfa_enabled, created_at, deleted_at | soft-delete pod RODO/retencję |
| organizations | id, name, type (personal/team), created_at | tenant |
| memberships | organization_id, user_id, role, status | unique(org,user) |
| roles / permissions | id, name / id, code; role_permissions | RBAC; role systemowe seedowane migracją |
| sessions | id, user_id, token_hash (unique), device_id, expires_at, revoked_at, last_seen_at | tylko hash |
| devices | id, user_id, name, platform, push_subscription (zaszyfrowana), last_seen_at | push iOS tylko z ekranu głównego |
| mfa_credentials / recovery_codes | user_id, secret_ciphertext / code_hash, used_at | TOTP; kody jednorazowe hashowane |

### 2.2 Browser experience (Faza 4)
| Tabela | Kluczowe pola |
|---|---|
| browser_profiles | id, user_id, name, settings jsonb |
| tabs | id, profile_id, url, title, source_id (nullable), position, opened_at |
| history | id, user_id, url, title, visited_at, source_id |
| bookmarks | id, user_id, organization_id, url, title, tags, source_id, created_at |

### 2.3 Search i źródła (Faza 4)
| Tabela | Kluczowe pola |
|---|---|
| providers | id, code (unique), name, category, docs_url, auth_method, pricing jsonb, limits jsonb, regions, status, last_verified_at, quality_score, latency_p50_ms |
| searches | id, organization_id, user_id, project_id, query, intent, planner jsonb, status, cost, created_at |
| search_results | id, search_id, provider_id, title, url, canonical_url, domain, published_at (nullable), fetched_at, snippet, category, verification_status, relevance_score, score_breakdown jsonb, is_primary_source, content_hash, source_id |
| connectors | id, organization_id, provider_id, status (connected/manual_capture/notification_only/reauthorization_required/permission_denied/unsupported/temporarily_unavailable/disabled), credentials_ciphertext, scopes, last_error, last_sync_at |
| sources | id, organization_id, url, domain, type, fetched_at, fetch_method, content_hash, storage_key (R2, nullable), provenance jsonb, permission_status, history jsonb |
| documents | id, organization_id, user_id, title, mime, size, storage_key, content_hash, extracted_text_ref, ocr_status, created_at |

### 2.4 NEXUS: misje, agenci, modele (Faza 3)
| Tabela | Kluczowe pola |
|---|---|
| projects | id, organization_id, name, description, status, created_by |
| missions | id, organization_id, project_id, user_id, goal, status, plan jsonb, budget_amount, budget_currency, cost_spent, autonomy_level, created_at, finished_at, cancel_requested_at |
| tasks | id, mission_id, agent_id, status, input jsonb, output jsonb, attempt, lease_expires_at, error, cost, started_at, finished_at |
| agents | id (code), version, role, contract jsonb, enabled |
| agent_runs | id, task_id, agent_id, model_call_id, iterations, tokens_in/out, cost, latency_ms, status, log_ref |
| models | id, provider, model_ref (z katalogu, nie hardkod), capabilities jsonb, pricing jsonb, context_window, last_seen_at, enabled |
| model_calls | id, organization_id, mission_id, agent_id, model_id, purpose, tokens, cost, latency_ms, status, error_code, created_at | bez treści promptów z danymi prywatnymi (co najwyżej hash/metadane) |
| budgets | id, organization_id, scope (org/user/mission/agent), period, limit_amount, currency, spent, hard_stop boolean |
| approvals | id, organization_id, mission_id, action_type, payload jsonb, requested_by, status (pending/approved/rejected/expired), decided_by, decided_at, expires_at |

### 2.5 Knowledge i Verify (Faza 5)
| Tabela | Kluczowe pola |
|---|---|
| entities | id, organization_id, type (company/person/product/place/other), name, identifiers jsonb, provenance |
| relations | id, organization_id, from_entity_id, to_entity_id, type, provenance, confidence |
| memories | id, organization_id, user_id, project_id, memory_type (session/user/project/research/source/entity/strategy), content, provenance jsonb, confidence, version, superseded_by, retention_until, created_at |
| embeddings | id, organization_id, owner_type, owner_id, model_ref, vector (pgvector), created_at | wymiar zależy od modelu — kolumna typowana przy wyborze modelu w Fazie 5 |
| claims | id, organization_id, mission_id, statement, claim_type (fact/claim/interpretation/opinion/prediction/inference), status (verified/partially_verified/unverified/contradicted/outdated/opinion/inference), confidence, created_at |
| citations | id, claim_id, source_id, search_result_id, fragment, fragment_hash, locator |
| verification_results | id, claim_id, method, evidence jsonb, contradictions jsonb, verified_by (agent/user), created_at |

### 2.6 Watch, Social, Onion (Faza 6)
| Tabela | Kluczowe pola |
|---|---|
| watches | id, organization_id, target_type (url/domain/company/product/price/document/rss/social/onion), target_ref, schedule, provider_id, cost_per_run, status, last_run_at, next_run_at |
| alerts | id, watch_id, organization_id, change_type, diff jsonb, classification, dedupe_key (unique per watch), status, created_at |
| onion_sources | id, url (onion), title, category, classification, first_seen_at, last_checked_at, status, provenance | bez treści nielegalnej; tylko metadane publicznych źródeł |
| social_accounts | id, organization_id, platform, external_id, scopes, token_ciphertext, status, last_sync_at |
| social_drafts | id, organization_id, account_id, content, status (draft/approved/sent/rejected), approved_by, sent_at | ASSIST |

### 2.7 System (Faza 2–7)
| Tabela | Kluczowe pola |
|---|---|
| audit_logs | id, organization_id, user_id, actor_type (user/agent/system), action, entity_type, entity_id, metadata jsonb (bez sekretów/treści prywatnej), ip_hash, created_at | append-only |
| experiments | id, name, hypothesis, config jsonb, status, results jsonb, cost, risk, rollback_plan, approved_by | controlled learning |
| jobs | id, type, payload jsonb, status, priority, run_after, lease_expires_at, attempts, last_error, idempotency_key (unique) |
| usage_events | id, organization_id, kind (search/model/fetch), provider_id, quantity, cost, currency, created_at |
| sync_changes | id, organization_id, user_id, entity_type, entity_id, version, change jsonb, created_at | foreground sync PWA |

## 3. Klucze, indeksy, constraints

- FK z `ON DELETE` świadomie: dane tenantowe `CASCADE` przy twardym usunięciu organizacji (po retencji), audyt `SET NULL`/anonimizacja.
- Unique: users.email, sessions.token_hash, providers.code, memberships(org,user), jobs.idempotency_key, alerts(watch_id,dedupe_key), search_results(search_id,canonical_url) — dedupe w obrębie wyszukiwania.
- Indeksy: (organization_id, created_at desc) na listach; (mission_id, status) tasks; (status, run_after, priority) jobs; GIN na FTS (memories, documents, search_results); indeks wektorowy pgvector dopiero po pomiarze (przy małej skali exact search wystarcza); trigram na entities.name.
- Check constraints: statusy jako enumy/CHECK, kwoty ≥ 0, `cost_spent ≤ budget` egzekwowane transakcyjnie w aplikacji + constraint pomocniczy, daty spójne (finished_at ≥ created_at).
- Composite FK tenantowe tam, gdzie dziecko i rodzic mają organization_id (zapobiega cross-tenant powiązaniom na poziomie bazy) — wzorzec znany z SALDO.

## 4. Tenant isolation i RLS — decyzja

**Decyzja blueprintu:** izolacja przede wszystkim w warstwie aplikacji (każde zapytanie z `organization_id` z sesji, nigdy z body) + composite FK + testy cross-tenant. **RLS włączamy w Fazie 7 (hardening) dla tabel najbardziej wrażliwych** (memories, documents, connectors, social_accounts), jeśli benchmark pokaże akceptowalny koszt — albo wcześniej, jeśli pojawi się wielu tenantów produkcyjnych. Uzasadnienie: RLS od dnia 1 przy jednym deweloperze spowalnia migracje i debugowanie; brak RLS bez testów izolacji byłby natomiast niedopuszczalny — testy cross-tenant są bramką Fazy 2. Decyzja do potwierdzenia przez właściciela przy zatwierdzeniu blueprintu (nie blokuje Fazy 2).

## 5. Embeddingi i FTS

FTS PostgreSQL (konfiguracja PL/EN — do weryfikacji jakości dla polskiego w Fazie 5; alternatywa: trigram + normalizacja). Embeddingi: model wybierany przez router; prywatne treści tylko do providerów z DPA albo lokalnie ([SECURITY](RADAR_SECURITY.md)). Zmiana modelu embeddingów = nowa kolumna/tabela wersjonowana + reindeksacja w tle, nie nadpisanie.

## 6. Kolejka zadań, idempotencja, audyt

Jobs: claim przez `FOR UPDATE SKIP LOCKED`, lease z heartbeat, max attempts z backoff, dead-letter ze statusem i powodem widocznym w Control Center. Idempotency: klucz klienta dla POST tworzących misje/operacje zewnętrzne; webhooki deduplikowane po ID zdarzenia providera. Audyt: append-only, hash-chain rozważany w Fazie 7 (wzorzec z SALDO), metadane bez sekretów i bez treści prywatnej.

## 7. Retencja, eksport, usuwanie

| Dane | Retencja (propozycja, do zatwierdzenia z polityką prywatności) |
|---|---|
| sesje wygasłe | usuwane po 30 dniach |
| historia przeglądania | użytkownik kasuje; auto-retencja konfigurowalna |
| wyniki search / źródła | wg projektu; hash i metadane dłużej niż pełna treść |
| model_calls / usage | metadane kosztowe 24 mies. (rozliczenia), bez promptów |
| audit_logs | 24 mies., potem anonimizacja |
| memories | retention_until per wpis; eksport i usunięcie na żądanie |
| konto/organizacja | eksport ZIP (dane + dokumenty + manifest checksum), usunięcie z okresem karencji i undo, legal hold tylko gdy podstawa prawna |

Eksport/usunięcie działają też w trybie read-only (np. brak płatności — cennik RADAR nieustalony, D10; zasada: danych nie kasujemy za brak płatności).

## 8. Migracje, backup, recovery

Migracje wersjonowane w repo, forward-only w produkcji, test migracji na kopii schematu w CI, seed tylko danych systemowych (role, agenci, providerzy z datą weryfikacji) — zero fikcyjnych danych produkcyjnych. Backup: codzienny dump logiczny szyfrowany do R2 (10 GB-month free — retencja kopii liczona pod limit) + test restore w Fazie 7 i okresowo; PITR/WAL tylko jeśli budżet dysku (200 GB łącznie) i ops na to pozwolą — decyzja Faza 7. Recovery runbook w [INFRASTRUCTURE](RADAR_INFRASTRUCTURE.md).

## 9. Ograniczenia

- 12 GB RAM: Postgres współdzieli host z API/workerem; `shared_buffers` i work_mem stroimy pomiarami, nie poradnikami.
- pgvector na tej skali: setki tysięcy embeddingów OK, miliony wymagają osobnej decyzji infrastrukturalnej.
- Treść źródeł trzymamy oszczędnie (fragment + hash + ewentualnie plik w R2), z poszanowaniem praw autorskich i ToS providerów — zakaz storage u części providerów (np. następcy Bing) respektujemy w adapterze.
