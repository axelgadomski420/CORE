# CF-24 — Warstwa strategii i optymalizacji CORE („kombinowanie") + przewidywanie

Status: projekt wykonawczy (właściciel zatwierdził budowę 2026-12-15 17:00;
rozszerzenie o przewidywanie 17:02). Edycja Cloudflare, `apps/cloudflare`.
Wersja docelowa: `0.25.0-cf24-strategie`. Migracja: `0027_strategies.sql`.

## 0. Idea i twarde granice

CORE uczy się dziś faktów (LEARN, CF-18), błędów (Failure Memory, CF-7)
i kosztów modeli (llmOptimizer, CF-17). CF-24 dokłada uczenie się
**strategii działania**: jak wykonać zadanie najtaniej i najpewniej —
oraz **przewidywanie**, które zasila decyzje strategiczne, zanim
koszt zostanie poniesiony.

Granice (nienaruszalne, egzekwowane w kodzie i testach):

- Optymalizacja dotyczy wyłącznie **JAK** wykonać zadanie. Nigdy:
  omijania zabezpieczeń, budżetów (llmOptimizer run guard, step
  budget, governor), bramek akceptacji, limitów dostawców ani reguł
  egress. Strategia nie jest drogą wokół żadnej bramki — wariant,
  który wymagałby ominięcia bramki, jest z definicji niedozwolony.
- Strategie nie zmieniają reguł podatkowych, cen ani uprawnień.
- Promocja strategii dotykającej reguł gry wyłącznie przez bramkę
  PROPOSE→REVIEW→TEST→APPROVE (`learning_proposals`, CF-7/CF-10);
  promocja każdej strategii jest aktem człowieka
  (`advanceRolloutPhase(by)`), nigdy automatem. Automat może jedynie
  **odrzucić** strategię przy regresji (bezpieczny kierunek).
- Każda decyzja strategiczna (plan, wybór wariantu, prognoza użyta
  do decyzji, promocja, odrzucenie, eskalacja przed faktem) ląduje
  w łańcuchu audytu (`appendAudit`, akcje `strategy.*`).
- Prognoza jest zawsze oznaczona jako przewidywanie AI
  (`kind: 'ai_prediction'` w każdym DTO i widoku), nigdy jako pewnik.
  Przy cienkich danych mechanizm **wstrzymuje się od liczby**
  (`abstained: true, reason: 'insufficient_data'`) — wzorzec
  `FORECAST_MIN_SAMPLE` z BRAIN (src/brain.ts), nie wymyśla liczb.

## 1. Pamięć strategii (rejestr wykonań)

Nowa tabela `strategy_runs` — jeden wiersz na misję, zapisywany
z prawdziwych danych wykonawcy:

- `task_type`: `template_key` misji albo `brain:<task_type>` /
  `ad_hoc` — klucz dopasowania „podobnych zadań".
- `plan_json`: warianty rozważone przy starcie, ich szacunki
  (koszt, ryzyko) i prognozy wyniku (sekcja 4.2) — zamrożone,
  jak prognozy BRAIN.
- `chosen_variant`: klucz wybranego wariantu.
- Wynik po zakończeniu (hook w `finalizeMission`): status,
  `attempts_total` (suma prób kroków), `steps_total`,
  `est_cost_usd` / `est_value_usd` (agregat `llm_usage_events`
  po `run_id = mission_id` — telemetria CF-17 już tak zapisuje),
  `duration_ms`, `quality_score` (odsetek findings misji
  zweryfikowanych vs odrzuconych w kroku VERIFY; null, gdy misja
  nie miała findings — brak danych, nie zero).
- `shadow_json`: wyniki ewaluacji wariantów cienia dla tej misji
  (sekcja 3).

Odczyt przy planowaniu: agregaty per (`task_type`, `variant_key`)
— liczba wykonań, odsetek powodzeń, mediana kosztu i czasu,
średnia jakość. To jedyne źródło szacunków planisty; bez historii
planista zwraca wariant domyślny bez liczb (abstynencja).

Rejestr wariantów `strategy_variants` (per organizacja i typ zadania):

- `variant_key`: `balanced` (zachowanie dzisiejsze), `cheap_first`
  (start od najniższego tieru, eskalacja tylko po porażce),
  `verified` (verify=true na krokach modelowych, start tier wyżej).
- `config_json`: parametry wariantu (tor startowy, tier startowy,
  verify, kolejność) — dane, nie kod.
- `status`: `active` | `shadow` | `retired`.
- `touches_rules`: 1, gdy wariant zmienia reguły gry (np. progi
  akceptacji, limity) — takie warianty w ogóle nie są wykonywalne
  jako cień; ich jedyna droga to propozycja (sekcja 3).

