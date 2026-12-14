# RADAR AUTONOMY AUDIT — Etap 1 (audyt) + Etap 2 (projekt docelowy) + Etap 3 (CORE ENGINE)

Status: dokument audytowo-projektowy do master promptu „RADAR: Autonomiczny silnik
inteligencji, workflow i uczenia agentów" (2026-12-14). Etap 1 i 2 = ten dokument.
Etap 3 (CORE ENGINE) jest zaimplementowany w kodzie równolegle z tym dokumentem
(migracja 0004, maszyna stanów, szablony, checkpoint/resume, retry, równoległość,
branching, replay, priorytety, tryby routera, metryki) i opisany w §9.
Dokument nie zastępuje blueprintu z Fazy 1 (`docs/RADAR_*.md`) — tam, gdzie
występuje sprzeczność, ten dokument ją nazywa i wskazuje rozstrzygnięcie (§6).

---

## ETAP 1 — AUDYT

### 1. Mapa architektury i zależności (stan zweryfikowany z kodu, 2026-12-14)

Monorepo pnpm + TypeScript strict, brak katalogu `.git` lokalnie (push odbywa
się snapshotami przez integrację GitHub; stan zdalny: blueprint 98883c1,
Foundation 4846631, NEXUS d1e3ada).

| Warstwa | Moduły | Zależności |
|---|---|---|
| `apps/web` | React+Vite PWA (Workbox), Home, Missions, Agents, Security, Auth | `@radar/ui`, `@radar/i18n`, API `/v1` (cookie+CSRF) |
| `apps/api` | Fastify modular monolith: `identity`, `projects`, `searches`, `missions`, `registry/system`, `nexus` | `@radar/contracts`, `@radar/domain`, `@radar/agents`, PostgreSQL (pg) |
| `apps/worker` | Kolejka jobs w PostgreSQL: claim `FOR UPDATE SKIP LOCKED`, lease, heartbeat, recovery lease, dead-letter | `@radar/agents` (engine), PostgreSQL |
| `packages/contracts` | Kontrakty Zod + OpenAPI generowane z kontraktów | `zod` |
| `packages/domain` | scrypt, TOTP RFC 6238, tokeny sesji, AES-256-GCM, statusy i maszyny stanów, błędy API | node crypto |
| `packages/agents` | Kontrakty agentów, planner regułowy PL/EN, ModelRouter, silnik misji (`engine.ts`) | `zod`, PostgreSQL przez strukturalny `SqlExecutor` |
| `packages/ui`, `packages/i18n` | Design system Obsidian/Pearl, PL/EN | React |
| `infra/` | docker-compose (PostgreSQL+pgvector; Redis jako profil, domyślnie wyłączony), Dockerfile ×3, nginx | niezweryfikowane uruchomieniowo (brak Dockera na maszynie deweloperskiej) |

Przepływ misji: UI → `POST /v1/missions` (plan regułowy od razu, provenance
`rule_based`, opcjonalne wzbogacenie modelem) → `approve-plan` → `start`
(job `mission.run` w kolejce PG) → worker → `runMission` (silnik w
`packages/agents`) → kroki local/provider/external_draft → raport na rekordzie
misji → SSE (polling 400 ms) do UI.

Źródło prawdy: PostgreSQL (migracje 0001–0003; od Etapu 3 także 0004).
Brak Redis, brak Qdrant, brak Cloudflare w runtime (patrz §6a).

### 2. Istniejące funkcje (zweryfikowane testami: 75 testów + 41 kroków e2e przed Etapem 3)

- Auth: scrypt, sesje z hashowanymi tokenami, TOTP MFA + kody odzyskiwania,
  anti-enumeration, rate limiting, CSRF double-submit, nagłówki bezpieczeństwa.
- Tenant isolation: composite FK `(organization_id, project_id)`, testy cross-tenant.
- Rejestr providerów z uczciwymi statusami (`disabled`/`manual_capture`),
  searches tylko zapis zapytań (wyniki = Faza 4 wg blueprintu).
- NEXUS: 17 kontraktów agentów (allowlisty narzędzi, zakazane uprawnienia
  odrzucane przy rejestracji), planner deterministyczny, approval gates,
  autonomia 0–5, kill switch (sprawdzany przy starcie i między krokami),
  controlled learning (propozycje strategii planowania + wersjonowanie + rollback).
- ModelRouter: OpenRouter + adapter OpenAI-compatible (BYOK), katalog dynamiczny
  z cache TTL (brak hardkodowanych ID), FREE-FIRST → VALIDATION → CRITIC →
  PREMIUM, budżet egzekwowany przed płatnym wywołaniem, ledger wyłącznie
  metadane (bez treści promptów), circuit breaker, dane confidential nigdy do
  modeli free. Bez kluczy: `unconfigured`, misje działają bez AI.
- Kolejka jobs: claim SKIP LOCKED, lease+heartbeat, recovery po utracie lease,
  dead-letter po `max_attempts`, kooperatywne anulowanie.

### 3. Dług techniczny i luki względem nowego master promptu

