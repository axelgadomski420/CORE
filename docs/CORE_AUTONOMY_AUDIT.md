# CORE AUTONOMY AUDIT (dawniej RADAR AUTONOMY AUDIT) — Etap 1 (audyt) + Etap 2 (projekt docelowy) + Etap 3 (CORE ENGINE)

> **Rebranding 2026-12-15:** produkt nazywa się obecnie **CORE** (decyzja właściciela). Dokument powstał pod nazwą RADAR — wystąpienia „RADAR" w treści historycznej (etapy, commity, migracje) pozostają jako zapis historii.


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

### CF-2: misje jako Workflows + licznik rate-limit na Durable Object (2026-12-14)

Drugi plaster edycji CF, lokalnie, bez pusha/deploya. Szczegóły:
`docs/CLOUDFLARE_ARCHITECTURE.md` §6.

**Workflows — decyzja z dowodami: PRAWDZIWE, także lokalnie.**
Zainstalowane `miniflare@5.20261208.1` zawiera pełny silnik Workflows
(typy pakietu: usługa silnika, `getWorkflowExporters`, introspekcja
instancji); oficjalne docs potwierdzają wsparcie lokalne oraz
buforowanie eventów wysłanych przed `waitForEvent` (dostawa przy
dojściu do waita — brak wyścigu przy approval). Spike (DO RPC +
dwukrokowy Workflow do statusu `complete`) przeszedł przed pisaniem
kodu, a cała suita jedzie na prawdziwym bindingu: tworzenie misji
zwraca `executor: 'workflow'`, approval wznawia instancję przez
`sendEvent`. Abstrakcja executora istnieje (`src/executor.ts`) —
executor in-process napędza ten sam silnik wyłącznie przy braku
bindingu (konteksty unit-testowe), ma własny test i jest jawnie
raportowany w odpowiedzi tworzenia misji.

**Zbudowano:** migracja `0003_missions.sql` (workflow_templates z
seedami company-research/market-scan jako DANE — verbatim z migracji
0004 monolitu; missions + mission_steps ze stanami
queued/running/waiting_approval/blocked/done/failed/dead;
step_budget_days; idempotency_keys wg Etapu 8 po audycie — namespace
per klucz API); silnik `advanceMission` (jedna próba kroku na
wywołanie, checkpoint w D1 po każdej próbie; kroki providerowe na
adapterach CF-1: SEARCH→GDELT+HN, BUSINESS→KRS/ELI, MARKET→GDELT+NBP;
agent bez adaptera = uczciwa porażka kroku); bramka approval —
external_draft parkuje w waiting_approval PRZED konsumpcją budżetu i
wykonaniem, decyzja zapisywana w D1 (źródło prawdy) przed sendEvent,
zatwierdzony draft kończy z `sent: false` (paritet zasady z
monolitem: nic nie jest wysyłane); budżet kroków — rezerwacja
szacunku szablonu przed startem (atomowy warunkowy UPDATE), odmowa
`429 step_budget_exhausted` przy przekroczeniu limitu dnia
(env `WORKFLOW_STEPS_DAILY_LIMIT`, domyślnie 3000 = Free; licznik
świadomie globalny dla konta, bo taki jest limit platformy),
`GET /v1/usage/steps`; licznik rate-limit jako SQLite Durable Object
per klucz API (atomowy `INSERT … ON CONFLICT … RETURNING` w
jednowątkowym obiekcie; fallback per-isolate z CF-1 zostaje wyłącznie
jako nazwany fallback przy braku bindingu, z odrębnym komunikatem
429); API misji (tworzenie z wymaganym Idempotency-Key i replayem,
lista/szczegóły, approve/reject ze scope `missions:approve`),
wszystkie zdarzenia misji w hash-chainie audytu CF-1.

**Testy: 27/27 zielone** (15 CF-1 bez osłabienia + 12 nowych CF-2),
dwa przebiegi pod rząd, typecheck zielony, `wrangler deploy
--dry-run` waliduje produkcyjne bindingi (DO + Workflow + D1).
Nowe scenariusze: company-research do `done` na fixtures (budżet:
consumed +8, rezerwacja wraca do zera netto), replay idempotencji i
namespace per klucz (org-b z tą samą wartością nagłówka tworzy własną
misję market-scan do `done`), izolacja cross-key misji (404 na GET i
approve), scope 403 dla klucza readonly, approval: parkowanie bez
wykonania → approve → `done` z `sent:false`; reject → misja `failed`
(approval_rejected), kroki blocked, nic niewykonane; rate-limit DO:
8 równoległych żądań przy limicie 5 → dokładnie 5×200 i 3×429 z
Retry-After; reset okna przy wstrzykniętym czasie (DO RPC);
odwołany klucz odrzucany mimo licznika; executor in-process do
`done` na tym samym silniku; wyczerpanie budżetu kroków → 429
`step_budget_exhausted` i `available: 0` w usage.

**Ograniczenia nazwane:** próby retry konsumują budżet kroków jak
pierwsze wykonania (rezerwacja pokrywa pierwsze próby; retry dobiera
z puli dnia, a jej brak blokuje misję uczciwie); brak sleepów
backoffu między próbami (timing to własność kroków Workflow, nie
silnika); wait approval to 24-godzinny `waitForEvent` w pętli
re-enter — misja może czekać bezterminowo za życia instancji, ale
retencja instancji na Free to 3 dni; providery kroków tylko dla
agentów z adapterami CF.

**Werdykt CF-2: GO lokalnie.** Następny plaster wg wartości: CF-3 —
Web Push na WebCrypto (zaprojektowany w CF-1, niezbudowany) albo
adaptery watch dla źródeł „tylko rejestr" (Sejm proceedings/votings,
dane.gov.pl, GitHub z budżetem 60/h).

### CF-3: Web Push na WebCrypto (2026-12-14)

Trzeci plaster edycji CF, lokalnie, bez pusha/deploya. Szczegóły:
`docs/CLOUDFLARE_ARCHITECTURE.md` §7. Zamknięta ostatnia nazwana
degradacja funkcjonalna rdzenia z CF-1 („push zaprojektowany,
niezbudowany").

**Protokół od zera na WebCrypto** (`apps/cloudflare/src/push.ts`),
z detalami zweryfikowanymi w tekstach RFC (2026-12-14), nie z
pamięci modelu: VAPID (RFC 8292) — JWT ES256 (podpis WebCrypto to
natywny format JWS P1363 R‖S, bez konwersji DER), nagłówek
`Authorization: vapid t=…, k=…`, claimy aud = origin endpointu,
exp +12 h (limit RFC: 24 h), sub z env; szyfrowanie aes128gcm
(RFC 8291 + 8188) — efemeryczne ECDH P-256 wobec `p256dh`
subskrypcji, wyprowadzenie kluczy krok w krok wg pseudokodu
§3.4 RFC 8291 jako jawne wywołania HMAC-SHA-256 (PRK_key =
HMAC(auth_secret, ecdh_secret); info „WebPush: info"‖0x00‖
ua_public‖as_public; CEK/NONCE z info „Content-Encoding:
aes128gcm"/„nonce"‖0x00‖0x01), nagłówek RFC 8188 (salt 16 ‖
rs=4096 ‖ idlen ‖ keyid 65 B), jeden rekord AES-128-GCM z
delimitatorem 0x02. Klucz prywatny VAPID jako JWK z env
(`VAPID_PRIVATE_KEY_JWK` — sekret; `VAPID_PUBLIC_KEY`,
`VAPID_SUBJECT`); walidacja konfiguracji importuje klucz przy
odczycie, więc błędny JWK nie przejdzie configu.

**Model i zachowanie (paritet z Etapem 7 monolitu):** migracja
`0004_push.sql` — `push_subscriptions` należące do organizacji
klucza API (w edycji CF nie ma sesji użytkownika — nazwana różnica)
oraz markery claim z 0008: `alerts.push_notified_at`,
`missions.push_terminal_notified_at`, `mission_steps.push_notified_at`.
Zdarzenia: nowy alert WATCH (hook w `runWatchCheck` — cron i ręczny
check), misja done/failed (hook w `finalizeMission`), krok
zaparkowany w waiting_approval (hook przy bramce approval).
Claim-then-send warunkowym UPDATE przed wysyłką — replay cronu/
Workflow/ręczny check nigdy nie dostarcza drugi raz. Payload
minimalny `{title, body, type, url}` z ogólnymi tekstami (zero
danych poufnych). 404/410 kasuje subskrypcję; pozostałe błędy są
liczone i audytowane (`push.delivered`, `push.subscription_removed`,
`push.skipped`), wysyłka jest best-effort poza ścieżką krytyczną.
Bez VAPID: config `unconfigured`, subscribe 503, wysyłka pomijana
z wpisem w audycie — jak w monolicie. API: config/subscribe/list/
delete/unsubscribe, scopes `push:read`/`push:write`, walidacja
materiału (punkt 65 B 0x04, auth ≥16 B), listy pokazują tylko host
endpointu.

**Dowód poprawności (główny):** fałszywy push service w suicie
przechwytuje surowe żądanie; test (a) weryfikuje podpis JWT
node:crypto wobec klucza z parametru `k=`, (b) **deszyfruje body
niezależną implementacją RFC 8291/8188 na node:crypto** i odzyskuje
dokładny JSON payloadu co do bajta, (c) plaintext nie występuje na
drucie. Deszyfrator testowy został dodatkowo zweryfikowany
krzyżowo wobec szyfrogramu produkcyjnej biblioteki `web-push`
(check developerski poza suitą, w obie strony) — implementacja
WebCrypto jest więc dowiedziona wobec referencji trzeciej, nie
tylko wobec własnego deszyfratora.

**Testy: 35/35 zielone** (15 CF-1 + 12 CF-2 bez osłabienia + 8
nowych CF-3), dwa przebiegi pod rząd; typecheck zielony;
`wrangler deploy --dry-run` waliduje bindingi (APP_VERSION
0.3.0-cf3). Nowe scenariusze: config skonfigurowany vs
unconfigured+503 na instancji bez VAPID; scopes push; walidacja
materiału subskrypcji i lista bez pełnego endpointu; dostawa
watch_alert z weryfikacją JWT i deszyfracją; claim-once alerta
(przy powtórnych przebiegach cron-style); zdarzenia approval i
terminal misji z dokładnymi payloadami i claim-once; 410 kasuje
subskrypcję; delete/unsubscribe.

**Ograniczenia nazwane:** fan-out maks. 40 subskrypcji na zdarzenie
(limit subrequestów Free = 50/invocation; nadwyżka raportowana
jako `truncated` w audycie — większa skala wymagałaby kolejki,
osobny plaster); brak gwarancji kolejności i retry dostaw (jak w
monolicie — marker claim jest już zużyty); endpointy push przechodzą
te same reguły SSRF co reszta fetcha CF (publiczne originy https
przechodzą; caveat DNS-rebinding z §11/CF-1 dotyczy też ich);
rotacja klucza VAPID operacyjnie wymaga ponownych subskrypcji
przeglądarek (standard Web Push).

**Werdykt CF-3: GO lokalnie.** Następny plaster wg wartości:
adaptery watch dla źródeł „tylko rejestr" (Sejm proceedings/votings,
dane.gov.pl, GitHub z budżetem 60/h) albo fan-out push przez Queues
przy większej liczbie subskrypcji.

