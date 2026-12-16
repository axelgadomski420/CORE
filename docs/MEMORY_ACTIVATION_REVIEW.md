# Przegląd aktywacyjny pamięci Brain — 41 rekordów `proposed`

**Dokument dla właściciela. Przyrost ARCYDZIEŁO 0.34, 2026-12-16.**
**Żaden rekord NIE został aktywowany przez wykonawcę — aktywacja to bramka właściciela.**

## Po co ten dokument

Audyt arcydzieła (2026-12-16) wykazał, że pamięć Brain CORE zawiera 43 rekordy:
**41 `proposed`, 2 `superseded`, 0 `active`**. Endpoint decyzyjny Brain (`decide`)
czyta wyłącznie rekordy `active`, więc dziś cała ta pamięć jest decyzyjnie martwa —
CORE odpowiada bez niej. Rekordy `proposed` powstały 2026-12-15/16 jako wsad
„Muse → CORE" (kategoria: fakt / decyzja / lekcja) i czekają na decyzję.

Aktywacja rekordu oznacza: od tej chwili `decide` i retrieval pamięci mogą się na
niego powoływać jako na obowiązujący fakt/decyzję organizacji. Dlatego rekord
nieaktualny (np. snapshot stanu dostawców sprzed dwóch przyrostów) po aktywacji
SZKODZI bardziej niż brak rekordu — utrwala fałszywy obraz jako prawdę decyzyjną.
Kryteria rekomendacji w tym przeglądzie:

- **AKTYWUJ** — treść trwała i nadal prawdziwa w dniu przeglądu (zasady właściciela,
  decyzje projektowe, lekcje, zweryfikowane fakty architektoniczne); rekord wnosi
  wartość decyzyjną.
- **ODRZUĆ** — treść nieaktualna (zastąpiona nowszym stanem), duplikat jednego
  zdarzenia lepiej zachowanego w dokumencie źródłowym, albo notatka robocza bez
  wartości decyzyjnej. Odrzucenie nie kasuje historii — rekord zostaje w rejestrze
  ze statusem odrzuconym, poza zasięgiem `decide`.
- **UWAGA** — treść częściowo żywa, ale aktywacja w obecnej formie wprowadziłaby
  w błąd; decyzja po lekturze uzasadnienia albo po dopisaniu aktualizacji.

## Podsumowanie

| Rekomendacja | Liczba | Rekordy (nr z listy poniżej) |
|---|---|---|
| AKTYWUJ | 29 | 4, 5, 6, 7, 9, 10, 11, 12, 13, 17, 18, 19, 20, 22, 23, 24, 26, 27, 28, 30, 32, 34, 35, 36, 37, 38, 39, 40, 41 |
| ODRZUĆ | 10 | 1, 2, 3, 8, 15, 16, 21, 25, 29, 31 |
| UWAGA | 2 | 14, 33 |

Proponowana kolejność aktywacji (gdy właściciel zatwierdzi): najpierw zasady
i decyzje wiążące (10, 32, 19, 13, 30, 34), potem lekcje Failure Memory
(12, 35, 36, 37, 40, 41), potem fakty i projekty. Rekordy bench-v1: z sześciu
rekordów jednego pomiaru rekomendowane są trzy (4, 5, 6) — te dotyczą modeli
z bieżącej drabiny kolektywu 0.31; wyniki pozostałych modeli żyją w raporcie
`~/workspace/proactivity/CORE-test-modeli-2026-12-16.md` i nie muszą obciążać
pamięci decyzyjnej.

## Lista rekordów

### Benchmark modeli bench-v1 (rekordy 1–6 — jedno zdarzenie pomiarowe)

1. **ODRZUĆ** — `603a146a-e5ff-4316-911e-f0d6b9fc6681` · fact · `model-benchmark-2026-12-16-llama-3.1-8b-workersai-baseline`
   Wynik Llama-3.1-8B (15/25 protokołu). Model nie występuje w bieżącej drabinie
   kolektywu, a jego rolę baseline'u rozumowania pokrywa rekord 20. Pełna tabela
   pomiaru jest w raporcie z testu modeli.