| # | Luka / dług | Stan przed Etapem 3 | Rozstrzygnięcie |
|---|---|---|---|
| G1 | Silnik misji sekwencyjny (po 1 kroku, `LIMIT 1`), brak `depends_on` i branchingu | kroki zawsze liniowe | Etap 3: `depends_on`, execution równoległe (limit współbieżności), warunki `condition` |
| G2 | Brak retry per krok w silniku; jobs miały stały `run_after +30 s` | błąd kroku = koniec misji | Etap 3: polityka retry per krok (backoff+jitter, klasyfikacja błędów), jobs: backoff wykładniczy |
| G3 | Brak workflow templates i wersjonowania planów innych niż strategia | plan tylko z plannera | Etap 3: tabela `workflow_templates`, misja zachowuje `template_key+version` |
| G4 | Brak formalnej maszyny stanów egzekwowanej w jednym miejscu | mapa przejść istniała w `domain`, ale trasy/engine ustawiały statusy częściowo ad hoc | Etap 3: `assertMissionTransition`/`assertTaskTransition` w `@radar/domain`, używane przez silnik i API; nielegalne przejście = błąd + test |
| G5 | Brak pause/resume jako operacji API i brak replay | resume istniał tylko jako wznowienie `start` z `paused` | Etap 3: `POST /missions/:id/pause|resume|replay`, tabela `mission_runs` |
| G6 | Brak priorytetu misji (jobs miały priorytet, misje nie) | kolejka FIFO wg czasu | Etap 3: `missions.priority`, `PATCH /missions/:id/priority`, job dziedziczy priorytet |
| G7 | Router bez trybów kosztowych z promptu §7 | jedna strategia FREE-FIRST | Etap 3: tryby `ZERO_COST` (domyślny) / `EMERGENCY` / `AUTONOMOUS_BUDGET`, budżet płatny domyślnie 0 USD (§6b) |
| G8 | Roster agentów niepełny względem promptu §5 | 17 kontraktów | Etap 3: + DATA, SOURCE, DUPLICATE, REPORT, MONITOR (22); MUSE = mapowanie, nie nowy kontrakt (§6d) |
| G9 | Audyt bez łańcucha hashy; brak korelacji zdarzeń workflow | `audit_logs` append-only, bez hash-chain i bez eventów kroków | Etap 3: strukturalne eventy workflow w `audit_logs` z `correlation_id` misji; hash-chain = etap hardeningu (§5, wzorzec S13) |
| G10 | Brak metryk silnika i OpenTelemetry | tylko logi procesów | Etap 3: `GET /v1/engine/metrics` liczony z bazy; OTEL = hardening, nie deklarujemy go jako wdrożonego |
| G11 | Pamięć warstwowa i Failure Memory nie istnieją | tylko pamięć misji (raport) + strategie planowania | Projekt §7.3–7.4; implementacja = Etap 4 (learning) i Etap 5 (knowledge) |
| G12 | Provenance twierdzeń i weryfikacja źródeł nie istnieją | VERIFY/CRITIC = szkielety deterministyczne, raporty bez cytowań | Etap 5; do tego czasu raporty mają `citations: []` i status `unverified` — uczciwie |
| G13 | Monitoring (WATCH) nie istnieje | kontrakt `planned` | Etap 5 wg promptu (Intelligence) / Faza 6 blueprintu |
| G14 | Brak SDK/webhooków pod przyszłą wtyczkę | API REST + OpenAPI | ZAMKNIĘTE w Etapie 8 (§7.6): klucze API + scopes, powierzchnie /v1/integration/*, webhooki HMAC, SDK packages/sdk |
| G15 | SSE na pollingu 400 ms; lint = typecheck (brak ESLint); compose niezweryfikowany; RLS odłożone; `ci.yml` tylko lokalnie (brak Workflows permission w integracji GitHub) | znane z Faz 2–3 | Bez zmian w Etapie 3; pozycje hardeningu (§8) |

### 4. Analiza SALDO (tylko odczyt; `~/workspace/saldo`, docs + `src/domain`)

Przeanalizowano: `docs/COLLECTIVE.md`, `docs/COLLECTIVE_LEARNING.md`,
`docs/AUTONOMY_PCAFE.md`, `docs/AUTONOMY_SCALING.md`, `docs/AI_ROUTER.md`,
`src/domain/agents.ts`, `redteam.ts`, `scheduler.ts`, `experiences.ts`,
`autonomy.ts`, `ai.ts`, `audit.ts`. Nie skopiowano kodu, danych ani sekretów;
poniżej klasyfikacja **wzorców** wg skali z promptu:
1 = zachować bez zmian, 2 = zachować i ulepszyć, 3 = przebudować,
4 = odrzucić, 5 = zastąpić lepszym rozwiązaniem.

| # | Wzorzec SALDO | Klasa | Uzasadnienie dla RADAR |
|---|---|---|---|
| S1 | Kolektyw agentów analitycznych + koordynator (CEO) deduplikujący ustalenia i wykrywający konflikty | 2 | RADAR ma rejestr kontraktów i planner; deduplikacja/konflikty to rola DUPLICATE+CRITIC (szkielety od Etapu 3, pełna semantyka w Etapie 5). Koordynator silniejszy w RADAR, bo oparty o formalną maszynę stanów, nie o konwencję. |
| S2 | GUARDIAN: weryfikacja pakietu przed akceptacją (ponowne przeliczenie ze źródeł, firewalle, kompletność założeń), werdykt pass/warn/block | 2 | Wzorzec bramki jakości przyjmujemy dla VERIFY/SECURITY; w RADAR werdykt bramki jest częścią maszyny stanów misji (krok nie przejdzie bez werdyktu), a nie osobnym raportem. Pełne przeliczanie dopiero z danymi źródłowymi (Etap 5). |
| S3 | RED TEAM: niezależne, deterministyczne przeliczenie (sumy, bilanse, pakiety płatności) odrębnym kodem niż producent wyniku | 2 | Zasada „producent ≠ weryfikator, weryfikacja deterministyczna" obowiązuje w RADAR (CRITIC + przyszły recompute cytowań/kwot w Etapie 5). Ulepszenie: werdykty RED TEAM jako typowane statusy VERIFY z promptu §9, nie wolny tekst. |
| S4 | PCAFE: Plan → Check (pakiet dowodów) → Approve (mandat/limity) → Fetch/execute (jednorazowy token, tylko hash, powiązany z hashem zamrożonego pakietu) → Evaluate (weryfikacja w źródle; wynik niejednoznaczny = `needs_reconciliation`, wstrzymanie mandatu, brak ślepego retry) | 2 | RADAR ma już Plan/Approve (approval gates, zamrożony plan). Token jednorazowy i Execute/Evaluate wejdą dopiero z mandatami i realnymi integracjami (późniejszy etap) — w Etapie 3 krok zewnętrzny to wyłącznie draft `sent:false`. Zasada „niejednoznaczny wynik zewnętrzny ≠ retry" jest przyjęta do silnika od Etapu 3 (klasyfikacja błędów: ambiguous/permanent nie są ponawiane). |
| S5 | Scheduler: sloty czasowe w strefie Europe/Warsaw, polityka missed-slot, freshness slotu, dedupe wykryć | 3 | Dla RADAR WATCH trzeba przebudować: strefa czasowa per watch/użytkownik, nie jedna globalna; wzorzec slot+dedupe+freshness zachowujemy jako kontrakt. Implementacja = etap monitoringu. |
| S6 | Kolejka OPERATORA: zadania wewnętrzne z harmonogramami, retry/dead-letter, ślad wykonania; operacje mandatowe odrzucane na wejściu | 1 | RADAR jobs już realizują ten wzorzec (SKIP LOCKED, lease, dead-letter); Etap 3 dokłada backoff wykładniczy z jitterem i polityki retry per krok. Odrzucanie zadań spoza uprawnień = walidacja kontraktów agentów. |
| S7 | Idempotencja claim-first: unikalny klucz per organizacja, jeden aktywny wpis per podmiot (indeks częściowy), duplikat zwraca istniejącą operację | 2 | RADAR ma `idempotency_keys` dla tworzenia misji; Etap 3 rozszerza zasadę na kroki: idempotencja wykonania po `step_key` w obrębie runu (ukończony krok nigdy nie wykonuje się ponownie — checkpoint/resume/replay). |
| S8 | Pamięć doświadczeń: rekord typowany (problem, założenia, działanie, wynik przewidywany/rzeczywisty, skuteczność 0–1, koszt, źródła, status weryfikacji), zapis idempotentny per (organizacja, rodzaj, subject_key), warstwy jako widoki nad tymi samymi rekordami (krótkoterminowa / długoterminowa / błędów / skutecznych strategii) | 2 | Kluczowy wzorzec dla NEXUS LEARNING (Etap 4). RADAR przyjmuje typowanie, idempotencję zapisu i zasadę „warstwy = widoki, nie silosy" oraz izolację tenantów; schemat RADAR jest własny (failure memory z fingerprintem wg promptu §6) — projekt §7.4. |
| S9 | Self-learning: PROPOSE → REVIEW → TEST → APPROVE → DEPLOY → MONITOR → ROLLBACK, shadow mode, backtest, aktywacja parametrów tylko przez człowieka, wersjonowanie | 1 | Już zaimplementowane w RADAR dla strategii planowania (Faza 3) w tym samym kształcie bramkowym; Etap 4 rozszerza o testy regresyjne generowane z błędów i ewaluację. Bez zmian koncepcyjnych. |
| S10 | Ograniczony wpływ uczenia: priorytet ustalenia zmienia się o maks. ±15 pkt, ustalenia critical nigdy nie są obniżane/ukrywane, wpływ zawsze jawny z odwołaniami do doświadczeń | 1 | Przyjmujemy jako globalną regułę learningu RADAR: wpływ ograniczony, jawny, nigdy na bezpieczeństwo/budżety/uprawnienia. |
| S11 | AI Router SALDO: polityka danych per model z rejestrem zatwierdzeń (odniesienie do DPA), budżety per organizacja nadpisujące env, klasy zadań, fallback maks. 3 kandydatów | 2 | RADAR ma politykę per klasa danych i budżety przed wywołaniem; rejestr zatwierdzeń per model (DPA) dokładamy jako wymóg przed dopuszczeniem płatnych modeli z danymi user/confidential — projekt §7.5, implementacja z Etapem 6 routera. |
| S12 | Kill switch sprawdzany przy planowaniu i ponownie przy wykonaniu; mandaty z limitami pojedynczymi/dziennymi | 1 | Już w RADAR: kill switch blokuje start i jest sprawdzany między krokami; limity budżetowe misji/org egzekwowane przed wywołaniem modelu. |
| S13 | Audyt append-only z łańcuchem hashy (każdy wpis zobowiązuje się do hasha poprzedniego; anonimizacja jako tombstone z zachowanym łańcuchem) | 2 | RADAR `audit_logs` nie ma łańcucha — luka nazwana wprost (G9). Docelowo przyjmujemy hash-chain jako ulepszenie audytu RADAR (etap hardeningu, wymaga migracji i testu weryfikacji łańcucha); Etap 3 dokłada eventy workflow z korelacją, nie udając łańcucha. |
| S14 | Deterministyczny rdzeń obliczeń; LLM co najwyżej komentarz oznaczony `verified:false`; brak wyniku na wymyślonych liczbach (scenariusz niedostępny = raport z powodem) | 1 | Tożsame z fundamentem RADAR: planner regułowy z provenance, kroki bez providera = `blocked/no_provider`, raporty bez fikcyjnych cytowań. Bez zmian. |
| S15 | Metryki kolektywu: skuteczność agentów, dryf, scorecards, p95, wykrywanie zadań stuck | 2 | RADAR Etap 3: metryki silnika z bazy (`/v1/engine/metrics`). Scorecards agentów/modeli i dryf = Etap 4/6 (ewaluacja uczenia i benchmarki), liczony z `agent_runs`/`model_calls`, nie z deklaracji. |
| S16 | Styl monolitycznych plików domenowych (np. `agents.ts` ≈ 2 300 linii, `strategy.ts` ≈ 1 400 linii) oraz sprzężenie z Next.js i regułami podatkowymi PL | 4 | Odrzucamy dla RADAR: moduły mają pozostać małe i kontraktowe (obecny podział pakietów), stack RADAR (Fastify/Vite) jest niezależny celowo, a reguły podatkowe SALDO nie mają odpowiednika w produkcie intelligence. |

### 5. Analiza bezpieczeństwa i kosztów (skrót audytu)

Bezpieczeństwo: brak sekretów w repo (`.env` poza repo, grep czysty);
klucze modeli tylko po stronie backendu; ledger bez promptów; dane
confidential zablokowane dla modeli free; approval gates dla działań
zewnętrznych; kill switch owner-only; audyt logowań i decyzji.
Luki: brak hash-chain w audycie (S13), brak RLS (izolacja aplikacyjna +
composite FK + testy — decyzja blueprintu: RLS w hardeninigu), rate-limit
w procesie API (przy wielu instancjach do przeniesienia na edge/Redis),
brak skanowania zależności w CI (ci.yml lokalny).

Koszty: utrzymanie = 0 USD przy obecnym stanie (lokalnie, free tiery);
realne koszty zaczną się od providerów search (Etap 5) i płatnych modeli —
oba domyślnie zablokowane: search bez kluczy = brak wywołań, router
`ZERO_COST` + budżet płatny 0 USD od Etapu 3. Największe ryzyko kosztowe to
niekontrolowane retry — ograniczone politykami per krok (maks. prób, backoff,
dead-letter) i budżetem misji egzekwowanym przed wywołaniem.

### 6. Odstępstwa od nowego master promptu (nazwane wprost)

**a) Cloudflare.** Prompt chce Cloudflare jako podstawę z Queues/Workflows.
Zweryfikowane w Fazie 0/1: Workers Free = 10 ms CPU/invocation (nie udźwignie
monolitu Node), Queues Free = 10 000 operacji/dzień i retencja 24 h.
Decyzja docelowa (bez zmian): **PostgreSQL pozostaje źródłem prawdy i kolejką
silnika**; Cloudflare = edge (statyczny PWA, routing, cache, rate-limit),
R2 na pliki/wyniki oraz przyszły adapter ingress — gdy konto i plan na to
pozwolą. Interfejs kolejki w workerze jest odseparowany od silnika
(`claimJob/processOne` vs `runMission(db, …)` na strukturalnym executorze),
więc adapter Cloudflare Queues może w przyszłości przyjmować joby i wołać ten
sam silnik bez jego zmiany. Nie deklarujemy Queues/Workflows jako wdrożonych.

**b) Meta Muse Model API (Ember/Spark/Wonder) — ZWERYFIKOWANE
(aktualizacja: łącznik Muse / piramida, 2026-12-14).** Slot nie jest już
`unverified`: dokumentacja i cennik zostały zweryfikowane w oficjalnym
źródle Meta (dev.meta.ai, sprawdzone 2026-12-14) — base URL
`https://api.meta.ai/v1`, auth Bearer (env `MODEL_API_KEY`, alias
`META_MODEL_API_KEY`), endpoint Chat Completions (adapter współdzieli
abstrakcję OpenAI-compatible), trzy modele Standard z cenami:
`muse-ember-1.1` 0,07/0,002/0,35, `muse-spark-1.3` 1,25/0,15/4,25,
`muse-wonder-1.0` 4,00/0,20/20,00 USD za 1M tokenów (in/cached/out).
Adapter `meta-muse` jest kompletny (katalog = te trzy zweryfikowane
modele, circuit breaker, ledger bez promptów); warianty `*-contributor`
są zablokowane w kodzie (trenują na treści) i nigdy nie trafiają do
katalogu ani wyboru. Pozostałe blokady są właścicielskie, nie techniczne:
**brak klucza API i billingu** (bez klucza adapter jest uczciwie
`unconfigured` i nigdy nie wywoływany), **brak decyzji DPA/polityk per
model** (seed polityk pusty — jak reszta katalogu) oraz **budżet płatny
0 USD** (wywołania Muse są płatne: blokada `blocked_budget`/
`paid_budget_zero`, w trybie ZERO_COST modele niedostępne). Projekt:
`~/workspace/proactivity/radar-muse-piramida-2026-12-14/PIRAMIDA-MUSE.md`;
opis implementacji: §7.7.

**c) Qdrant.** Odrzucony/odłożony: pgvector działa w obecnej skali (jeden
tenantowy wolumen wiedzy, Etap 5 dopiero buduje Knowledge). Interfejs
wyszukiwania wektorowego projektujemy niezależnie od dostawcy (§7.3), więc
wymiana pgvector → Qdrant przy większej skali nie zmienia kontraktów.

**d) Roster agentów.** Prompt §5 dodaje MUSE, DATA, SOURCE, DUPLICATE,
REPORT, MONITOR i nazywa RESEARCH rolę dotychczasowego DEEP_RESEARCH.
Nie łamiemy istniejących 17 kontraktów ani ich ID:
- `MUSE` (koordynator) = funkcja istniejącego `ORCHESTRATOR` + plannera —
  mapowanie nazw, nie nowy kontrakt (decyzja w §7.2);
- `RESEARCH` = alias wyświetlany roli `DEEP_RESEARCH` (ID stabilne);
- nowe kontrakty od Etapu 3: `DATA` (planned, Etap 5), `SOURCE` (skeleton —
  deterministyczna ocena provenance), `DUPLICATE` (skeleton — deterministyczna
  deduplikacja wyników kroków), `REPORT` (skeleton — deterministyczne
  składanie sekcji raportu), `MONITOR` (planned, etap monitoringu).
Łącznie 22 kontrakty; testy liczące kontrakty zaktualizowano 17 → 22.
Żaden nowy agent nie udaje wykonania providerowego: kroki providerowe nowych
ról kończą się `blocked/no_provider` jak pozostałe.

**e) Pozostałe sprzeczności z blueprintem Fazy 1.** Blueprint nazywa fazy
4–6 kolejno SEARCH / KNOWLEDGE+VERIFY / WATCH+SOCIAL+ONION; nowy prompt
porządkuje etapy inaczej (4 LEARNING, 5 INTELLIGENCE, 6 ROUTER, 7 PWA,
8 INTEGRATION, 9 QA). Rozstrzygnięcie: numeracja etapów nowego promptu
obowiązuje dla prac od tego dokumentu; mapowanie treści jest zachowane
(learning przed intelligence, bo silnik uczenia potrzebuje failure memory
zanim raporty zaczną z niej korzystać). Blueprint pozostaje ważny w warstwie
kontraktów i decyzji ADR; ten dokument go uzupełnia, nie unieważnia.

---

## ETAP 2 — PROJEKT DOCELOWY

### 7.1 Workflow Engine (serce systemu)

Encje: `missions` (cel, właściciel, status, plan, priorytet, budżet, szablon),
`tasks` (kroki: `step_key`, agent, `depends_on`, `condition`, polityka retry,
status, output jako checkpoint), `mission_runs` (przebiegi: initial/resume/
replay, `from_step_key`, powód), `jobs` (transport wykonawczy w PG).

Semantyka (wdrożona w Etapie 3):
- maszyna stanów misji i kroków egzekwowana w jednym miejscu
  (`@radar/domain`: `MISSION_TRANSITIONS`, `TASK_TRANSITIONS`, asserty);
- checkpoint = zapisany output kroku przed przejściem dalej; wznowienie po
  utracie lease resetuje kroki `running` → `queued`, ukończone kroki nigdy
  nie wykonują się ponownie (idempotencja po `step_key` w obrębie misji);
- retry per krok: `max_attempts`, backoff wykładniczy z jitterem, klasyfikacja
  błędów retryable (timeout, transient, 429/5xx) vs non-retryable (walidacja,
  permanent, ambiguous) — po wyczerpaniu krok = `dead` (dead-letter) z powodem,
  misja kończy się `failed` z raportem wymieniającym martwy krok;
- równoległość: kroki gotowe (wszystkie `depends_on` terminalne) wykonywane
  równolegle do limitu współbieżności silnika (domyślnie 3);
- branching: `condition { step_key, outcome_in[] }` — niespełniony warunek =
  krok `skipped` z powodem zapisanym w audycie (`workflow.condition_skipped`);
- approval gates bez zmian: krok `requires_approval` nie wykona się bez decyzji;
- replay: nowy `mission_run` od wybranego kroku; kroki przed checkpointem
  zachowują wyniki, kroki od checkpointu resetowane i wykonywane ponownie;
- obserwowalność: eventy `workflow.*` w `audit_logs` z
  `metadata.correlation_id = mission_id`; metryki silnika z bazy;
  OpenTelemetry = etap hardeningu (projektowane span-y: `mission.run`,
  `step.execute`, `model.chat` — nie wdrożone, nie deklarowane).

### 7.2 Model agentów (rozszerzony)

22 kontrakty (po Etapie 3). Mapowanie prompt §5 → RADAR:
MUSE → ORCHESTRATOR+PLANNER (funkcja), ORCHESTRATOR → ORCHESTRATOR,
PLANNER → PLANNER, SEARCH → SEARCH, WEB → WEB, SOCIAL → SOCIAL,
MARKET → MARKET, BUSINESS → BUSINESS, DATA → DATA (nowy), RESEARCH →
DEEP_RESEARCH (alias), VERIFY → VERIFY, SOURCE → SOURCE (nowy),
DUPLICATE → DUPLICATE (nowy), CRITIC → CRITIC, SECURITY → SECURITY,
MEMORY → MEMORY, LEARNING → LEARNING, REPORT → REPORT (nowy),
MONITOR → MONITOR (nowy) + WATCH (monitoring zmian, kontrakt istniejący).
Każdy kontrakt: rola, uprawnienia z allowlisty, schematy I/O, limity
czasu/kosztu/iteracji, kryteria sukcesu, status runtime uczciwy
(active/skeleton/planned). Agenci nie rozszerzają własnych uprawnień —
walidacja kontraktu przy rejestracji (bez zmian).

### 7.3 Pamięć warstwowa (projekt; implementacja Etap 4–5)

Warstwy z promptu §6 mapują się na: Agent Memory (`agent_runs` + scorecards),
Task Memory (checkpointy `tasks`), Workflow Memory (`mission_runs` + raporty),
Project Memory (rekordy Knowledge per projekt — Etap 5), Global Engineering
Memory (tylko zanonimizowane wzorce inżynieryjne, bez danych tenantów),
Failure Memory (Etap 4), Strategy Memory (`planning_strategies` — istnieje),
User Feedback Memory (decyzje approvali i oceny raportów — Etap 4/5).
Zasady: warstwy = widoki/zapytania nad typowanymi rekordami, nie silosy (S8);
dane projektowe izolowane per organizacja; do wiedzy globalnej nie trafiają
dane użytkownika. Wyszukiwanie wektorowe: interfejs `VectorSearch`
(embed/query/similarity) niezależny od dostawcy, implementacja pgvector;
Qdrant tylko przy udowodnionej skali (§6c).

### 7.4 Learning Engine (projekt; implementacja Etap 4)

Cykl z promptu §6 (wykrycie → klasyfikacja → odtworzenie → kontekst →
przyczyna → hipotezy → ocena → wybór → weryfikacja niezależna → test →
test regresyjny → zapis → ocena strategii → aktualizacja rekomendacji →
ponowna ewaluacja) na rekordach Failure Memory: fingerprint, opis, kontekst,
przyczyna, środowisko, wersje, model/agent, próby skuteczne i nieskuteczne,
rozwiązanie, dowody, test regresyjny, koszt, czas, pewność.
Reguły twarde: strategia odrzucona w porównywalnych warunkach nie jest
powtarzana bez uzasadnienia (konsultacja Failure Memory przy planowaniu);
zmiany krytyczne (bezpieczeństwo, uprawnienia, budżety, zasady approvali)
nigdy nie są stosowane automatycznie — tylko propozycje wg bramki S9;
wpływ uczenia ograniczony i jawny (S10). Ewaluacja: powtórzone błędy,
skuteczność agentów/modeli, fałszywe hipotezy, regresje, koszt/czas/iteracje.

### 7.5 Model Router (projekt + tryby wdrożone w Etapie 3)

Tryby: `ZERO_COST` (domyślny: wyłącznie modele potwierdzone jako free
z katalogu dostawcy; płatny fallback zablokowany; brak dostępności =
retry/zmiana darmowego modelu/wstrzymanie), `EMERGENCY` (OpenRouter first,
płatny adapter awaryjny tylko w granicach zatwierdzonego budżetu),
`AUTONOMOUS_BUDGET` (free jako podstawa, płatne w limicie; najwyższy tier
tylko po osobnej zgodzie — egzekwowane polem budżetu i trybu, nie UI).
Budżet płatny: `organization_settings.paid_budget_usd`, domyślnie 0;
egzekwowanie w backendzie routera (blokada przed wywołaniem + ledger z trybem).
Płatny adapter `meta-muse`: kontrakt zweryfikowany (dev.meta.ai),
`unconfigured` do czasu dodania klucza przez właściciela (§6b, §7.7).
Przed dopuszczeniem płatnego modelu do danych `user`/`confidential` wymagany
wpis w rejestrze zatwierdzeń polityki per model (S11) — Etap 6.

### 7.6 Kontrakty integracyjne pod przyszłą wtyczkę (projekt; implementacja Etap 8)

Stabilne powierzchnie (osobny produkt w przyszłości, bez wspólnej bazy):
Workflow API (`POST /v1/missions`, statusy, replay), Agent API
(`/v1/agents` kontrakty), Task API (kroki misji), Memory API, Knowledge API,
Verification API, Event API (SSE + przyszłe webhooki `mission.completed`,
`approval.required`, `watch.changed` z podpisem HMAC i idempotencją dostaw),
Connector SDK (kontrakt providera: katalog, limity, statusy uczciwe),
Authentication SDK (sesje/OAuth per aplikacja), Audit API.
Każda aplikacja kliencka: własna organizacja/przestrzeń danych i uprawnienia;
brak automatycznego dostępu do całej pamięci RADAR — udostępnianie wyłącznie
przez zakresy (scopes) zatwierdzone przez właściciela danych.

**Etap 8 ZREALIZOWANY** (lokalnie, bez pushu; szczegóły: `docs/INTEGRATION.md`):

- Migracja 0009: `integration_apps`, `api_keys` (tylko hash SHA-256 +
  prefiks, jak tokeny sesji), `integration_events` (dedupe_key UNIQUE),
  `webhooks` (sekret tylko jako ciphertext AES-256-GCM), `webhook_deliveries`
  (UNIQUE(webhook, event) — dokładnie jedna dostawa per subskrypcja);
  izolacja tenantowa composite FK jak w reszcie schematu.
- Powierzchnie integracyjne `/v1/integration/*` (Bearer = klucz API,
  osobna ścieżka od sesji): Workflow (lista + tworzenie misji-szkicu z
  planem deterministycznym i wymaganym Idempotency-Key; approval/start
  zostają przy użytkowniku), Task, Verification, Agent (tylko odczyt),
  Search, Knowledge (tylko własna organizacja), Watch, Usage (sumy bez
  budżetów), Event (kursor), Audit (tylko własna organizacja). Scopes per
  zasób (read/write rozdzielnie); brak scope = 403 `insufficient_scope`.
- Ogrodzenie middleware: klucz API poza `/v1/integration/*` = 403
  `api_key_surface_forbidden` — powierzchnie wrażliwe (ustawienia org,
  polityki modeli, budżety, approvale, zarządzanie kluczami) nie mają
  żadnego scope i są dla kluczy nieosiągalne; udowodnione testem.
  Cross-tenant: klucz org A nie widzi danych org B (lista pusta, cudzy
  identyfikator = 404). Revoke/wygaśnięcie/wyłączenie aplikacji działają
  natychmiast (401); rate limit per klucz; audyt użycia (last_used_at,
  usage_count).
- Webhooki wychodzące: emisja w workerze (mission.completed/failed,
  approval.required, watch.alert), dostawa jobem `webhook.deliver` na
  istniejącej kolejce PG (retry z backoffem kolejki, dead-letter po 5
  próbach), podpis HMAC-SHA256 (`X-Radar-Signature`, timestamp, delivery
  id), SSRF jak web-fetch Etapu 5 (blokada IP prywatnych po resolve,
  brak podążania za redirectami), statusy dostaw w API. Test z lokalnym
  serwerem HTTP: podpis się weryfikuje, 500 → retry, po limicie
  dead-letter, dokładnie jedna dostawa per subskrypcja.
- SDK `packages/sdk`: klient TS bez zależności runtime (fetch +
  WebCrypto), powierzchnie powyżej, paginacja kursorowa, błędy typowane
  `RadarApiError`, helper weryfikacji podpisu webhooka, README/przykłady
  w INTEGRATION.md, testy jednostkowe na mock fetch. Bez publikacji npm.
- UI: sekcja Integracje — zarządzanie aplikacjami/kluczami (scopes,
  sekret raz z ostrzeżeniem, prefiks/status/ostatnie użycie, revoke)
  i webhookami (subskrypcje, statusy dostaw). Bez nowych sekcji nawigacji.

Świadomie NIE zrobiono w Etapie 8: osobna wtyczka/produkt uniwersalny
(nie istnieje — są tylko kontrakty), OAuth dla aplikacji (tylko klucze
API; w kodzie nie ma wzorca OAuth dla aplikacji), bezpośrednia integracja
z SALDO lub jakimkolwiek produktem (RADAR od niczego nie zależy; brak
wspólnej bazy), dostęp kluczy do approvali/startu misji/budżetów/polityk
(z założenia, nie z przeoczenia), wzbogacanie planu modelem na ścieżce
klucza API (plan pozostaje rule_based).

### 7.7 Łącznik Muse — piramida agentów z nauką na błędach (wdrożone po Etapie 7)

Adapter `meta-muse` (Meta Model API, kontrakt §6b) + piramida tierów
(`packages/agents/src/pyramid.ts`, dane w kontraktach agentów — bez migracji,
tier jest daną kodu, nie bazy):

| Tier | Model | Agenci |
|---|---|---|
| worker | `muse-ember-1.1` | SEARCH, WEB, SOCIAL, BUSINESS, MARKET, PRICE, DATA, DOCUMENTS, VISION, DUPLICATE, WATCH, MONITOR |
| supervisor | `muse-spark-1.3` | VERIFY, SOURCE, DEEP_RESEARCH, REPORT, MEMORY, LEARNING, SECURITY |
| coordinator | `muse-wonder-1.0` | ORCHESTRATOR, PLANNER, CRITIC |

Reguły: (1) wywołanie jest obsługiwane modelem tieru agenta; (2) błąd /
niska pewność eskaluje następną próbę o tier wyżej — eskalacja jest
odnotowywana jako próba rozwiązania w Failure Memory i NIGDY nie omija
paid gate, budżetów ani polityk per model (bramki stosują się ponownie);
(3) producent ≠ weryfikator — wywołanie VERIFY/CRITIC nie może użyć
modelu, który wyprodukował wynik, ani modelu z tieru ≤ tieru producenta;
wynik z tieru coordinator nie ma w piramidzie uprawnionego weryfikatora
modelowego (Wonder nie weryfikuje własnego raportu) — zostaje weryfikacja
deterministyczna lub człowiek; (4) modele `*-contributor` zablokowane
w kodzie globalnie (katalog, wybór, benchmark, bezpośredni chat adaptera).

Sprzężenie z Failure Memory (Etap 4): porażka wywołania modelu (błąd
providera, timeout, odrzucenie weryfikacji) trafia do Failure Memory
z fingerprintem obejmującym provider/model/tier (wartości, nie tylko
nazwy kluczy kontekstu), kontekst sanityzowany, bez treści promptów.
Anty-powtórka działa też na błędy modeli: ten sam błąd modelu po
≥2 nieskutecznych próbach blokuje kolejne wywołanie (ledger
`blocked_policy`/`anti_repeat`) do czasu uzasadnienia retry przez
użytkownika; wywołania SECURITY są zwolnione jak kroki SECURITY.
Polityki per model (Etap 6): trzy modele Muse to osobne wpisy rejestru —
seed pusty (brak zatwierdzonych), confidential wymaga approved + DPA.

Stan uczciwy: bez klucza właściciela adapter jest `unconfigured` (Arena
pokazuje `verified_docs_unconfigured`), testy przechodzą na fake
adapterze HTTP; żadne płatne wywołanie nie zostało wykonane.

### 7.8 Audyt Etapu 8 i uzupełnienie braków (poaudytowe, lokalnie bez pushu)

Niezależny audyt kodu Etapu 8 (nie deklaracji): baseline przed zmianami
226 testów + 4 skip, e2e 96 kroków, `ALL LOCAL CHECKS PASSED`. Po
naprawach: **238 testów + 4 skip, e2e 97 kroków, build i typecheck
zielone**.

Zweryfikowane jako poprawne (z dowodami w kodzie/testach):

- **Sekrety kluczy**: sekret wraca wyłącznie w odpowiedzi tworzenia;
  w bazie tylko hash SHA-256 + prefiks; audyt tworzenia zawiera prefiks
  i scopes, nigdy sekret; listy używają DTO bez hasha; nic nie loguje
  nagłówka Authorization. Sekret webhooka: tylko ciphertext AES-256-GCM,
  pokazywany raz, nieobecny w listach/payloadach (test).
- **Ogrodzenie powierzchni**: jeden globalny hook `preHandler`
  rejestrowany w `buildApp` PRZED wszystkimi modułami; pełny inwentarz
  tras (~127 rejestracji) — kluczem osiągalne jest wyłącznie 13 tras
  `/v1/integration/*`; żadna trasa nie jest rejestrowana poza
  `buildApp`. Test audytowy rozszerzono do 32 tras wrażliwych (GET+POST).
- **Rate limit**: licznik w `requireApiKey` jest w pełni synchroniczny
  (brak `await` między odczytem a inkrementacją) — atomowy w obrębie
  procesu Node; test równoległy na granicy: limit 3, 5 równoległych
  wywołań → dokładnie 3×200 i 2×429. Zastrzeżenie uczciwe: licznik jest
  per proces (jak circuit breaker z Etapu 6) — wiele replik API
  mnożyłoby efektywny limit; przeniesienie do bazy to osobna decyzja.
- **Wygaśnięcie/revoke/wyłączenie aplikacji**: sprawdzane przy każdym
  wywołaniu w `requireApiKey` (testy: revoke, expiry, disabled app).
- **Izolacja tenantowa**: wszystkie zapytania powierzchni integracyjnych
  filtrują `organization_id` klucza; zasoby zagnieżdżone (kroki, claimy)
  przechodzą przez org-sprawdzone ładowanie misji, a claimy filtrują
  dodatkowo po organizacji. Audyt dołożył test cross-tenant dla KAŻDEJ
  powierzchni (misja/kroki/weryfikacja 404 dla obcego klucza, eventy,
  knowledge, watch, szczegóły searcha).
- **Webhooki**: podpis HMAC-SHA256 nad `timestamp + '.' + surowe body`
  dokładnie w tej postaci, w jakiej body jest wysyłane; nagłówki zgodne
  z kontraktem i helperem SDK (test SDK podpisuje konstrukcją workera
  przez node:crypto i weryfikuje helperem WebCrypto; test workera
  przelicza podpis niezależnie); okno anty-replay 300 s po stronie SDK;
  retry = backoff kolejki (5 s ×2, cap 300 s, jitter), dead-letter po
  5 próbach (test); SSRF = ten sam `assertPublicUrl` co web-fetch
  (walidacja po resolve DNS; znany, udokumentowany od Etapu 5 resztkowy
  TOCTOU bez pinningu DNS); redirecty nigdy nie podążane (3xx = porażka
  próby); payload minimalny (id/status, approval_id, watch_id/alert_id);
  fan-out tylko do webhooków własnej organizacji i aktywnej aplikacji.
  Uwaga operacyjna: dostawy oczekujące w momencie pauzy webhooka są
  oznaczane `dead` ('webhook not active'), nie czekają na wznowienie.

Znalezione luki i naprawy:

1. **[ŚREDNIA] Wyścig idempotencji** `POST /v1/integration/missions`:
   sprawdzenie replay odbywało się poza transakcją — dwa równoległe
   żądania z tym samym `Idempotency-Key` tworzyły misję, a drugie
   ginęło na PK tabeli `idempotency_keys` z błędem 500 (bez duplikatu
   misji, ale z błędem zamiast replaya). Naprawa: obsługa 23505 →
   odczyt i zwrot zapisanego replaya. Dodatkowo przestrzeń idempotencji
   była per (organizacja, twórca klucza) — dwa klucze tego samego
   admina odtwarzały sobie odpowiedzi; teraz dyskryminator endpointu
   zawiera id klucza (przestrzeń per klucz). Testy: współbieżny duplikat
   → dwa 201 z tym samym id misji i dokładnie jedna misja; drugi klucz
   z tą samą wartością nagłówka → osobna misja.
2. **[NISKA] Watch przez klucz API bez walidacji projektu**: obce
   `project_id` kończyło się 500 z FK zamiast 400 (izolację wymuszał
   composite FK — brak wycieku, zły kontrakt błędu). Naprawa: walidacja
   jak na ścieżkach misji/searcha + test (obcy projekt → 400).
3. **[NISKA] Typy SDK niekompletne** względem DTO serwera: `Mission`
   bez `plan`/`priority`/`report`, `createMission` bez
   `requires_approval`, `executeSearch` bez `provider_statuses`.
   Uzupełnione; fixture testu podpisu ujednolicona co do kształtu body
   z workerem.
4. **[LUKA G9 — WDROŻONA] Hash-chain audytu** (migracja 0010):
   kolumny `seq` (identity), `prev_hash`, `entry_hash` w `audit_logs`
   oraz tabela `audit_chain_head` z genesis. Wpis:
   `sha256(prev_hash || '|' || kanoniczna postać pól)` liczony w SQL
   (pgcrypto) w JEDNYM zapytaniu z `SELECT ... FOR UPDATE` na wierszu
   head — serializacja współbieżnych zapisów bez przebudowy wywołań.
   Wszystkie trzy miejsca zapisu audytu używają wspólnego
   `buildChainedAuditInsert` z `@radar/domain` (API `writeAudit`,
   silnik `logWorkflowEvent`, learning `recordFailure`). Weryfikacja:
   `verifyAuditChain` + endpoint operatorski
   `GET /v1/integrations/audit-chain/verify` (sesja, admin) —
   przelicza łańcuch z kolumn, sprawdza ciągłość prev_hash, zgodność
   tipa z head i wykrywa niełańcuchowe wiersze po starcie łańcucha.
   Wiersze sprzed migracji (NULL) raportowane jako `legacy_entries`,
   nie jako błąd. Testy: jednostkowe kanonizacji (kolejność kluczy,
   normalizacja jsonb), integracyjny verify na żywym łańcuchu (wpisy
   API+silnik+learning), test manipulacji (UPDATE metadata → verify
   wskazuje dokładny `broken_at_seq`; przywrócenie leczy łańcuch),
   krok e2e smoke.

Świadomie ODŁOŻONE (decyzja właściciela / większa przebudowa):

- **Budżet routera scope `user`**: ledger `model_calls` nie ma kolumny
  `user_id`, a jedyny zapis ledgeru jest we wspólnym silniku
  (`packages/agents/src/engine.ts`) używanym przez API i workera;
  kontekst użytkownika nie istnieje jednolicie na wszystkich ścieżkach
  (benchmarki/wywołania systemowe, biegi workera przypisane do
  właściciela misji). Wdrożenie = migracja ledgeru + przepięcie
  kontekstu przez silnik/router i guard — przebudowa ścieżki wywołań
  modeli, nie domknięta zmiana. Stan obecny (nazwany w kodzie nexus.ts):
  budżety `user` są raportowane w usage, nieegzekwowane w guardzie.
- **Rate limit kluczy per proces** (jak wyżej) — licznik w bazie to
  osobna decyzja architektoniczna.
- Listy knowledge/watch na powierzchni integracyjnej bez paginacji
  kursorowej (twardy cap 100) — niespójność kosmetyczna z resztą API,
  bez wpływu na bezpieczeństwo.

### 8. Plan migracji (kolejność etapów nowego promptu)

Etap 3 CORE ENGINE (ten dokument + kod) → Etap 4 LEARNING ENGINE
(Failure Memory, testy regresyjne z błędów, ewaluacja) → Etap 5 INTELLIGENCE
(providery search, provenance, VERIFY, deduplikacja semantyczna, monitoring
podstawowy) → Etap 6 MODEL ROUTER (rejestr polityk per model, benchmarki,
budżety zaawansowane) → Etap 7 PWA (sekcje: Dashboard, Deep Search,
Monitoring, Workflow, Agenci, Baza wiedzy, Raporty, Źródła, Historia,
Uczenie, Integracje, Koszty AI, Ustawienia) → Etap 8 INTEGRATION READY
(SDK, webhooki — ZREALIZOWANY, patrz §7.6) → Etap 9 QA I PRODUKCJA
(pełne testy, hash-chain audytu, RLS, OTEL, weryfikacja compose,
decyzje właściciela D1–D12 z blueprintu).
Każda migracja bazy: wersjonowana, addytywna, z testem na żywej bazie.

---

## 9. ETAP 3 — CORE ENGINE: co zaimplementowano

Szczegóły i dowody (liczby testów, kroki e2e) są w raporcie końcowym prac;
poniżej zakres rzeczowy:

1. Maszyna stanów misji/kroków w `@radar/domain` + asercje używane przez
   silnik i API; status kroku `dead` (dead-letter).
2. `workflow_templates` (migracja 0004) z walidacją definicji Zod; szablony
   systemowe `company-research` v1 (plan → policy → search → business →
   verify → dedupe → critic → report) i `market-scan` v1; misja z szablonu
   zachowuje klucz i wersję, provenance `template:<key>@<version>`.
3. Checkpointing sformalizowany + `mission_runs`; pause/resume/replay przez API.
4. Retry per krok z klasyfikacją błędów i backoffem; jobs: backoff wykładniczy.
5. Wykonanie równoległe kroków niezależnych (`depends_on`) i branching
   (`condition` → `skipped` z powodem w audycie).
6. Priorytet misji end-to-end (API → rekord → kolejka).
7. Router: tryby `ZERO_COST`/`EMERGENCY`/`AUTONOMOUS_BUDGET`, slot
   `meta-muse` unverified (stan historyczny Etapu 3 — kontrakt zweryfikowany
   i adapter wdrożony później, patrz §6b i §7.7), budżet płatny 0 domyślnie,
   ledger z trybem.
8. Nowe kontrakty agentów: DATA, SOURCE, DUPLICATE, REPORT, MONITOR (22 łącznie);
   SOURCE/DUPLICATE/REPORT mają deterministyczne szkielety lokalne.
9. Eventy workflow w `audit_logs` (korelacja = mission_id) + `GET /v1/engine/metrics`.
10. UI: szablony przy tworzeniu misji, pauza/wznów/replay, priorytet w widoku misji.

Świadomie NIE zrobiono w Etapie 3 (kolejne etapy): pełny Learning Engine
i Failure Memory (Etap 4), providery wyszukiwania i provenance twierdzeń
(Etap 5), monitoring WATCH (Etap 5), benchmarki modeli i rejestr polityk
per model (Etap 6), SDK/webhooki wtyczki (Etap 8), hash-chain audytu,
OpenTelemetry, RLS (Etap 9/hardening).

---

## 10. ETAP 9 — FINAL READINESS (część kodowa, 2026-12-14)

Zakres wyłącznie kodowy: bez deploya, bez kont, bez pusha. Pełna bramka
GO/NO-GO z podziałem KOD / WŁAŚCICIEL: docs/FINAL_READINESS.md.

1. **Walidacja środowiska**: wspólny kontrakt fail-fast dla API
   (`apps/api/src/config.ts`) i workera (nowy `apps/worker/src/config.ts`
   wydzielony z index.ts). Wymagane zmienne odmawiają startu z listą
   braków; opcjonalne (klucze providerów, VAPID, MODEL_API_KEY) są
   raportowane przy starcie jako statusy `unconfigured`/`configured`
   (`optionalIntegrationStatuses` / `workerIntegrationStatuses`), nigdy
   jako błędy. Production zaostrza: placeholderowe wartości z plików
   example (wykrywane po markerach `change-me`/`CHANGE_ME`, zerowy
   ENCRYPTION_KEY_HEX, placeholder w DATABASE_URL) odrzucane, WEB_ORIGIN
   i SEARXNG_BASE_URL muszą być https, COOKIE_SECURE=true; worker
   w production wymaga ENCRYPTION_KEY_HEX i kompletnej pary VAPID.
   GIT_SHA/APP_VERSION w env (domyślnie `dev`/`0.1.0` — bez wymyślania).
2. **Health/readiness**: `GET /healthz` (liveness, zero zależności,
   wersja+commit) i `GET /readyz` (DB + brak pending migracji; metryka
   kolejki: liczba `queued` i wiek najstarszego joba w sekundach, bez
   payloadów i danych użytkowników; 503 przy DB down lub pending
   migracjach). `/v1/health` zostaje dla kompatybilności. Nginx (web)
   proxy'uje oba endpointy, żeby smoke i LB widziały je przez origin weba.
3. **Pakiet wdrożeniowy**: jeden wieloetapowy `infra/Dockerfile`
   (wspólny build stage, targety api/worker/web — uzasadnienie w pliku;
   per-app Dockerfile z Fazy 2 zostają dla dev compose),
   `infra/docker-compose.prod.yml` (pgvector/pgvector:pg17, brak portu
   bazy na hoście, healthcheck readyz dla api, limity CPU/RAM sumujące
   się do koperty A1 2 OCPU/12 GB), `.dockerignore` (sekrety poza
   kontekstem), `.env.production.example` (33 zmienne z komentarzami,
   wyłącznie placeholdery) + wyjątek w `.gitignore`, żeby template mógł
   trafić do repo, a `.env.production` nigdy. Statyczna walidacja:
   `infra/check-deploy.py` (YAML obu compose, targety Dockerfile,
   kompletność example względem schematów zod API i workera — 29/29).
   **Docker na VM nie istnieje: pakiet niezweryfikowany uruchomieniowo** —
   pierwszy `docker compose up` należy do wdrożenia u właściciela.
4. **Backup/restore**: `infra/backup.sh` (pg_dump custom + sidecar
   SHA-256, retencja domyślnie 14, kasowanie tylko własnych dumpów
   wewnątrz BACKUP_DIR) i `infra/restore.sh` (wymaga
   RESTORE_CONFIRM=yes, weryfikuje checksum, tworzy docelową bazę gdy
   brak). Przetestowane NAPRAWDĘ: `infra/test-backup-restore.sh`
   (throwaway PG → migracje → marker → backup → restore do świeżej
   bazy → schema_migrations=10, tabele i marker obecne, retencja,
   odmowa bez potwierdzenia) → PASSED.
5. **Migracje produkcyjne**: `infra/migrate.sh` — jedna komenda
   (opcjonalny RADAR_ENV_FILE), flock przeciw współbieżnym przebiegom,
   status przed/po; re-run zweryfikowany jako no-op (`applied: (none)`).
6. **Smoke**: `infra/smoke.sh <BASE_URL> [API_URL]` — healthz, readyz,
   homepage PWA, manifest, trasa API bez auth = 401. Zweryfikowany
   przeciw lokalnie uruchomionym API + buildowi PWA (vite preview):
   5/5 PASSED.
7. **Runbooki** (`docs/runbooks/`): DEPLOY (backup → migracje → usługi →
   smoke), ROLLBACK (obraz vs baza; migracje forward-only bez `down`;
   przerwa w hash-chain po rollbacku przez 0010 nazwana wprost),
   INCIDENT (kill switch `POST /v1/security/kill-switch`, stop workera,
   weryfikacja `GET /v1/integrations/audit-chain/verify`), KEYS
   (generowanie VAPID i sekretów, klucz Muse jako trzy osobne kroki:
   klucz → budżet → polityka; skutki rotacji per sekret), STAGING
   (kroki właściciela na Oracle/Cloudflare z limitami zweryfikowanymi
   w blueprincie: A1 2 OCPU/12 GB, Workers tylko edge).

Dowody: harness `tests/e2e/run-local.sh` — **249 testów passed +
4 skipped** (baseline 238 + 4; +11 nowych Etapu 9: API config +3,
worker config +4, health/readiness integration +4), **e2e 99 kroków**
(+2 stage9: /healthz, /readyz), build i typecheck zielone.

Świadomie NIE zrobiono (poza zakresem części kodowej): deploy/staging
(konta właściciela D3), weryfikacja uruchomieniowa Dockera, OTEL, RLS,
egzekwowanie budżetu routera scope `user`, licznik rate-limit w bazie.

## 11. Zmiana planu: WSZYSTKO DARMOWO NA CLOUDFLARE (2026-12-14, etap CF-1)

Decyzja właściciela (2026-12-14 22:22 CET) zastępuje plan Oracle-origin:
**wszystko darmowo na Cloudflare** + integracje potrzebne, żeby RADAR
naprawdę pilnował całej sieci. Bez deploya (brak konta Cloudflare),
bez pusha. Pełny dokument: `docs/CLOUDFLARE_ARCHITECTURE.md`.

### Zweryfikowane limity Free (oficjalne docs CF, dostęp 2026-12-14)

Workers 100k req/dzień i **10 ms CPU/invocation**, 50 subrequestów;
D1 5M rows read / **100k rows written dziennie**, max 500 MB/baza;
KV 1k zapisów/dzień; R2 10 GB-month, egress free; Queues 10k operacji
/dzień (~3,3k dostaw), retencja 24 h; Workflows 3k kroków/dzień;
Cron Triggers 5/konto, min. 1 min; Durable Objects na Free tylko
SQLite-backed; Vectorize 5M stored / 30M queried dims/mies.; Workers
AI **10k Neuronów/dzień na konto**; Browser Run 10 min przeglądarki
/dzień; Cache Reserve NIE jest free (Tiered Cache jest); Workers Logs
od 2026-12-01: 0,5 GB/dzień, retencja 7 dni, potem ingest stop.
WebCrypto: PBKDF2 jest, **scrypt/Argon2 brak w oficjalnej tabeli
algorytmów**; oficjalnego limitu iteracji PBKDF2 CF nie publikuje.
Fetch wprost na IP jest niedozwolony; oficjalnej gwarancji blokowania
RFC-1918 przez Workers fetch NIE ma (tylko errory 1021/1024).

### Werdykt paritetu

**Paritetu z monolitem NIE da się osiągnąć na Free** — sufity są
ilościowe (zapisy D1/dzień, Neurony/dzień, kroki Workflows/dzień,
10 ms CPU). Powstaje **edycja CF**: serce monitoringu w parytecie
funkcjonalnym, reszta z nazwanymi degradacjami (brak sesji/haseł —
tylko klucze API; SSRF tylko reguły URL bez DNS; rate limit
per-isolate do czasu licznika na Durable Object; AI jako wspólna
dzienna racja konta; brak adaptera Białej Listy; Web Push wysyłka
zaprojektowana na WebCrypto, niezbudowana). Monolit Node/PG zostaje
edycją pełną i implementacją referencyjną.

### Zbudowano: apps/cloudflare/ (plaster CF-1)

Jeden Worker + D1: schemat (sources, watch_targets, snapshots, alerts,
api_keys wg Etapu 8, audit_logs z hash-chainem wg 0010 — ten sam
algorytm kanonizacji co @radar/domain; serializacja przez
UNIQUE(prev_hash) + retry zamiast FOR UPDATE), Cron */15 min →
kontrole WATCH (url/rss/krs/eli/bzp/gdelt/nbp/hackernews), API HTTP
(healthz/readyz, źródła + verify, CRUD watch, alerty, weryfikacja
łańcucha), providery na fetch Workers z zapisem health. Testy
Miniflare na lokalnych fixtures HTTP (RSS/strona/KRS): baseline →
zmiana → alert, dedupe powtórzonej tranzycji, izolacja cross-key,
tamper-detection łańcucha, reguły SSRF.

