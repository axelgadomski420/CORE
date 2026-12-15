# CF-18 LEARN + CONTEXT — projekt wykonawczy

Dyrektywa właściciela (2026-12-15): CORE uczy się cały czas — robi
przegląd sieci co godzinę i na bieżąco uczy się o ludziach; przed
odpowiedzią składa kontekst z najświeższego stanu (nie z samego
raportu dobowego). Przyrost następuje po CF-17 (llmOptimizer).

## 1. Rytm docelowy (trzy biegi, jeden magazyn)

- **Co godzinę — cykl LEARN:** przegląd źródeł → nowe ustalenia →
  aktualizacja profili ludzi i pamięci → godzinowa delta zapisana
  dla silnika kontekstu.
- **W nocy — DREAMS (bez zmian):** konsolidacja dnia, poranny
  brief (`morning_briefs`), propozycje. DREAMS porządkuje to, co
  LEARN nazbierał; nie jest już jedynym „uczeniem".
- **Przed każdą turą czatu — CONTEXT:** pakiet kontekstowy
  składany z bieżącego stanu (warstwy §4) i wstrzykiwany do tury
  jako jedna wiadomość systemowa po `buildCoreSystemPrompt`.

## 2. Migracja 0021_learn_context.sql

- `learn_cycles` (organization_id, hour_key 'YYYY-MM-DDTHH',
  status 'running'|'completed'|'failed', watch_processed,
  findings_new, facts_applied, facts_proposed, delta_json,
  started_at, finished_at; PK (organization_id, hour_key)) —
  znak wodny cyklu: drugi przebieg w tej samej godzinie jest
  no-op (idempotencja), a `delta_json` to kompaktowa delta
  godziny czytana przez silnik kontekstu (ostatnie 24 delty).
- `context_pack_log` (id, organization_id, session_id, run_id,
  items_json, est_tokens, created_at) — telemetria pakietów pod
  panel admina i testy; bez treści rozmów poza metadanymi
  elementów (kind + ref + źródło).

## 3. Cykl LEARN (`src/learn.ts`, funkcja `runLearnCycle(env, orgId)`)

Deterministyczny; domyślnie ZERO wywołań modeli (jak DREAMS) —
uczenie to ekstrakcja i zapis, nie generowanie.

1. **Przegląd:** `runDueChecks(env)` (istniejący WATCH; bramka
   egress i budżety fetch bez zmian). Podsumowanie do cyklu.
2. **Ustalenia → ludzie:** dla ustaleń (`findings`) z ostatniej
   godziny, które mają powiązanie z osobą (link zadania BRAIN
   `person_links_json` albo jawny `subject_person_id` w ładunku
   ustalenia): deterministyczny ekstraktor buduje kandydujące
   fakty WYŁĄCZNIE ze strukturalnych pól ustalenia (nie z wolnego
   tekstu generowanego modelem). Każdy fakt przechodzi
   `validateFactInput` (ludzie, CF-8): limity pewności per
   źródło obowiązują; fakt wrażliwy albo o pewności poniżej
   progu NIE zapisuje się sam — trafia do `learning_proposals`
   jako propozycja do decyzji właściciela. Zapis przez
   istniejące `addFact` (provenance obowiązkowe).
3. **Ustalenia → pamięć:** nowe ustalenia bez osoby dokłada się
   do delty godziny (tytuł, kind, źródło, czas) — bez kopiowania
   pełnych treści snapshotów.
4. **Delta:** wiersz `learn_cycles` z licznikami i `delta_json`
   (ustalenia, fakty zastosowane/proponowane, alerty, błędy
   przeglądów). Błąd kroku nie wywraca cyklu: status 'failed'
   z licznikami częściowymi + wpis do Failure Memory.
5. **Wyzwalanie:** istniejący cron `*/15 * * * *` (bez nowego
   triggera): gałąź w `scheduled()` — dla każdej organizacji
   z aktywnymi celami WATCH albo osobami: jeśli bieżąca godzina
   (Europe/Warsaw) nie ma wiersza `learn_cycles`, uruchom cykl.
   Governor zapisów D1 liczy zapisy cyklu jak każde inne.

## 4. Silnik kontekstu (`src/context.ts`)

`assembleContextPack(db, { organizationId, userText, sessionId })`
→ `{ text, items: [{kind, ref, source}], estTokens }`. Warstwy
w kolejności priorytetu przy cięciu do budżetu:

