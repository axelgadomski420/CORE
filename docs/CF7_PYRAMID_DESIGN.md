# CF-7 — Piramida agentów samouczących się dla edycji Cloudflare CORE (dawniej RADAR)

> **Rebranding 2026-12-15:** produkt nazywa się obecnie **CORE** (decyzja właściciela). Dokument powstał pod nazwą RADAR — wystąpienia „RADAR" w treści historycznej (etapy, commity, migracje) pozostają jako zapis historii.


**Status: FAZA 1 — projekt (analiza + design). Bez kodu. Budowa (faza 2) rusza po zakończeniu audytu CF-1..CF-6.**

Polecenie właściciela (2026-12-15): „przekopiuj z SALDO i z RADAR workflow agentów, zobacz gdzie lepszy i udoskonal". Niniejszy dokument inwentaryzuje oba systemy z kodu (ścieżki jako dowody), porównuje je per zdolność i projektuje piramidę CF-7 jako **ulepszenie obu**, nie kopię żadnego.

Limity platformy (zweryfikowane, `docs/CLOUDFLARE_ARCHITECTURE.md`): Workflows 3 000 kroków/dzień, Workers AI 10 000 Neuronów/dzień na konto (wspólna pula), D1 100 000 zapisów/dzień, Workers 10 ms CPU i 50 subrequestów na invocation, cron 5 triggerów/konto.

---

## 1. Inwentaryzacja SALDO (dowody z kodu)

### 1.1 Kolektyw agentów — 21 agentów, dwa poziomy definicji

**Poziom definicji** (`~/workspace/saldo/src/domain/agents.ts`, 2 319 linii): `AGENTS: AgentDefinition[]` — 21 agentów, każdy: `id`, `name`, `responsibility` (jedno zdanie, po polsku), `tools` (allowlista nazw narzędzi). Agenci są **czystymi funkcjami** `(twin + forecast + extras → findings)`; nagłówek pliku stanowi: agenci tylko analizują/ostrzegają/rekomendują, nigdy nie wykonują operacji finansowych; opcjonalne wyjaśnienia AI przechodzą przez AI Router, są oznaczone `verified:false` i **nigdy nie zmieniają ustalenia**.

| Agent SALDO | Odpowiedzialność (skrót) | Narzędzia |
|---|---|---|
| CFO | płynność, marża, koncentracja kosztów | digital-twin, bank-transactions, receivables |
| FUTURE | ryzyko płynności z prognozy, przeterminowane należności | digital-twin, cashflow-forecast |
| TAX | terminy/kwoty z Tax Engine, braki danych | tax-engine, tax-calendar, digital-twin |
| ACCOUNTANT | dekretacja, księgi, zgodność rejestrów VAT | posting-proposals, journal, vat-registers |
| NGO | projekty grantowe, Grant Firewall | grant-projects, budget-lines, donations |
| GUARDIAN | niezależna kontrola, weryfikacja pakietów decyzyjnych | digital-twin, documents, integrations, decision-packages |
| STRATEGIST | scenariusze what-if z założeniami i rankingiem | twin, forecast, reports, strategy-simulations |
| RED TEAM | regułowa krytyka scenariuszy z danych | strategy-simulations, experience-memory, twin |
| SCOUT | okazje/sygnały, kursy NBP z oficjalnego źródła | sales-invoices, bank-transactions, nbp-fx |
| LEGAL | compliance informacyjnie (nie porada), rejestr zmian prawnych | legal-calendar, legal-changes, documents |
| OPERATOR | bezpieczne operacje wewnętrzne z kolejki; mandatowe odrzuca | operator-queue, operator-schedules, pcafe-lite |
| LEARNING | meta-analiza kolektywu, scorecards, dryf, propozycje strojenia | experience-memory, scorecards, shadow-backtest |
| PAYROLL | kadry/płace: końce umów, terminy DRA/PIT | employees, contracts, payroll-runs |
| BANKING | połączenia bankowe read-only, anomalie, opłaty | bank-connections, transactions, matches |
| MEMORY | konflikty decyzji, nieaktualne informacje; hipoteza ≠ fakt | memory-records, decision-registry |
| GOVERNMENT | sprawy urzędowe: organ, terminy, checklisty; przygotowuje, nie składa | cases, case-deadlines, case-checklist |
| DOCUMENT | klasyfikacja dokumentów, duplikaty, wygasanie | documents, extractions, evidence-id |
| PAYMENT | pakiety płatności do akceptacji; nigdy nie wykonuje przelewu | payment-packages, invoices, transactions |
| SUPPLIER | dostawcy: wzrosty, koncentracja, wygasające umowy | counterparties, invoices, contracts |
| GRANT | nabory dodane ręcznie z regulaminem; bez wymyślania konkursów | grant-projects, grant-calls, grant-firewall |
| CEO | koordynator: dedupe ustaleń, konflikty, Top 3, pakiety decyzyjne | agent-findings, strategy-simulations, decision-packages, experience-memory |

