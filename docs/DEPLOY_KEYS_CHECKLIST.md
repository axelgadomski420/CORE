# CORE — tabela kluczy API na deploy (Cloudflare)

Stan: 2026-12-15. Deploy zablokowany: limit 10 baz D1 na koncie osiągnięty —
baza `core` powstanie po zwolnieniu miejsca albo przejściu na Workers Paid.

## Generuję ja (Muse) przy deployu — nic nie musisz robić

| Nazwa | Rodzaj | Do czego |
|---|---|---|
| `PEOPLE_HMAC_KEY` | sekret | podpisy tombstone'ów usunięć osób + szyfrowanie skarbca poświadczeń (CF-16) |
| `APPLINK_SECRET` | sekret | AppLink (CF-22): podpisy jednorazowych tokenów przejścia między CORE/SALDO/HALO; wartość w `~/workspace/core-keys/applink.env` (600, poza repo) — SALDO i HALO wklejają TĘ SAMĄ wartość jako własny sekret |
| `VAPID_PRIVATE_KEY_JWK` | sekret | podpisywanie Web Push |
| `VAPID_PUBLIC_KEY` | zmienna | klucz publiczny Web Push (para do prywatnego) |
| `VAPID_SUBJECT` | zmienna | `mailto:` właściciela przy Web Push |

## Twoje klucze — wklejasz RAZ po deployu (Cloudflare → Worker `core` → Settings → Variables and Secrets)

| Nazwa | Skąd wziąć | Bez tego |
|---|---|---|
| `GROQ_API_KEY` | console.groq.com | czat przechodzi na kolejnych dostawców; brak Whisper STT |
| `MISTRAL_API_KEY` | console.mistral.ai (konto 1) | krok Mistral pomijany w łańcuchu czatu |
| `MISTRAL_API_KEY_2` | console.mistral.ai (konto 2) — opcjonalny | brak zapasowego konta Mistral przy 429/5xx |
| `GEMINI_API_KEY` | aistudio.google.com | krok Gemini pomijany (uwaga: free tier — trening na treściach + reguła EOG, decyzja właściciela 2026-12-15) |
| `GOOGLE_CLOUD_API_KEY` | console.cloud.google.com (Speech-to-Text + Text-to-Speech API) | brak polskiego głosu serwerowego TTS i zapasowego STT |
| `OPENROUTER_API_KEY` | openrouter.ai (darmowe konto) | brak ostatniej deski ratunku czatu (tylko modele `:free`) |
| `NVIDIA_API_KEY` | build.nvidia.com (klucz `nvapi-…`) | brak kroku NVIDIA w czacie i mowy Parakeet/Magpie (Trial Terms: tylko testy, nie produkcja) |
| `ZADARMA_API_KEY` + `ZADARMA_API_SECRET` | zadarma.com → Settings → Integrations and API | zakupy numerów `unconfigured` (można też wkleić później w panelu admina CORE — skarbiec CF-16) |
| `GITHUB_TOKEN` | github.com → Settings → Developer settings — opcjonalny | WATCH GitHub: limit 60 zap./h zamiast 5000 |
| `STRIPE_SECRET_KEY` | dashboard.stripe.com → Developers → API keys → Secret key (konto „Effdoa", tryb LIVE) — **jedyny brakujący element płatności** | checkout Stripe niedostępny: przyciski zakupu zgłaszają `payment_unconfigured`, aktywacja ręczna jak dotąd. Katalog i webhook są już gotowe (niżej), po wklejeniu klucza płatności ruszają bez zmiany kodu |

Stripe — stan na 2026-12-15 (konto LIVE): produkty i ceny utworzone
(Agent CORE 99 zł/mies. — `price_1UmrzvQymJpBfC1EEsdhfz4L`; Pakiet
300 minut 49 zł — `price_1Ums05QymJpBfC1EYBTKbPIk`; zmienne
`STRIPE_PRICE_AGENT` / `STRIPE_PRICE_PACK` ustawione na Workerze),
endpoint webhooka `we_1Ums0BQymJpBfC1EZe4Tel0C` →
`https://core.axelgadomski.workers.dev/v1/stripe/webhook`
(`checkout.session.completed`), sekret webhooka ustawiony jako
sekret Workera `STRIPE_WEBHOOK_SECRET`. Aktywacja agentów i pakietów
wyłącznie po zweryfikowanym webhooku; bez kompletu konfiguracji
obowiązuje dotychczasowa uczciwa ścieżka ręczna.

CF-23 (2026-12-15): opis produktu „CORE — Agent" uzupełniony przez
API Stripe o zdanie „Pule minut odnawiają się co miesiąc" (to samo
zdanie jest prawdą w kodzie: pule agentów liczą się od 1. dnia
bieżącego miesiąca warszawskiego; pakiet jest jednorazowy i się nie
odnawia). Nowe produkty LIVE: „CORE — Test" (`prod_VoXU6urTq34mj4`,
cena jednorazowa 15 zł — `price_1UmuPlQymJpBfC1EVnIfHqPP`) i „CORE —
Doładowanie numeru (test)" (`prod_VoXUcUBrMz3Ba8`, cena jednorazowa
5 zł — `price_1UmuPnQymJpBfC1ELsbDloJz`); zmienne `STRIPE_PRICE_TEST`
i `STRIPE_PRICE_TEST_TOPUP` ustawiane na Workerze przy deployu
CF-23. Do pełni brakuje nadal wyłącznie `STRIPE_SECRET_KEY` — bez
niego checkout testu (jak agentów i pakietów) zgłasza
`payment_unconfigured`.