### CF-4: adaptery watch Sejm / dane.gov.pl / GitHub (2026-12-14)

Czwarty plaster edycji CF, lokalnie, bez pusha/deploya. Szczegóły:
`docs/CLOUDFLARE_ARCHITECTURE.md` §8. Trzy źródła „tylko rejestr"
z CF-1 awansowały na prawdziwe typy watch (`sejm`, `dane-gov-pl`,
`github` — id z rejestru), na niezmienionej ścieżce
snapshot → diff → alert z dedupe → push CF-3.

**Żywa weryfikacja przed kodem (2026-12-14, z VM):** Sejm —
`GET /sejm/term` (kadencja 10 bieżąca), `/sejm/term10/votings`
(176 dni posiedzeń: date/proceeding/votingsNum),
`/sejm/term10/proceedings/71` (title/dates/current/agenda HTML),
`/sejm/term10/votings/71` (145 głosowań z yes/no/abstain);
nagłówki limitu `q=60;w=1` (60/s); nieznana kadencja → 200 `[]`,
nieznane posiedzenie → 404; cała lista `/proceedings` to ~862 KB
HTML agend — świadomie niepobierana. dane.gov.pl API 1.4 —
`/1.4/datasets?q=powietrze&sort=-modified` (54 wyniki, JSON:API,
`<mark>` w tytułach), `/1.4/datasets/{id}`, nieznane id → 404,
brak nagłówków rate-limit. GitHub — `/repos/{o}/{r}`, `/releases`,
`/commits`, `/issues` (PR-y w feedzie issues do odfiltrowania),
`/rate_limit` potwierdza core 60/h bez tokenu; `remaining` zmieniał
się między wywołaniami bez naszego wydatku — egress współdzielony,
kubełek upstream nigdy nie jest wyłącznie nasz. Po zbudowaniu
adaptery przeszły też smoke na żywych API (Sejm 10 i 10/71,
dane.gov.pl zapytanie i dataset:313, GitHub RADAR#repo z
`upstream_remaining` w summary).

**Zbudowano:** gramatyka targetów walidowana i normalizowana przy
tworzeniu (400 `invalid_target`; adapter waliduje ponownie) —
sejm `"<kadencja>"` (indeks głosowań, ostatnie 25 dni + najnowsze
posiedzenie z agendą) albo `"<kadencja>/<posiedzenie>"` (agenda +
wszystkie głosowania z liczbami); dane-gov-pl `"dataset:<id>"`
(pola strukturalne, bez liczników pobrań/wyświetleń — nie mogą
produkować alertów; diff strukturalny) albo zapytanie (top 25 po
`-modified`); github `"owner/repo"` (releases+commits+issues,
3 requesty/check; e-maile autorów nigdy nie zapisywane) albo
sufiks `#releases|#commits|#issues|#repo` (1 request), wklejony URL
repo normalizowany, `schedule_minutes >= 15` wymuszane. Twardy
budżet godzinowy GitHuba w D1 (`provider_budget_hours`, migracja
0005): rezerwacja dokładnej liczby requestów atomowym warunkowym
UPDATE **przed** pierwszym wywołaniem upstream; domyślnie 50/h bez
tokenu (margines pod 60/h/IP), 4500/h z sekretem `GITHUB_TOKEN`
(upstream 5000/h), override `GITHUB_HOURLY_BUDGET`; licznik
świadomie globalny dla edycji (limit, który chroni, też jest
globalny — jak budżet kroków CF-2). Wyczerpanie = zero wydatku
upstream, status `skipped` (ręczny check 429 z `retry_at`),
następny run przesunięty na reset okna, wpis audytu
`watch.check_skipped`, cron liczy `skipped` osobno — nigdy cichy
sukces. Upstream 403 z remaining=0 / 429 → `rate_limited` z
`retry_at` (rozróżnialne od lokalnego skipa); `x-ratelimit-remaining`
zapisywane w summary snapshotu jako dowód. Probe'y verify dla
trzech źródeł (github przez ten sam guard). Migracja 0005
przebudowuje `watch_targets` (rozszerzenie CHECK typów) z backupem
i odtworzeniem snapshots/alerts — na D1 `defer_foreign_keys` nie
zatrzymuje `ON DELETE CASCADE` przy DROP rodzica (docs CF,
zweryfikowane 2026-12-14), naiwna przebudowa kasowałaby dzieci;
suita re-aplikuje migrację na żywych danych i asertuje zachowanie
wierszy. Rejestr źródeł: `watch_type` ustawiony dla trzech wierszy,
notatki limitów zaktualizowane.

**Testy: 45/45 zielone** (15 CF-1 + 12 CF-2 + 8 CF-3 bez
osłabienia + 10 nowych CF-4); typecheck zielony; `wrangler deploy
--dry-run` waliduje bindingi (APP_VERSION 0.4.0-cf4, 104,57 KiB).
Nowe scenariusze: walidacja/normalizacja targetów i podłoga
harmonogramu GitHuba; sejm kadencja baseline→zmiana→alert→dedupe
i posiedzenie ze zmianą liczby głosów; błędy nieznanej
kadencji/posiedzenia; dane.gov.pl dataset z diffem strukturalnym,
zapytanie ze stripowaniem `<mark>`, 404; github composite (PR
odfiltrowany, brak e-maila w snapshocie, budżet obciążany 3/check);
wyczerpanie budżetu (429 skipped, zero requestów upstream na
fixture, audyt, retry_at = reset okna, cron skipped); upstream
rate-limit i 404; token (nagłówek Authorization, sufit 4500) i
atomowość rezerwacji przy równoległości (8 prób, limit 5 →
dokładnie 5); rejestr + probe'y; re-aplikacja migracji 0005.