## 2. Planowanie przed misją

Moduł `src/strategies.ts`, funkcja `planMission()`:

- **Próg złożoności**: planowanie tylko, gdy misja ma
  `>= PLAN_MIN_STEPS` (5) kroków albo zawiera kroki modelowe /
  provider. Małe zadania: zero narzutu, `chosen_variant='balanced'`,
  brak wiersza planu poza rejestrem wykonania.
- **Warianty**: budowane deterministycznie z definicji szablonu
  (te same kroki, inne parametry wykonania) — planista nie pisze
  kodu ani nie zmienia grafu zależności. Dla każdego wariantu:
  szacunek kosztu (mediana historyczna typu × współczynnik
  wariantu z `config_json`, oznaczony jako szacunek z próbki N),
  szacunek ryzyka = 1 − prognoza powodzenia (sekcja 4.2),
  prognoza porażki kroków (sekcja 4.3) jako składnik ryzyka.
- **Wybór**: najniższy koszt przy ryzyku nie gorszym niż wariant
  `balanced` o więcej niż `PLAN_RISK_TOLERANCE` (0.1); remis →
  `balanced`. Wybór i liczby trafiają do audytu.
- **Duże misje** (`>= PLAN_APPROVAL_STEPS` = 10 kroków): plan NIE
  startuje po cichu. Powstaje wiersz `pending_approvals`
  o nowym kind `mission_plan` (migracja 0027 przebudowuje tabelę
  wzorcem z 0015), misja zostaje `queued` bez startu wykonawcy,
  odpowiedź POST /v1/missions zwraca plan + `approval_id`.
  Rozstrzygnięcie (`resolveApproval`, kind `mission_plan`):
  approved → start wykonawcy z wybranym wariantem;
  rejected → misja `failed` z `error='plan_rejected'`,
  rezerwacja kroków zwolniona (istniejący `releaseReservation`).
  Lista „Potwierdzenia" w PWA pokazuje plan jak inne decyzje.
- Wybrany wariant jest przekazywany wykonawcy przez
  `missions.input.__strategy` (klucz wewnętrzny, ignorowany przez
  kroki) i czytany w `executeModelStep` (tier startowy, verify).

## 3. Testy strategii w cieniu i promocje

- Wariant kandydujący startuje ze statusem `shadow`. Dla każdej
  zakończonej misji danego typu liczona jest **kontrfaktyczna
  ewaluacja cienia** z zapisanej telemetrii (np. dla `cheap_first`:
  koszt kroków przeliczony po najniższym tierze, który w historii
  tego typu kroku kończył się sukcesem; jakość = jakość misji,
  bo cień nie zmienia wyniku misji bazowej). Nazwa w danych
  i w UI: `counterfactual_shadow` — to nie jest ukryte drugie
  wykonanie i nie dubluje kosztów modeli.
- Warianty zmieniające zachowanie wykonawcy (nie tylko parametry
  modeli) jadą dodatkowo na mechanizmie rolloutów CF-10
  (`change_rollouts`: shadow → canary z `canaryAssignment`,
  `evaluateRollout` z auto-rollbackiem przy regresji).
- **Promocja** (shadow → active): próbka `>= SHADOW_MIN_SAMPLE`
  (10) ewaluacji, koszt cienia ≤ koszt wariantu aktywnego,
  jakość nie gorsza, zero krytycznych regresji — i mimo to
  promocja jest decyzją człowieka (jak w CF-10). Przy regresji
  (jakość gorsza o ≥ 0.1 albo krytyczny błąd przypisany
  wariantowi): automatyczne `retired` + incydent
  (`createIncident`, detected_via='strategy_shadow').
- Wariant z `touches_rules=1`: promocja wyłącznie jako
  `learning_proposals` (scope `strategy_variant`) przez pełną
  bramkę PROPOSE→REVIEW→TEST→APPROVE z backtestem i bramką
  regresji CF-10. Kod wykonawcy odmawia aktywacji takiego
  wariantu każdą inną drogą.

## 4. Przewidywanie (rozszerzenie właściciela, 17:02)

Wspólny silnik `src/forecast.ts` na wzorcu BRAIN: prognoza jest
deterministyczna (statystyka z własnych danych organizacji, bez
wywołania modelu), zamrożona w tabeli `strategy_forecasts`
(`forecast_type`, `subject_key`, `prediction_json`,
`calibration_status`, `history_sample`, `brier_score`,
`actual_json`, `status` open/settled), rozliczana deterministycznie
scoringiem Briera po fakcie. Próg próbki
`STRATEGY_FORECAST_MIN_SAMPLE = 10` rozliczonych prognoz danego
typu: poniżej — `calibration_status='insufficient_data'`
i prognoza bez liczby (abstynencja). Kalibracja per typ prognozy
jest widoczna na karcie strategii (sekcja 6).