2. **ODRZUĆ** — `c202c269-7547-4b2b-929c-a88ccf13c5a6` · fact · `model-benchmark-2026-12-16-kimi-k3.1-pro-nvidia`
   Kimi K3.1 Pro (16/25). Model poza rejestrem roboczym CORE po przyroście 0.31;
   duplikat zdarzenia bench-v1.
3. **ODRZUĆ** — `207f35c4-c30d-45f9-bcda-2a8bba4a996c` · fact · `model-benchmark-2026-12-16-qwen4-35b-nvidia`
   Qwen4-35B (17/25). Jak wyżej — poza bieżącą drabiną; duplikat zdarzenia.
4. **AKTYWUJ** — `a6f03456-c983-43cd-91e9-f1c6fe71b179` · fact · `model-benchmark-2026-12-16-gpt-oss-120b-groq`
   gpt-oss-120b: 22/25, 1,27 s/zadanie. Model jest w bieżącej drabinie (szybki
   worker / koordynator) — wynik pomiaru uzasadnia jego rolę i jest faktem,
   na który router może się powoływać.
5. **AKTYWUJ** — `a2c09e3b-0ff9-4e07-8724-5cd8aba31a05` · fact · `model-benchmark-2026-12-16-nemotron-3-ultra-nvidia`
   Nemotron 3 Ultra: 23/25, 10,3 s/zadanie. Nadzorca w piramidzie 0.31 — wynik
   uzasadnia rolę sędziego/nadzorcy mimo latencji.
6. **AKTYWUJ** — `1b16418c-8d0d-4a30-b1c1-4fffdd5618f2` · fact · `model-benchmark-2026-12-16-qwen3.8-27b-groq`
   Qwen3.8-27B: 25/25 we wszystkich kategoriach. Operacyjny wniosek bench-v1 —
   ten pomiar stoi za wyborem modelu podstawowego kolektywu.

### Decyzje, zasady i projekty (rekordy 7, 10, 13, 14, 19, 22–24, 30–34, 39)

7. **AKTYWUJ** — `fe4837e6-73f1-431b-b02c-da5dbc48de23` · project_decision · `localization-department-design`
   Projekt działu lokalizacji (rejestr kluczy w CORE, polski jako źródło, potok
   DeepL → post-edycja → bramka człowieka). Żywy projekt, zgodny z dokumentem
   `docs/LOKALIZACJA.md`.
10. **AKTYWUJ** — `0e6589e1-4a89-4acb-be53-2896a8675f39` · project_decision · `owner-rules-2026-12-16-free-api-core-learning`
    Zasady właściciela z 2026-12-16: tylko darmowe API + CORE jako model nauki.
    Najważniejszy rekord zestawu — wiążący dla każdego przyszłego `decide`
    dotyczącego dostawców i kosztów.
13. **AKTYWUJ** — `ae489bc8-0584-4311-871e-7d2af153fdc9` · project_decision · `patent-disclosures-no-grace-period`
    Dwa opisy wynalazków i brak okresu łaski w PL/UE. Czasowo krytyczne:
    zgłoszenia muszą poprzedzić premierę LUMLIST i publiczne opisy mechanizmów.
14. **UWAGA** — `fbc11598-ea4d-4992-81e6-3612a4671473` · project_decision · `nakladka-jednego-ui-architecture`
    Mechanika nakładki (czat do CORE sterujący motywem całej rodziny) obowiązuje,
    ale warstwa wizualna z opisu (stan na 0.28.0) została potem doprecyzowana
    kierunkiem „Muse × Apple" oraz przyrostami AETHER (0.32) i WYGLĄD (0.33).
    Aktywować dopiero z dopiskiem o ewolucji wyglądu, inaczej `decide` utrwali
    przestarzały opis kier
...[truncated 8538 chars]