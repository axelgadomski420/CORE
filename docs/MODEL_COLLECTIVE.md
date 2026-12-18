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