**Ograniczenia nazwane:** monitoring GitHuba bez tokenu to racja,
nie strumień — 50 requestów/h na całą edycję to ~4 watchy composite
co 15 min (albo ~16 jednofeedowych), potem uczciwe skipy do
następnej godziny; token właściciela podnosi to o dwa rzędy
wielkości. Lokalny licznik liczy tylko nasze requesty — inni
tenanci tego samego egress IP mogą wyczerpać kubełek upstream
wcześniej (wtedy `rate_limited`, nie fałszywy sukces). Brak cache
ETag/conditional requests (bez tokenu 304 i tak liczy się do
limitu). Sejm kadencja widzi ostatnie 25 dni posiedzeń + agendę
najnowszego; wsteczna edycja starego posiedzenia wymaga watcha na
konkretne posiedzenie. Zapytanie dane.gov.pl widzi 25 ostatnio
zmodyfikowanych dopasowań. Senat nadal bez zweryfikowanego API —
bez adaptera i bez wiersza w rejestrze. Registry-only zostają:
Wikidata, Wikipedia, EUR-Lex CELLAR, Open-Meteo (connected),
Common Crawl/RSSHub (unstable), Cloudflare Radar (unconfigured).

**Werdykt CF-4: GO lokalnie.** Następny plaster wg wartości:
adaptery Wikidata/Wikipedia/EUR-Lex (ostatnie connected
registry-only) albo fan-out push przez Queues. CF-2+CF-3+CF-4
czekają na wspólną zgodę właściciela na push.

### CF-5: adaptery watch Wikidata / Wikipedia / EUR-Lex (2026-12-14)

Ostatnie trzy źródła registry-only (Wikidata, Wikipedia, EUR-Lex
CELLAR) dostają adaptery watch na tej samej ścieżce snapshot →
diff → alert z dedupe → push. Migracja 0006 rozszerza CHECK typów
`watch_targets` o `wikidata`, `wikipedia`, `eur-lex` tą samą
procedurą przebudowy z backupem snapshots/alerts co 0005 (pułapka
D1 CASCADE); bez nowych tabel — konfiguracja w `target_ref`.

**Weryfikacja na żywo PRZED kodem (z tej VM, 2026-12-14):**
Wikidata `wbgetentities` Q270 (Warszawa): HTTP 200, 265 255 B,
391 statementów / 200 właściwości, 289 sitelinków; nieznany QID →
HTTP 200 z markerem `"missing"` (nie 404 — adapter sprawdza go
jawnie). Wikipedia PL Action API: rewizje `Warszawa` HTTP 200
(revid 81486159, 2026-12-10), extracts w tej samej odpowiedzi,
brakująca strona → marker `"missing"`. EUR-Lex — patrz decyzja
niżej (pomiary SPARQL i CELLAR REST).

**Wikidata** (target `Q<id>` lub `Q<id>#P<id>,P<id>`): jeden
request `wbgetentities` na check. Snapshot kanoniczny: etykiety
i opisy PL/EN, liczba sitelinków oraz osobne pole `claim_P…` na
właściwość z posortowanymi kanonicznymi wartościami mainsnaków —
diff strukturalny wskazuje dokładnie zmienioną właściwość, a ids
statementów i referencje (czysty churn serializacji) nie robią
alertów; ranga inna niż `normal` zostaje jako sygnał. Zmiana
wartości, dodanie/usunięcie claimu i zmiana etykiety/opisu są
wykrywane (testy fixture). **Wikipedia** (target `[lang:]Tytuł`,
domyślnie pl, opcjonalnie `#content`): jeden request
(`prop=revisions|categories`, w trybie content dodatkowo
`extracts`). Tryb revisions snapshotuje metadane najnowszej
rewizji (id/rodzic/czas/autor/komentarz), rozmiar i kategorie —
ekstrakt celowo NIE wchodzi do snapshotu, więc sama zmiana
tekstu nie alertuje; tryb `#content` dokłada hash SHA-256 leadu
i alertuje na zmianę treści. **EUR-Lex** (target = szablon
SPARQL użytkownika): wyłącznie SELECT z obowiązkowym
`LIMIT ≤ 1000`, słowa SPARQL Update i federacja `SERVICE`
odrzucane przy tworzeniu; wiersze serializowane kanonicznie;
timeout adaptera `EURLEX_TIMEOUT_MS` (domyślnie 20 s, clamp
1–30 s) — wolna klasa zapytań kończy check uczciwym błędem
`timeout` z evidencją health, nigdy zawieszonym cronem i nigdy
fałszywym alertem.

**Decyzja EUR-Lex (dowody na żywo, 2026-12-14).** Tryb
bezpośredni „watch dokumentu CELEX" ODRZUCONY: negocjacja treści
CELLAR REST na `/resource/celex/32016R0679` (Accept:
application/rdf+xml) przekierowuje na `/rdf/object/full` —
**62 364 518 B w 26,3 s**, ponad 2 MB cap odpowiedzi tego stosu.
Rozwiązanie CELEX → work przez SPARQL jest równie niewykonalne:
pattern match literału na `cdm:work_id_document` zwraca **0
wierszy w 0,57 s** dla CELEX-a, którego trójka demonstracyjnie
istnieje (false negative), a skany filtrów `STR()`/`CONTAINS()`
odpowiadają poprawnie, ale w **52,6 s / 57,1 s**. Działa —
wielokrotnie zweryfikowane — zapytanie z podmiotem związanym
(znany URI work CELLAR): **0,55–0,8 s** z poprawnymi metadanymi
RODO; tę klasę szablonów obsługują adapter i probe verify.
Status źródła w rejestrze OBNIŻONY `connected` → **`unstable`**
(„connected" z CF-1 opierało się na trywialnym SELECT; status ma
opisywać użytek watch). Negocjacja `format=` niespójna (406 w
CF-1, raz 200 w CF-5) — adapter używa dokumentowanego nagłówka
`Accept: application/sparql-results+json`.

**Smoke na żywo PO budowie** (zbudowane adaptery, prawdziwe
endpointy): Wikidata Q270 pełna — 391 claimów → snapshot
kanoniczny 8 792 znaki w 1,6 s; `Q270#P31,P625` — 10 claimów,
399 znaków; nieznany QID → `not_found`. Wikipedia `pl:Warszawa`
— revid 81486159 w obu trybach, tryb content z hashem ekstraktu.
EUR-Lex zapytanie podmiotowe RODO — 2 wiersze w 0,68 s.

**Testy: 53/53 zielone** (45 regresji CF-1..CF-4 bez osłabienia
+ 8 nowych CF-5); typecheck zielony; `wrangler deploy --dry-run`
waliduje bindingi (APP_VERSION 0.5.0-cf5, 115,78 KiB). Nowe
scenariusze: walidacja/normalizacja gramatyk trzech typów (w tym
odrzucenie SPARQL bez LIMIT, z Update i z SERVICE); wikidata
baseline→zmiana claimu→1 alert z diffem strukturalnym
(`claim_P1082`)→dedupe powtórzonej tranzycji→alert na etykietę
i na dodanie claimu; filtr właściwości; ścieżka `missing`
(błąd + health error + brak alertu); wikipedia: alert na nową
rewizję, cisza przy samej zmianie ekstraktu w trybie revisions
i alert na nią w trybie `#content`; eur-lex: alert na zmianę
wiersza, upstream 500 i timeout adaptera jako uczciwe błędy bez
alertów; dokładnie jedna dostawa Web Push dla alertu wikidaty
przy ponowionych próbach notyfikacji (wspólny claim-then-send
CF-3); rejestr + probe'y trzech źródeł; re-aplikacja migracji
0006 na żywych danych. Uwaga porządkowa w suicie: blok CF-4
kończy się re-aplikacją migracji 0005, więc blok CF-5 najpierw
re-aplikuje 0006, przywracając finalny CHECK przed tworzeniem
watchy.

**Ograniczenia nazwane:** fair-use Wikimedia — 1 request na
check i opisowy User-Agent, którego kontakt jest PLACEHOLDEREM
(`contact: not-configured`); operator musi podstawić prawdziwy
kontakt przed produkcją (polityka UA Wikimedia), nic nie jest
prezentowane jako skonfigurowany kontakt. Watch całej encji
Wikidaty ograniczony capem odpowiedzi 2 MB i snapshotu 200 000
znaków — forma kanoniczna jest ~30× mniejsza od surowej (Q270:
8,8 KB), ale ekstremalna encja mogłaby się obciąć; narzędziem
jest wtedy filtr właściwości, a obcięcie objawiłoby się
wiecznymi diffami, nie ciszą. EUR-Lex zostaje `unstable`:
udowodniona szybka jest tylko klasa szablonów podmiotowych.
Registry-only zostają: Open-Meteo (connected), Common
Crawl/RSSHub (unstable), Cloudflare Radar (unconfigured), Senat
(bez zweryfikowanego API).

**Werdykt CF-5: GO lokalnie.** Następny plaster wg wartości:
fan-out push przez Queues. CF-5 czeka na zgodę właściciela na
push (CF-2+CF-3+CF-4 wypchnięte wcześniej jako 4f282c4).

