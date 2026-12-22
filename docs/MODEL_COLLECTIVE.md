# MODEL COLLECTIVE — kolektyw modeli CORE: Qwen3 jako podstawa rodziny (CF-26)

Dokument projektowy i kontrakt wykonawczy przyrostu CF-26, napisany na
polecenie właściciela z 2026-12-15 22:00: „wybierz główne AI, które
będziemy trenowali i używali; skoro Qwen3 — wpleć wszystkie AI w CORE,
daj różne zadania, naukę na błędach i przewidywanie przyszłości; chce
Qwen3, żeby było podstawowe i żeby wszystkie aplikacje go miały od
podstaw, awaryjnie".

Dokument jest DŁUGĄ, pełną wersją (zasada właściciela 2026-12-15):
zawiera werdykt wyboru z uzasadnieniem, architekturę kolektywu, rejestr
modeli, zasady routingu Router v2, dwie pętle uczenia (błędy i
przewidywanie), kontrakt dla aplikacji rodziny, mapę wdrożenia w kodzie
istniejącego CORE oraz uczciwe ograniczenia. Stanowi rozwinięcie — a nie
zastępstwo — wcześniejszych warstw: CF-7 (płaszczyzna modeli misji),
CF-11 (płaszczyzna rozmowy CORE), CF-17 (llmOptimizer: pule, telemetria,
budżety), CF-24 (strategie i prognozy z rozliczeniami Briera). CF-26 nie
buduje drugiej fortecy: każdy ruch modelowy nadal przechodzi przez
bramkę polityk CF-7 (`model_policies`), fortecę egress CF-8
(`src/egress.ts`) i księgę `model_calls` (wyłącznie liczby i hashe,
nigdy treść promptów).

---

## 1. Werdykt wyboru modelu głównego (przyjęty jako dany)

Badanie repozytoriów Hugging Face sześciu rodzin (DeepSeek, Qwen3,
gpt-oss, Kimi K2, Llama 4, GLM) dało werdykt, który właściciel przyjął
2026-12-15:

- **GŁÓWNY: rodzina Qwen3** (Alibaba), licencja **Apache 2.0**.
  - Wariant **zawsze dostępny**: **Qwen3-30B-A3B** — hostowany natywnie
    w Cloudflare Workers AI jako `@cf/qwen/qwen3-30b-a3b-fp8`. Działa na
    koncie właściciela **bez żadnego zewnętrznego klucza API**: to jest
    fundament „od podstaw, awaryjnie" — CORE nigdy nie pada z braku
    kluczy.
  - Poziom jakościowy: **Qwen3-32B** (gęsty; najpopularniejszy model
    rodziny, kandydat do fine-tuningu w eksperymencie wag
    OpenThoughts3/OpenR1 — rodzina przez API dziś = ta sama rodzina na
    własnych wagach jutro).
  - Sufit mocy: **Qwen3-235B-A22B** (MoE, 22B aktywnych parametrów).
- **ZAPAS: gpt-oss-120b** (OpenAI, Apache 2.0) — inny producent wag niż
  Alibaba; produkcyjnie na Groq i natywnie w Workers AI
  (`@cf/openai/gpt-oss-120b`). Awaria ekosystemu jednego dostawcy wag
  nie zatrzymuje rodziny.
- **CIĘŻKIE MISJE: DeepSeek V3.2 / R1** (MIT) — najmocniejsze
  rozumowanie i matematyka; dostępność API jest najcieńsza z czołówki,
  dlatego nie jest modelem głównym.