### 4.1 Prognoza zużycia zasobów (`pool_exhaustion`)

- Źródło: `llm_usage_events` bieżącego dnia (tempo wywołań/tokenów
  na godzinę per pula z `LLM_POOL`) + limity dzienne z llmOptimizer.
- Prognoza: liniowa ekstrapolacja tempa → przewidywany czas
  wyczerpania limitu puli (`eta_exhaustion`), z próbką i etykietą.
- Reakcja warstwy strategii **z wyprzedzeniem**:
  (a) `planChatRoute` dokłada powód pominięcia `forecast_margin`,
  gdy ETA < 2 h a istnieje zdrowsza pula (przesunięcie obciążenia
  przed faktem, nie po 429);
  (b) gdy WSZYSTKIE pule czatu mają ETA < 1 h — propozycja dla
  właściciela jako `learning_proposals` scope `capacity`
  (np. włączenie płatnego fallbacku w budżecie) — nigdy cicha
  zmiana budżetu.
- Minuty CORE: analogiczne ETA z tempa sesji głosowych
  (`core_sessions` / licznik minut) wobec pul 60+60 — wynik tylko
  na karcie strategii i w Mission Control (ostrzeżenie), bez
  automatycznych działań (minuty to reguła produktu, nie strategii).

### 4.2 Prognoza wyniku misji (`mission_outcome`)

- Dla każdego wariantu planu: base rate powodzeń z `strategy_runs`
  (ten typ zadania + ten wariant; przy braku — base rate typu;
  przy braku i tego — abstynencja).
- Składnik oceny wariantu w planiście (sekcja 2): ocena =
  koszt szacowany × (1 + ryzyko), ryzyko z tej prognozy.
- Rozliczenie: misja `done` = 1, `failed` = 0 → Brier per
  (`task_type`) — kalibracja widoczna na karcie.

### 4.3 Prognoza porażki kroku (`step_failure`)

- Źródło: historia kroków `mission_steps` (attempts, status)
  + tabela `failures` (Failure Memory) per (`agent_id`, kind kroku,
  tier startowy): stopa porażek pierwszego podejścia.
- Reakcja PRZED faktem (w planie i w `executeModelStep`):
  ryzyko ≥ `STEP_RISK_THRESHOLD` (0.35) przy wystarczającej próbce
  → krok startuje od tieru wyżej (eskalacja prewencyjna, zapisana
  w planie i audycie jako decyzja prognozy) albo — dla kroków
  niezależnych w grafie `depends_on` — plan proponuje kolejność
  od najpewniejszych (deterministyczna walidacja grafu; zmiana
  kolejności nigdy nie łamie zależności).
- Poniżej próbki: brak działania i brak liczby (abstynencja).

### 4.4 Prognoza obciążenia w czasie (`load_pattern`)

- Histogram godzinowy z `llm_usage_events` z ostatnich 14 dni
  (godzina warszawska) → godziny szczytu organizacji.
- Misja z `input.deferrable=true` i `input.deadline` (ISO):
  jeśli start teraz wpada w szczyt, a okno poza szczytem istnieje
  przed deadlinem — start wykonawcy odroczony do tego okna
  (`strategy_runs.planned_start_at`, misja `queued`, audyt
  `strategy.defer_offpeak`). Odroczenie jest decyzją strategii
  tylko, gdy termin na to pozwala; bez deadline albo bez okna —
  start natychmiastowy. Mechanizm budzenia: cron `*/15`
  sprawdza odroczone misje (jak reconcile) i startuje te, których
  okno nadeszło; deadline przekroczony → start natychmiast.

## 5. Optymalizacja operacyjna

(a) **Pule modeli**: `planChatRoute` (CF-17) już pomija pule
    ≥90% i w cooldownie; CF-24 dokłada pominięcie prognozowe
    (sekcja 4.1a) oraz wariant `cheap_first` dla misji (sekcja 2).
(b) **Wsadowe zapisy D1** — audyt kodu wskazał miejsca piszące
    w pętli pojedynczo; zamiana na `db.batch` z zachowaniem
    semantyki:
    - `missions.ts executeVerifyStep`: `setFindingStatus`
      + `recordExperience` per finding → jeden batch na misję
      (atomowość tu pożądana: werdykt i doświadczenie razem);
    - `llm-optimizer.ts recordUsage`: event + agregat dzienny
      → jeden `db.batch` (oba zapisy należą do jednego faktu
      telemetrii; gorąca ścieżka każdego wywołania modelu);
    - pozostałe pętle zapisów znalezione w audycie — tylko tam,
      gdzie atomowość jest neutralna lub pożądana; miejsca
      z tolerancją błędu per wiersz (`.catch(() => undefined)`)
      zostają pojedyncze i są nazwane w raporcie.