### CF-6: fan-out Web Push przez Queues (2026-12-15)

Fan-out push wychodzi z wywołania wyzwalającego do Cloudflare
Queues. Migracja `0007_push_queue.sql`: tabela `push_deliveries`
(jedno zdarzenie × jedna subskrypcja: statusy
`queued/sent/gone/failed/dead/budget_skipped`, próby, kod
odpowiedzi), licznik `queue_budget_days` oraz jawny licznik
`push_deliveries_skipped` na alerts/missions/mission_steps.

**Producent** (`src/pushqueue.ts`; funkcje claim
`notifyWatchAlert/notifyMissionTerminal/notifyStepApproval`
przeniesione z `push.ts` bez zmiany semantyki claimów): po claimie
tworzy wiersze dostaw, rezerwuje dzienny budżet operacji kolejki
i wkłada jedną wiadomość per dostawa. Treść wiadomości to tylko
`{ delivery_id, subscription_id, type }` — bez payloadu i bez
materiału subskrypcji; konsument odbudowuje payload z typu
zdarzenia i czyta subskrypcję z D1. **Konsument** to handler
`queue()` tego samego Workera: wysyła niezmienionym protokołem
CF-3 (`sendPushMessage`), 404/410 kasuje subskrypcję (dostawa
`gone`), inne błędy → `failed` + retry kolejki, po 3. próbie
`dead` + audyt `push.delivery_dead` + ack. Konfiguracja
konsumenta w `wrangler.toml`: batch 10, concurrency 5,
max_retries 3 (= `PUSH_QUEUE_MAX_ATTEMPTS`), retry_delay 60 s;
DLQ `radar-push-dlq` jest wyłącznie siatką na nieobsłużone
awarie konsumenta (błędy aplikacyjne są rozliczane na wierszu
i ackowane — do DLQ nie trafiają z założenia).

**Budżet operacji**: Free = 10 000 op/dzień/konto, dostawa =
write+read+delete = 3 op. Producent rezerwuje `3 × paczka`
warunkowym UPDATE (dyscyplina CF-2) PRZED włożeniem wiadomości;
egzekwowany limit domyślny to **9 000 op/dzień (margines 1 000
op = 10%)** na redostawy i inny ruch kolejki konta,
`PUSH_QUEUE_OPS_DAILY_LIMIT` go nadpisuje. Brak budżetu jest
uczciwy: zero wiadomości, wszystkie wiersze zdarzenia
`budget_skipped`, licznik na zdarzeniu rośnie o rozmiar paczki,
audyt `push.fanout` z trybem/statusem/liczbami — bez cichej
utraty i bez fałszywego delivered. Zdarzenie zachowuje marker
claim (replay nie ponawia fan-outu).

**API**: `GET /v1/push/config` zwraca dodatkowo `fanout_mode`
(`queue|sync_fallback`) i — w trybie queue — dzisiejszy
`queue_budget`; `GET /v1/push/deliveries` (scope `push:read`,
tylko własna organizacja, paginacja limit/offset, filtr status)
pokazuje stan fan-outu. Bez bindingu kolejki działa fallback
synchroniczny CF-3 (cap 40) raportowany jako `sync_fallback`
w config i audycie; produkcyjny `wrangler.toml` binduje kolejkę
zawsze. Bez VAPID producent nie wkłada nic (`push_unconfigured`).

**Jak testowano konsumenta — wprost**: przez PRAWDZIWY binding.
Miniflare v5 wspiera Queues natywnie (binding producenta
`{ type: 'queue' }` + trigger konsumencki `{ type: 'queue' }` —
zweryfikowane w typach zainstalowanego pakietu), więc trzecia
instancja suite'y produkuje wiadomości prawdziwym bindingiem,
a usługa kolejki Miniflare dostarcza je do prawdziwego handlera
`queue()`; testy pollują D1 do rozliczenia. Czwarta instancja bez
bindingu pokrywa fallback. Scenariusze: 60 subskrypcji (ponad
stary cap 40) → 60 dostaw `sent`, jedna przechwycona wiadomość
deszyfruje się do dokładnego payloadu CF-3; duplikat zdarzenia →
zero drugich dostaw; 410 dla 5 subskrypcji → tylko one `gone`
i usunięte, 55 `sent`; push service 500 → retry wyczerpują się
do `dead` (attempts = 3, 55 wpisów `push.delivery_dead`); budżet
doprowadzony do 591/600 → 5 dostaw org-b `budget_skipped`, zero
wiadomości w kolejce, licznik 5 na alercie, izolacja org na
endpointzie deliveries; fallback synchroniczny dostarcza od razu
i nazywa się w audycie. Rachunek operacji w suite'ie jest
dokładny: 180 + 180 + 165 = 525 z 600. **Testy: 60/60 zielone**
(53 regresji CF-1..CF-5 bez osłabienia + 7 nowych CF-6);
typecheck zielony; `wrangler deploy --dry-run` waliduje
bindingi kolejki (APP_VERSION 0.6.0-cf6).

**Ograniczenie nazwane**: retencja Queues na Free to 24 h —
dostawa wciąż w kolejce po upływie retencji przepada z platformy,
a jej wiersz zostaje `queued`/`failed` na zawsze (widoczny, nigdy
niedostarczony). Awaria push service dłuższa niż 24 h traci
dostawy z tego okna; claimy chronią przed duplikatami, nie przed
utratą. Re-drive nie istnieje w tym plastrze.

**Werdykt CF-6: GO lokalnie.** Następny krok: audyt całości
edycji CF albo deploy po założeniu konta Cloudflare przez
właściciela (prawdziwe database_id D1, domena, VAPID, kontakt
Wikimedia). CF-6 czeka na zgodę właściciela na push
(CF-1..CF-5 wypchnięte jako 35f62a2).

### Audyt całej edycji CF (CF-1..CF-6 jako jeden system, 2026-12-15)

Plastry budowano przyrostowo, więc audyt zweryfikował edycję jako
JEDEN system, z dowodami z kodu i testów, nie z raportów plastrów.
**Baseline: 60/60 testów Miniflare zielonych; po naprawach i nowych
testach audytowych: 71/71**, typecheck zielony, `wrangler deploy
--dry-run` zielony (APP_VERSION 0.6.1-cf6). Pełna sekcja z tabelą
pojemności: `docs/CLOUDFLARE_ARCHITECTURE.md` §11.

**Naprawione (każda z testem):**
- **SSRF (HIGH)**: IPv4-mapped IPv6 w formie hex (`[::ffff:7f00:1]`
  = 127.0.0.1) przechodził przez guard — parser URL normalizuje
  zapis kropkowy do hex, a guard dekodował tylko kropkowy; zakresy
  fe80::/10 i fc00::/7 liczono prefiksami stringowymi (fe90/feBF
  przechodziły). Guard liczy teraz numerycznie; publiczny mapped
  (8.8.8.8) nadal dozwolony.
- **SSRF (HIGH)**: w trybie providera (`skipSsrf`) łańcuch
  redirectów szedł bez guarda — teraz guard przechodzi każdy hop
  poza pierwszym, zaufanym URL-em operatora (test: 302 na
  169.254.169.254 odrzucony).
- **Hash-chain (HIGH)**: INSERT wpisu i UPSERT głowy łańcucha były
  osobnymi zapytaniami — awaria pomiędzy klinowała łańcuch na
  zawsze; teraz jeden `db.batch()`. Przy 40 równoległych zapisach
  limit 10 prób głodził ostatnich pisarzy (uczciwe odrzucenia
  UNIQUE, bez rozwidleń i bez utraty wpisów) — teraz 30 prób
  z jitterowanym backoffem; test: 40 zapisów bezpośrednich + 12
  równoległych HTTP, zero odrzuceń, łańcuch się weryfikuje.
- **Cron (MEDIUM)**: komentarz „20 celów mieści się w 50
  subrequestów" był fałszywy dla adapterów composite (GitHub 3
  fetche, Sejm 2) — teraz jawny budżet 40 fetchy/invocation
  z kosztem per typ, a odroczone cele trafiają do audytu i logu
  (wcześniej pomijane po cichu). Test: 15 celów GitHub → 13
  przetworzonych, 2 odroczone.
- **Wycieki (MEDIUM)**: odpowiedzi 500 zwracały surowy tekst
  błędów D1/SQLite, a nieuwierzytelniony `/readyz` zwracał
  szczegół błędu — teraz generyczny body, szczegóły tylko w logu.
