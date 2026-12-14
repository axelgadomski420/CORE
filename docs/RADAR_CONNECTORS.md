# RADAR — SOURCE NETWORK i konektory

| Pole | Wartość |
|---|---|
| Status | FAZA 1 — BLUEPRINT, do zatwierdzenia właściciela, 2026-12-14 |
| Powiązane | [ARCHITECTURE](RADAR_ARCHITECTURE.md) · [API](RADAR_API.md) · [SECURITY](RADAR_SECURITY.md) · [COST_ANALYSIS](RADAR_COST_ANALYSIS.md) |

## Spis treści
1. Zasady rejestru providerów
2. Statusy konektorów
3. Katalog kategorii
4. Providerzy zweryfikowani 2026-12-14
5. Rejestry polskie (fundament zero-cost)
6. Meta / RADAR SOCIAL
7. RSS, importy, manual capture, browser capture
8. ONION jako źródło
9. Provenance i prawa do treści
10. Contract tests i re-weryfikacja

## 1. Zasady rejestru providerów

Każdy provider ma wpis: dokumentacja (URL), nazwa, identyfikator, endpointy, metoda autoryzacji, cena, limity, regiony, uprawnienia, status, latency, historia błędów, jakość wyników, **data ostatniej weryfikacji**. Adapter bez zweryfikowanej dokumentacji nie powstaje. Zmiana ceny/limitów/ToS providera = aktualizacja rejestru i, gdy wpływa na koszt, informacja dla użytkownika. Brak klucza/uprawnień = status jawny w UI, funkcja nie udaje działania.

## 2. Statusy konektorów

`connected` · `manual_capture` · `notification_only` · `reauthorization_required` · `permission_denied` · `unsupported` · `temporarily_unavailable` · `disabled`

Status per organizacja (konektor) i globalnie (provider). HOME i Control Center pokazują statusy realne, z datą ostatniego sprawdzenia.

## 3. Katalog kategorii

Open Web, Search APIs, Official APIs, RSS, News, public registries, government, procurement (przetargi/BIP), business, marketplace, social, forums, documents, public datasets, research repositories, onion, browser capture, user imports. Kategorie to mapa możliwości; implementacja fazami wg [ROADMAP](RADAR_ROADMAP.md) — kategoria bez adaptera pokazuje `unsupported`, nie pusty ekran.

## 4. Providerzy zweryfikowani 2026-12-14

### Search API (cenniki dostawców, grudzień 2026)
| Provider | Warunki | Uwagi projektowe |
|---|---|---|
| Brave Search API | 5 USD/1k, 5 USD kredytu/mies., karta wymagana, własny indeks | dobry kandydat na web search; karta = decyzja właściciela D6 |
| Tavily | 1 000 kredytów/mies. free bez karty; potem 0,008 USD/kredyt (basic=1, advanced=2) | start zero-cost; kredyt ≠ zapytanie przy advanced |
| Exa | 10 USD kredytu/mies.; lite 4 USD/1k, auto 7 USD/1k | semantyczny; do porównania w benchmarku rankingu |
| Bing Search API | **wycofane 11.08.2025**; następcy Grounding/Web IQ bez surowych wyników do przechowywania / zakaz storage | **nie używamy** — provenance wymaga przechowywania metadanych/fragmentu |
| Google Custom Search JSON API | zamknięte dla nowych klientów, koniec 01.01.2027 | **nie budujemy** na tym |
| SearXNG (self-hosted metasearch) | koszt hosta; ryzyko ToS/blokad upstreamów | opcja świadoma, oznaczona w UI; nie nazywamy „darmowym providerem”; wymaga decyzji właściciela i analizy ToS |

### AI
OpenRouter (free: 20 req/min, 50 req/dzień; 1 000/dzień po ≥10 USD kredytów łącznie; katalog `/api/v1/models`), OpenAI API, modele lokalne przez adaptery — szczegóły [MODEL_ROUTING](RADAR_MODEL_ROUTING.md). Ceny modeli płatnych do weryfikacji przed Fazą 3.

## 5. Rejestry polskie (fundament zero-cost)