**Status testów CF-1: URUCHOMIONE I ZIELONE (2026-12-14, decyzja
właściciela: przepięcie na Miniflare v5)** — pierwotnie testy nie
zostały uruchomione (instalacja `miniflare@^4` oznaczona przez
kontrolę ryzyka). Harness przepisano na natywne API Miniflare v5
(`miniflare@5.20261208.1`, sygnatury zweryfikowane w typach pakietu
i oficjalnych docs Workers): konfiguracja `workers[].config`
(name, compatibilityDate, triggers, typowane bindingi `env` —
`{type:'d1'}` / `{type:'text', value}`, manifest z treścią modułów
inline z bundla esbuild), D1 przez `mf.getD1Database('DB')`,
migracje 0001+0002 aplikowane instrukcja po instrukcji (D1 `exec()`
wykonuje SQL linia po linii — ograniczenie harnessu, nie produktu;
produkcyjnie migracje aplikuje `wrangler d1 migrations apply`),
persystencja w świeżym katalogu tymczasowym per przebieg. Wynik:
**15/15 testów passed** (14 pierwotnych scenariuszy bez osłabienia
asercji + 1 nowy: prawdziwy dispatch zdarzenia cron przez API v5
`getWorker().scheduled()` — w v5 nie ma `mf.dispatchScheduled()`;
alternatywa HTTP to `/cdn-cgi/local/scheduled?cron=...`), dwa
przebiegi pod rząd zielone, typecheck pakietu zielony. Żadnych
błędów produktu nie wykryto — jedyna naprawa dotyczyła harnessu
(splitter migracji). Plaster CF-1 jest zweryfikowany uruchomieniowo.