- **Push (MEDIUM)**: tworzenie subskrypcji przyjmowało endpointy,
  które nadawca i tak by odrzucił (hosty prywatne przy konfiguracji
  produkcyjnej) — teraz walidacja `assertPublicUrl` przy tworzeniu
  (400). Producent kolejki przy częściowej porażce `sendBatch`
  zwalniał całą rezerwację budżetu i oznaczał `failed` także
  dostawy już zakolejkowane (konsument je potem dostarczał) —
  teraz rozlicza tylko niedostarczone (test: 101 subskrypcji,
  pada drugi chunk → 100 queued / 1 failed / rezerwacja 300 ops).
  Konsument dodatkowo weryfikuje zgodność organizacji subskrypcji
  i dostawy (mismatch → `dead` + audyt, bez wysyłki).
- **Macierz izolacji uzupełniona testami**: scope na powierzchniach
  po CF-1 (missions/usage/push/deliveries/audit → 403 dla klucza
  watch:read), klucz wygasły → 401, watch snapshots/pause/check/
  delete cross-key → 404, listy alertów rozłączne między
  organizacjami, subskrypcje cross-key (lista/delete/unsubscribe),
  skan wycieków (brak `p256dh`/`auth`/hashy kluczy/pełnych
  endpointów w odpowiedziach — tylko host).
- **Migracje od zera**: świeża instancja, 0001→0007 → schemat
  kompletny (readyz 200, 14 tabel), pusty łańcuch audytu się
  weryfikuje.

**Pojemność edycji (arytmetyka z kodu, Free)**: pula 100k zapisów
D1/dzień jest WSPÓLNA (snapshoty, alerty, audyt = 2 wiersze/wpis,
dostawy, kroki, liczniki), a globalnego rozliczania brak — każdy
plaster liczy tylko siebie (kroki 3000/dzień, kolejka 9000
ops/dzień, GitHub 50/h). Watch check = 3 zapisy (GitHub 5), ze
zmianą 6 (GitHub 8) + fan-out; krok misji ~4; dostawa push 2.
Progi: **≤ ~400 celów watch** trwale (arytmetyczny sufit ~1300
przy połowie puli zarezerwowanej dla reszty), **≤ 3000 kroków
misji/dzień** (np. 300 misji × 10 kroków), **≤ 3000 dostaw
push/dzień** (np. 100 subskrypcji × 30 zdarzeń). Verify łańcucha
jest O(n) — tylko na żądanie operatora, append jest O(1).

**Główne ryzyko platformowe**: D1 dokumentuje 50 zapytań/
invocation na Free, a niezależne pomiary (XII 2026) pokazują
egzekwowanie na 1000 (`db.batch()` = 1 zapytanie). Pełna
invocation cronu to ~160 zapytań — gdyby Cloudflare egzekwował
dokumentację, cron trzeba dzielić (≤5 celów/invocation). Deploy
testowy z kilkoma celami ma to pokazać przed skalowaniem.

**Decyzje odłożone (właściciel)**: (1) globalny governor zapisów
D1 z alertowaniem, (2) retencja snapshotów/audytu (cap 500 MB na
bazę; ~100 celów osiąga go w ok. rok), (3) ewentualny podział
cronu wg powyższego ryzyka, (4) paginacja list powyżej 100
wierszy (dostawy już mają).

**Werdykt audytu CF: GO do deploya testowego** po założeniu konta
Cloudflare przez właściciela i podaniu brakujących danych
operatorskich (prawdziwe `database_id` D1, domena, sekrety VAPID,
prawdziwy kontakt Wikimedia w User-Agent — dziś placeholder).
Zacząć od kilku celów watch i obserwować zachowanie limitu
zapytań D1. Audyt wykonany lokalnie, bez pusha — wejdzie
z następnym zatwierdzonym snapshotem.

### CF-7: PIRAMIDA AGENTÓW SAMOUCZĄCYCH SIĘ (2026-12-15)

Zbudowana wg `docs/CF7_PYRAMID_DESIGN.md` (inwentaryzacja SALDO
kolektyw kontra RADAR monolit, macierz per zdolność, projekt jako
suma obu + ulepszenia). Jeden przyrost, podplastry 7a–7d, lokalnie
bez pusha i deploya. **85/85 testów Miniflare v5 zielonych** (71
regresji CF-1..CF-6 + audyt, 14 nowych CF-7), typecheck zielony,
`wrangler deploy --dry-run` zielony, APP_VERSION 0.7.0-cf7,
migracja D1 0008.

- **7a Failure Memory bez modeli**: port 1:1 logiki monolitu
  (fingerprint/sanityzacja/anty-powtórka) na D1/WebCrypto; test
  determinizmu fingerprintu względem reguł monolitu. Anty-powtórka:
  ≥2 nieudane próby tej samej strategii w tej samej klasie błędu =
  blokada do czasu `retry_justification` człowieka; SECURITY
  zwolniony. Bramka w silniku misji PRZED konsumpcją budżetu
  kroków — zablokowana próba nie kosztuje kroku Workflow.
- **7b Adapter modeli i bramki**: jeden interfejs adaptera, dwa
  tory. Workers AI (binding `AI`, mapowanie warstw na 3 warianty
  Llama 3.1 8B) ze statusem **`unverified_live`** — Miniflare nie
  ma Workers AI, testy jadą na fałszywym adapterze o tym samym
  interfejsie (`CF_TEST_MODE=1`), kod bindingu produkcyjnego
  kompletny, żadne żywe wywołanie nie padło i nic tego nie udaje.
  Slot meta-muse jak w monolicie: `unconfigured` bez klucza
  (decyzja właściciela: klucz później), Contributor zablokowany
  globalnie, budżet płatny 0 USD = `blocked_policy`. Bramki w
  kolejności: konfiguracja → anty-powtórka (provider, model) →
  polityki per organizacja (seed: nic zatwierdzonego do danych
  poufnych; poufne wymaga decyzji approved + referencji DPA) →
  budżet Neuronów per warstwa 50/30/15/5 z puli 10 000/dzień,
  rezerwacja warunkowym UPDATE przed wywołaniem, rozliczenie po;
  rezerwa 5% tylko dla koordynatora (weryfikacja/eskalacja).
  Ledger `model_calls` bez treści promptów (tylko hash SHA-256).
  Kontrakty = suma pól RADAR+SALDO, **21 kontraktów (12/6/3)**;
  SECURITY to bramka warstwy 0, nie agent; `canExecute` zawsze
  false, walidator odrzuca true. Producent != weryfikator
  egzekwowane (weryfikator ściśle wyższa warstwa; nad
  koordynatorem moduł deterministyczny VERIFY — nazwany sufit);
  odrzucona weryfikacja = failure `validation_rejected` + eskalacja
  producenta; błędy providera eskalują warstwa po warstwie.
- **7c Misje z piramidą**: kroki mają agenta i warstwę; wywołania
  modeli tylko przez bramki; kroki providerowe bez zmian. Findings
  = jedna semantyka wyników i claimów (dedupe regułowym kluczem,
  UNIQUE w D1). GUARDIAN jako bramka werdyktu przy akceptacji
  draftu (kontrole typowane: evidence_complete, duplicate_package,
  budget=warn, package_frozen) — block = 409 `guardian_blocked`,
  werdykt zapisany na kroku. Token wykonania PCAFE: jednorazowy,
  TTL 5 min, powiązany z hashem zamrożonego pakietu (wejście kroku),
  w D1 tylko hash tokenu; konsumpcja wymaga prezentacji pakietu.
  `needs_reconciliation` zamiast ślepego retry: HTTP 409 upstream =
  `ambiguous_result`, krok i misja parkują, człowiek rozstrzyga
  (`requeue`/`fail`).
- **7d Uczenie i CEO**: cykl PROPOSE→REVIEW→TEST→APPROVE→DEPLOY→
  MONITOR→ROLLBACK jako stany w D1 z bramkami dowodowymi (min. 3
  dowody do review; shadow backtest na zdecydowanych findings
  organizacji przed tested; approve wymaga backtestu `pass` oraz —
  przy koszcie błędu krytycznego — `acknowledge_error_cost`);
  scope'y zakazane (suma SALDO+RADAR) odrzucane przy tworzeniu z
  zapisanym powodem. Deploy = nowa wersja strategii (nigdy edycja
  w miejscu), rollback reaktywuje poprzednią. Scorecardy z
  kosztem błędu (odrzucone findings krytyczne), `insufficient_data`
  poniżej progu próby. Zapominanie strategii po 90 dniach (sweep w
  cronie). Tryb CEO w ORCHESTRATORZE: dedupe, konflikty, Top 3 z
  ograniczoną (±15) korektą doświadczenia — krytyczny finding
  nigdy nie jest obniżany — pakiet decyzyjny z wersjami strategii.
  API: `/v1/agents`, `/v1/findings`, `/v1/failures` (+justify),
  `/v1/learning/proposals` (+backtest/transition),
  `/v1/learning/scorecards`, `/v1/ai/usage`,
  `/v1/execution-tokens/consume`, `/v1/missions/:id/reconcile`.