- **ZADANIA AGENTOWE / TOOL-USE: GLM** (MIT; GLM-4.5-Air jako `:free` na
  OpenRouter, GLM-4.7-Flash w Workers AI) oraz **Kimi K2** (Modified
  MIT; tylko jeden, gigantyczny rozmiar 1T — najlepszy w długich
  łańcuchach agentowych, ale bez drabinki rozmiarów nie nadaje się na
  „zawsze dostępny").
- **WYKLUCZONA: Llama 4** — licencja Community nie udziela praw do
  modeli multimodalnych podmiotom z siedzibą w UE, a karta modelu nie
  wymienia języka polskiego. Dotychczasowe modele Llama 3.1 8B w
  płaszczyźnie misji CORE schodzą z pozycji modelu podstawowego
  (zostają w rejestrze egress jako historyczne wpisy; żaden nowy ruch
  ich nie wybiera).

Dlaczego Qwen3 wygrywa kryterium „zawsze dostępny": (1) czysta
licencja komercyjna Apache 2.0 bez progów skali; (2) natywny hosting
Workers AI — zero kluczy, pula neuronów konta właściciela; (3) polski
w deklarowanej puli 100+ języków; (4) drabinka rozmiarów 0,6B–235B
(gęste i MoE) — degradacja w obrębie rodziny bez zmiany formatu,
promptów ani kontraktów; (5) jeden model, dwa tryby pracy
(thinking / non-thinking) — szybka rozmowa i głębokie rozumowanie bez
utrzymywania dwóch modeli; (6) natywny format `<tool_call>` i wsparcie
MCP w szablonie czatu, czyli kierunek Brain API.

---

## 2. Zasada nadrzędna: jeden organizm, nie zoo modeli

Kolektyw nie jest listą „podpiętych API". Jest jednym organizmem o
podziale pracy, wspólnym układzie nerwowym (Router v2) i wspólnej
pamięci doświadczeń (Failure Memory + kapitał kalibracji):

1. **Każdy model ma rolę i zadania** — żaden model nie jest „do
   wszystkiego" i żaden nie jest podpięty bez przydziału (§3).
2. **Router wybiera per typ zadania**, nie per przyzwyczajenie:
   rozmowa, misja, weryfikacja, prognoza, kod i praca agentowa mają
   osobne tabele kandydatów (§5).
3. **Weryfikuje inny niż producent.** Treść, od której zależy decyzja,
   sprawdza model inny niż ten, który ją wytworzył — najlepiej z innej
   rodziny wag. To rozszerzenie zasady CF-7 „producer != verifier"
   (dotąd: wyższy tier) o wymiar rodziny modeli.
4. **Awaria = degradacja, nie zgon.** Błąd, limit albo brak klucza
   przesuwa ruch w dół drabinki tej samej rodziny albo na model
   zapasowy, a odpowiedź i audyt **jawnie nazywają degradację**
   (który model odpowiedział, dlaczego nie pierwszy wybór).
5. **Tryb awaryjny jest podłogą, nie opcją.** Gdy żaden zewnętrzny
   dostawca nie odpowiada albo żaden klucz nie jest wklejony, działa
   sam Workers AI z Qwen3-30B-A3B. CORE z zerem sekretów modelowych
   jest w pełni rozmowny i wykonuje misje — słabiej niż z kluczami,
   ale nigdy nie jest martwy i nigdy nie udaje odpowiedzi.
6. **Doświadczenie zmienia routing.** Błędy i rozliczone prognozy nie
   są tylko statystyką: Failure Memory degraduje model w domenie, w
   której zawiódł, a kapitał kalibracji podnosi model, którego
   przewidywania się sprawdzają (§6). Obie reguły są deterministyczne
   i testowalne — żaden LLM nie „decyduje" o własnym awansie.

---

## 3. Role i zadania modeli

| Model (rodzina) | Dostawcy w CORE | Rola w kolektywie | Zadania |
|---|---|---|---|
| **Qwen3-30B-A3B** (Qwen3) | Workers AI (natywny, bez klucza) | **PODSTAWA — zawsze dostępny** | szybka rozmowa (tryb non-thinking), kroki misji poziomu worker, klasyfikacje, ekstrakcje, pierwsze wersje, prognozy bazowe |
| **QwQ-32B** (Qwen — linia rozumująca) | Workers AI (natywny) | rozumowanie na platformie | kroki misji poziomu supervisor, analiza, planowanie wariantów |
| **Qwen3-32B** (Qwen3) | Groq / OpenRouter (klucz) | poziom jakościowy | trudniejsze misje, synteza, kod, rozmowy wymagające jakości; baza fine-tuningu eksperymentu wag |
| **Qwen3-235B-A22B** (Qwen3) | OpenRouter (klucz, `:free` rotacyjnie) | sufit mocy rodziny | najcięższe rozumowanie w rodzinie, ostateczna eskalacja jakości |
| **gpt-oss-120b** (gpt-oss) | Groq (klucz), Workers AI (natywny) | **ZAPAS rodziny + weryfikator** | przejmuje ruch przy awarii Qwen; domyślny weryfikator treści Qwen (inna rodzina wag); poziom coordinator na platformie |
| **DeepSeek V3.2 / R1** (DeepSeek) | OpenRouter (klucz) | ciężka artyleria | misje o najwyższym ciężarze rozumowania: matematyka, dowody, głęboka analiza; destylat R1-Distill-Qwen-32B dostępny w Workers AI |
| **GLM-4.5-Air / GLM-4.7-Flash** (GLM) | OpenRouter `:free`, Workers AI | specjalista agentowy | zadania tool-use, praca na narzędziach, kroki integracyjne |
| **Kimi K2** (Kimi) | OpenRouter (klucz) | długie łańcuchy agentowe | wieloetapowe sekwencje narzędziowe (dziesiątki wywołań), gdy zadanie tego wymaga i budżet pozwala |

Role są przydzielone w kodzie rejestru (`src/model-collective.ts`),
nie w tym dokumencie — dokument opisuje rejestr, rejestr jest prawem
wykonawczym. Zmiana roli = zmiana rejestru + test, nigdy edycja
dokumentu bez kodu.

### 3.1 Drabinka platformowa (zero kluczy)

Poziomy piramidy CF-7 na Workers AI po CF-26:

- `worker` → **Qwen3-30B-A3B** (`@cf/qwen/qwen3-30b-a3b-fp8`) —
  podstawa; ten sam model jest modelem czatu Workers AI w płaszczyźnie
  rozmowy (CF-11), więc cała rodzina aplikacji mówi nim „od podstaw".
- `supervisor` → **QwQ-32B** (`@cf/qwen/qwq-32b`) — rozumowanie.
- `coordinator` → **gpt-oss-120b** (`@cf/openai/gpt-oss-120b`) —
  najmocniejszy model platformy i jednocześnie zapas rodziny: szczyt
  piramidy z definicji weryfikuje pracę niższych poziomów innym
  zestawem wag niż podstawa.

Ceny neuronowe nowych modeli w `WORKERS_AI_MODELS` są szacunkami wg
cennika Workers AI z dnia wdrożenia (przeliczenie USD→neurony jak w
dotychczasowych wpisach) i noszą w kodzie adnotację „szacunek, do
weryfikacji na żywej puli" — księga rozlicza zużycie z odpowiedzi
platformy, gdy platforma je zwraca, a nie z szacunku.

---

## 4. Rejestr modeli (kontrakt danych)

Rejestr żyje w `src/model-collective.ts` jako stała `MODEL_COLLECTIVE`.
Każdy wpis niesie:

- `key` — stabilny identyfikator wpisu (np. `qwen3-30b-a3b@workers-ai`);
- `family` — rodzina wag (`qwen3`, `gpt-oss`, `deepseek`, `glm`,
  `kimi`) — wymiar cross-weryfikacji i degradacji „w rodzinie";
- `provider`, `model` — dostawca w fortecy egress i dokładny
  identyfikator modelu u dostawcy;
- `roles` — typy zadań, do których wpis jest kandydatem (§5);
- `license` — licencja wag (Apache 2.0 / MIT / Modified MIT) z notą;
- `requiresSecret` — nazwa sekretu Workera albo `null`, gdy wpis działa
  bez klucza (Workers AI); rejestr przechowuje wyłącznie NAZWY
  sekretów, nigdy wartości;
- `contextTokens` — okno kontekstu wg karty modelu;
- `cost` — szacunkowy koszt USD za 1M tokenów wejścia/wyjścia
  (`null`, gdy brak opublikowanej ceny albo ruch jest w puli
  platformy) — wyłącznie do wartościowania i planowania, nie do
  rozliczania klientów;
- `notes` — uczciwe zastrzeżenia (rotacja `:free`, warunki próbne,
  tryb thinking itd.).

Rejestr jest **zamknięty**: model spoza rejestru nie istnieje dla
routera (ta sama zasada co rejestr egress i polityki CF-7:
niezarejestrowany = niedozwolony). Dodanie modelu = wpis w rejestrze
+ wpis w rejestrze egress + wiersz polityki + wpis puli llmOptimizer,
jeśli model ma nieść ruch czatu.

### 4.1 Status kolektywu

`GET /v1/core/status` zwraca sekcję `model_collective`: model
podstawowy, listę wpisów z ich statusem (`ready` — skonfigurowany,
`unverified_live` — skonfigurowany, bez zaobserwowanego żywego
wywołania, `unconfigured` — brak sekretu, `disabled` — wpis płatny wyłączony zasadą darmowych API) oraz flagę
`emergency_mode_capable: true`, gdy podłoga Workers AI jest związana.
`GET /v1/core/models` zwraca pełny rejestr z kapitałem kalibracji per
model i domena. Żaden status nie jest zgadywany: `configured` wynika z
obecności sekretu albo bindingu, dokładnie jak w dotychczasowych
statusach dostawców CORE.

### 4.2 Zasada darmowych API (właściciel 2026-12-16)

Właściciel zdecydował 2026-12-16: **używamy wyłącznie darmowych
API i darmowych limitów**. Każdy wpis rejestru niesie odtąd pole
`access`:

- `free` — trasa nie może obciążyć właściciela rachunkiem: pula
  neuronów Workers AI, konto dostawcy na **free tier**
  (zweryfikowane na żywo; po wyczerpaniu limitów dostawca zwraca
  429, nie rachunek — konto bez podpiętego billingu nie może
  generować kosztów) albo endpoint OpenRouter `:free` (bramka
  egress odrzuca płatne identyfikatory konstrukcyjnie).
- `paid` — wpis stoi w rejestrze jako **wyłączony** (`disabled`
  z powodem „zasada darmowych API (właściciel 2026-12-16)"):
  `entryConfigured` zwraca dla niego `false` nawet, gdy sekret
  jest obecny, router nigdy go nie wybiera, a status pokazuje
  powód wyłączenia. Wyłączenie płatnego wpisu może zdjąć tylko
  właściciel, osobną wyraźną decyzją — nigdy automatycznie
  i nigdy wstecznie.

Stan na wdrożenie zasady (2026-12-16): wszystkie 11 wpisów
rejestru to trasy `free`, żaden nie wymaga wyłączenia. Konto Groq
właściciela zweryfikowano na żywo jako free tier (katalog
darmowy, 11 modeli; wywołania funkcyjne gpt-oss-120b
i qwen/qwen3.8-27b przeszły). Ceny `costUsdPer1M` przy wpisach
Groq to cennik listowy do wartościowania — nie źródło rozliczeń
i nie dowód płatnego użycia. Uczciwa konsekwencja: wpis
`qwen3-32b@groq` wskazuje model, którego katalog konta dziś nie
serwuje (404); serwowany wariant to `qwen/qwen3.8-27b` —
podmiana identyfikatora (rejestr + egress + polityki) jest
osobnym przyrostem.

---

## 5. Router v2 — zasady wyboru

Router v2 (`planModelRoute` w `src/model-collective.ts` + pętla
kandydatów w `runModelStep`, `src/models.ts`) wybiera model **per typ
zadania**. Typy zadań: `chat_fast` (szybka rozmowa), `chat_quality`
(rozmowa jakościowa), `mission` (krok misji), `verify` (weryfikacja),
`forecast` (prognoza), `code` (kod), `agent_tools` (praca na
narzędziach), `agent_long` (długie łańcuchy agentowe).

Kolejność decyzji dla zadania (deterministyczna, w tej kolejności):

1. **Tabela ról** daje kolejność bazową kandydatów dla typu zadania
   (np. `verify`: najpierw inna rodzina niż producent, potem sufit
   jakości; `forecast`: najpierw najwyższy kapitał kalibracji w
   domenie, potem podstawa).
2. **Konfiguracja**: kandydat bez sekretu/bindingu wypada z listy na
   ten przebieg (status `unconfigured` w śladzie trasy) — z wyjątkiem
   podłogi Workers AI, która jest zawsze.
3. **Failure Memory (domena)**: model z ≥2 porażkami w tej domenie
   (próg `DOMAIN_DEMOTION_THRESHOLD`, zgodny z progiem anty-powtórki
   CF-7) schodzi na koniec listy kandydatów swojej roli — nie jest
   blokowany globalnie, traci pierwszeństwo tam, gdzie zawiódł (§6.1).
   Twarda blokada anty-powtórki CF-7 (ta sama strategia, ten sam błąd)
   działa bez zmian na poziomie bramki kroku.
4. **Kapitał kalibracji** (tylko `forecast` i — jako tie-break —
   `mission`): kandydaci z udowodnioną trafnością w domenie wyprzedza
   kandydatów bez rozliczeń; model bez ani jednej rozliczonej prognozy
   ma kapitał `null` (nieznany), nie zero — brak dowodu nie jest
   dowodem słabości (§6.2).
5. **Wybór i eskalacja**: plan WYBIERA model kroku (pierwszy
   skonfigurowany, niezdegradowany kandydat w kolejności po regułach
   1–4; dla weryfikacji — kolejność cross-rodzinowa planu).
   Porażka dostawcy nadal eskaluje tierami między krokami (mechanizm
   CF-7), a tiery platformy SĄ drabinką kolektywu (Qwen3 → QwQ →
   gpt-oss), więc spacer eskalacji jest spacerem po drabince
   rodziny. Wynik kroku nazywa model, który odpowiedział, ślad trasy
   (`route`) oraz `degraded: true` z powodem, gdy wybór odbiega od
   podstawowego kandydata planu.

Płaszczyzna rozmowy (CF-11) zachowuje swój łańcuch dostawców
(preferowany → Groq → Mistral → Gemini → Workers AI → NVIDIA →
OpenRouter), ale jej **modelem platformowym jest od CF-26
Qwen3-30B-A3B** (`WORKERS_AI_CHAT_MODEL`), a pula llmOptimizer zna
nowe wpisy (gpt-oss na Groq, Qwen3/QwQ/gpt-oss na Workers AI).
Rozmowa i misje mają więc tę samą podstawę, choć inne łańcuchy —
zgodnie z zasadą §2.5.

### 5.1 Cross-weryfikacja

Dla zadania `verify` router dostaje `producerModel` (model, który
wytworzył treść). Kolejność kandydatów: (1) modele **innej rodziny**
niż producent, od najmocniejszego; (2) modele tej samej rodziny
mocniejsze od producenta; (3) reszta. W misjach (CF-7/CF-24) reguła
dokłada się do dotychczasowej eskalacji tieru: weryfikator jest
wyższym tierem **i** — gdy drabinka platformy na to pozwala — innym
zestawem wag (coordinator gpt-oss weryfikuje podstawę Qwen z
definicji). Werdykt negatywny nadal zapisuje Failure Memory na
producenta (`validation_rejected`), więc producent, który produkuje
odrzucane treści, traci pierwszeństwo w domenie — pętla §6.1 domyka
się także na jakości, nie tylko na awariach dostawcy.

---

## 6. Dwie pętle uczenia

### 6.1 Nauka na błędach — Failure Memory zmienia routing

Istniejąca Failure Memory (CF-7, `src/learning.ts`) zapisuje porażki
modeli z odciskiem (dostawca, model, tier, klasa błędu) i blokuje
powtórkę tej samej strategii po 2 porażkach. CF-26 dokłada **wymiar
domeny**: `runModelStep` przyjmuje `taskType`, a zapis porażki niesie
`domain = taskType` w kontekście rekordu Failure Memory
(`recordModelFailure` z opcjonalnym polem `domain`).

Reguła degradacji (deterministyczna): dla pary (model, domena)
router liczy sumę wystąpień porażek z rekordów `kind='model_call'`
o `model_ref = provider/model` i `domain` w kontekście. Gdy suma ≥ 2,
model schodzi na koniec listy kandydatów dla tej domeny (flaga
`demoted_in_domain` w śladzie trasy i w `GET /v1/core/models`).
Reguła jest **odwracalna przez dowód przeciwny**: rekordy Failure
Memory nie znikają, ale udane wywołania nie kasują historii — dlatego
degradacja jest domenowa i proporcjonalna (koniec listy, nie
wykluczenie), a twarda blokada anty-powtórki wymaga — jak dotąd —
uzasadnienia ponowienia (`retry_justifications`) wpisanego przez
człowieka. Model nie może sam się zrehabilitować ani sam się
awansować.

### 6.2 Przewidywanie przyszłości — kapitał kalibracji per model

CF-24 zbudował prognozy systemowe (wynik misji, porażka kroku,
wyczerpanie pul) z terminem, kryterium i rozliczeniem Briera — ale
kalibracja liczona jest tam per **typ prognozy**, a prognozy wydaje
heurystyka, nie model. CF-26 dokłada warstwę prognoz **modelowych**
(tabela `model_forecasts`, migracja 0029):

- **Zapis** (`recordModelForecast`): model-producent (provider/model),
  domena, treść przewidywania, **prawdopodobieństwo** (0–1),
  **termin** (`due_at`) i **kryterium wyniku** (tekst jednoznacznego
  sprawdzenia) — prognoza bez terminu albo kryterium nie istnieje
  (odrzucana na wejściu, jak w CF-24).
- **Rozliczenie** (`settleModelForecast`): po terminie, wynik
  `outcome` 0/1 (albo `null` = nierozstrzygalne — liczy się do
  rozliczonych, nie do punktowanych), **wynik Briera**
  `(p − outcome)²` tą samą funkcją `brierBinary` co CF-24.
- **Kapitał kalibracji** (`modelCalibrationCapital`): per
  (model, domena) i per model łącznie:
  `kapitał = round(100 × max(0, 1 − średni_Brier / 0,25))`, gdzie
  0,25 to Brier rzutu monetą — kapitał 100 oznacza przewidywania
  idealne, 0 oznacza poziom monety albo gorzej. Poniżej
  `MODEL_FORECAST_MIN_SAMPLE = 5` punktowanych rozliczeń kapitał to
  `null` (próbka za mała, status `insufficient_data`, jak w CF-24).
- **Użycie w routingu**: dla `forecast` kandydaci sortują się
  malejąco po kapitale w domenie (nieznany kapitał = środek stawki,
  nigdy kara); dla `mission` kapitał jest tie-breakiem przy równej
  pozycji w tabeli ról. Router nigdy nie wybiera modelu **wyłącznie**
  za kapitał — tabela ról i konfiguracja idą przed nim (§5), bo
  kapitał mierzy trafność przewidywań, nie ogólną jakość.

Prognozy modelowe wydaje się przez `POST /v1/core/models/forecasts`,
rozlicza przez `POST /v1/core/models/forecasts/settle` (ta sama
bramka klucza Brain co reszta powierzchni CORE). Prognoza, której
termin minął bez rozliczenia, widnieje jako `open` po terminie —
zaległość jest widoczna w `GET /v1/core/models`, nie zamiatana.

---

## 7. Kontrakt dla aplikacji rodziny

Każda aplikacja rodziny — **SALDO, HALO, LUMEN** — dostaje model
**wyłącznie przez Brain API CORE**, na tych samych zasadach co dziś
(klucze aplikacji Brain, scope'y, limity):

1. Aplikacja **nie trzyma własnych kluczy modeli** i nie woła dostawców
   LLM bezpośrednio. Jedyny klucz modelowy w rodzinie mieszka w
   sekretach Workera CORE („klucz mieszka tam, gdzie mieszka funkcja").
2. Od **pierwszego wywołania** aplikacja dostaje Qwen3 jako podstawę:
   zadanie bez wskazanego typu idzie tabelą `mission`/`chat_fast`,
   której pierwszym skonfigurowanym kandydatem przy zerze sekretów
   jest Qwen3-30B-A3B z Workers AI. Aplikacja nie musi wiedzieć, że
   Qwen istnieje — dostaje go z kontraktu.
3. Odpowiedź Brain API nazywa model, który odpowiedział
   (provider/model w wyniku kroku i w `model_calls`), oraz degradację,
   gdy wystąpiła. Aplikacja pokazuje to uczciwie albo wcale — nigdy
   nie przypisuje odpowiedzi modelowi, który jej nie wytworzył.
4. Tryb awaryjny jest częścią kontraktu: przy zerze skonfigurowanych
   zewnętrznych dostawców Brain API nadal odpowiada (podłoga
   Workers AI), a status aplikacji pokazuje `core_connected` z
   działającym modelem podstawowym — degradacja jakości, nie
   niedostępność mózgu.

Drzewa SALDO/HALO/LUMEN nie są częścią CF-26 (ich deploye trwają w
osobnych wątkach); kontrakt realizuje się w całości po stronie CORE.

---

## 8. Sekrety właściciela (kolejność odblokowywania)

Podłoga (Qwen3 w Workers AI) nie wymaga żadnego sekretu. Kolejne
sekrety dokłada właściciel jako sekrety Workera CORE
(`wrangler secret put …` albo panel), nigdy przez czat ani repo:

1. **`GROQ_API_KEY`** — odblokowuje zapas rodziny (gpt-oss-120b) i
   poziom jakościowy Qwen3-32B na najszybszej inferencji oraz Whisper
   STT. Najważniejszy sekret modelowy po podłodze.
2. **`OPENROUTER_API_KEY`** — odblokowuje sufit Qwen3-235B-A22B,
   ciężkie misje DeepSeek, GLM/Kimi oraz darmowe endpointy `:free`
   (bramka egress odrzuca każdy płatny identyfikator OpenRouter —
   zasada właściciela 2026-12-15 bez zmian).
3. Istniejące sekrety czatu (Mistral, Gemini) działają jak dotąd;
   kolektyw ich nie zastępuje, tylko dopisuje role.

---

## 9. Mapa wdrożenia (co powstało w CF-26)

- `docs/MODEL_COLLECTIVE.md` — ten dokument.
- `apps/cloudflare/migrations/0029_model_collective.sql` — tabela
  `model_forecasts` (prognozy modelowe z producentem, terminem,
  kryterium, Briera) + indeksy.
- `apps/cloudflare/src/model-collective.ts` — rejestr `MODEL_COLLECTIVE`,
  `planModelRoute` (Router v2), degradacja domenowa z Failure Memory,
  `recordModelForecast` / `settleModelForecast` /
  `modelCalibrationCapital`, `modelCollectiveStatus`.
- `apps/cloudflare/src/egress.ts` — rejestr Workers AI: +Qwen3-30B-A3B,
  +QwQ-32B, +gpt-oss-120b/20b (wpisy Llama zostają jako historyczne);
  Groq: +gpt-oss-120b/20b; OpenRouter: +Qwen3 `:free` (rotacyjne).
- `apps/cloudflare/src/models.ts` — drabinka tierów Workers AI na
  Qwen3/QwQ/gpt-oss; `runModelStep`: `taskType` + `producerModel`,
  wybór modelu kroku wg planu routera (degradacja domenowa i
  cross-weryfikacja zmieniają wybór), ślad trasy w wyniku
  (`route`), domena w zapisie Failure Memory.
- `apps/cloudflare/src/learning.ts` — `recordModelFailure` przyjmuje
  opcjonalną `domain` (kontekst rekordu).
- `apps/cloudflare/src/core-models.ts` — `WORKERS_AI_CHAT_MODEL` =
  Qwen3-30B-A3B; polityki czatu dla gpt-oss (Groq) i Qwen `:free`
  (OpenRouter).
- `apps/cloudflare/src/llm-optimizer.ts` — pule dla nowych wpisów;
  `chatPrimary` Workers AI przechodzi na Qwen3-30B-A3B.
- `apps/cloudflare/src/missions.ts` — kroki modelowe niosą `taskType`
  (`mission`; weryfikacja: `verify` + `producerModel`).
- `apps/cloudflare/src/index.ts` — `model_collective` w
  `GET /v1/core/status`; `GET /v1/core/models`;
  `POST /v1/core/models/forecasts` i `…/settle`.
- `apps/cloudflare/test/model-collective.test.ts` — testy routera,
  cross-weryfikacji, kapitału kalibracji i trybu awaryjnego
  (osobny, lekki harness D1); oczekiwania tierów w
  `test/worker.test.ts` zaktualizowane do nowej drabinki.

## 10. Uczciwe ograniczenia

- Workers AI jest dla tego wydania nadal `unverified_live`: kod
  ścieżki platformowej jest kompletny, ale pierwsze żywe wywołanie
  Qwen3 można zaobserwować dopiero po deployu — status do tego
  momentu mówi to wprost.
- Ceny neuronowe nowych modeli platformowych są szacunkami z cennika
  (adnotacja w kodzie); rozliczenie puli opiera się na zużyciu
  zwracanym przez platformę, gdy je zwraca.
- Endpointy `:free` OpenRouter rotują co kilka tygodni (fakt z
  badania): wpisy Qwen `:free` są bonusową pojemnością, nigdy
  fundamentem — fundamentem jest podłoga Workers AI.
- NVIDIA wchodzi do tabel ról kolektywu decyzją właściciela
  z 2026-12-16 (uzupełnienie CF-26): wpis `nemotron-3-ultra@nvidia`
  (Nemotron 3 Ultra 550B, najmocniejszy darmowy model katalogu
  build.nvidia.com) jest pierwszym kandydatem zadań ciężkich
  (mission, forecast, verify, chat_quality, code, agent_tools,
  agent_long) jako PIERWSZY DARMOWY WORKER — w miejsce roboczej
  roli wycofanego przez Cloudflare Qwen3-30B-A3B (HTTP 410).
  Zweryfikowany na żywo 2026-12-16 kluczem właściciela z sejfu
  (sonda czatu + zadanie log-05 z benchmarku CORE poprawnie).
  Zastrzeżenie bez zmian: darmowe endpointy NVIDIA działają na
  warunkach API Trial (testy i ewaluacja; NVIDIA może zbierać
  prompty) — decyzja właściciela jest świadoma, a bramki polityk
  CF-7 dla danych poufnych obowiązują jak dotąd. Aktywacja wpisu
  na produkcji wymaga sekretu `NVIDIA_API_KEY` na Workerze CORE
  (wkleja właściciel w panelu Cloudflare — sejf Muse jest
  jednokierunkowy i nie oddaje wartości klucza).
- Kapitał kalibracji rusza od zera rozliczeń: do pierwszych
  `MODEL_FORECAST_MIN_SAMPLE` rozliczonych prognoz router traktuje
  wszystkich kandydatów prognoz jako nieznanych — to uczciwy start,
  nie wada.
- Eksperyment wag (fine-tuning Qwen3-32B na OpenThoughts3/OpenR1) to
  osobny tor: gdy da wdrożalny model, wejdzie do rejestru jak każdy
  inny wpis — przez bramkę raportu i zgody właściciela, nigdy
  automatycznie.

## 11. Przyrost piramidy 2026-12-16 (0.30.0): porządki, zapora treningu, „błąd raz"

Polecenie właściciela z 2026-12-16 05:14 (+ dopisek 05:16 o zaporze
danych przed treningiem). Jeden przyrost, tylko darmowe API.

### 11.1 Wymiany modeli (martwe → najmocniejsze darmowe)

| Było (martwe / słabe) | Jest | Powód |
|---|---|---|
| Podłoga Workers AI `@cf/qwen/qwen3-30b-a3b-fp8` | `@cf/qwen/qwen3.8-27b` | stary identyfikator wycofany przez Cloudflare (HTTP 410); nowy zweryfikowany na żywo sondami lokalizacji 2026-12-16 |
| Groq czat `llama-3.3-70b-versatile` | `openai/gpt-oss-120b` | identyfikator zniknął z katalogu Groq (404); gpt-oss-120b ma potwierdzone wywołania funkcyjne na koncie właściciela |
| Wpis rejestru `qwen3-32b@groq` | `qwen3.8-27b@groq` | qwen3-32b = 404 na Groq; qwen3.8-27b ma potwierdzone wywołania funkcyjne; ROLE_TABLE wskazuje nowy klucz |
| Pula LLM: wpis `llama-3.3-70b-versatile` | usunięty; `openai/gpt-oss-120b` na czele puli Groq | martwy identyfikator nie może zostać w łańcuchu czatu ani w rozliczeniach puli |

Nemotron 3 Ultra 550B (`nemotron-3-ultra@nvidia`) pozostaje pierwszym
kandydatem ról ciężkich (najmocniejszy darmowy; demo log-05 poprawne) —
aktywacja czeka wyłącznie na sekret `NVIDIA_API_KEY` właściciela.
Zasada free-only z 0.29 bez zmian: wpisy płatne są wyłączone
konstrukcyjnie (`access: 'paid'` nigdy nie serwuje).

### 11.2 Zapora danych przed treningiem (dopisek właściciela 05:16)

Każdy wpis rejestru niesie `training_policy` (`PROVIDER_TRAINING_POLICY`
w `model-collective.ts`), zweryfikowane z regulaminów dostawców:

| Dostawca | Polityka | Podstawa | Konsekwencja w rejestrze/routerze |
|---|---|---|---|
| Workers AI (Cloudflare) | `no_train` | Cloudflare nie trenuje na danych klientów Workers AI | serwuje wszystkie klasy danych |
| Groq | `no_train` | GroqCloud Services Agreement: zakaz używania Danych Klienta do treningu | serwuje wszystkie klasy danych |
| NVIDIA (build.nvidia.com) | `may_train` | warunki API Trial: NVIDIA może zbierać prompty do ulepszania usług | TWARDA flaga: tylko testy; klasy `confidential`/`people` nigdy nie są trasowane na wpisy NVIDIA (`firewall_blocked` w planie trasy) |
| OpenRouter | `unknown` | polityka zależy od dostawcy endpointu `:free` | traktowane jak `may_train` do czasu weryfikacji per endpoint |
| Mistral / Gemini | `unknown` | brak zweryfikowanego zapisu w tym przyroście | jak wyżej (oba i tak dziś nie serwują: Mistral = billing 402, Gemini = wpis płatny wyłączony) |

Reguła routera (`planModelRoute`, parametr `dataClass`): dla klas
`confidential` i `people` trasy do dostawców bez `no_train` są
odrzucane ze statusem `firewall_blocked` i nigdy nie serwują; dla
`internal`/`public` wpis `may_train` może serwować tylko jako
wyraźny tor testowy. Status `/v1/core/models` pokazuje politykę
każdego wpisu. Wyjścia danych zweryfikowane w kodzie: realne
wywołania dostawców przechodzą wyłącznie przez `egress.ts`
(allowlista hostów + bramki polityk per klasa danych); eksporty
danych osobowych z ekosystemu nie istnieją; klasy webhooków brak.

### 11.3 „Błąd raz" — strażnicy błędów (error-once)

Mechanizm w `src/error-once.ts`, migracja `0032_error_guardians.sql`:

1. Każdy rozstrzygnięty błąd żyje w Failure Memory (jak dotąd);
   gdy licznik wystąpień osiągnie próg anti-repeat (2), rekord
   rodzi STRAŻNIKA w rejestrze `error_guardians` (mint idempotentny
   po sygnaturze, per organizacja).
2. Rodzaje strażników: `dead_model_route` (tylko przy sygnaturze
   śmierci katalogowej: 404/410/model_not_found — przejściowy błąd
   dostawcy to pogoda, nie błąd; pogodą zajmują się degradacja CF-26
   i bezpieczniki CF-27), `empty_success` (pusty wynik zaliczony
   jako sukces), `form_only_verify` (weryfikacja formy zamiast
   treści), `strategy_repeat` (powtarzająca się strategia kroku),
   `unparsed_deploy` (deploy bez testu parsowania serwowanego JS).
3. Bramki PRZED wykonaniem: executor misji sprawdza strażników
   strategii kroku (trafienie = krok zablokowany, misja nie idzie
   tą samą drogą); `runModelStep` sprawdza strażników tras modeli
   (trafienie = `blocked_anti_repeat`, zero wywołań). Zwolnienie
   SECURITY z CF-7 obowiązuje także strażników — nauka nigdy nie
   tłumi pracy bezpieczeństwa.
4. Strażnika zdejmuje WYŁĄCZNIE człowiek: trasa admina
   `POST /v1/admin/guardians/:id/retire` z uzasadnieniem ≥10 znaków;
   kod nie ma ścieżki automatycznego zdejmowania. Podgląd:
   `GET /v1/admin/guardians`; seed znanych porażek:
   `POST /v1/admin/guardians/seed` (5 strażników z incydentów
   2026-12-15/16: pusty sukces przy producer_model=null, VERIFY od
   formy, martwe modele w łańcuchu, deploy bez parsowania JS,
   szablon bez kroku narzędziowego).

Dowód: testy `test/error-once.test.ts` (7) + 4 testy zapory w
`test/model-collective.test.ts`; pełna suita 305/305, typecheck
czysty.

## 12. Rozszerzenie 2026-12-16: „potwór" + Gemini + HARD STOP (0.31.0)

Polecenia właściciela 05:41 („dodaj więcej LLM, zrób potwora, daj
wszystko co się da"), 05:45 (Gemini jako dostawca darmowy + HARD
STOP limitów) i 05:53 (Gemini 4 Hydrogen jako głowa piramidy).
Wszystko w JEDNYM przyroście z §11. Suita: 311/311.

### 12.1 Potwór — pełne żywe katalogi jako specjaliści

Rejestr obejmuje WSZYSTKIE zweryfikowane darmowe modele z żywych
katalogów kont właściciela (Groq 11, NVIDIA 33, Workers AI —
katalog API Cloudflare, Gemini — cennik Google), każdy z rolą
specjalistyczną (embed / translate / safety / pii_scan / vision /
documents / speech_to_text / text_to_speech / video_check), nie
„do wszystkiego". Piramida bez zmian: JEDEN model podstawowy
(Qwen3.8-27B), reszta to warstwy i specjaliści — żaden wpis nie
jest samodzielnym agentem. Qwen4-35B (68%) i Kimi-K3.1-Pro (64%,
~40 s, niestabilny kanał) zdemowane z ról głównych do rezerwy
(pole `reserve`). Usunięte jako martwe po weryfikacji katalogów:
`@cf/qwen/qwq-32b` (brak w żywym katalogu Workers AI — ten sam los
co Qwen3-30B/410), `meta/muse-glimmer-30b` (brak w żywym katalogu
NVIDIA), `llama-3.1-8b-instant@groq` (sonda: 404). Tier supervisor
w models.ts: qwq-32b → `@cf/meta/llama-3.3-70b-instruct-fp8-fast`.

Zakaz Llama (werdykt właściciela 2026-12-15) dotyczył FUNDAMENTU
kolektywu i tak zostaje: podstawa to Qwen/Apache, żaden wpis
bazowy nie jest Llamą. Właściciel sam nazwał llama-nemoguard w
poleceniu o potworze — Llama występuje wyłącznie jako
supervisor/rezerwa/specjaliści (guard, vision), nigdy jako
podstawa. Test rejestru egzekwuje: podstawa bez Llamy + zamknięta
lista zweryfikowanych licencji (rozszerzona o licencje vendorów
nazwanych wpisów: NVIDIA, Google, MiniMax, MoonshotAI, StepFun,
Poolside, Thinking Machines, Snowflake, BigCode, Perplexity,
Fastino, KAUST/SDAIA).

### 12.2 Gemini w kolektywie (dostawca darmowy, may_train)

Weryfikacja w oficjalnej dokumentacji Google (ai.google.dev,
2026-12-16): darmowy tier Gemini jest limitowany OKNAMI
RPM/TPM/RPD **per projekt** (nie per klucz), RPD resetuje się o
północy czasu pacyficznego — NIE ma miesięcznej puli tokenów.
Dokumentacja nie publikuje już statycznych tabel limitów dla
głównych modeli tekstowych (liczby projektu żyją w AI Studio;
„specified rate limits are not guaranteed"). Cennik: Flash =
„Free of charge" w tierze darmowym; klasa Pro NIE jest darmowa.
Polityka treningu: free tier = „Used to improve our products:
Yes" → `may_train`, zapora odcina klasy confidential/people jak
przy NVIDIA.

### 12.3 Gemini 4 Hydrogen — głowa piramidy

`gemini-4-hydrogen` JEST w darmowym tierze (cennik Google:
Standard i Priority pokazują „Free of charge" dla
input/output/cache; cena katalogowa $1.50/$7.50 za 1M zgodna z
kartą DeepMind 12.11.2026: kontekst 1M, AA 51 high / 54 xhigh,
Terminal-Bench ~55–57%). Wpisany jako GŁOWA: prowadzi tabele
verify / forecast / code / agent_long z mapowaniem poziomów
myślenia (low = szybkie sprawdzenia, medium = nadzór, high =
werdykty i architektura, xhigh = najtrudniejsze werdykty).
Podstawy NIE zastępuje — misje i czat nadal prowadzi Qwen3.8-27B
(100% bench-v1). Statycznej tabeli limitów dokumentacja dla tego
modelu nie publikuje; pomiar konsoli przykładowego projektu
(listopad 2026, źródło zewnętrzne) pokazał 5 RPM / 250k TPM /
20 RPD — te liczby są kapą hard stopu do czasu weryfikacji w AI
Studio właściciela. Po wklejeniu GEMINI_API_KEY przez właściciela
kolejka ma: benchmark bench-v1 Hydrogena tym samym protokołem co
test porównawczy + wpis kalibracji (NIE wykonano — brak sekretu
na Workerze).

### 12.4 HARD STOP darmowych limitów (src/free-quota.ts, migracja 0033)

Deterministyczny licznik w D1 (`provider_quota_windows` +
`provider_quota_state`), bramka w egress PRZED polityką i siecią:
wyczerpanie okna → dostawca odcięty do resetu z powodem
`quota_free_exhausted`, łańcuch spada na kolejnego DARMOWEGO
kandydata — nigdy na płatne wywołanie z powodu kwoty. Limity:
Groq RPM 30 + pacing 1200 ms (anty-429 z bench-v1), NVIDIA
RPM 40 (Trial), Gemini RPM 15 / RPD 1000 (doba America/Los_Angeles),
OpenRouter RPM 20 / RPD 50, Mistral RPM 30; kapy per model:
gemini-4-hydrogen RPM 5 / RPD 20 (osobny zakres okien). Workers AI
poza strażnikiem — jego hard stopem jest budżet neuronów CF-7/27.
Endpoint lokalny (fikstury) bramki nie dotyczy. Podgląd:
GET /v1/admin/free-quota. Testy (free-quota.test.ts, 6): RPM cut-off
+ wiersz stanu, RPD z dobą pacyficzną, pacing, kapa Hydrogena przy
wolnym oknie dostawcy oraz dowód sieciowy — wyczerpany Groq
blokowany PRZED siecią (szpieg fetch nigdy nie wywołany).

## 13. Przyrost 2026-12-16: najtańsze Muse przez OpenRouter (0.32.0)

Polecenie właściciela 07:16: „i Muse najtańsze dodajcie". Żywy
katalog OpenRouter (441 modeli, pobrany kluczem z sejfu Muse
przez nowy konektor `custom.openrouter`) niesie rodzinę Meta
Muse: `muse-ember-1.1:free` ($0), `muse-ember` ($0.10 wejście /
$0.50 wyjście za 1M — najtańszy płatny Muse), `muse-glimmer-30b`
($0.13/$0.90), `muse-spark 1.1–1.3` ($1.25/$4.25), `muse-wonder`
($4.00/$20.00). Kontekst całej rodziny Ember/Spark/Wonder: 1M
tokenów.

Do rejestru weszły dwa najtańsze szczeble:

- `muse-ember-1.1@openrouter` (access=free) — ostatnia instancja
  czatu zgodnie z decyzją właściciela 2026-12-15 (OpenRouter
  wyłącznie :free, wyłącznie Muse Ember, na końcu łańcucha).
  Płaszczyzna czatu znała ten model już wcześniej
  (core-models.ts + biała lista egress OPENROUTER_CHAT_MODELS);
  przyrost dopisuje go do rejestru kolektywu jako ogon tabel
  chat_fast i chat_quality, z nową rodziną wag `muse`. Test na
  żywo kluczem z sejfu: HTTP 200, koszt $0, zadanie z monetami
  rozwiązane poprawnie po polsku (~3,9 s). Uwaga: model jest
  ciężki rozumowaniem (659/715 tokenów wyjścia = reasoning) —
  mały budżet wyjścia ucina widoczną odpowiedź.
- `muse-ember@openrouter` (access=paid) — wpis ewidencyjny
  najtańszego płatnego Muse: stoi konstrukcyjnie wyłączony
  zasadą free-only (disabledReason z ceną), nie występuje w
  żadnej tabeli ról, a forteca egress i tak odrzuca identyfikatory
  OpenRouter bez `:free`. Odblokowanie = wyraźna decyzja
  właściciela.

Polityka treningu OpenRouter bez zmian: `unknown` = traktowane
jak `may_train` (zapora odcina wpisy Muse od danych poufnych
i danych o ludziach). HARD STOP dostawcy (20 RPM / 50 RPD,
src/free-quota.ts) jest per dostawca, więc oba wpisy Muse
podpadają pod niego automatycznie. Testy: blok „Meta Muse
najtaniej przez OpenRouter" w model-collective.test.ts (wolny
Ember jako ogon czatu + płatny Ember wyłączony mimo obecnego
sekretu) oraz przepisany test reguły free-only (wpis płatny może
istnieć wyłącznie jako wyłączona ewidencja z powodem). Sekret
OPENROUTER_API_KEY na Workerze CORE nadal czeka na wklejenie
przez właściciela w panelu Cloudflare (sejf Muse jest
jednokierunkowy) — po wklejeniu wpis :free ożyje bez redeployu.

## 14. Rozszerzenie 2026-12-16 07:18: panel limitów, dzienny budżet, workflow wyczerpania (0.32.0)

Trzy domknięcia wokół HARD STOPU z §12.4:

- **Panel admina — limity użycia.** Karta „Limity darmowych
  dostawców" w panelu admina czyta GET /v1/admin/free-quota:
  per dostawca zużyte w oknie minutowym i dziennym, ile zostało
  (`remaining_minute`/`remaining_day`, nowe pola statusu) i kiedy
  reset (`resets_at` liczony serwerowo). Odcięty dostawca świeci
  na czerwono. Tylko licznik D1 — brak danych pokazuje brak
  danych.
- **Dzienny budżet.** `src/free-budget.ts` liczy pulę całego
  kolektywu z kap strażnika i puli neuronów, przy trzech jawnych
  scenariuszach tokenów na zapytanie i — gdy licznik ma dane —
  zmierzonej średniej tokenów wejścia. Pełen rachunek z liczbami:
  docs/FREE_BUDGET.md; panel pokazuje linię „dzienny budżet ≈ X
  zapytań / ≈ Y tokenów" (scenariusz średni) z zakresem scenariuszy.
- **Workflow wyczerpania jako polityka** (`src/quota-degradation.ts`):
  drabina podłoga Workers AI → cache → tryb regułowy → kolejka
  misji → rekord incydentu. Misja niekrytyczna odrzucona przez
  budżet neuronów podłogi wraca do kolejki ze znacznikiem
  `deferred_quota_exhausted` (wznowienie: północ UTC) zamiast
  błędu — QuotaDeferralError w missions.ts, bez rekordu Failure
  Memory i bez spalonej próby; kroki krytyczne zachowują uczciwą
  blokadę. Bramka w runChatTurn zabrania płatnego fallbacku
  llmOptimizer, gdy którykolwiek strzeżony dostawca jest odcięty
  kwotą: wyczerpanie darmowej puli nigdy nie wydaje pieniędzy.
  Test: test/quota-degradation.test.ts (symulowane wyczerpanie
  wszystkich dostawców → czat w trybie regułowym, misja w
  kolejce, zero wywołań płatnych).

## Wiertło kalibracyjne (0.34.0-arcydzielo) — pętla uczenia na żywych próbkach

Do 0.34 mechanizm kalibracji (prognoza → wykonanie → rozliczenie → kapitał
Brier) był kompletny w kodzie, ale na produkcji `model_forecasts` miał **0
rekordów** — pętla nigdy nie ruszyła, kapitał kalibracji był pusty. Wiertło
kalibracyjne (`src/calibration-drill.ts`) domyka pętlę na podłodze Workers AI,
bez sekretów i bez kosztów:

- **Zadania deterministyczne** w trzech domenach (`arytmetyka`, `daty`,
  `porzadkowanie`): treść i klucz odpowiedzi powstają z tego samego ziarna
  (mulberry32 z hasha domeny i indeksu), więc rozliczenie nie zależy od
  sędziego ani od człowieka. Generator produkuje treść zadania z gotowej
  odpowiedzi — klucz jest prawdziwy z konstrukcji, a testy weryfikują go
  niezależnie (ewaluacja wyrażenia, przeliczenie daty UTC, sortowanie listy).
- **Prognoza przed wykonaniem**: prawdopodobieństwo sukcesu modelu w domenie
  z jego rozliczonych prognoz (estymator Laplace'a, prior 0,5, clamp
  0,05–0,95), aktualizowane sekwencyjnie w obrębie przebiegu — kapitał rośnie
  wraz z próbkami, a prognoza uczy się na bieżąco.
- **Wykonanie**: krok modelu dokładnie z podanego tieru (`runModelStep` bez
  taskType), `dataClass: public` — zadania są syntetyczne, zapora treningu
  nie ma tu czego chronić, a dostawcy zewnętrzni nie są potrzebni.
- **Rozliczenie**: odpowiedź wyciągana tolerancyjnie (data RRRR-MM-DD, liczby
  całkowite) i porównywana z kluczem; `outcome` 1/0. Awaria platformy
  (status kroku inny niż `completed`) rozlicza prognozę jako `null` —
  niedostępność dostawcy nie psuje kapitału modelu.
- **Trasa**: `POST /v1/admin/calibration/drill` (klucz Brain + admin),
  body `{tier?, domain?, count?, start_index?}`; limit 12 zadań na wywołanie
  chroni pulę neuronów Workers AI (10 000/dobę). Przebieg startowy 0.34:
  worker × 3 domeny × 8 zadań — powyżej progu kapitału (5 próbek) dla modelu
  podstawowego we wszystkich domenach wiertła.
- Testy: `test/calibration-drill.test.ts` (klucze weryfikowane niezależnie
  od generatora; sekwencja prognoz i kapitał Brier pod adapterem testowym
  są dokładnie przewidywalne).

### Pierwszy przebieg na żywo (0.34.0) — znalezisko i poprawka 0.34.1

Pierwszy produkcyjny przebieg wiertła (2026-12-16, worker × 3 domeny × 8
+ supervisor × 4) rozliczył 29 prognoz, ale **każda próbka miała
`extracted: null`** — na dwóch różnych modelach (Qwen3.8-27B i Llama 3.3
70B). Przyczyna: adapter Workers AI czytał tekst wyłącznie z pola
`response` jako string i każdy inny kształt koperty odpowiedzi mapował
po cichu na pusty tekst — dokładnie ten stan, przed którym kod sam
ostrzegał flagą `unverified_live` (żywe wywołanie z tej edycji nigdy
wcześniej nie było zaobserwowane). Poprawka 0.34.1:

- `extractWorkersAiText` (src/models.ts) — ekstrakcja ze wszystkich
  udokumentowanych kształtów koperty Workers AI: `{response}`,
  `{choices:[{message:{content}}]}` (też content w częściach),
  `{choices:[{text}]}`, koperty zagnieżdżone i `result/`; testy
  jednostkowe per kształt.
- Wiertło: ukończony krok z **pustym** tekstem rozlicza prognozę jako
  `null` (wynik platformy, nie modelu) — kapitał nie uczy się kłamstwa;
  odpowiedź przebiegu niesie `sample_text` (fragment pierwszego tekstu
  kroku) jako bezpośredni dowód, co model naprawdę powiedział.
- 29 prognoz z wadliwego przebiegu zostaje w rejestrze bez edycji
  (historia prognoz jest append-only); po poprawce nowe próbki
  kalibrują kapitał na prawdziwych odpowiedziach, a raport przyrostu
  nazywa wadliwy przebieg wprost.

## 15. Przyrost HF 2026-12-18 (0.36.0-hf): polskie modele z Hugging Face jako biblioteka wag + korekta kap Groq

Polecenie właściciela 2026-12-18 04:01: „Wgraj HF najlepsze modele" —
wg raportu `~/workspace/research_notes/huggingface-wszystko-i-pomysly-2026-12-18/report.md`.

### 15.1 Weryfikacja osiągalności (źródła prawdy, odczyt 2026-12-18)

- **HF Hub API**: wszystkie docelowe repozytoria istnieją; licencje
  odczytano z kart modeli (Bielik 11B/4.5B, PLLuM Apache, mmlw,
  Bielik Guard — Apache 2.0; polish-reranker-bge-v2 — licencja
  „gemma" wg karty).
- **Żywe katalogi kont właściciela**: Groq (11 modeli) i NVIDIA
  (33 endpointy) — **brak Bielika i PLLuM**.
- **OpenRouter**: Bielik-11B-v3.0-Instruct istnieje wyłącznie jako
  trasa **płatna** (NanoGPT $0,48/1M, CloudFerro $0,67/1M; brak
  wariantu `:free`); PLLuM nie figuruje. Forteca egress i tak
  odrzuca identyfikatory bez `:free`.
- **HF Inference Providers**: `inferenceProviderMapping` dla
  Bielika 11B v3.0 jest puste; konto Free ma od 2026-11-16
  0 $ kredytów inference (HTTP 402).

### 15.2 Kształt rejestracji: dostawca `huggingface` = biblioteka wag

Żaden polski model nie ma dziś darmowej trasy wykonawczej
osiągalnej z CORE, więc rejestr przyjmuje je jako **rezerwę
biblioteczną** (`reserve: true`), nigdy jako aktywne trasy:
Bielik-11B-v3.0-Instruct i Bielik-4.5B-v3.0-Instruct (polskie
trasy testowe na dane nieklienckie), PLLuM-12B-chat-2412
i PLLuM-4B-chat-2512 (wyłącznie wydania Apache 2.0; wydania „nc"
i Llama-PLLuM pominięte), embeddingi `sdadas/mmlw-retrieval-*`
(kanał pamięci CORE / wyszukiwania LENS — pobranie wag i liczenie
w bezpiecznym kanale, nie zewnętrzne API; ogon tabeli `embed`),
`sdadas/polish-reranker-bge-v2` (reranker tego kanału),
`speakleash/Bielik-Guard-0.1B-v1.1` (kandydat antyfrauda LENS;
ogon tabeli `safety`). Whisper bez nowego wpisu — jest już
w rejestrze przez Groq. Polityka treningu dostawcy: `unknown`
(zapora trzyma wpisy HF z dala od danych klientów i osób
konstrukcyjnie). Sekret: `HF_TOKEN` w `Env` i `entryConfigured`;
bez tokenu wpisy zgłaszają się `unconfigured` (stan uczciwy —
token HF nie był zapisany w sejfie Muse w chwili przyrostu,
a sekret Workera ustawia właściciel w panelu Cloudflare jak
pozostałe sekrety dostawców). Testy: blok „Przyrost HF"
w `test/model-collective.test.ts` (rezerwa, zapora, brak trasy
`:free`, ogony tabel, statusy tokenu).

### 15.3 Korekta kap Groq

`src/llm-optimizer.ts`: po cięciu free tieru Groq od 14.12.2026
(dokument AI-WYCZERPANIE §2.1) kapy modeli czatowych Groq
(gpt-oss-120b, gpt-oss-20b, qwen/qwen3.8-27b) ustawione na
rzeczywiste **100 zapytań/dobę i 200 000 tokenów/dobę na model**
(wcześniej 1 000 zap./dobę; Qwen miał zawyżone 500k tokenów).

## 16. Skan katalogów 2026-12-18 (0.39.0-skan-modeli): rotacja OpenRouter :free i nowości Workers AI

Polecenie właściciela (czat główny 2026-12-18 07:13): „Zobacz
dostępne darmowe modele — najlepsze wprowadź, sprawdź, czy
pojawiły się ciekawe." Skan objął żywe źródła prawdy tego dnia:
katalog konta Groq (11 modeli), katalog OpenRouter (441 modeli,
w tym pełna lista `:free`), katalog Workers AI konta (54 modele
+ rekordy szczegółowe krótkiej listy), katalog NVIDIA (33
endpointy), oficjalny cennik i listę modeli Gemini API oraz
HF Hub API (SpeakLeash, CYFRAGOVPL, karty licencji krótkiej
listy). Rejestr rośnie z 71 do 85 wpisów.

### 16.1 Rotacja OpenRouter :free — stare trasy zniknęły

Żywy katalog niesie już tylko 13 identyfikatorów `:free`.
Wszystkie dotychczasowe darmowe trasy rejestru — `qwen/qwen3-32b:free`,
`qwen/qwen3-235b-a22b:free`, `deepseek/deepseek-r1:free`,
`z-ai/glm-4.5-air:free`, `moonshotai/kimi-k2:free`,
`meta/muse-ember-1.1:free` — NIE istnieją już w katalogu.
Wpisy zostają w rejestrze jako zapis historyczny (osobny
przyrost porządkowy zdecyduje o ich losie; tabele ról nadal je
wymieniają, ale trasa OpenRouter jest nieskonfigurowana na
Workerze, więc niczego nie serwują). Następcy zweryfikowani
w tym samym katalogu, jako rezerwa bez tabel ról (trasa
nieskonfigurowana + modele niezmierzone):

- `glm-5.3@openrouter` (`z-ai/glm-5.3:free`, kontekst 1M) —
  jedyna darmowa trasa wykonawcza do flagowego GLM-5.3;
  następca roli po GLM-4.5-Air. Licencja wag: GLM-5.3 License
  (formuła MIT z klauzulą przeglądu bezpieczeństwa dla usług
  MaaS powyżej 10 mld USD przychodu; rejestr zapisuje „MIT"
  jak przy GLM-5.3-Flash).
- `nemotron-3-ultra@openrouter` — drugi darmowy kanał do
  najmocniejszego modelu kolektywu (kontekst 1M); redundancja
  trasy sędziego obok kanału NVIDIA Trial.
- `gemma-4-31b@openrouter` — gęsta Gemma 4 31B (multimodalna,
  262k) jako `:free`; szczebel jakościowy powyżej platformowej
  26B A4B.

Odrzucone z katalogu `:free` (z powodami): `liquid/lfm-3-1.7b:free`
(1,7B — za słaby na role kolektywu; własny opis endpointu
ostrzega o zachowywaniu promptów), `recursive/flint-v1.1:free`
(niezweryfikowane pochodzenie i licencja dostawcy),
`scaledown/toolcall(-fast):free` (modele wyłącznie wywołań
narzędzi, nie generują tekstu — brak pasującej roli),
`openrouter/free` (router losujący spośród darmowych modeli —
rejestr trzyma identyfikatory przypięte, nie losowe),
aliasy `~…:free` (pływające), bliźniaki `nemotron-3.5-lightning:free`
i `nemotron-3.5-super-vl:free` (te same wagi są już w rejestrze
kanałem NVIDIA — bez nowej zdolności) oraz
`nemotron-3-nano-omni-30b-a3b-reasoning:free` (jak wyżej, kanał
NVIDIA już niesie ten model).

### 16.2 Workers AI — nowości na trasie skonfigurowanej

Katalog konta (54 modele) przyniósł modele, których rejestr
nie znał. Trasa platformy jest skonfigurowana z definicji
(bez klucza, no_train, pula neuronów z twardym stopem), więc
wpisy są żywą wiedzą routingu — jako rezerwa do pomiaru
bench-v1, z ogonami tabel tam, gdzie kanał jest specjalistą:

- `glm-4.7-flash@workers-ai` — szybki GLM (MIT, 131k, narzędzia;
  najtańszy katalogowo czat platformy $0,0605/$0,40 za 1M);
  ogon `chat_fast` przed ostatnią deską OpenRouter.
- `gemma-4-26b-a4b@workers-ai` — Gemma 4 MoE z wizją (Gemma
  Terms, 256k); pierwszy wpis rodziny Gemma na trasie no_train.
  Ogon `chat_fast`.
- `mistral-small-3.1@workers-ai` — Mistral Small 3.1 24B
  (Apache 2.0, wizja, polski na liście języków) liczony przez
  Cloudflare — omija martwą trasę API Mistrala (konto bez
  środków), zamiast ją udawać. Tylko rejestr, bez tabeli.
- `eurollm-9b@workers-ai` — EuroLLM-9B (Apache 2.0, polski
  wśród języków treningowych UE) — kandydat na lekkie zadania
  PL/UE. Tylko rejestr.
- `bge-m3@workers-ai` — BGE-M3 (MIT): pierwszy wielojęzyczny
  embedder na trasie, która już liczy; tabela `embed` pozycja 2,
  za qwen3-embedding, przed kanałami may_train i biblioteką HF.
- `whisper-large-v3-turbo@workers-ai` — te same wagi STT co
  głowa tabeli przez Groq, jako ogon `speech_to_text`: podłoga
  transkrypcji bez żadnego klucza.
- `glm-5.3@workers-ai` — wpis WYŁĄCZONY (access `paid`):
  rekord katalogu niesie `require_workers_paid` i cennik
  per-token $1,40/$4,40 za 1M poza pulą neuronów, więc trasa
  mogłaby obciążyć właściciela — stoi z powodem wyłączenia,
  jak najtańszy płatny Muse. Ten sam powód dotyczy
  `@cf/deepseek-ai/deepseek-v4.1-flash-1214` (bez osobnego
  wpisu, odnotowany w nocie GLM-5.3).

Pominięte z katalogu platformy (z powodami): modele własne
Cloudflare `clairic`/`clef` (brak publicznych danych o jakości
i pochodzeniu — niezweryfikowane), `@cf/aisingapore/gemma-sea-lion-v4`
(profil językowy Azji Południowo-Wschodniej, bez przewagi dla
PL/UE), `@cf/deepgram/*` (ASR/TTS partnera o niezweryfikowanej
polityce danych; kanał STT pokrywa Whisper), modele obrazów
Flux/Leonardo (poza rolami kolektywu), `@cf/pfnet/plamo-embedding-1b`
(embeddingi pod japoński), anglojęzyczne `bge-*-en-v1.5`
(BGE-M3 pokrywa je wielojęzycznie), `@cf/mistral/mistral-7b-instruct-v0.2-lora`
(archiwalny), `@cf/daily-co/phonellm-mini-alpha-2` (alfa),
`@cf/ibm-granite/granite-4.0-h-micro` (mikro-model bez luki
rolowej po GLM-4.7-Flash i EuroLLM), `@cf/swiss-ai/apertus-v1.5-8b`
(poprawny profil otwartości, ale bez przewagi nad EuroLLM
w językach UE dla naszych zadań), `@cf/google/embeddinggemma-2`
(embeddingi multimodalne — luka rolowa nie istnieje; BGE-M3
niesie kanał tekstowy), `@cf/pipecat-ai/smart-turn-v2`
(detektor tur głosowych — ścieżka głosowa HALO nie ma dziś
kanału wykonawczego, do którego wpis by się podpiął).

### 16.3 Gemini i Groq/NVIDIA — bez nowych darmowych szczebli

- Gemini: `gemini-3.5-flash-lite@gemini` wchodzi jako rezerwa
  `chat_fast` — oficjalny cennik (odczyt 2026-12-18) pokazuje
  „Free of charge" dla wejścia i wyjścia oraz „Used to improve
  our products: Yes" na tierze darmowym (may_train, jak cała
  rodzina). Flagowce **Gemini 4 Carbon i 4 Neon NIE mają free
  tieru** („not available on the Free tier") — nie wchodzą.
  Gemini Live/Transcribe/TTS: poza rolami tekstowego routingu
  kolektywu (kanały czasu rzeczywistego i mowy mają własne
  ścieżki), bez wpisów.
- Groq: katalog konta bez zmian (te same 11 modeli, wszystkie
  w rejestrze) — nic nowego.
- NVIDIA: katalog bez zmian (te same 33 endpointy, wszystkie
  w rejestrze) — nic nowego.

### 16.4 HF — nowsze wydania polskich linii (biblioteka)

Kolejna weryfikacja zapowiedziana w §15, zweryfikowana
w HF Hub API 2026-12-18 (wszystkie Apache 2.0, rezerwa
biblioteczna jak cała sekcja): `bielik-11b-v3.2@huggingface`
(wydanie grudniowe, wariant decision-model),
`pllum-12b-chat-2512@huggingface` (generacja 2512 zapowiadana
w nocie wpisu 2412), `bielik-guard-0.5b@huggingface` (większy
strażnik na bazie polish-roberta-8k; bez tabeli ról — ogon
`safety` zostaje przy 0.1B do ewaluacji porównawczej).
Pominięte: wydania Bielika GGUF/MLX/DFlash (formaty i modele
robocze tej samej linii), `Bielik-SPLADE-*` (licencja „gemma"
na karcie przy modelu retrievalowym — do wyjaśnienia u źródła,
a kanał retrieval ma już mmlw i BGE-M3), `Llama-PLLuM-70B-*`
(licencja Llama — dyscyplina wydań Apache z §15 bez zmian).

## 17. Przyrost porządkowy 2026-12-18 (0.40.0-porzadek-tras): żywe trasy :free w adresowaniu czatu + gałąź GEMINI_API_KEY

Kontekst: paczka kluczy właściciela (2026-12-18 po południu)
postawiła na Workerze `core` sekrety GROQ_API_KEY,
GEMINI_API_KEY, OPENROUTER_API_KEY i HF_TOKEN. Testy dymne po
paczce nazwały dwa defekty, które ten przyrost zamyka:

1. **OpenRouter adresował martwy model.** Jedyny model czatu
   wskazany wprost — `meta/muse-ember-1.1:free` — zniknął
   z katalogu przy rotacji :free (skan §16); test dymny dostał
   HTTP 404 przy działającym kluczu (nie 401, więc klucz jest
   dobry, martwa jest trasa). Żywe trasy :free ze skanu stały
   w rejestrze jako rezerwa bez białej listy egress i bez
   tabel czatu, więc ostatnia instancja czatu była konstrukcyjnie
   nieosiągalna.
2. **Wpisy Gemini raportowały `unconfigured` mimo sekretu.**
   `entryConfigured()` nie miało gałęzi `GEMINI_API_KEY` —
   rejestr kłamał o stanie, który płaszczyzna czatu widziała
   poprawnie.

Zmiany:

- `src/model-collective.ts`: gałąź `GEMINI_API_KEY`
  w `entryConfigured()` (wpisy Gemini raportują teraz
  `unverified_live` przy ustawionym sekrecie). Wpisy
  `gemma-4-31b@openrouter` i `glm-5.3@openrouter` wyszły
  z rezerwy: Gemma zamyka tabelę `chat_fast`, GLM-5.3 zamyka
  `chat_quality` (rola dopisana do wpisu). Wpis
  `nemotron-3-ultra@openrouter` zostaje rezerwą tabel ról —
  jego identyfikator wszedł do białej listy egress jako kanał
  zapasowy, ale bez pomiaru bench nie wchodzi do tabel
  misyjnych; operacyjną drogą tych wag zostaje kanał NVIDIA
  Trial. Wpis `muse-ember-1.1@openrouter` zostaje w rejestrze
  jako zapis historyczny z notą o śmierci trasy (404), zdjęty
  ze wszystkich tabel.
- `src/egress.ts`: biała lista `OPENROUTER_CHAT_MODELS`
  zaczyna się od trzech żywych tras :free
  (`google/gemma-4-31b-it:free`, `z-ai/glm-5.3:free`,
  `nvidia/nemotron-3-ultra-550b-a55b:free`); historyczne
  szczeble CF-26 zostają niżej zgodnie z konwencją rotacji
  (nieobecny id pada uczciwie u dostawcy, drabina idzie dalej).
- `src/core-models.ts`: `CHAT_MODELS.openrouter` =
  `z-ai/glm-5.3:free` (główna ostatniej instancji),
  `CHAT_LIGHT_MODELS.openrouter` =
  `google/gemma-4-31b-it:free` (lekka — poprzedni
  `qwen/qwen3-32b:free` wyszedł z katalogu przy tej samej
  rotacji); polityki startowe dopisują trzy żywe identyfikatory
  (public approved / confidential denied, jak cała płaszczyzna).
- `src/llm-optimizer.ts`: wiersz puli OpenRouter podąża za
  głównym modelem czatu (GLM-5.3 :free, kap 50 zap./dobę =
  pula :free konta, cena 0) + wiersz lekkiej Gemmy.

Zasady bez zmian: tylko darmowe trasy (każdy identyfikator
OpenRouter kończy się na `:free`, wymuszone w egress), zapora
may_train/unknown bez zmian (OpenRouter = unknown: bez danych
klientów i osób), hard stop puli Workers AI bez zmian.

## 18. Przyrost Qwen 2026-12-21 (0.44.0-qwen-dashscope): Alibaba Model Studio / DashScope jako dostawca kolektywu

Polecenie właściciela 2026-12-21: „Dodasz qwen do core
i wyciągnij api". Rodzina podstawowa kolektywu (Qwen) miała
dotąd wyłącznie trasy z drugiej ręki (podłoga Workers AI,
Groq, OpenRouter, NVIDIA Trial); ten przyrost dokłada trasę
FIRST-PARTY: te same wagi prosto od Alibaby, przez
OpenAI-compatible endpoint Model Studio regionu
międzynarodowego (Singapur).

### 18.1 Weryfikacja w dokumentacji Alibaba Model Studio (odczyt 2026-12-21)

Źródła prawdy: dokumentacja Model Studio (sekcja API
reference → Text generation, strona „Alibaba Cloud Model
Studio compatibility with OpenAI interfaces"), oficjalny
cennik regionu Singapur, dokumentacja Qwen-ASR oraz
regulaminy (International Product Terms, Model Studio
Service Agreement, polityka prywatności i retencji).

- Endpoint compatible-mode:
  `https://dashscope-intl.aliyuncs.com/compatible-mode/v1`
  (POST `/chat/completions`, nagłówek `Authorization: Bearer
  <klucz>`). Konta zakładane po 2026-11-07 mogą dostać domenę
  dedykowaną workspace
  (`{WorkspaceId}.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1`);
  domena `dashscope-intl` pozostaje obsługiwana — CORE trzyma
  ją jako domyślną, a `DASHSCOPE_BASE_URL` pozwala ją podmienić
  bez zmiany kodu.
- Klucze są REGIONALNE: klucz z konsoli singapurskiej działa
  tylko na endpoincie singapurskim (niezgodność region/plan
  kończy się błędem 401). Format klucza standardowego:
  `sk-...` (klucze `sk-sp-...` to osobny produkt Coding Plan —
  nie ta trasa).
- Modele bieżące: flagowiec **Qwen3.8 Max** (`qwen3.8-max`;
  cennik $2,00/$6,00 za 1M tokenów; progi cenowe do 1M tokenów
  kontekstu) i szczebel **Qwen3.8 Flash** (`qwen3.8-flash`;
  $0,15/$0,47 za 1M). Starsze identyfikatory (`qwen-max`,
  `qwen-plus`, `qwen-flash`) wypadły z grantów free dla nowych
  kont przy zmianie listy z 2026-10-29 — rejestr ich świadomie
  NIE zawiera.
- Free tier: nowe konto Model Studio (Singapur) dostaje
  **1 000 000 tokenów NA MODEL** (wejście + wyjście łącznie),
  ważne **90 dni** od aktywacji Model Studio, tylko wywołania
  real-time; grant się nie odnawia. Po wyczerpaniu grantu
  Alibaba nalicza pay-as-you-go, JEŚLI konto ma metodę
  płatności — inaczej niż Groq (samo 429). Stąd warunek
  klasyfikacji free w rejestrze: konto właściciela zostaje
  BEZ metody płatności, a kapy CORE są drugą warstwą.
- **Qwen3-ASR-Flash** (`qwen3-asr-flash`): polski (`pl`) jest
  na oficjalnej liście języków API; cena ok. $0,00009/s
  (~$0,32/h); darmowa pula próbna w Singapurze. Wagi linii
  Qwen3-ASR są otwarte (Apache 2.0), ale wariant Flash to
  usługa API (proprietary) — wpis niesie licencję warunków
  Model Studio.
- Polityka treningu: Product Terms §4.48 — Alibaba „will not
  use your Member Content to develop or improve the models on
  Model Studio, unless you separately provide your consent";
  notice prywatności: „will never use your data for model
  training". Klasa zapory: **no_train** (jak Groq). Zastrzeżenia
  odnotowane w rejestrze: retencja promptów/odpowiedzi do
  30 dni domyślnie (retencja ≠ trening; Zero Data Retention
  to opcja per workspace) oraz to, że modele stron trzecich
  sprzedawane przez Model Studio mają warunki swoich
  dostawców — dlatego pod dostawcą `qwen` rejestr zawiera
  WYŁĄCZNIE własne modele Alibaby.

### 18.2 Kształt okablowania (te same wzorce co reszta kolektywu)

- `src/providers.ts`: sekret `DASHSCOPE_API_KEY` + override
  `DASHSCOPE_BASE_URL` (korzeń compatible-mode, jak odpowiedniki
  Groq/OpenRouter).
- `src/egress.ts`: trasa `qwen` w fortecy — domyślny host
  `dashscope-intl.aliyuncs.com/compatible-mode`, poświadczenie
  `DASHSCOPE_API_KEY`, biała lista `QWEN_CHAT_MODELS =
  [qwen3.8-max, qwen3.8-flash]`; ruch idzie wspólną ścieżką
  OpenAI-shaped (`callChatCompletion`), żaden inny host nie
  jest osiągalny pod tym poświadczeniem.
- `src/model-collective.ts`: dostawca `qwen`, polityka
  `no_train`, trzy wpisy (Max — chat_quality/mission/verify/
  code/agent_tools; Flash — chat_fast/chat_quality/mission;
  ASR-Flash — speech_to_text, REZERWA), ogony tabel ról
  (Flash przed ostatnią deską chat_fast, Max przedostatni
  w chat_quality, ASR zamyka speech_to_text; głowy tabel bez
  zmian — testy je przypinają).
- `src/core-models.ts`: slot `qwen` w łańcuchu czatu między
  `nvidia` a `openrouter` — reguła właściciela z 2026-12-15
  („OpenRouter ostatni") zostaje nietknięta; główny model
  `qwen3.8-max`, lekki `qwen3.8-flash`; polityki startowe
  płaszczyzny dopisują oba identyfikatory.
- `src/free-quota.ts`: wiersz strażnika `qwen` (rpm 60 jako
  pas minutowy; wiążący limit to pula tokenów).
- `src/llm-optimizer.ts`: wiersze puli obu modeli z kapem
  `dailyTokens: 11 000` (≈ 1M / 90 dni) i cenami katalogowymi
  do wartościowania.
- Status: wpisy raportują się w `/v1/core/status` jak reszta
  kolektywu — bez klucza `unconfigured`, z kluczem
  `unverified_live` (żywa odpowiedź niepotwierdzona do
  pierwszego prawdziwego wywołania po wdrożeniu).

### 18.3 ASR — świadomie tylko rejestr (TODO)

Qwen3-ASR-Flash NIE dostał adaptera wykonawczego: jego kanał
(natywny protokół DashScope `multimodal-generation` z treścią
`input_audio`, ewentualnie compatible-mode o innym kształcie
niż multipart Groq i JSON Google) nie mieści się w dzisiejszym
kształcie adapterów STT w `src/voice.ts` / `src/egress.ts`
bez nowego kodu wykonawczego. Wpis stoi więc jako rezerwa
i wiedza routingu (ogon tabeli speech_to_text), a transkrypcje
nadal niosą kanały Whisper. Adapter wykonawczy = osobny
przyrost (TODO w PROGRESS.md).

### 18.4 Bramka wdrożenia

Przyrost jest **lokalny**: kod + testy + commit, BEZ deployu
i bez pusha. Sekretu `DASHSCOPE_API_KEY` jeszcze nie ma —
właściciel zakłada konto Alibaba Cloud International,
aktywuje Model Studio w regionie Singapur, generuje klucz
w konsoli Model Studio i wkleja go jako sekret Workera `core`
w panelu Cloudflare (ta sama droga co klucz Google
2026-12-21). Dopiero po wklejeniu: ship 0.44.0 i test dymny
na produkcji (status `unverified_live` → żywa tura czatu
przez `qwen3.8-max`).

## 19. Przyrost 2026-12-22 (0.47.0-alibaba-zweryfikowane): tylko zweryfikowane darmowe modele Alibaby + democja czatu Qwen

Decyzja właściciela z 2026-12-22 09:46 (czat boczny): „Podłącz do
CORE tylko zweryfikowane darmowe modele Alibaby". Przyrost jest
lokalny: bez deployu, bez pusha, bez żywych wywołań do Alibaby
(weryfikacja live dopiero po deployu, osobną bramką w czacie
głównym).

### 19.1 Kryterium weryfikacji — dowód, nie deklaracja

Weryfikacja strony Free Quota konsoli Model Studio Intl
(Singapur) z 2026-12-22 miała dwa odczyty i to DRUGI,
potwierdzony odczyt jest podstawą tego przyrostu:

- Tylko **14 modeli** ma własny wiersz Free Quota ze
  **Stop-on-Exhaust ENABLED** — tylko te pule są dowodowo
  darmowe, bo po ich wyczerpaniu Alibaba przestaje odpowiadać,
  zamiast rozliczać pay-as-you-go.
- Modele tekstowe czatu — qwen3-max, qwen-plus, qwen-turbo,
  qwen3.5-235b oraz obecne w kodzie od 0.44.0 qwen3.8-max
  i qwen3.8-flash — w zweryfikowanym odczycie **nie mają
  wiersza** (wyszukiwanie daje „No data found"; nie ma ich też
  w zakładce wyczerpanych/wygasłych). Bez wiersza nie ma
  Stop-on-Exhaust, więc wywołanie mogłoby pójść jako płatne od
  pierwszego tokenu. Pierwszy odczyt, który je pokazywał, jest
  więc niewiarygodny i nie może być podstawą klasyfikacji free.
- Z 14 zweryfikowanych modeli raport nazywa wprost sześć
  identyfikatorów (wpisy w §19.2). Pozostałe identyfikatory
  rodziny qwen-audio-3.1 nie zostały nazwane wprost — rejestr
  ich **nie zgaduje**; wejdą dopiero po dokładnym odczycie nazw
  z konsoli. To jest jawny brak tego przyrostu, nie przeoczenie.

### 19.2 Wpisy dodane (wszystkie: provider `qwen`, sekret DASHSCOPE_API_KEY, polityka no_train, `freeVerifiedAt: 2026-12-22`, REZERWA)

| Wpis | Model | Rola | Dlaczego rezerwa |
|---|---|---|---|
| `qwen3.7-text-embedding@qwen` | qwen3.7-text-embedding | `embed` (ogon tabeli) | forteca egress nie ma żadnego wywołania embeddings — zna chat completions, binding Workers AI i kształty głosowe; adapter compatible-mode `/embeddings` to osobny przyrost |
| `wan2.7-image-pro@qwen` | wan2.7-image-pro | `image_generation` (nowa tabela) | generowanie obrazu Wan idzie natywnym protokołem DashScope multimodal-generation, poza istniejącymi kształtami adapterów |
| `wan2.7-image@qwen` | wan2.7-image | `image_generation` | jak wyżej |
| `qwen-audio-3.1-tts-next@qwen` | qwen-audio-3.1-tts-next | `text_to_speech` (ogon tabeli) | synteza DashScope ma inny kształt niż kanały TTS w `src/voice.ts`; polski TTS Alibaby niezweryfikowany (ocena 2026-12-21: brak polskiego) — wpis nie jest obietnicą polskiego głosu |
| `fun-asr-flash-2026-06-15@qwen` | fun-asr-flash-2026-06-15 | `speech_to_text` (ogon tabeli, za Qwen3-ASR-Flash) | kanał ASR DashScope (input_audio) nie mieści się w adapterach STT (multipart Groq, JSON Google) |
| `qwen-audio-3.1-realtime-plus@qwen` | qwen-audio-3.1-realtime-plus | `realtime_voice` (nowa rola i tabela) | taksonomia nie miała roli realtime; kanał realtime (sesja WebSocket) to nowy protokół poza fortecą egress |

Nowe rodziny wag w rejestrze: `wan` i `qwen-audio`
(`familyOfModel` rozwiązuje je także z identyfikatora;
`fun-asr-*` mapuje się na istniejącą rodzinę `qwen-asr`).

Rezerwa znaczy tu dokładnie to, co przy Qwen3-ASR w 0.44.0
i wpisach HF w 0.36.0: wpis jest wiedzą routingu ze statusem
uczciwym (`unconfigured` bez sekretu, `unverified_live`
z sekretem), **bez trasy wykonawczej i bez kapy puli
llmOptimizer** — kapa bez wywołań udawałaby zużycie, którego
nie ma (zasada §19.4). Żaden wpis nie jest nazywany live.

### 19.3 Democja niezweryfikowanych modeli czatu Qwen

`qwen3.8-max@qwen` i `qwen3.8-flash@qwen` (przyrost 2026-12-21)
zostają w rejestrze jako wpisy historyczne, ale wyłączone
konstrukcyjnie — wzór `muse-ember@openrouter` z 0.40.0:
`access: 'paid'` z `disabledReason` nazywającym brak
zweryfikowanej puli Free Quota z datą 2026-12-22, flaga
`reserve`, role zachowane jako zapis historycznego przydziału.
`entryConfigured` zwraca dla nich `false` nawet z obecnym
sekretem, a status raportuje `disabled`.

Zdjęte z aktywnych tras (CORE ich nie woła w żadnej formie):

- `src/core-models.ts`: slot `'qwen'` usunięty z `ChatProviderId`
  i `CHAT_CHAIN` (łańcuch: groq → mistral → gemini → workers-ai
  → nvidia → openrouter; reguła „OpenRouter ostatni" z 2026-12-15
  nietknięta), `CHAT_MODELS.qwen`, `CHAT_LIGHT_MODELS.qwen`,
  adaptery HTTP i testowe, wiersze polityk czatu dla obu modeli.
- `src/egress.ts`: destynacja czatu `'qwen'` usunięta
  (`resolveChatDestination('qwen') === null` — forteca odrzuca
  dostawcę uczciwie), `QWEN_CHAT_MODELS` puste jako wykonawczy
  zapis democji.
- `src/model-collective.ts`: oba klucze usunięte z tabel
  `chat_fast` i `chat_quality`.
- `src/llm-optimizer.ts`: usunięte kapy puli 11 000 tokenów/dobę
  dla obu modeli (zakładały zweryfikowany grant 1M, którego
  weryfikacja nie potwierdziła).

Kontekst faktyczny: żywa tura z produkcji 0.44.0 i tak
dostawała od Alibaby HTTP 403 (status `unverified_live`), więc
democja nie zdejmuje żadnej działającej trasy — zdejmuje trasę
niezweryfikowaną i niedziałającą. Groq i reszta drabiny bez
zmian. Przywrócenie modeli czatu Qwen jest możliwe wyłącznie
po ponownej weryfikacji: wiersz Free Quota ze Stop-on-Exhaust
ENABLED w konsoli Model Studio, potem osobny przyrost.

### 19.4 Strażnik puli po przyroście

- Wiersz strażnika `qwen` w `src/free-quota.ts` (60 RPM) zostaje
  jako pas bezpieczeństwa na poziomie dostawcy i powierzchnia
  statusu dla przyszłego przyrostu adaptera DashScope; dziś nie
  mierzy żadnych wywołań (żadna trasa Alibaby nie jest
  wykonawcza), co komentarz w kodzie mówi wprost. Dzięki temu
  sumy dziennego budżetu darmowego (`src/free-budget.ts`) nie
  zmieniają się.
- Kapy puli llmOptimizer istnieją wyłącznie dla wpisów
  z wykonawczą trasą; rezerwy z §19.2 kapów nie mają.

### 19.5 Sekret i endpoint po przyroście

Sekret `DASHSCOPE_API_KEY` i zmienna `DASHSCOPE_BASE_URL`
(endpoint workspace
`https://ws-uj3e6o69qcdl520m.ap-southeast-1.maas.aliyuncs.com/compatible-mode`)
zostają na Workerze bez zmian — zasilają status wpisów
rejestru; żaden kod ich dziś nie używa do wywołania czatu.
Konta Alibaby nadal NIE wolno podpinać metodą płatności
(bez niej wyczerpana pula = stop, z nią = pay-as-you-go).

### 19.6 Testy

Nowy blok „Alibaba 0.47.0" w `test/model-collective.test.ts`
(5 testów): zweryfikowane wpisy obecne z rolami/rodzinami/
sekretem/no_train/datą weryfikacji i flagą rezerwy; ogony
i nowe tabele ról; democja (disabled mimo sekretu, brak
w tabelach, brak w CHAT_CHAIN/CHAT_MODELS/CHAT_LIGHT_MODELS);
brak wpisów puli dla zdemotowanych i rezerw; brak destynacji
czatu DashScope w fortecy. Blok Qwen z 0.44.0 przepisany na
nowy stan. Zaktualizowane: `test/worker.test.ts` (lista
dostawców statusu bez qwen; łańcuch bez slotu qwen; test
„demotion 0.47.0" — przy 429 na wszystkich wcześniejszych
dostawcach HTTP turę przejmuje OpenRouter, a fikstura DashScope
nie notuje żadnego wywołania), `test/quota-degradation.test.ts`
(scenariusz pełnego wyczerpania: 6 prób zamiast 7),
`test/token-economy.test.ts` (rejestr lekkich modeli bez qwen),
oczekiwania ogonów tabel embed/STT w skanie 0.39.0.

## 20. Przyrost 2026-12-22 (0.48.0-czysty-kolektyw): NVIDIA druga w łańcuchu, democja Mistral i Gemini, projekt silnika scenariuszy

Decyzje właściciela z 2026-12-22: 10:07 — „NVIDIA wcześniej
w łańcuchu + bench słabych modeli”; 10:11 — „Wywal te
niedziałające, skup się na najmocniejszych darmowych
i najtańszych” (zmiana zakresu: Mistral i Gemini wychodzą
z aktywnego czatu całkowicie, bez benchu pod podmianę);
10:14 — silnik scenariuszy na najtańszych modelach
(projekt: docs/SCENARIOS.md). Przyrost wykonany w izolowanym
worktree (gałąź `nvidia-wczesniej-bench` od commita 0.47.0),
bez pusha, deployu i merge — wdrożenie należy do czatu
głównego po 0.47.0.

### 20.1 Nowy łańcuch czatu

`CHAT_CHAIN = ['groq', 'nvidia', 'workers-ai', 'openrouter']`

- Groq (gpt-oss-120b) — jedyny dostawca ze zmierzoną żywą
  pracą w produkcji; bench 2026-12-22: 5/5 tur obsłużonych,
  rubryka 4/5 (jedna odmowa faktu — scenariusz S4
  w docs/SCENARIOS.md).
- NVIDIA (Nemotron 3 Ultra 550B) — druga, zaraz za Groq
  (była piąta). UCZCIWIE: na Workerze nadal `unconfigured`
  — brak NVIDIA_API_KEY jako sekretu Workera; klucz
  właściciela jest w sejfie Muse, ale sejf jest
  jednokierunkowy i nie da się go przenieść. Kolejność ma
  znaczenie dopiero po jednym wklejeniu właściciela
  (sesja paczki 0); do tego czasu drabina pomija NVIDIA
  jako unconfigured, jak dziś. Warunki NVIDIA trial bez
  zmian: tylko testy/ewaluacja, nie produkcja komercyjna.
- Workers AI (@cf/qwen/qwen3.8-27b) — podłoga platformowa.
  Bench na żywo potwierdził jej słabość: puste odpowiedzi
  (empty_response) w 2 z 5 tur wymuszonych, potem cooldown
  optymalizatora (blocked_policy/llm_cooldown). Zostaje jako
  podłoga (zero konfiguracji, zawsze osiągalna wiązka), ale
  z rekomendacją warunkową podmiany — patrz raport bench.
- OpenRouter (GLM-5.3 :free) — ostatni, jak zawsze (reguła
  właściciela). Bench: HTTP 429 w 5 z 5 tur wymuszonych
  (wspólny limit darmowego endpointu w oknie pomiaru) —
  jako ostatnia instancja rzadko wzywany, ale jego limit
  jest punktem obserwacji scenariusza kaskady (S5).

### 20.2 Democja Mistral (dowód: billing 402)

Konto Mistral: 0 €, każde wywołanie HTTP 402
`billing_no_api_budget_configured`; optymalizator i tak
pomijał trasę jako `billing_unavailable`. Zakres zdjęcia
(wzorzec democji qwen 0.47.0 / muse-ember): CHAT_CHAIN,
CHAT_MODELS, CHAT_LIGHT_MODELS, adaptery czatu (Fake+Http),
polityki czatu (wiersze seed), destynacja egress
(`resolveChatDestination('mistral') → null`,
`MISTRAL_CHAT_MODELS = []`), wpisy puli llmOptimizer
(mistral-small/-large usunięte), typ `ChatProviderId`.
Zostaje: pola sekretów w Env (nieszkodliwe), strażnicy
free-quota jako pasy dowodowe mierzące zero wywołań,
fikstury testowe (markery FORCE_MISTRAL_* są obojętne —
test democji dowodzi, że żaden host nie widzi wywołania).

### 20.3 Democja Gemini (dowód: zero żywych odpowiedzi)

Gemini nigdy nie potwierdził żywej odpowiedzi (timeouty,
status wyłącznie `unverified_live`), darmowy tier trenuje
na danych, a konto Google właściciela ma ryzyko płatnego
Tier 1. Zakres zdjęcia jak Mistral, plus: wszystkie cztery
wpisy rejestru (@gemini) oznaczone `access: 'paid'`
+ `disabledReason` z datą i dowodem (wpisy zostają jako
wyłączony zapis historyczny, żaden nie jest aktywny —
w tym rezerwowy gemini-3.5-flash-lite), wszystkie klucze
`@gemini` usunięte z tabel ról misji (verify, forecast,
code, agent_tools, agent_long, chat_fast, chat_quality) —
głową verify/forecast/agent_long jest teraz Nemotron 3
Ultra, głową code podstawa Qwen3.8-27B na Groq; płatny wpis
puli gemini-3.6-flash usunięty, przez co `planChatRoute`
zwraca kandydata płatnego zawsze `null` (jedyny pozostały
płatny wpis puli — Muse Ember przez OpenRouter — nie jest
nośnikiem czatu; zachowanie „płatne nigdy samo” utrzymane
konstrukcyjnie, przetestowane).

### 20.4 Konsekwencja dla wizji (nazwana degradacja)

Trasami wizji były wyłącznie mistral i gemini, więc
`VISION_PROVIDERS = []`: tryb wideo raportuje
`vision_unconfigured` (GET /v1/core/vision), POST z poprawną
klatką dostaje 503 przed jakimkolwiek wywołaniem modelu,
kamera się nie włącza. Żaden pozostały dostawca nie ma
zweryfikowanej trasy obrazu (Groq tekstowy, podłoga
Workers AI tekstowa, NVIDIA na warunkach trial, darmowy
OpenRouter bez udokumentowanego wsparcia obrazu) —
nazwanie któregokolwiek byłoby wymyśleniem zdolności.
Przywrócenie wizji to osobny przyrost (kandydaci rejestrowi:
modele VL Workers AI / Alibaby z rezerwy wykonawczej
0.47.0), nie część 0.48.0.

### 20.5 Silnik scenariuszy — projekt, nie wdrożenie

docs/SCENARIOS.md: tanie modele (klasa lekka / podłoga /
najtaniej darmowe) generują scenariusze przyszłych sytuacji
z FAKTÓW (telemetria, pule, terminy), każdy scenariusz ma
prawdopodobieństwo, skutek i propozycję przygotowania;
rozliczenie w kalibracji jak prognoz; twarde granice
(propozycje, zero nieodwracalnych działań, zero wydatków,
zero omijania bramek). Pierwszy wsad = bateria scenariuszy
awarii łańcucha po democji (SCENARIOS.md §6) wraz z korektą
sędziego wobec kodu i testów. Pełny silnik — osobny
przyrost.

### 20.6 Testy

Pełna suita worktree + typecheck (liczby w PROGRESS.md
przyrostu i w SHIP-048-MSG.txt). Przepisane po zmianie
łańcucha: worker.test (status, failover, democja-markerów,
nvidia-serves na świeżej sesji, last-resort, CF-17: pula/
płatny wpis/rekord kosztów/router/snapshot-plan, wizja),
model-collective (głowy tabel ról, wpisy Gemini disabled,
łańcuch, nowy blok democji 0.48.0), light-class-fixes
(pustka → NVIDIA; billing-skip na Groq), quota-degradation
(pełne wyczerpanie = 4 próby), failsafe (stała łańcucha).

## 21. Przyrost 2026-12-22 (0.49.0-gemini-wizja): przywrócenie Gemini po żywym dowodzie klucza — wizja i ostatni fallback czatu, wyłącznie wykonawczo pod głową Nemotrona

Przyrost lokalny na gałęzi `gemini-vl` (od
`nvidia-wczesniej-bench` / 0.48.0), bez deployu, bez merge
i bez pusha — czeka w kolejce za shipem 0.47.0 i merge
0.48.0 z czatu głównego.

### 21.1 Powód: warunek przywrócenia z 0.48.0 spełniony

Democja Gemini w 0.48.0 miała nazwany warunek powrotu:
żywy dowód odpowiedzi. 2026-12-22 po południu właściciel
podał klucz Google AI Studio przez sejf Muse i klucz
zweryfikowano NA ŻYWO przez konektor `custom.google-gemini`:
`GET /v1beta/models` = 200 z pełnym katalogiem klucza,
próba `generateContent` = 200 z odpowiedzią po polsku
(„Działa.", model gemini-flash-lite-latest). Decyzja
właściciela: „Jak api dziala to dodaj gdzie trzeba",
a doprecyzowanie z 13:09: „Tylko ustaw z głową agentów" —
Gemini wyłącznie POD głową piramidy.

### 21.2 Rejestr: wpisy oparte o żywy katalog klucza

Dawne cztery wpisy (gemini-4-hydrogen, gemini-3.8-flash,
gemini-3.6-flash, gemini-3.5-flash-lite jako wyłączony
zapis historyczny) wychodzą z rejestru; historia żyje
w gicie i w rozdziale 20. Wchodzi osiem wpisów
z identyfikatorami, które klucz faktycznie widzi (odczyt
2026-12-22), każdy `access: 'free'` i z nowym polem
`liveVerifiedAt: '2026-12-22'` (data żywego dowodu;
źródło w notach wpisu):

- `gemini-2.5-flash@gemini` — model główny slotu: czat
  (ostatni fallback) i wizja; role `chat_fast`, `vision`.
- `gemini-2.5-flash-lite@gemini` — model lekki slotu
  (CHAT_LIGHT_MODELS); rola `chat_fast`.
- `gemini-2.5-pro@gemini` — rezerwa wykonawcza (zapasowa
  wizja / ciężkie tury); rola `vision`, flaga reserve.
- `gemini-flash-latest@gemini` i
  `gemini-flash-lite-latest@gemini` — aliasy z katalogu,
  rezerwa (przypięte identyfikatory niosą trasy, nie
  aliasy); ten drugi to model, który odpowiedział
  w próbie weryfikacyjnej.
- `gemini-2.5-flash-image@gemini` — specjalista obrazu,
  rezerwa poza tabelą `image_generation` (forteca nie ma
  kształtu generowania obrazu przez Gemini); koszt null
  (rozliczenie per obraz, bez wymyślonej przeliczeniowej
  liczby).
- `gemma-4-26b-a4b-it@gemini` i `gemma-4-31b-it@gemini` —
  otwarte wagi Gemma 4 tym samym kluczem, rezerwa;
  licencja Gemma Terms.

### 21.3 Tylko wykonawczo — zero ról głowy

Doprecyzowanie właściciela z 13:09 jest egzekwowane
w trzech warstwach: (1) ROLE_TABLE bez zmian — żaden
klucz `@gemini` nie wraca do żadnej tabeli, głowami
verify/forecast/agent_long zostaje Nemotron 3 Ultra,
a chat_quality prowadzi Qwen3.8-27B@Groq z Nemotronem
na drugiej pozycji; (2) metadane `roles` wpisów Gemini
nie zawierają żadnej roli głowy/sędziowskiej (verify,
forecast, mission, chat_quality, code, agent_tools,
agent_long) — test rejestru to przypina; (3) płaszczyzna
czatu woła Gemini wyłącznie jako ostatni fallback
i dostawcę wizji. Wcześniejszy projekt tego przyrostu
nosił `chat_quality` w metadanych trzech wpisów —
cofnięte przed commitem właśnie na to doprecyzowanie.

### 21.4 Trasy: forteca, czat, wizja

- Egress: `GEMINI_CHAT_MODELS` wraca z ośmioma
  identyfikatorami katalogu; `resolveChatDestination('gemini')`
  zwraca destynację (baza `generativelanguage.googleapis.com`,
  sekret `GEMINI_API_KEY`, nadpisanie `GEMINI_BASE_URL`);
  `callChatCompletion` znów dokleja ścieżkę
  `/v1beta/openai/chat/completions` dla tego dostawcy.
- Czat: `CHAT_CHAIN = ['groq', 'nvidia', 'workers-ai',
  'openrouter', 'gemini']` — Gemini OSTATNIE, za
  OpenRouter (reguła „OpenRouter ostatni" z 2026-12-15
  ustępuje nowszej decyzji właściciela o miejscu
  Gemini); `CHAT_MODELS.gemini = 'gemini-2.5-flash'`,
  `CHAT_LIGHT_MODELS.gemini = 'gemini-2.5-flash-lite'`,
  wiersze polityk Gemini zasiewane jak cała płaszczyzna
  (public approved, confidential denied — Gemini to
  may_train, zapora danych bez zmian). Adapter HTTP
  i fikcyjny wracają; na powierzchni statusu slot stoi
  przed OpenRouter (kolejność adapterów ≠ kolejność prób,
  jak dotąd).
- Wizja: `VISION_PROVIDERS = ['gemini']` — luka po
  0.48.0 domknięta: GET /v1/core/vision raportuje
  dostawcę, POST z klatką idzie prawdziwą fortecą
  (części image_url) do Gemini; bez sekretu status
  wraca do uczciwego `vision_unconfigured` i kamera
  się nie włącza.
- Pula llmOptimizer BEZ ZMIAN: żaden wpis Gemini nie
  wraca do puli (wolnej ani płatnej instancji), więc
  `planChatRoute` nadal zwraca kandydata płatnego `null`
  konstrukcyjnie. Pas strażnika free-quota dla gemini
  (15 RPM / 1000 RPD) znów jest żywym hamulcem trasy;
  per-model kap gemini-4-hydrogen zostaje pasem
  strażniczym dla identyfikatora spoza rejestru.

### 21.5 Tryb ciemny i stan sekretu

Przyrost jest napisany tak, żeby bez sekretu
`GEMINI_API_KEY` na Workerze wszystko raportowało
`unconfigured` i drabina pomijała slot (wzorzec NVIDIA).
Fakt na dzień przyrostu: właściciel podmienił ten sekret
na działający klucz AI Studio jeszcze 2026-12-22 —
produkcja 0.46.0 raportuje dostawcę gemini jako
skonfigurowanego (jej obwód był rano otwarty po błędach
503 na starym kluczu; pierwsze udane wywołanie z poziomu
CORE to osobny dowód po shipie). Po shipie tego
przyrostu slot zapala się więc bez kolejnego kroku
właściciela; klucza z sejfu Muse żaden kod nie
przepisuje — w repo nie ma żadnej wartości klucza.

### 21.6 Testy

Pełna suita 523/523 PASS (20 plików), typecheck czysty
(liczby także w PROGRESS.md i SHIP-049-MSG.txt).
Przepisane: worker.test (status pięciu dostawców,
łańcuch z Gemini na końcu, wizja przywrócona + NOWY test
ostatniego fallbacku czatu na fikcyjnych adapterach,
komentarze last-resort/democyjne), model-collective
(wpisy przywrócone z liveVerifiedAt i trybem ciemnym,
blok łańcuch/forteca zaktualizowany, przypięcie braku
ról głowy w metadanych, CHAT_CHAIN w teście democji
Qwen), quota-degradation (pełne wyczerpanie = 5 prób,
piąta to gemini). Żaden test nie został usunięty bez
zastępstwa o tej samej lub większej wartości dowodowej.