### Integracje „cała sieć" — żywa weryfikacja z VM, 2026-12-14

| Integracja | Test na żywo | Status w rejestrze CF |
|---|---|---|
| GDELT 2.0 DOC API | dwie serie testów: przeważnie 429 mimo respektowania reguły 1 req/5 s (wspólne IP egress), jeden 200 z artykułami | **unstable** (adapter watch; źródło oportunistyczne, backoff) |
| NBP Web API | 200, tabela A nr 242/A/NBP/2026 | connected (adapter watch, napisany od zera wg dokumentacji) |
| Hacker News Algolia + Firebase | 200 / 200 | connected (adapter watch na Algolii) |
| Wikidata API | 200 (Q270) | connected, tylko rejestr |
| Wikipedia API | 200 | connected, tylko rejestr |
| Common Crawl (collinfo + CDX) | collinfo stabilnie 200 (CC-MAIN-2026-47); zapytania CDX: 1 sukces na 4 próby, reszta 504/timeout | **unstable**, tylko rejestr (adapter wymaga retry i timeoutu >15 s) |
| GitHub REST bez tokenu | 200, /rate_limit: core 60/h | connected, tylko rejestr |
| Sejm API /sejm/term | 200 | connected, tylko rejestr |
| dane.gov.pl 1.4 | 200 | connected, tylko rejestr |
| Open-Meteo | 200 | connected, tylko rejestr — **darmowy tier wyłącznie niekomercyjny** (<10k wywołań/dobę); komercyjny RADAR wymaga płatnego planu (decyzja właściciela) |
| EUR-Lex CELLAR SPARQL | 200 (trywialny SELECT; format tylko przez nagłówek Accept — parametr format= daje 406) | connected, tylko rejestr |
| RSSHub (rsshub.app) | 403 / przerwany transfer — wyzwanie Cloudflare z tej VM | unstable, bez adaptera |
| Cloudflare Radar API | wymaga tokenu (bez tokenu: błąd 9106); dane na licencji CC BY-NC 4.0 | unconfigured |
| Senat | api.senat.gov.pl: pusta odpowiedź (curl exit 52); brak oficjalnej dokumentacji API | brak wpisu (nie zgadujemy); ewentualnie dane.gov.pl — osobna decyzja |

Wpisy: `apps/cloudflare/migrations/0002_integrations.sql`.