**Odchyłki od projektu (z powodami)**: (1) 21 kontraktów zamiast
22 ze szkicu testu §4.8 — §4.2 i zadanie właściciela ustalają
12/6/3, a SECURITY jest bramką warstwy 0; (2) limit rezerwacji
koordynatora 1400 zamiast 2400 neuronów — budżet warstwy to 1500
(15% z 10 000), cap 2400 blokowałby każde wywołanie koordynatora;
(3) token wykonania zwracany raz w odpowiedzi approve (konsumpcja
przez hash pakietu wymaga artefaktu nośnego; w D1 tylko hash);
(4) materiał backtestu = zdecydowane findings organizacji (brak
osobnego magazynu przypadków regresyjnych w edycji CF); bez nich
werdykt `insufficient_data` i bramka approve zostaje zamknięta.

**Werdykt CF-7: GO (kod)**. Dowód jest na fałszywym adapterze i
ścieżkach deterministycznych; na żywe Workers AI czeka po deployu:
pierwsze prawdziwe wywołanie bindingu `AI`, rzeczywisty pomiar
neuronów wobec cennika oraz tor meta-muse (klucz i budżet po
stronie właściciela). Następny krok: push całości (audyt CF +
CF-7) po zatwierdzeniu właściciela, potem deploy testowy.

### CF-8: MÓZG — FORTECA EGRESS, BRAIN API, FORECAST, LUDZIE (2026-12-15)

Zbudowane lokalnie jako jeden przyrost (8a+8b+8c) wg
docs/CF8_BRAIN_DESIGN.md, z funkcją FORECAST zleconą przez
właściciela w trakcie (przewidywanie skutków i prawdopodobieństw
przed wykonaniem). Migracje 0009–0011, APP_VERSION 0.8.0-cf8,
**102/102 testów Miniflare** (85/85 regresji CF-1..CF-7 + audyt,
17 nowych CF-8), typecheck i `wrangler deploy --dry-run` zielone.
Bez pusha i deploya.

**Zakaz przekazywania danych — egzekwowanie z dowodami**:
src/egress.ts jest jedynym modułem wywołującym fetch (test
statyczny skanuje wszystkie źródła po odrzuceniu komentarzy i
stringów; zero zależności runtime w package.json). Trzy klasy
wyjścia: source_read (rejestr destynacji w kodzie, host przypięty
do bazy operatora, nagłówki wywołującego z allowlisty, token
GitHuba wstrzykuje brama po sprawdzeniu hosta), model_call
(ModelTaskPayload — zamknięty zestaw pól, brak pola na osobę/
profil/fakty/pamięć/sekrety; skan identyfikatorów: e-mail, PESEL
z sumą kontrolną, tokeny; świeża decyzja polityki CF-7
re-walidowana przez bramę z tabeli model_policy_decisions, TTL
5 min), web_push (endpoint ładowany z D1 po id+organizacji).
Każde wyjście ma wpis audytowy PRZED połączeniem (fail closed),
odmowy zapisują egress.blocked przed rzuceniem błędu; rozliczenie
w egress_events bez query, treści, promptów i pełnych endpointów.
Test dowodowy: niedozwolony host odrzucony przed połączeniem
(audyt i event istnieją, upstream nietknięty). Zadanie powiązane
z osobą nigdy nie wywołuje zewnętrznego modelu HTTP
(blocked_person_context_external_model w bramce CF-7).

**Brain API**: organizacja = granica danych, aplikacja = aktor
(brain_applications, klucze z application_id, wyłączenie aplikacji
działa natychmiast), zero webhooków/callbacków. Zadania na
piramidzie CF-7 z idempotencją per klucz i limitem dziennym
aplikacji; feedback rozlicza prognozę, zasila Failure Memory i
doświadczenia, ale nie omija bramek uczenia CF-7; pamięć
organizacyjna z regułą promocji (tylko explicit_statement
aktywuje, reszta to propozycje).

**FORECAST**: przed startem executora mózg zapisuje zamrożoną
prognozę (prawdopodobieństwa success/partial/failure z historii
organizacji dla typu zadania, konsekwencje per wynik, ryzyka z
Failure Memory); kolumny prognozy chronią triggery migracji 0010,
hash prognozy trafia do audytu. Feedback rozlicza wynikiem
Briera (deterministyczny). Poniżej 10 rozliczonych prognoz dla
typu: calibration_status = insufficient_data — prognoza nigdy nie
wychodzi jako pewność. GET /v1/brain/forecast/accuracy raportuje
trafność per typ.

**Ludzie**: fakty z provenance i capami pewności per źródło
(korekta 1.00 … inferencja 0.49, przekroczenie = 422, nie clamp),
inferencja zawsze candidate z datą przeglądu, kategorie wrażliwe
tylko ze źródła jawnego i ukryte bez zdolności aplikacji
(odczyt audytowany), korekty wymagają can_assert_user_corrections,
eksport liczony wyłącznie liczbami rekordów, twarde usunięcie +
tombstony HMAC blokujące reimport (409), decide tylko dla
zarejestrowanych typów decyzji z abstain i śladem reguł.

**Odchyłki od projektu (z powodami)**: (1) skan statyczny zamiast
AST — TypeScript 7 w tym repo nie udostępnia API kompilatora
Node'owi (require zwraca stub wersji); ten sam tryb awarii, słabszy
parser, nazwane wprost; (2) operacja sendWebPush mieszka w push.ts
(krypto RFC), a wyjście sieciowe deliverWebPush w bramie — fetch
i tak istnieje tylko w egress.ts; (3) audyt egress pomijany w
hand-built envach testowych bez D1 (produkcja zawsze ma binding);
(4) aktywne preferencje tylko ze źródeł jawnych (422 dla reszty) —
pojedyncze wywołanie nie wytwarza preferencji inferowanej;
(5) pamięć Brain: status proposed + częściowy indeks unikalny na
bieżących wierszach (zwykły UNIQUE ze szkicu uniemożliwiał
wersjonowanie); (6) decyzje polityki jako tabela
model_policy_decisions zamiast tokenu bezstanowego.

**Werdykt CF-8: GO (kod)**. Statusy uczciwe bez zmian: Workers AI
nadal unverified_live (ścieżka bramy ćwiczona na fałszywym
bindingu o tym samym interfejsie), meta-muse unconfigured (brak
klucza, budżet 0 USD), żadna aplikacja kliencka Brain jeszcze nie
istnieje — API udowodnione testami, nie konsumującą aplikacją.
Następny krok: push całości (audyt CF + CF-7 + CF-8) po
zatwierdzeniu właściciela, potem deploy testowy i CF-9.

### CF-11: CORE — GADAJĄCY ASYSTENT ZŁĄCZONY Z EDYCJĄ CF (2026-12-15)

Korekta właściciela 2026-12-15 01:53 CET: „Ale masz to złączyć w
tej aplikacji!" — CORE NIE jest osobnym projektem (równoległa
budowa w ~/workspace/core anulowana przed ukończeniem, ignorowana);
CF-11 buduje CORE jako warstwę TEJ aplikacji: ten sam Worker, ta
sama baza D1, te same klucze API i organizacje. Nazwa produktu w
UI i promptach: wyłącznie CORE. APP_VERSION 0.11.0-cf11-core,
migracja 0012_core.sql.