## GOOGLE_CLOUD_API_KEY — utworzenie klucza krok po kroku (właściciel)

Jeden klucz zasila obie usługi mowy Google: Cloud Text-to-Speech API
(głosy Chirp 3: HD i Wavenet — głos CORE i HALO) oraz Cloud
Speech-to-Text API (zapasowe rozpoznawanie mowy). Kroki wg oficjalnej
dokumentacji Google (cloud.google.com: „Get started with Cloud
Text-to-Speech" i „Use API keys"):

1. Wejdź na **console.cloud.google.com** i zaloguj się swoim kontem
   Google. Wybierz istniejący projekt albo utwórz nowy (selektor
   projektu u góry strony → „Nowy projekt").
2. Projekt musi mieć podpięte rozliczenie (**Billing**) — bez tego
   usługi mowy się nie włączą. Darmowe pule miesięczne (1 mln znaków
   Chirp 3: HD, 4 mln znaków Wavenet, 60 minut rozpoznawania mowy)
   działają w ramach tego samego konta rozliczeniowego.
3. Włącz usługi: **Interfejsy API i usługi → Biblioteka** — wyszukaj
   i włącz **Cloud Text-to-Speech API**, a potem tak samo **Cloud
   Speech-to-Text API**.
4. Utwórz klucz: **Interfejsy API i usługi → Dane logowania →
   Utwórz dane logowania → Klucz API**. Skopiuj wygenerowaną wartość.
5. Ogranicz klucz (kliknij jego nazwę na liście danych logowania):
   **Ograniczenia interfejsów API → Ogranicz klucz** → zaznacz tylko
   Cloud Text-to-Speech API i Cloud Speech-to-Text API. Ograniczeń
   aplikacji (po adresach IP) NIE ustawiaj — Worker Cloudflare nie ma
   stałego adresu IP, więc takie ograniczenie odcięłoby naszą usługę.
6. Wklej wartość jako sekret **GOOGLE_CLOUD_API_KEY** Workera `core`
   (Cloudflare → Workers & Pages → core → Settings → Variables and
   Secrets) — tą samą drogą co poprzednia paczka kluczy. Po wklejeniu
   głos serwerowy rusza bez zmiany kodu; status `/v1/core/status`
   pokaże `voice.tts` jako skonfigurowany z głosami Chirp 3: HD.

## Opcjonalne zmienne (domyślne wartości są bezpieczne)

| Nazwa | Domyślnie | Znaczenie |
|---|---|---|
| `LLM_PAID_FALLBACK_ENABLED` | wyłączone | `1` = płatny fallback Gemini Flash-Lite, gdy darmowa pula się wyczerpie |
| `LLM_PAID_BUDGET_DAILY_USD` | 1 | dzienny budżet płatnego fallbacku |
| `LLM_PAID_BUDGET_MONTHLY_USD` | 10 | miesięczny budżet płatnego fallbacku |

Uwagi techniczne deployu (po stronie Muse): migracje 0001–0022 nakładane
przez API razem z tabelą śledzącą `d1_migrations` (jak robi wrangler),
kolejki core-push / core-push-dlq / core-events-queue / core-events-dlq,
crony `*/15 * * * *` i `30 1 * * *`, start na `core.axelgadomski.workers.dev`.