| Źródło | Dostęp (2026-12-14) | Zastosowanie |
|---|---|---|
| KRS Open API (api-krs.ms.gov.pl) | bez klucza; odpis aktualny/pełny, biuletyn zmian | firmy, reprezentacja, zmiany — BUSINESS/WATCH |
| Biała Lista VAT MF | bez klucza | weryfikacja kontrahenta/VAT |
| CEIDG API | darmowy token; limit wg źródeł wtórnych 1 000 req/60 min — **potwierdzić w dokumentacji CEIDG przed implementacją** | JDG |
| e-Zamówienia / BZP | odczyt anonimowy, 30 req/min/IP | przetargi, MARKET/WATCH |
| ELI (Sejm) | bez klucza | akty prawne, zmiany prawa |
| dane.gov.pl | publiczne datasety | datasety per temat, licencja per zbiór |
| CRBR | brak publicznego API | `manual_capture` + link do oficjalnego serwisu |

Adapter rejestru: cache z TTL, respektowanie limitów (kolejka, backoff), provenance z datą pobrania, odpowiedź surowa hashowana. BIP/gov: RSS/sitemap/oficjalne API gdzie istnieją; scraping tylko gdy dozwolony regulaminem serwisu i prawem — decyzja per źródło w rejestrze.

## 6. Meta / RADAR SOCIAL

Fakty 2026-12-14: Content Library/API tylko kwalifikowane instytucje akademickie/nonprofit w Secure Research Environment Meta — nie do produktu komercyjnego. Graph API: własne Page/IG business po App Review; brak ogólnego wyszukiwania fraz po publicznym FB/IG; grupy prywatne niedostępne. CrowdTangle zamknięty 14.08.2024.

Projekt Meta Integration Hub:
- OAuth Facebook Login, minimalne scopes, tokeny szyfrowane, reautoryzacja, webhooki z weryfikacją podpisu.
- Funkcje: treści i komentarze własnych kanałów dostępne przez API, klasyfikacja intencji/zapotrzebowania na własnych kanałach, monitoring w limitach (15 min tylko gdy limity pozwalają), drafty ASSIST z akceptacją użytkownika, raporty/alerty.
- Publiczne treści spoza własnych kont: tylko przez dozwolone API albo manual capture użytkownika.
- Zakaz: hasła/cookies/sesje, nieautoryzowany scraping, omijanie ograniczeń Meta. App Review i uprawnienia weryfikujemy w aktualnej dokumentacji Meta przed Fazą 6 — blueprint nie zakłada przyznania uprawnień.

## 7. RSS, importy, manual capture, browser capture

RSS/Atom: subskrypcje użytkownika i kuratorowane listy, deduplikacja, pełna treść tylko gdy feed ją daje i licencja pozwala. Importy: pliki użytkownika (PDF/dokumenty/obrazy) z ekstrakcją i OCR tylko przez skonfigurowanego providera albo jawny status „wymaga providera OCR”. Manual capture: użytkownik wkleja URL/treść/zrzut — źródło oznaczone `manual_capture` z datą i osobą. Browser capture: zapis strony z czytnika RADAR (ekstrakcja + hash + metadane), otwieranie oryginału systemowo; bez udawania silnika przeglądarki na iOS.

## 8. ONION jako źródło

Publiczne usługi onion przez izolowany onion-runtime ([SECURITY](RADAR_SECURITY.md) §6): kuratorowane źródła, klasyfikacja, monitoring publicznych komunikatów, wykrywanie phishingu. Brak kompletnego indeksu — UI mówi o zakresie. Wyniki onion wchodzą do search/raportu z oznaczeniem kategorii i statusem weryfikacji, nigdy jako „zweryfikowane” bez niezależnego potwierdzenia.

## 9. Provenance i prawa do treści

Każde źródło: URL, domena, data publikacji jeśli znana, data pobrania, metoda pobrania, provider, hash treści, status uprawnień, historia zmian. Przechowujemy fragment i metadane; pełna treść tylko gdy prawo/ToS/licencja pozwala (adapter respektuje zakazy storage). Cytat w raporcie linkuje do źródła i fragmentu. Usunięcie źródła na żądanie prawne: procedura takedown w runbooku Fazy 7.

## 10. Contract tests i re-weryfikacja

Każdy adapter: contract test na nagranym/udokumentowanym kształcie odpowiedzi + test na żywo za kluczem testowym, gdy dostępny (oznaczony, nie w każdym CI). Re-weryfikacja rejestru providerów: przed każdą fazą używającą providera i kwartalnie w produkcji; data weryfikacji widoczna w Control Center. Provider zmieniający warunki na nieakceptowalne = `disabled` z komunikatem, nie cicha degradacja.