(c) **Cache pakietu kontekstu** (src/context.ts): sekcje L1
    (brief) i L2 (delty LEARN) są stabilne w skali minut —
    tabela `context_cache` (klucz: org + sekcja + znacznik wersji
    źródła), TTL 300 s; inwalidacja: nowy completed `learn_cycles`
    (L2) / nowy `morning_briefs` (L1) unieważnia wpis przez
    porównanie znacznika, nie przez czyszczenie. L3/L4 zawsze
    świeże (dane pod pytanie i liczby na żywo — cache'owanie ich
    byłoby nieuczciwe). Trafienia cache są liczone
    (`context_pack_log` dostaje flagę w items_json) — oszczędność
    zapytań na karcie to liczba z logu, nie szacunek.
(d) **Dekompozycja drogich kroków**: wariant `cheap_first`
    odwraca domyślną pokusę „mocny model na wszelki wypadek":
    start od taniego tieru, eskalacja wyłącznie po rzeczywistej
    porażce walidacji (istniejący mechanizm verify/escalate
    w `executeModelStep`) albo po prognozie porażki kroku
    (sekcja 4.3) — nigdy prewencyjnie bez danych.

## 6. Widoczność

- `GET /v1/admin/strategies` (requireAdmin) → `strategiesAdminView`:
  aktywne i cieniowe warianty z agregatami wyników, ewaluacje
  cienia gotowe do promocji, prognozy otwarte + kalibracja per typ
  (Brier, próbka, status kalibracji), odroczone misje,
  **licznik oszczędności**: suma po misjach na wariantach
  zoptymalizowanych różnicy (mediana kosztu typu dla `balanced`
  − koszt rzeczywisty), liczona tylko przy próbce ≥ progu;
  poniżej — `savings: { has_data: false }`, bez licznika.
  Sekcje bez danych mówią to wprost (`has_data`), jak Mission
  Control.
- Mission Control: sekcja `strategies` (has_data, plany dziś,
  misje wstrzymane do akceptacji planu, otwarte prognozy,
  najgorsza kalibracja).
- PWA: karta „Strategie i prognozy" w panelu admina
  (`strategiesBox`, wzorzec karty llmOptimizer), odświeżana
  w `refreshAdmin()`; prognozy oznaczone „przewidywanie AI".

## 7. Migracja 0027

- `strategy_runs`, `strategy_variants`, `strategy_forecasts`,
  `context_cache` (nowe tabele, wszystkie organization-scoped).
- `pending_approvals`: przebudowa wzorcem 0015 — kind zyskuje
  `'mission_plan'`.
- Indeksy: (organization_id, task_type, created_at) na runs;
  (organization_id, forecast_type, status) na forecasts.

## 8. Testy (test/worker.test.ts, describe CF-24)

- planowanie: próg (mała misja bez planu; duża z wariantami
  i liczbami z historii; bez historii — abstynencja liczbowa);
- bramka planu: duża misja held → approve startuje wykonawcę,
  reject kończy misję `plan_rejected` i zwalnia rezerwację;
- rejestr: finalize zapisuje strategy_run z kosztem z telemetrii;
- prognozy: outcome (Brier po rozliczeniach, kalibracja,
  abstynencja < próbki), pool_exhaustion (ETA + reakcja
  planChatRoute; propozycja capacity przy wszystkich pulach
  zagrożonych), step_failure (eskalacja przed faktem tylko
  z danymi), load_pattern (odroczenie off-peak tylko z deadline);
- cień i promocje: kontrfaktyczna ewaluacja, promocja wymaga
  człowieka, touches_rules tylko przez propozycję, regresja →
  retired + incydent;
- optymalizacje: batch w verify (wynik identyczny), cache
  kontekstu (hit + inwalidacja po nowym cyklu LEARN);
- granice: żaden wariant nie omija bramki akceptacji kroku
  (misja z krokiem requires_approval nadal czeka), audyt zawiera
  decyzje `strategy.*`.

## 9. Wdrożenie

Pełna suita do końca + typecheck → migracja 0027 na żywym D1 →
deploy pipeline'em konektorowym (PUT bez bindingów `secret_text`,
lekcja CF-21) z `APP_VERSION=0.25.0-cf24-strategie` → weryfikacja:
healthz, misja testowa powyżej progu planowania (warianty
policzone, strategia zapisana w rejestrze, prognoza oznaczona),
karta strategii w panelu admina. Bez pusha na GitHub.