**Poziom kontraktów** (`~/workspace/saldo/src/domain/brain.ts`, „SALDO BRAIN"): `AgentContract` — wersjonowany kontrakt per agent: `input[]`, `output[]`, `dataScope` (musi zawierać `own-organization-only`), `permissions[]`, `tools[]`, `limits {maxFindings: 100, maxEvidencePerFinding: 10}`, `timeoutMs` (30 s; OPERATOR 120 s), `retry {maxAttempts, backoffMs}` (OPERATOR 3, reszta 1), `errorPolicy` (tekstowa zasada: błąd agenta zapisywany, nie blokuje innych; brak danych zgłaszany jawnie, nigdy zgadywanie), `canExecute` (true **tylko** OPERATOR), `requiresMandateForExecution: true`. `validateAgentContract()` odrzuca m.in.: zakazane uprawnienia (`expand-own-permissions`, `execute-payment`, `file-declaration`, `change-tax-rules`), brak ograniczenia do własnej organizacji, wykonanie przez kogoś innego niż OPERATOR.

**Ustalenia (findings)** mają typowaną evidencję (`FindingEvidence.kind` — 30+ rodzajów: invoice, transaction, forecast, tax-obligation, legal-act, payment-package, memory-record, case…) i `dedupeKey` per reguła (np. `cfo:liquidity-buffer-low`) — deduplikacja jest własnością reguły, nie post-processingu.

### 1.2 Weryfikacja — najsilniejsza strona SALDO

- **RED TEAM jako osobny moduł** (`src/domain/redteam.ts`): niezależne przeliczenia odrębnym kodem — `independentSumMinor`, `verifyForecast`, `verifyTaxCalculation`, `verifyPayrollTotals`, `verifyPaymentPackage`, `verifyStatementBalance`, `verifyAnnualSummary`. W `brain.ts` dodatkowo `redTeamVerifyCalculation` (sumowanie BigInt w odwrotnej kolejności — celowo inna ścieżka niż producent) i `redTeamVerifyDeadline` (termin bez potwierdzonego doręczenia nie może być ustawowy).
- **GUARDIAN** w dwóch postaciach: `guardianGate()` (kill switch, zgoda, mandat dla operacji nieodwracalnych, limity, lista akcji zakazanych) oraz `guardianCheck()` w `autonomy.ts` — werdykt `pass|warn|block` z listą typowanych kontroli o severity block/warn/info (kompletność evidencji = block, duplikat = block, Grant Firewall = block…).
- **CEO** (`docs/COLLECTIVE.md`): deduplikacja ustaleń między agentami, wykrywanie konfliktów, Top 3 priorytetów, pakiety decyzyjne z rekomendacją dla człowieka.

### 1.3 PCAFE i mandaty (`src/domain/autonomy.ts`, 911 linii)

- Maszyna stanów PCAFE: `planned → checked → awaiting_approval → approved → executing → evaluated`, odgałęzienia `failed|blocked|rejected|needs_reconciliation|cancelled`; reguła audytowa F-17: `blocked` wraca tylko do `planned` (pełna rewalidacja), nigdy wprost do `approved`.
- **Token wykonania**: jednorazowy, TTL 5 min, w bazie tylko hash SHA-256 powiązany z hashem zamrożonego pakietu (kanoniczne JSON — klucze sortowane rekurencyjnie); zmiana dowolnego parametru po akceptacji unieważnia token; weryfikacja constant-time.
- **Mandaty**: `evaluateMandate` (okna czasowe Europe/Warsaw, limity pojedyncze/dzienne, status active/paused/revoked), `simulateImpact` przed wykonaniem, `autonomyPaused`/kill switch.
- **Autonomia skalowana** (`autonomy-scaling.ts`): detekcja co 15 min (sygnały: deadline, contract-expiry, term-expiry, liquidity-gap, anomaly, approval) z dedupe; `delegatedGate` — delegowana autonomia tylko dla akcji bezpiecznych (`isSafeDelegatedAction`); backpressure kolejki, paginacja kursorowa, percentyle latencji.

### 1.4 Uczenie SALDO — trzy warstwy

1. **Pamięć doświadczeń** (`experiences.ts`, 862 linie): rekord typowany (kind: finding/match/extraction/tax/posting/strategy/operator/learning/pcafe/category/forecast outcome), wynik `pending|confirmed|refuted|partial`, status weryfikacji, skuteczność 0–1; zapis idempotentny per (organizacja, kind, subject). Wpływ na priorytety: `applyExperiencePriorities` — baza per severity + korekta **maks. ±15 pkt** (`MAX_PRIORITY_ADJUSTMENT`), jawna lista doświadczeń, które wpłynęły.
2. **LEARNING** (`learning.ts`, 662 linie): scorecards per agent (confirmed rate, false-intervention rate, dryf = spadek ≥20 pp przy próbkach ≥3, `smallSample` jawne), 6 pętli domenowych (categorization, matching, extraction, forecast, collections, offers) ze statystykami okien i dryfem; propozycje reguł dopiero po **≥3 dowodach** (`RULE_PROPOSAL_EVIDENCE_THRESHOLD`); propozycje strojenia priorytetów: **shadow mode + backtest** na historycznych zdecydowanych ustaleniach przed propozycją (`backtestTuning`, `shadowCompareCategoryRule`).
3. **Cykl Continuous Learning** (`memory.ts`): `LEARNING_CYCLE` 12 kroków OBSERVE→…→REMEMBER; bramka wdrożeniowa `PROPOSAL_STAGES`: propose→review→test→approve→deploy→monitor→rollback z maszyną przejść; `FORBIDDEN_LEARNING_SCOPES` (security, permissions, tax-rules, pricing, providers, external-data-sharing, irreversible-finance) — propozycje w tych zakresach zapisywane, ale blokowane przed approve/deploy.

### 1.5 Pamięć, Twin, forecast, scheduler

- **Pamięć typowana** (`memory.ts`): typy rekordów, klasyfikacje, statusy weryfikacji, `scanForSecrets` przy zapisie, wykrywanie konfliktów (`detectConflicts`), staleness (`isStale`), hash dedupe; rejestr decyzji; hipoteza nigdy nie jest faktem.
- **Digital Twin** (`twin.ts`): deterministyczny obraz stanu z provenance (source, confidence) per składnik i health score; **forecast** (`forecast.ts`): scenariusze base/optimistic/pessimistic/crisis z jawnymi założeniami, zdarzenia z certainty `confirmed|estimated|planned`, sezonowość z historii; zobowiązania nie maleją w scenariuszu optymistycznym (zasada z audytu RED TEAM).
- **Scheduler** (`scheduler.ts`): sloty Europe/Warsaw, polityka missed-slot (`run-once-late|skip`), freshness slotu 180 s, dedupe wykryć.
- **OPERATOR** (`operator.ts`): typy zadań z listą `MANDATE_ONLY_KINDS` odrzucanych na wejściu, max 3 próby, backoff, statusy, harmonogramy daily/weekly/monthly.

Dokumentacja SALDO: `docs/COLLECTIVE.md`, `docs/AUTONOMY_PCAFE.md`, `docs/COLLECTIVE_LEARNING.md`, `docs/DIGITAL_TWIN.md`, `docs/FUTURE_ENGINE.md`.

---

## 2. Inwentaryzacja RADAR — monolit

### 2.1 Kontrakty agentów — 22 agenci (`packages/agents/src/contracts.ts`, 512 linii)

`AgentContract`: `id`, `version` (semver), `role`, `description`, `tools` (allowlista z zamkniętego `KNOWN_TOOLS`, 14 narzędzi), `permissions` (zamknięta lista 12), schematy I/O **Zod** (`agentStepInputSchema/OutputSchema`), `timeoutMs` (domyślnie 120 s, zakres 1–600 s), `maxIterations` (1–10), `costLimit {amount USD}` (domyślnie 0,50), `successCriteria[]` (wymagane niepuste), `pyramidTier`, `runtimeStatus: active|skeleton|planned` (uczciwy status uruchomieniowy), `providerPhase`. `validateAgentContract()` **rzuca wyjątek** przy: nieznanym id/narzędziu, uprawnieniu spoza listy, uprawnieniu z `FORBIDDEN_PERMISSIONS` (`external:execute|send|publish`, `payment:execute`, `budget:increase`, `security:weaken`, `approval:decide`, `credentials:read`), tierze niezgodnym z mapowaniem piramidy.

Skład (tier piramidy): **coordinator** — ORCHESTRATOR, PLANNER, CRITIC; **supervisor** — VERIFY, SOURCE, DEEP_RESEARCH, REPORT, MEMORY, LEARNING, SECURITY; **worker** — SEARCH, WEB, SOCIAL, BUSINESS, MARKET, PRICE, DATA, DOCUMENTS, VISION, DUPLICATE, WATCH, MONITOR. Mapowanie nazw z promptu: MUSE = funkcja ORCHESTRATOR+PLANNER (nie osobny kontrakt), RESEARCH = alias DEEP_RESEARCH.

Różnica wobec SALDO: kontrakty RADAR są **maszynowo walidowane schematami** i mają kryteria sukcesu oraz status uruchomieniowy; kontrakty SALDO mają bogatszy `errorPolicy`, limity evidencji i semantykę wykonania/mandatu.

### 2.2 Piramida Muse (`packages/agents/src/pyramid.ts`, 106 linii)

Czyste funkcje + dane: tier→model (`worker→muse-ember-1.1`, `supervisor→muse-spark-1.3`, `coordinator→muse-wonder-1.0`), `escalateTier()` (jeden poziom w górę po błędzie/niskiej pewności; eskalacja zapisywana jako próba rozwiązania w Failure Memory; bramki routera stosowane ponownie), `isVerificationCandidate()` — **producent ≠ weryfikator**: kandydat musi być innym modelem **i** ściśle wyższym tierem; wynik z tieru coordinator **nie ma** w piramidze uprawnionego weryfikatora modelowego (świadomy sufit: fallback do weryfikacji deterministycznej albo człowieka). Modele Contributor zablokowane globalnie (trenują na treści) — `router.ts: isContributorModelId()`.

### 2.3 Silnik workflow (`packages/agents/src/engine.ts`, 1 133 linie; migracje 0003/0004)

- Formalna maszyna stanów misji i kroków; kroki równoległe i warunkowe (`depends_on`, `condition`), checkpointing, pause/resume/replay; priorytet misji 1–1000.
- Retry per krok (max_attempts, backoff wykładniczy z jitterem 0,5–1,5×), klasyfikacja błędów retryable/non-retryable; wyczerpanie → `dead` (dead-letter) z powodem; kroki, których zależności nigdy nie doszły do stanu terminalnego, też → `dead` z powodem.
- Bramki przed każdym krokiem: kill switch i poziom autonomii z `organization_settings`, budżet misji; kroki zewnętrzne = draft `sent:false` po approval.
- Raport misji składany z claimów (`collectClaims`, `buildReport`): raport bez claimów z cytowaniami nie może być kompletny (reguła Etapu 5).
- Szablony (`templates.ts`): `company-research`, `market-scan` jako wersjonowane dane z walidacją definicji (te same szablony zaszyte w migracji CF 0003).

### 2.4 Uczenie RADAR (`packages/agents/src/learning.ts`, 424 linie; migracja 0005)

- **Failure Memory**: `failureFingerprint` deterministyczny (agent + krok + klasa błędu + znormalizowany szablon błędu + sygnatura kluczy kontekstu po sanityzacji); kontekst sanityzowany przed zapisem (`sanitizeContext`: usuwanie kluczy wrażliwych, maskowanie e-mail/IBAN/UUID/tokenów, limity głębokości/długości); dedupe per organizacja licznikiem wystąpień; **wszystkie próby rozwiązania, także nieskuteczne**, jako rekordy `failure_attempts`.
- **Anty-powtórka**: strategia (agent+krok+rodzaj) z ≥2 nieskutecznymi próbami w tej samej klasie błędu → blokada kolejnego wykonania do `retry_justification` użytkownika; **SECURITY zwolniony** (uczenie nigdy nie tłumi pracy krytycznej dla bezpieczeństwa); `METRIC_MIN_SAMPLE = 5` — poniżej metryka to `insufficient_data`, nie liczba.
- **Porażki modeli**: osobny fingerprint obejmujący provider/model/tier jako wartości (`modelFailureFingerprint`), klasy błędów modeli, sprzężenie z eskalacją tieru piramidy.
- **Przypadki regresyjne jako dane** (`engine.ts`: regression cases z migracji 0005) — wykonywalne scenariusze z błędów, nie generowany kod.
- **Propozycje z porażek** (`apps/api/src/modules/learning/routes.ts`): propozycja strategii z porażki ze statusem `proposed` — „zmienia nic, dopóki użytkownik nie zatwierdzi"; budżety/uprawnienia/polityka bezpieczeństwa są **poza schematem propozycji** (nie da się ich zaproponować).
- Warstwy pamięci (`memories` w 0005): rekordy typowane z provenance; warstwa globalna tylko zanonimizowana i po approval.

### 2.5 Router i polityki (`router.ts` 1 092 linie, `policies.ts`, `scoring.ts`, `benchmarks.ts`)

Tryby `ZERO_COST` (domyślny) / `EMERGENCY` / `AUTONOMOUS_BUDGET`; adaptery OpenRouter + OpenAI-compatible BYOK + `meta-muse` (zweryfikowany kontrakt dev.meta.ai, bez klucza `unconfigured`); routing FREE-FIRST→VALIDATION→CRITIC→PREMIUM; budżety org/misja/agent/model egzekwowane **przed** wywołaniem, alerty 70/90/100%; ledger bez treści promptów (`hashPrompt`); polityki per dokładny model i klasę danych (`public|internal|confidential`): seed zero zatwierdzonych, confidential wymaga approved + zweryfikowanego DPA, modele free nigdy confidential, odrzucenie = `blocked_policy` w ledgerze; scoring modeli wyłącznie z ledgeru (min. 10 wywołań, inaczej `insufficient_data`); benchmark harness z 3 fixture'ami; circuit breaker (per proces — nazwane ograniczenie).

### 2.6 Klasyfikacja S1–S16

`docs/CORE_AUTONOMY_AUDIT.md` §4 klasyfikuje 16 wzorców SALDO (klasy 1 zachować – 5 zastąpić): m.in. S9 bramki uczenia i S10 ograniczony wpływ przyjęte bez zmian koncepcyjnych; S2/S3/S4 (GUARDIAN/RED TEAM/PCAFE) przyjęte z ulepszeniem „werdykt jako część maszyny stanów"; S13 hash-chain wdrożony później w migracji 0010 monolitu i w CF-1; S16 (styl monolitycznych plików + domena podatkowa) odrzucony. CF-7 **nie klasyfikuje od nowa** — dziedziczy tę macierz i dokłada tylko to, czego klasyfikacja nie obejmowała (patrz §4.6).

---

## 3. Macierz porównawcza per zdolność

| Zdolność | Lepszy | Dowód i uzasadnienie |
|---|---|---|
| Kontrakty agentów | **RADAR** (szkielet) + **SALDO** (semantyka) | RADAR: schematy Zod I/O, kryteria sukcesu, status uruchomieniowy, walidacja wyjątkiem, limity kosztu (`contracts.ts`). SALDO: `errorPolicy` jako reguła zachowania, limity evidencji per finding, semantyka `canExecute`/mandatu (`brain.ts`). Żaden nie ma obu kompletów. |
| Orkiestracja / workflow | **RADAR** | Formalna maszyna stanów, kroki równoległe/warunkowe, checkpoint/resume/replay, dead-letter z klasyfikacją błędów (`engine.ts`). SALDO: kolejka OPERATORA + sloty schedulera — solidne, ale bez grafu kroków i bez replay. |
| Koordynacja kolektywu | **SALDO** | CEO: dedupe ustaleń po `dedupeKey` reguł, wykrywanie konfliktów, Top 3, pakiety decyzyjne (`agents.ts`, `COLLECTIVE.md`). RADAR ma DUPLICATE+CRITIC jako kroki szablonu, ale bez semantyki konfliktów między ustaleniami i bez priorytetyzacji Top-N dla człowieka. |
| Weryfikacja | **SALDO** | RED TEAM to osobny moduł z niezależnymi przeliczeniami 7 typów obiektów + werdykty GUARDIAN pass/warn/block z typowanymi kontrolami. RADAR: zasada producent≠weryfikator jest silniejsza **dla modeli** (tier wyżej), ale weryfikacja deterministyczna treści (przeliczenie claimów/cytowań) jest szkieletem VERIFY, nie modułem przeliczeń. |
| Bramki wykonania | **SALDO** | PCAFE + token jednorazowy powiązany z hashem zamrożonego pakietu + mandaty z oknami/limitami + `needs_reconciliation` (`autonomy.ts`). RADAR ma approval gate i zamrożony plan, ale bez tokenu wykonania i bez stanu reconciliation. |
| Uczenie na błędach | **RADAR** | Failure Memory z fingerprintem, sanityzacją, próbami nieskutecznymi i anty-powtórką jest mechanizmem, którego SALDO nie ma (SALDO ma pamięć **wyników**, nie pamięć **porażek** z blokadą powtórek). |
| Uczenie na wynikach / strojenie | **SALDO** | Scorecards z dryfem, pętle domenowe, próg ≥3 dowodów, shadow+backtest przed propozycją, wpływ ±15 jawny (`learning.ts`, `experiences.ts`). RADAR: metryki z `insufficient_data` i propozycje z porażek, ale bez scorecardów agentów i bez backtestu propozycji. |
| Bramka wdrożeniowa uczenia | **remis** | SALDO: pełny cykl 9 etapów z maszyną przejść i zakresami zakazanymi (`memory.ts`). RADAR: propozycja zmienia-nic-do-akceptacji + zakresy poza schematem (silniejsze konstrukcyjnie, węższe procesowo — brak etapów test/monitor/rollback). |
| Pamięć | **SALDO** (typowanie) / **RADAR** (higiena) | SALDO: typy, konflikty, staleness, rejestr decyzji (`memory.ts`). RADAR: sanityzacja kontekstu przed zapisem i warstwa globalna tylko po approval (`learning.ts`). |
| Planowanie | **RADAR** | Planner regułowy PL/EN z provenance `rule_based`, strategie wersjonowane z rollbackiem; SALDO planuje scenariuszami STRATEGIST (silne w domenie finansowej, nieprzenośne). |
| Raportowanie | **RADAR** | Raport z claimów z cytowaniami i regułą „bez claimów ≠ complete" + provenance per claim (0,9/0,7/0,2). SALDO: findings z evidencją typowaną — bogatsze typy, słabsza reguła kompletności. |
| Obserwowalność | **RADAR** | Ledger wywołań modeli bez promptów, metryki silnika z bazy, scoring z ledgeru, hash-chain audytu (po 0010). SALDO: scorecards i metryki kolektywu — dobre, ale bez ledgera kosztów modeli i bez łańcucha audytu w tej samej formie. |
| Bezpieczeństwo danych modeli | **RADAR** | Polityki per model + klasa danych + DPA + blokada Contributor + budżety przed wywołaniem. SALDO S11 to pierwowzór (rejestr zatwierdzeń/DPA), RADAR go zaimplementował szerzej (Etap 6). |
| Słabe w obu | — | (a) Weryfikacja **jakości** wyników modeli opiera się na regułach i ludziach — żaden system nie ma taniej, wiarygodnej oceny semantycznej; (b) uczenie nie obejmuje **kosztu błędów** (scorecardy liczą trafność, nie szkodę); (c) brak mechanizmu **zapominania** przestarzałych strategii poza staleness pamięci SALDO; (d) w obu koordynator jest pojedynczym punktem wąskiego gardła poznawczego (CEO/ORCHESTRATOR). |

**Co jest tylko w SALDO:** PCAFE z tokenem wykonania, mandaty, Digital Twin + forecast scenariuszowy, scorecards/dryf agentów, pętle domenowe, shadow-backtest propozycji, pełny cykl wdrożeń uczenia, detekcja sygnałów co 15 min z dedupe (odpowiednik watch w RADAR jest prostszy), werdykty GUARDIAN z typowanymi kontrolami.
**Co jest tylko w RADAR:** piramida tierów modeli z eskalacją i regułą producent≠weryfikator, Failure Memory z anty-powtórką, polityki per model/DPA, scoring modeli z ledgeru, benchmark harness, przypadki regresyjne jako dane, raporty z claimów/cytowań, silnik workflow z replay.

---

## 4. Projekt CF-7

### 4.1 Zasady nadrzędne (dziedziczone, nie negocjowane)

1. Deterministyczny rdzeń decyduje; model co najwyżej komentuje z `verified:false` (S14, wspólne obu systemom).
2. Żaden agent nie wykonuje działań zewnętrznych; krok zewnętrzny = draft po approval (RADAR) — w CF wzmocnione tokenem PCAFE (§4.6 pkt 2).
3. Uczenie ma wpływ ograniczony, jawny i odwracalny; nigdy na bezpieczeństwo, budżety, uprawnienia (S10 + zakresy zakazane SALDO + zakresy poza schematem RADAR — CF-7 bierze **sumę** ograniczeń).
4. Brak danych = jawny status (`blocked/no_provider`, `insufficient_data`, `unconfigured`), nigdy wynik wymyślony.
5. Budżety platformy są częścią kontraktu: kroki Workflows, Neurony i zapisy D1 rezerwowane **przed** wykonaniem, jak budżety modeli w routerze RADAR.

### 4.2 Skład piramidy CF-7 (pochodzenie per element)

Trzy warstwy RADAR (worker/supervisor/coordinator) zachowane; skład agentów = kontrakty RADAR, wzbogacone o semantykę SALDO tam, gdzie macierz wskazuje SALDO.

**Warstwa 0 — Bramki (poza piramidą, kod deterministyczny, nie agenci):**
| Element | Pochodzenie | Uwaga CF |
|---|---|---|
| SECURITY gate (polityka kroków, kill switch, poziom autonomii) | RADAR (krok `policy` w szablonach) | sprawdzany przy planowaniu i ponownie przed każdym krokiem (S12) |
| GUARDIAN verdict pass/warn/block z typowanymi kontrolami | **SALDO** (`guardianCheck`) | NOWE w CF: werdykt jako warunek przejścia kroku approval, nie raport obok; kontrole okrojone do domeny RADAR (evidencja kompletna, duplikat, budżet, źródło cytowane) |
| Budżety: kroki 3 000/d, Neurony 10 000/d, zapisy D1 | nowe (CF) | jeden licznik dzienny per zasób, rezerwacja przed startem misji (§4.4) |

**Warstwa 1 — Wykonawcy (worker):** SEARCH, WEB, BUSINESS, MARKET, PRICE, DATA, DOCUMENTS, DUPLICATE, WATCH, MONITOR (RADAR, bez zmian składu). Model: Workers AI (free) albo Ember po kluczu. Ulepszenie z SALDO: każdy wynik wykonawcy to **finding z typowaną evidencją i `dedupeKey` reguły** (SALDO `agents.ts`) zamiast samego outputu kroku — dedupe i konflikty stają się możliwe na poziomie wyników, nie tylko kroków.

**Warstwa 2 — Nadzorcy (supervisor):** VERIFY, SOURCE, DEEP_RESEARCH, REPORT, MEMORY, LEARNING (RADAR). Model: Workers AI (większy udział puli) albo Spark. Wzmocnienia:
- VERIFY dostaje **moduł przeliczeń deterministycznych** na wzór `redteam.ts` SALDO, ale dla domeny RADAR: przeliczenie claimów raportu wobec snapshotów źródeł, weryfikacja cytowań (czy cytowany fragment istnieje w pobranej treści), przeliczenie liczb w raporcie z danych kroków — odrębnym kodem niż producent raportu.
- MEMORY dostaje typowanie, konflikty i staleness z `memory.ts` SALDO (RADAR ma higienę/sanityzację; SALDO ma semantykę).

**Warstwa 3 — Koordynacja (coordinator):** ORCHESTRATOR, PLANNER, CRITIC (RADAR) + **funkcja CEO** z SALDO jako tryb ORCHESTRATORA (nie nowy agent — zgodnie z zasadą RADAR, że MUSE/CEO to funkcja, nie kontrakt): deduplikacja ustaleń po dedupeKey, wykrywanie konfliktów między agentami, Top 3 priorytety i pakiet decyzyjny dla człowieka na końcu misji. Model: Wonder po kluczu; bez klucza koordynacja jest deterministyczna (planner regułowy), a kroki modelowe coordinatora są `blocked/no_model` — nazywane, nie udawane.

**Wykonawca operacji:** odpowiednik OPERATORA SALDO **nie powstaje** w CF-7 — edycja CF nie ma sesji użytkownika ani mandatów; jedynym „wykonaniem" jest wysyłka Web Push i zapis alertów, realizowane przez kod platformy CF-1..CF-6, nie przez agenta. To świadoma degradacja względem obu oryginałów (nazwana w §4.7).

### 4.3 Kontrakt agenta CF-7 (suma obu systemów)

Pola RADAR (Zod-style walidacja po stronie kodu Workera, bez zależności Zod w Workerze — walidator własny, jak reszta CF) + pola SALDO:

```
id, version, role, description,
tools[]            (allowlista CF: search_providers|web_fetch|registries|rss|watch|knowledge|model|audit|draft)
permissions[]      (lista zamknięta RADAR; FORBIDDEN jak RADAR)
inputKinds[] / outputKinds[]        (SALDO: nazwy zbiorów danych)
dataScope: 'own-organization-only'  (SALDO, obowiązkowe)
evidenceKinds[]    (SALDO: typowana evidencja wyników)
limits { maxFindings, maxEvidencePerFinding, maxStepsPerMission, maxNeuronsPerCall }
timeoutMs, retry { maxAttempts, backoffMs }
errorPolicy        (SALDO: tekstowa reguła — brak danych jawnie, błąd nie blokuje innych)
successCriteria[]  (RADAR, wymagane)
pyramidTier        (RADAR)
runtimeStatus      (RADAR: active|skeleton|planned — uczciwość statusu)
canExecute: false  (w CF zawsze; pole istnieje, by walidator mógł odrzucić true — reguła SALDO „tylko OPERATOR", w CF nikt)
```

Walidator odrzuca kontrakt przy: zakazanym uprawnieniu, braku `own-organization-only`, `canExecute=true`, tierze niezgodnym z mapowaniem, pustych kryteriach sukcesu, limitach poza zakresami (zakresy z obu walidatorów: findings 1–500, timeout 1 s–300 s dla kroków CF — węziej niż monolitowe 600 s, bo krok Workflow ma własny budżet; maxAttempts 1–5).

### 4.4 Mapowanie na prymitywy CF i budżety

- **Krok misji = krok Workflow** (jak CF-2): jeden agent = jeden krok; checkpoint w D1 po kroku; approval gate CF-2 bez zmian semantyki.
- **Budżet Neuronów per warstwa** (pula konta 10 000/d, reset 00:00 UTC): worker 50%, supervisor 30%, coordinator 15%, rezerwa 5% (niewykorzystana wraca do puli następnego dnia — nie kumuluje się). Licznik w D1 (`ai_budget_days`, wzór jak `queue_budget_days` z CF-6 i budżet kroków z CF-2): rezerwacja szacunku przed wywołaniem, rozliczenie po faktycznym zużyciu, odmowa = krok `blocked/ai_budget_exhausted` z audytem. Szacunek kosztu modelu Workers AI liczony z dokumentacji modelu (Neurony per token) — tabela kosztów w kodzie, wersjonowana; model spoza tabeli = niedostępny, nie zgadywany.
- **Muse po kluczu właściciela**: te same tiery mapowane na Ember/Spark/Wonder przez adapter HTTP z Workera (kontrakt dev.meta.ai jak w monolicie); polityki per model i klasy danych z routera RADAR przeniesione jako tabele D1 (seed: zero zatwierdzonych; confidential wymaga approved + DPA; Contributor zablokowany w kodzie); budżet płatny domyślnie 0 USD — wywołanie płatne bez budżetu = `blocked_policy`, jak w monolicie. Workers AI jest **osobnym torem** od Muse: tier decyduje o modelu w obrębie aktywnego toru; tor wybiera konfiguracja organizacji (domyślnie `workers_ai`), nigdy agent.
- **Zapisy D1**: piramida dokłada zapisy ustaleń, porażek i prób; audyt CF policzył arytmetykę dnia — CF-7 przyjmuje limit ustaleń per misja z kontraktu i licznik zapisów jako czwarty budżet dzienny z alertem przy 80% (bez twardej blokady monitoringu: WATCH ma pierwszeństwo zapisu przed misjami — reguła priorytetu zapisana w kodzie kolejki startu misji).

### 4.5 Failure Memory i uczenie w D1 (szkic migracji 0008)

Tabele (nazwy jak monolit, schemat uproszczony do D1):

```sql
agent_contracts        (agent_id, version, tier, contract_json, PRIMARY KEY(agent_id, version))
findings               (id, org_id, mission_id, step_id, agent_id, type, severity,
                        dedupe_key, evidence_json, status, created_at,
                        UNIQUE(org_id, mission_id, dedupe_key))
failures               (id, org_id, fingerprint, agent_id, step_key, kind, error_class,
                        error_template, context_json /*po sanityzacji*/, occurrences,
                        first_seen_at, last_seen_at, UNIQUE(org_id, fingerprint))
failure_attempts       (id, failure_id, org_id, strategy_key, outcome, note, created_at)
retry_justifications   (id, org_id, strategy_key, error_class, justification, created_at)
experiences            (id, org_id, kind, subject_key, outcome, verification_status,
                        effectiveness, payload_json, created_at,
                        UNIQUE(org_id, kind, subject_key))
learning_proposals     (id, org_id, scope, stage, payload_json, evidence_json,
                        backtest_json, strategy_version, created_at, decided_at)
strategy_versions      (org_id, strategy_key, version, config_json, status, PRIMARY KEY(org_id, strategy_key, version))
ai_budget_days         (day, tier, reserved_neurons, used_neurons, PRIMARY KEY(day, tier))
model_policies         (org_id, provider, model, data_class, decision, dpa_ref, PRIMARY KEY(org_id, provider, model, data_class))
```

Mechaniki:
- Fingerprint, sanityzacja i anty-powtórka: **port 1:1 logiki** z `learning.ts` monolitu (te same reguły normalizacji szablonu błędu i kluczy wrażliwych — implementacja TS w Workerze, bez Node crypto: SHA-256 przez WebCrypto, jak hash-chain CF-1).
- Eskalacja tieru po porażce/niskiej pewności (RADAR `pyramid.ts`): próba zapisywana w `failure_attempts` z notą `tier_escalation:from->to`; bramki (budżet Neuronów albo polityka Muse) stosowane ponownie dla wyższego tieru.
- Producent ≠ weryfikator: reguła RADAR bez zmian; na torze Workers AI weryfikatorem nie może być ten sam model, a przy jednym dostępnym modelu free weryfikacja spada na **moduł deterministyczny VERIFY** (§4.2) albo człowieka — sufit nazwany, jak w monolicie dla tieru coordinator.
- Doświadczenia (SALDO): wyniki ustaleń i misji zapisywane jako `experiences` z outcome i weryfikacją; wpływ na priorytety kroków/ustaleń maks. ±15, jawny, critical nigdy nie obniżane (S10).
- Scorecards (SALDO): LEARNING liczy per agent z `findings`+`experiences`: confirmed/false-intervention rate, dryf ≥20 pp, `smallSample` <3, metryki <5 próbek = `insufficient_data` (reguła RADAR). Scorecard jest **daną wejściową propozycji**, nie automatyczną zmianą.
- Propozycje uczenia: cykl SALDO propose→review→test→approve→deploy→monitor→rollback jako `stage` w `learning_proposals`, przy czym etap `test` = **shadow + backtest na przypadkach regresyjnych** (RADAR: przypadki jako dane) i/lub backtest na historycznych ustaleniach (SALDO) — propozycja bez wyniku testu nie może wejść w `approve`. Zakresy zakazane: suma list SALDO i RADAR; propozycja w zakresie zakazanym zapisywana ze `stage='rejected'` i powodem przy tworzeniu. Aktywacja = nowa wersja w `strategy_versions` (rollback = powrót statusu do poprzedniej wersji), nigdy edycja w miejscu.
- Zapominanie (luka obu — §4.6 pkt 4): strategie bez skutecznych zastosowań przez 90 dni dostają status `stale` i nie wpływają na priorytety do rewalidacji.

### 4.6 Ulepszenia względem obu oryginałów (konkretne)

1. **Kontrakt = suma walidacji** (§4.3): żaden oryginał nie miał jednocześnie schematów, kryteriów sukcesu, limitów evidencji, errorPolicy i zakazu wykonania egzekwowanego walidatorem.
2. **Token wykonania PCAFE dla kroków zewnętrznych**: CF-2 ma approval gate; CF-7 dokłada jednorazowy token (hash w D1, TTL 5 min, powiązany z hashem zamrożonego kroku) między `approve` a wykonaniem draftu — przejęte z SALDO, nieobecne w RADAR. Zmiana parametrów kroku po akceptacji unieważnia token (test).
3. **Stan `needs_reconciliation`** (SALDO) dla kroków zewnętrznych o niejednoznacznym wyniku: brak ślepego retry, misja czeka na decyzję człowieka; klasyfikacja błędów RADAR dostaje klasę `ambiguous` mapowaną na ten stan zamiast `dead`.
4. **Zapominanie strategii** (§4.5): żaden system nie miał mechanizmu wygaszania; CF-7 dodaje `stale` po 90 dniach bez skutecznego zastosowania.
5. **Koszt błędu w scorecardach**: obok trafności — liczba alertów/ustaleń krytycznych wygenerowanych przez błędną strategię (z `experiences.outcome='refuted'` o severity critical); propozycja strojenia strategii o wysokim koszcie błędu wymaga `approve` człowieka niezależnie od backtestu.
6. **Budżet Neuronów per warstwa z rezerwą** — w monolicie budżety są per org/misja/agent/model w USD; pula Workers AI jest kontowa i dzienna, więc CF-7 dokłada wymiar warstwy i rezerwę 5% — żaden oryginał nie rozliczał wspólnej puli kontowej.
7. **Findings z dedupeKey jako wspólny język wyników**: SALDO miało to dla ustaleń finansowych; RADAR miał claimy raportów. CF-7: wynik każdego kroku modelowego i deterministycznego przechodzi przez findings z dedupeKey i evidencją, więc dedupe/konflikty CEO działają na wszystkim, a raport misji składa się z findings (claim = finding z evidencją źródłową) — jedna semantyka zamiast dwóch.

### 4.7 Limity i degradacje nazwane

- Workers AI nie działa w Miniflare: testy CF-7 używają fałszywego adaptera modeli (kontrakt jak adapter monolitu); żywe wywołania Workers AI będą zweryfikowane dopiero po deployu na koncie właściciela — do tego czasu status toru `workers_ai` to `unverified_live`, a nie `connected`.
- Bez klucza Muse i bez deployu piramida działa w trybie deterministycznym + fałszywy adapter w testach; kroki czysto modelowe bez toru = `blocked/no_model`.
- Pula 10 000 Neuronów/dzień jest na konto, nie per organizacja: przy wielu organizacjach obowiązuje kolejka sprawiedliwości prosta (rezerwacje w kolejności zgłoszeń, brak priorytetów) — nazwane ograniczenie Free.
- Brak OPERATORA/mandatów/tokenów poza krokami draft (patrz §4.2) — edycja CF nie wykonuje działań w świecie poza alertami i pushem.
- Eskalacja tieru na torze Workers AI ma sufit: modele free różnią się słabo; eskalacja zmienia model tylko, jeśli tabela kosztów zna ≥2 modele na torze — inaczej eskalacja = przejście do weryfikacji deterministycznej (nazwane, nie udawane jako „wyższy tier").
- Cron ma 5 triggerów na konto i interwał ≥1 min: harmonogramy piramidy (scorecards, czyszczenie stale) jadą na istniejącym cronie `*/15` jako zadania wsadowe, nie nowe triggery.

### 4.8 Plan testów (Miniflare v5, fałszywy adapter modeli)

Regresja CF-1..CF-6 (60 testów) obowiązkowa. Nowe scenariusze:
1. Walidator kontraktów: odrzuca zakazane uprawnienie, `canExecute=true`, brak scope organizacji, tier niezgodny z mapowaniem; przyjmuje komplet 22 kontraktów CF-7.
2. Misja z fałszywym adapterem: krok worker → finding z dedupeKey; duplikat reguły w tej samej misji nie tworzy drugiego findingu (UNIQUE).
3. Porażka kroku → wpis Failure Memory z fingerprintem zgodnym z regułami monolitu (ten sam wektor testowy wejścia daje ten sam fingerprint — test porównawczy z wartością oczekiwaną); druga porażka tej samej strategii → anty-powtórka blokuje trzecie wykonanie; `retry_justification` odblokowuje; SECURITY nie jest blokowany nigdy.
4. Eskalacja: fałszywy adapter pada na workerze → próba na supervisorze zapisana w `failure_attempts`; budżet Neuronów: rezerwacja i odmowa `ai_budget_exhausted` przy wyczerpanej puli warstwy, rezerwa 5% niedostępna dla workerów.
5. Producent ≠ weryfikator: ten sam model nie weryfikuje własnego wyniku; przy jednym modelu — fallback do VERIFY deterministycznego.
6. GUARDIAN: pakiet kroku z niekompletną evidencją → `block`; duplikat aktywnego kroku → `block`; kompletny → `pass` (approval może nastąpić), token wykonania: użycie po zmianie parametrów kroku odrzucone; token użyty dwa razy odrzucony; po TTL odrzucony.
7. Niejednoznaczny wynik kroku zewnętrznego → `needs_reconciliation`, brak retry mimo polityki retry kroku.
8. Uczenie: propozycja bez backtestu nie wchodzi w approve (przejście stanu odrzucone); propozycja w zakresie zakazanym zapisana jako rejected z powodem; aktywacja tworzy nową wersję strategii; rollback wraca do poprzedniej; wpływ priorytetu ≤ ±15 i nigdy nie obniża critical (test na experiences).
9. Scorecards: <5 próbek = `insufficient_data`; dryf wykryty na danych syntetycznych o spadku ≥20 pp.
10. Izolacja cross-key: findings/failures/propozycje cudzej organizacji niewidoczne (macierz jak audyt CF).

### 4.9 Kolejność budowy (faza 2, po audycie CF)

1. **CF-7a**: migracja 0008 (kontrakty, findings, failures, attempts, justifications) + walidator kontraktów + findings z dedupeKey w ścieżce misji + Failure Memory z anty-powtórką. (Wartość: nauka na błędach działa bez modeli.)
2. **CF-7b**: adapter modeli (fałszywy + Workers AI tor + Muse slot) z budżetami Neuronów/politykami + eskalacja tierów + producent≠weryfikator + VERIFY deterministyczny (przeliczenia claimów/cytowań).
3. **CF-7c**: GUARDIAN verdict + token wykonania + `needs_reconciliation` w silniku kroków CF-2.
4. **CF-7d**: experiences + scorecards + propozycje uczenia z cyklem i wersjonowaniem strategii + zapominanie `stale` + funkcja CEO (dedupe/konflikty/Top 3) w raporcie misji.
Każdy podplaster: regresja poprzednich, testy z §4.8 właściwe dla zakresu, aktualizacja `CLOUDFLARE_ARCHITECTURE.md` i audytu §11 dopiero po zielonych testach.

---

## 5. Czego NIE przenosimy i dlaczego

| Element | Decyzja | Powód |
|---|---|---|
| Agenci domenowi SALDO: TAX, ACCOUNTANT, PAYROLL, NGO, GRANT (jako domena), BANKING (PSD2), SUPPLIER, CFO/FUTURE (finanse osobiste) | NIE | Domena księgowo-podatkowa SALDO jest obca RADAR (klasyfikacja S16); przenosimy ich **wzorce** (kontrakt, evidencja, bramki), nie reguły podatkowe ani dane. Odpowiedniki funkcjonalne RADAR już istnieją (BUSINESS, MARKET, WATCH…). |
| Digital Twin finansowy + forecast scenariuszowy SALDO | NIE (wzorzec TAK) | Twin RADAR to stan źródeł i wiedzy (snapshoty watch, knowledge), nie finanse. Wzorzec „deterministyczny obraz z provenance + scenariusze z jawnymi założeniami" stosujemy do raportów misji, nie kopiujemy silnika finansowego. |
| Mandaty PCAFE w pełnym zakresie (okna, limity kwotowe, simulateImpact płatności) | NIE | Edycja CF nie wykonuje operacji finansowych ani zewnętrznych poza draftami; bierzemy maszynę stanów, token wykonania i `needs_reconciliation` — bez warstwy kwotowej. |
| Grant Firewall, firewalle domenowe | NIE | Reguła domenowa SALDO; w CF-7 odpowiednikiem jest generyczna kontrola GUARDIAN „budżet/źródło", bez semantyki grantów. |
| Pętle domenowe uczenia SALDO (categorization, matching, extraction…) | NIE (mechanizm TAK) | Pętle są o transakcjach i fakturach; przenosimy mechanizm statystyk okien i dryfu do scorecardów agentów RADAR. |
| Styl monolitycznych plików domenowych (agents.ts 2 319 linii) | NIE | S16: moduły CF są małe i kontraktowe; Worker ma limit rozmiaru i 10 ms CPU. |
| Scheduler slotów Europe/Warsaw SALDO | NIE | S5: CF używa Cron Triggers UTC + harmonogramów per watch z CF-1; strefa per cel, nie globalna. |
| Router monolitu 1:1 (OpenRouter/BYOK, benchmarki, scoring USD) | NIE | W CF torami są Workers AI (Neurony) i Muse (slot); polityki i bramki przenosimy, katalogi i cenniki USD — nie (budżet płatny = 0 do decyzji właściciela). |
| SOCIAL/VISION jako aktywni agenci | NIE (zostają `planned`) | Brak zweryfikowanych źródeł w edycji CF (Meta Content Library niedostępna komercyjnie); status uczciwy jak w monolicie. |

---

## 6. Podsumowanie dla właściciela

CF-7 = **szkielet i silnik RADAR** (kontrakty walidowane maszynowo, workflow z replay, Failure Memory z anty-powtórką, piramida tierów modeli) + **dyscyplina SALDO** (evidencja typowana z dedupeKey, GUARDIAN z werdyktem, PCAFE z tokenem wykonania i reconciliation, scorecards z dryfem, shadow-backtest propozycji, pełny cykl wdrożeń uczenia) + **poprawki, których nie ma żaden oryginał** (kontrakt-suma, zapominanie strategii, koszt błędu w scorecardach, budżet Neuronów per warstwa z rezerwą, jedna semantyka findings). Domena SALDO nie wchodzi wcale — wchodzą wyłącznie wzorce, zgodnie z klasyfikacją S1–S16, którą CF-7 dziedziczy i uzupełnia.