- **L1 Brief:** ostatni `morning_briefs` (skrót: otwarte sprawy,
  terminy, wczorajsze zmiany) — mapa dnia, nie cała wiedza.
- **L2 Delta:** delty LEARN z ostatnich 24 h (najnowsze pierwsze):
  co się zmieniło po briefie.
- **L3 Pod pytanie:** deterministyczne słowa kluczowe z pytania
  (PL, bez modelu): dopasowanie osób po nazwie (dokładne
  trafienie wygrywa) → fakty tych osób (z provenance i
  pewnością), ustalenia i decyzje pasujące do słów kluczowych,
  pamięć BRAIN (`brain_memories`) pasująca tematycznie, otwarte
  misje organizacji. Limity per kind (osoby ≤2, fakty ≤8,
  ustalenia ≤5, pamięć ≤4, misje ≤5).
- **L4 Na żywo:** liczby z chwili odpowiedzi: minuty i agenci
  (licznik CORE), oczekujące akceptacje (liczba), aktywne misje
  (liczba) — zawsze z bazy, nigdy z briefu.

Budżet: twardy limit ~1600 tokenów szacunkowych na pakiet;
cięcie od końca priorytetu. Każdy element renderowany ze
znacznikiem źródła, np. `[osoba: Anna Kowal]`, `[ustalenie:
KRS, 2026-12-15 05:00]`, `[na żywo: minuty]` — model ma cytować
stan, nie zgadywać. Pakiet kończy jedna instrukcja: „Gdy
informacji nie ma w pakiecie, powiedz, że jej nie masz —
nie wymyślaj." Brak danych = puste sekcje są POMIJANE (żadnych
wypełniaczy).

Awaria assemblera nie blokuje tury: pusty pakiet + wpis
w audycie (fail-open dla dostępności, fail-closed dla treści —
pusty pakiet niczego nie dopisuje).

## 5. Okablowanie

- `src/do/CoreBrainDO.ts` i `src/core.ts` (oba miejsca wywołań
  `runChatTurn`): przed turą `assembleContextPack(...)`; pakiet
  jako wiadomość systemowa ZARAZ po `buildCoreSystemPrompt(...)`,
  przed historią rozmowy. Zapis do `context_pack_log`
  z runId tury (`turn:<session>:<generation>`, wspólny z CF-17).
- PWA: w Mission Control linia „Cykl uczenia": ostatni cykl,
  ustalenia, fakty zastosowane/proponowane (z `learn_cycles`).
- Panel admina: bez nowej trasy — `context_pack_log` dokłada się
  do widoku llmOptimizer? Nie: osobna karta w Mission Control
  przez istniejący endpoint statusu misji (rozszerzenie pola
  `learn` w odpowiedzi Mission Control).

## 6. Testy (describe 'CORE CF-18')

1. Cykl stosuje fakt do powiązanej osoby z nowego ustalenia
   (fixture): fakt widoczny w profilu, provenance = ustalenie,
   pewność ≤ limitu źródła.
2. Fakt wrażliwy / niskiej pewności → propozycja, NIE fakt.
3. Idempotencja: drugi przebieg tej samej godziny = no-op
   (liczniki bez zmian, brak duplikatów faktów).
4. Pakiet pod pytanie o osobę zawiera jej fakty ze znacznikiem
   źródła; pytanie o minuty zawiera liczby na żywo zgodne
   z licznikiem.
5. Pakiet respektuje budżet (estTokens ≤ limit) i pomija puste
   sekcje; pytanie bez danych → pakiet bez wymyślonych elementów.
6. Integracja tury: fixture czatu widzi pakiet w wiadomościach
   wysłanych do modelu (treść pakietu dociera do dostawcy).
7. Delta po briefie: ustalenie z ostatniej godziny jest
   w pakiecie mimo starszego briefu.

## 7. Granice (bez zmian, jawnie)

- Żadnych nowych wyjść sieciowych: WATCH idzie przez egress jak
  dziś; cykl nie wywołuje modeli w domyślnej konfiguracji.
- Dane o ludziach nigdy nie wychodzą poza CORE (reguła CF-8);
  pakiet kontekstowy jest wewnętrzny dla tury.
- Fakty o ludziach tylko z powiązanych ustaleń i z provenance;
  twarde usunięcie osoby kasuje też jej ślady w deltach przy
  następnym cyklu (delta budowana z żywych tabel, nie z kopii).
- Wersja po zbudowaniu: `0.18.0-cf18-learn-context`.