Zbudowane: (1) sesje rozmowy w CoreBrainDO (SQLite, jeden obiekt
na sesję; historia tur, tryb voice/text, organizacja z klucza) z
nazwanym fallbackiem D1 (session_engine w każdej odpowiedzi);
barge-in: endpoint przerwania oznacza generację anulowaną, DO
odrzuca dokończenie starej tury — odpowiedź przerwanej generacji
nigdy nie wchodzi do historii (dowód: wolna generacja fixture
~900 ms przerwana po ~250 ms kończy się statusem interrupted, bez
wpisu asystenta). Po sesji zdarzenie na NOWĄ kolejkę
core-events-queue (osobna od radar-push: inne domeny rozliczeń —
push_deliveries vs core_sessions/core_tool_calls; uzasadnienie w
CLOUDFLARE_ARCHITECTURE §14) → podsumowanie → fakty WYŁĄCZNIE z
jawnych wypowiedzi użytkownika (markery „Zapamiętaj:" /
„Ustaliliśmy:", tylko tury użytkownika) do brain_memories z
provenance session_summary; bez bindingu kolejki outbox w D1 +
przetwarzanie inline tym samym kodem konsumenta, nazwane
(summary_mode: inline_fallback). (2) Router czatu: preferowany
dostawca → Groq → Mistral → Gemini → Workers AI; failover na
429/5xx/timeout/unconfigured; odpowiedź niesie provider/model,
który obsłużył turę; próby w odpowiedzi i w ledgerze model_calls;
polityki CF-7 (te same wiersze model_policies; public approved,
confidential nic). Fakty o API zweryfikowane w dokumentacji
publicznej 2026-12-15 (Groq i Mistral OpenAI-compatible chat;
Gemini generateContent z kluczem w nagłówku x-goog-api-key).
WSZYSTKIE wywołania modeli wyłącznie przez bramę egress CF-8
(rejestr destynacji rozszerzony o hosty Groq/Mistral/Gemini jako
klasę modeli; klucz wstrzykiwany po sprawdzeniu hosta — fixture
widzi Bearer wstrzyknięty przez bramę). Dowód failover na drucie:
fixture Groq odpowiada prawdziwym HTTP 429 → turę obsługuje
Mistral, próby zapisane w kolejności. (3) Integracje aplikacji:
rejestr w D1 (app_key '*' lub własna aplikacja, tool_name, JSON
Schema, endpoint_url, metoda, filler_phrase, async_queue_after);
auth WYŁĄCZNIE jako nazwa sekretu Workera — surowe nagłówki auth
odrzucane przy rejestracji (400), wartości sekretów istnieją tylko
w bramie. Wywołanie = nowa operacja egress callIntegration:
wyłącznie endpointy zarejestrowane przez właściciela organizacji
(rejestr jest decyzją właściciela; gateway ładuje wiersz po id +
organizacji, audyt przed połączeniem, reguły SSRF zachowane,
brak przekierowań). Executor: walidacja parametrów JSON Schema
PRZED wywołaniem (błąd = brak wywołania; licznik fixture to
udowadnia), twardy timeout, zapis wyniku i czasu do
core_tool_calls; async przez kolejkę. Filler phrase zwracana w
odpowiedzi tury. Wywołanie narzędzia w turze jest jawne
(tool_call) — model-driven function calling świadomie POZA tym
plastrem, nazwane. (4) Minuty i agenci CORE: 99 zł brutto/mies.
za agenta, pakiet 300 minut; saldo wyliczane (aktywni agenci ×
300 − ledger), sprawdzane przed sesją i przed każdą turą;
wyczerpanie = twardy 402 z ofertą dokupienia; po sesji naliczenie
realnego czasu w górę do pełnej minuty, dokładnie raz
(idempotentny koniec + unikalny indeks ledgera); dokupienie
zwiększa limit, płatność oznaczona payment_unconfigured,
aktywacja manualna jawnie — bez udawania Stripe. (5) PWA CORE
serwowana przez Workera (src/coreweb.ts, assety osadzone —
odchyłka od układu public/ nazwana i uzasadniona w §14
CLOUDFLARE_ARCHITECTURE): ciemny pro-tool po polsku — rozmowa
(tekst + głos przeglądarkowy Web Speech pl-PL, przycisk barge-in,
wskaźnik aktywnego dostawcy/modelu, filler podczas integracji),
licznik (agenci, n × 99 zł, minuty), integracje (lista +
dodawanie), pamięć i logi; manifest + service worker; klucz API
wprowadzany w ustawieniach, trzymany w localStorage przeglądarki.
(6) Prompt systemowy CORE w kodzie (buildCoreSystemPrompt):
polski naturalny, głos 1–3 zdania, bez list na głos, dopytanie o
JEDEN konkret; test konstrukcji per tryb. (7) Głos serwerowy:
interfejs VoiceProvider + adapter STT Groq Whisper — endpoint
zweryfikowany w dokumentacji Groq (POST
/openai/v1/audio/transcriptions, multipart, whisper-large-v3
-turbo); TTS serwerowe NIEpodpięte (brak zweryfikowanego
endpointu dla polskiego wyjścia) — status unconfigured, działający
tor to synteza przeglądarki.

Testy: 122/122 Miniflare (102 regresji + 20 nowych CF-11),
typecheck i wrangler deploy --dry-run zielone. Dwa testy
istniejące zaktualizowane przez sam plaster: świeża baza oczekuje
12 plików migracji; skan egress zielony bez haków (stuby DO przez
typ platformowy). Jedna prawdziwa regresja naprawiona W KODZIE:
budżet prób appendAudit (30) jest z konstrukcji marginalny dla
40 równoległych pisarzy testu audytu — ogon głodował pod
obciążeniem pełnej suity (uczciwe odrzucenia UNIQUE; łańcuch
nigdy się nie rozwidlił ani nie zgubił wpisu). Podniesione do 80
prób z szerszym backoffem; ścieżka sukcesu bez zmian.

**Werdykt CF-11: GO (kod)**. Statusy uczciwe: Groq/Mistral/Gemini
unconfigured bez sekretów właściciela (drut udowodniony na
fixture, nie na żywych dostawcach); Workers AI nadal
unverified_live; TTS serwerowe unconfigured (głos przeglądarki
działa); płatności payment_unconfigured. Następny krok: push po
zatwierdzeniu właściciela, potem deploy testowy (pierwsze żywe
wywołania Groq/Mistral/Workers AI).

### CF-9: DREAMS + MISSION CONTROL + PEŁNA PWA CORE (2026-12-15)

Zbudowane ściśle wg `docs/CF9_DREAMS_MISSION_CONTROL_DESIGN.md`
w tej samej aplikacji; APP_VERSION `0.12.0-cf9-pwa`. Testy:
135/135 Miniflare (122 regresji + 13 nowych), typecheck i
`wrangler deploy --dry-run` zielone. Bez pusha i deploya.

**DREAMS (src/dreams.ts)** — nocna konsolidacja: drugi Cron
Trigger `30 1 * * *` + bramka okna 01:00–05:00 Europe/Warsaw
w kodzie (cron Cloudflare jest UTC; poza oknem start jest
odrzucany). Osiem sekcji deterministycznych, zero modeli:
pamięć (contested, duplikaty treści, ten sam podmiot w wielu
rodzajach), ludzie (fakty po review_after / starsze niż progi;
dla faktów wrażliwych propozycja niesie tylko identyfikatory
i kategorię — bez predykatu i wartości, udowodnione testem
z markerem w wartości), błędy (klastry ≥3 wystąpień →
learning_candidate; poniżej progu cisza), prognozy (odchylenie
kalibracji ≥0,25 przy próbce ≥5), budżety (≥80%: minuty CORE,
Neurony, kroki, kolejka), integracje (porażki 24 h + zablokowany
egress), audyt (rotacyjny segment 200 seq łańcucha hashy,
weryfikacja tym samym algorytmem co db.ts), alerty (digest do
briefu). Chunkowanie przez core-events-queue; bez bindingu
kolejki nazwany tryb `inline_fallback`. Capy (wiersze/sekcje/
organizacje/chunki) kończą sekcję statusem `truncated`, nigdy
cichym ucięciem; sekcja padająca kończy się `failed`, a run
i tak się domyka. Idempotencja per (organizacja, data
warszawska).

**Bramka akceptacji** — DREAMS zapisuje wyłącznie propozycje
`dream_items`. Decyzja (`POST /v1/dreams/items/:id/decide`,
audyt `dreams.item_decided`) zwraca `executed: false` i tylko
wskazuje istniejącą ścieżkę bramkową (cykl nauki CF-7, API
pamięci/ludzi). Akceptacja niczego nie wykonuje — test dowodzi,
że pamięć po akceptacji nadal jest `contested`. Propozycje
wygasają po 14 dniach.

**Poranny brief** — treść to wyłącznie liczby i statusy.
Wysyłka na istniejącym cronie 15-minutowym: przed 07:00 Warsaw
nic; bez VAPID status `push_unconfigured` (brief czeka w API/PWA);
z VAPID — claim-then-fan-out CF-3/CF-6, typ `morning_brief`,
payload w pełni generyczny (test deszyfruje pakiet z drutu:
brak treści briefu, brak danych osób).

**Pending approvals (src/approvals.ts)** — jedna kolejka, dwa
rodzaje, zero duplikacji stanu: (1) wywołania integracji
z `requires_approval` parkują jako `awaiting_approval` —
approve zapisuje decyzję przed wykonaniem i wykonuje istniejącym
executorem, reject zamyka jako `blocked`/`approval_rejected`
bez wykonania (test liczy wywołania fixture); (2) kroki misji
czytane read-through z `mission_steps` — resolve deleguje do
bramki GUARDIAN + tokenu PCAFE CF-7 (test: token w odpowiedzi,
krok zewnętrzny drafted, sent=false). Trasy `/v1/approvals`
i alias `/api/approvals`; izolacja organizacji (cudze = 404).

**Mission Control (src/missioncontrol.ts)** — `GET
/v1/mission-control`, tylko odczyt, agregaty z istniejących
tabel: piramida 12/6/3, findings, misje, budżety, dokładność
prognoz, egress 24 h, minuty CORE, DREAMS, watch/push. Każda
sekcja ma `has_data`; pusta organizacja dostaje nazwane puste
sekcje, nie wymyślone liczby.

**PWA (public/)** — pliki `index.html`, `app.js`, `style.css`,
`manifest.json`, `sw.js`, `icon.svg`; generator
`scripts/build-public.mjs` → `src/public-assets.ts`; serwowanie
trasami Workera (decyzja: nie Workers Assets — harness testów
buduje jeden moduł esbuild, brak bindingu assets w Miniflare;
ścieżki publiczne identyczne, zamiana na Assets przy deployu
nie zmienia URL-i). `src/coreweb.ts` skasowany. SW pomija
`/v1/*`, `/api/*`, non-GET i WebSocket (test treści reguł).
Widoki: Centrum Komend i Głosu (barge-in z
`speechSynthesis.cancel()`, Wake Lock z uczciwym fallbackiem,
selektory app_key/subject_key z prawdziwych API, znacznik
dostawcy/modelu tury, telefonia z `GET /v1/core/telephony` —
bez integracji nazwany stan `telephony_unconfigured`, nic nie
jest udawane), Mission Control, Potwierdzenia, Licznik
(n × 99 zł brutto, 300 min/agent, `payment_unconfigured`
oznaczone), Integracje i aplikacje, Pamięć i logi, Sny i brief,
Ustawienia. Ikony PNG nadal tylko lokalne (snapshot przyjmuje
UTF-8) — SVG serwowane.

**Werdykt CF-9: GO (kod)**. Statusy uczciwe bez zmian:
telefonia `telephony_unconfigured` bez integracji właściciela,
TTS serwerowe `unconfigured`, płatności `payment_unconfigured`,
Workers AI `unverified_live`, dostawcy czatu/STT podpięci przez
bramę egress, niezweryfikowani na żywo do czasu sekretów
właściciela. Następny krok: push po zatwierdzeniu właściciela,
potem CF-10 (warstwa niezawodności wg gotowego projektu).

### CF-12: PAKIET UDOSKONALEŃ (2026-12-15)

Migracja `0014_cf12.sql`, APP_VERSION `0.13.0-cf12`. Cztery części
w tym samym Workerze:

**Minuty — model właściciela (finalny)**: koniec jednej puli 300.
Na aktywnego agenta (99 zł brutto/mies. bez zmian): **60 minut
stacjonarnych + 60 minut komórkowych**, dwie osobne pule. Sesja ma
`call_type` (deklarowany przy starcie; bez deklaracji domyślnie
z kanału: głos → mobile, tekst → landline); saldo i blokada 402
osobno per pula. Pakiet dodatkowy (`POST /v1/core/minute-packs`):
**maks. 300 minut za 49 zł brutto = 200 komórkowych + 100
domowych/stacjonarnych**, dwie podpule z własnymi limitami,
zużycie PO pulach agentów (kolejność: agent → pakiet → nadwyżka
zapisana w ledgerze, nigdy nie gubiona). Wersje 600, 750 i limit
40% zostały przez właściciela zastąpione — nie obowiązują.
Płatność za pakiet też `payment_unconfigured` (aktywacja
manualna oznaczona), jak za agentów. Panel PWA: dwa paski pul,
lista agentów 60+60, oferta i lista pakietów.

**Function calling sterowane modelem**: tura dostaje narzędzia
organizacji (aktywne integracje aplikacji + wewnętrzne
read-only `core_account_status`) w formacie dostawcy; Workers AI
= nazwana degradacja `tools_unsupported` (bez cichego udawania).
Pętla maks. 3 iteracje: walidacja JSON Schema PRZED wywołaniem
(błędne parametry = zero kontaktu z endpointem), bramka
`requires_approval` → `pending_approvals` (kind `integration_call`,
bez wykonania), wykonanie tylko przez egress `callIntegration`,
wynik wraca do modelu jako kontynuacja. Odpowiedź tury raportuje
`tools_used` i `function_calling`.

**Governor zapisów D1 + retencja**: wrapper DB liczy zapisy
aplikacji (estymacja: flush co 10 zapisów per isolate, nazwana
granica błędu; księgowość governora poza licznikiem). Limit
`D1_WRITES_DAILY_LIMIT` (domyślnie 90 000). Progi 70/90% → po
jednym wpisie audytu `governor.write_threshold` dziennie +
poziom w Mission Control. Przy 100% odrzucane są TYLKO zapisy
odkładalne (snapshoty watch — cykl `skipped` z audytem); ledger
minut i audyt NIGDY nie są odrzucane. Retencja jako dziewiąta
sekcja DREAMS (`RETENTION_DAYS`, domyślnie 90): snapshoty poza
najnowszym per cel, transkrypty zakończonych sesji, a audyt —
prune wyłącznie zweryfikowanego prefiksu łańcucha z segmentem
archiwum (`audit_archive_segments`) zapisanym PRZED kasowaniem;
`verifyAuditChain` weryfikuje też po prune (test).

**Presety integracji** (seed w migracji, dane nie kod):
`calendar_ics` (ICS/CalDAV read-only, parsowanie do wydarzeń;
RRULE oznaczane bez rozwijania — nazwany limit), `crm_generic`
(mapowanie pól z `config.mapping` na drucie), `telephony_status`
(wymaga endpointu i nazwy sekretu właściciela). Aktywacja bez
wymaganych danych = status `unconfigured`: widoczny w PWA,
niewywoływalny (409), do uzupełnienia przez
`POST /v1/core/integrations/:id/configure`.

**Werdykt CF-12: GO (kod)** — pod warunkiem zielonej pełnej
suity (135 regresji ze zaktualizowanymi asercjami modelu minut
300 → 60+60 + testy CF-12) i zielonego dry-run; liczby w raporcie
końcowym. Statusy uczciwe bez zmian; governor to estymacja
aplikacyjna, nie miernik rozliczeniowy platformy. Następny krok:
push po zatwierdzeniu właściciela; potem przyrost UI LUMEN
(zamówiony przez właściciela zaraz po CF-12), dalej CF-10.

**CF-13 LUMEN (warstwa tożsamości wizualnej PWA)**: tylko UI/UX
w `public/` — zero zmian API, logiki i migracji, wersja
0.14.0-cf13-lumen. Podpis CORE: żywa linia sygnału mózgu
(canvas w nagłówku Centrum Komend i Mission Control) rysowana
czystą, deterministyczną funkcją `buildSignalShape` z
prawdziwych agregatów Mission Control (aktywność piramidy:
misje w toku, otwarte findings, kroki czekające na approval,
sesje 24 h; trafność FORECAST jako 1 − średni Brier z
rozliczonych prognoz — bez próbki rozliczonej linia nie
przypisuje sobie jakości). Brak danych = płaska, przygaszona
linia z nazwanym pustym stanem; puls tylko przy aktywności
> 0, widzialnej karcie i wyłączonym reduced-motion. Światło
zamiast koloru: alerty z ciepłym błyskiem (pula minut ≤ 15%,
nagłówek ≤ 10%, oczekujące potwierdzenia, karta Budżetów przy
governorze `alert_90`/`exhausted`), dostawca jako punkt
świetlny (ciepły przy failoverze z listy prób routera); liczby
jak rzeźba (duże, lekkie, tabularne); karty jako szkło z
świetlną krawędzią; „pieczęć świetlna" po decyzji właściciela
(approval / propozycja DREAMS — decyzja nadal jest rekordem
audytu, pieczęć ją tylko uwidacznia); przejścia widoków jak
przesunięcie wiązki. Dostępność: prefers-reduced-motion
wyłącza animacje i puls (linia statyczna, przewijanie
natychmiastowe), wysoki kontrast (przełącznik w Ustawieniach,
`body.hc`, localStorage `core_hc`; oraz media
prefers-contrast) zamienia poświatę na pogrubione linie i
kontury, także na canvasie; kontrast tekstów ≥ 4,5:1
zachowany. Cache SW: `core-shell-v3-lumen`; ikona = motyw
linii sygnału. Dowód: 144/144 testów Miniflare (142 regresji +
2 CF-13: asercje treści skorupy oraz test jednostkowy
`buildSignalShape` ewaluujący wysyłane źródło na danych
seedowanych i pustych), typecheck i dry-run zielone.
Odchyłki: brak — regresja zachowana bez aktualizacji asercji
(przyrost nie zmienił kodowanych w testach treści poza
dodaniem nowych). Werdykt CF-13: GO (kod). Następny krok:
push po zatwierdzeniu właściciela; dalej CF-10.
