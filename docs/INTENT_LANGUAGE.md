# JĘZYK INTENCJI — sterowanie rodziną aplikacji przez LLM (CF-25)

> Polecenie właściciela, 2026-12-15 21:44: „Zaimplementuj to, że steruje się
> aplikacją poprzez LLM — przeczytaj całą rozmowę i rozbuduj to tak genialnie
> jak nikt". Ten dokument jest pełną specyfikacją warstwy wdrożonej w tym
> samym przyroście (Worker CORE, `src/intent.ts`, migracja 0028, pasek
> intencji w PWA). Źródła zasad: UI_SYSTEM.md (źródło prawdy UI), projekt
> rodziny aplikacji (`~/workspace/proactivity/Rodzina-aplikacji-projekt-2026-12-15.md`),
> werdykt PROMESA z projektu przeglądarki LUMEN, audyt rodziny 2026-12-15.

---

## 1. Idea: najkrótszy język do PWA to zdanie

Człowiek nie pisze kodu ani nie klika formularzy. Człowiek mówi albo pisze
**jedno zdanie po polsku lub angielsku** — a ekosystem zamienia je w czynność
wykonaną w odpowiedniej aplikacji, z zapowiedzią skutku przed wykonaniem
i dowodem po wykonaniu. Zdanie jest językiem; CORE jest jego interpreterem;
aplikacje rodziny są biblioteką standardową.

Przykład: `Zapamiętaj: faktury od Kontomatika przychodzą w piątki` →
CORE rozpoznaje intencję zapisu pamięci, pokazuje plan, człowiek zatwierdza
jednym dotknięciem, CORE zapisuje i zwraca dowód z identyfikatorem wpisu —
a przycisk **Cofnij** cofa zapis, gdyby człowiek zmienił zdanie.

### 1.1. Dlaczego to jest genialne, a nie kolejny czat

1. **Sterowanie jest rozmową, którą system już umie prowadzić** (zasada DNA
   rodziny nr 4) — Język Intencji nie dokłada nowego kanału, tylko daje
   rozmowie **wykonawczą moc** z bramką mandatów.
2. **Jedna intencja może obejmować wiele aplikacji**: zdanie złożone
   („Zapamiętaj X i zbadaj Y") rozkłada się na plan wielokrokowy, którego
   kroki wykonują różne aplikacje, a człowiek zatwierdza całość raz.
3. **Niejednoznaczność nigdy nie kończy się zgadywaniem**: system zadaje
   jedno pytanie z opcjami do tapnięcia. Zgadywanie w sprawach cudzych
   pieniędzy i danych jest zakazane na poziomie silnika, nie konwencji.
4. **Każda pomyłka uczy system**: korekta użytkownika trafia do Failure
   Memory CORE jako wpis z pełnym kontekstem (zdanie, błędny rozbiór,
   właściwa zdolność), więc ten sam błąd parsowania nie powtarza się bez
   śladu.
5. **Stan intencji jest widoczny w konstelacji użytkownika**: intencja
   czekająca na decyzję to przerwana krawędź (Kanon Konstelacji, projekt
   LUMEN) — właściciel widzi „czeka na Ciebie: N", a nie szuka po panelach.

## 2. Gramatyka intencji

Intencja to struktura, nie tekst. Rozbiór zdania daje rekord:

```
Intent {
  raw_text      : string            // zdanie człowieka, bez edycji
  source        : text | voice      // głos wchodzi tą samą drogą po STT
  steps         : IntentStep[1..n]  // 1 krok = proste zdanie; n = zdanie złożone
  parse_mode    : rules | model | rules+model
  confidence    : 0..1              // z reguł albo z walidacji modelu
}
IntentStep {
  capability_id : string            // MUSI istnieć w rejestrze zdolności
  app           : core | halo | saldo | lumen
  params        : object            // zwalidowane względem schematu zdolności
}
```

### 2.1. Zasady gramatyczne

- **Czasownik rządzi**: pierwszy rozpoznany czasownik polecenia wybiera
  zdolność („zapamiętaj", „zbadaj", „pokaż", „wystaw", „szukaj", „status").
- **Dopełnienie staje się parametrem**: treść po czasowniku (i po dwukropku)
  trafia do parametru głównego zdolności bez przepisywania przez człowieka.
- **Nazwa aplikacji zawęża**: „w SALDO…", „sekretarka…", „w internecie…"
  wskazują aplikację docelową; bez nazwy wygrywa dopasowanie czasownika.
- **Zdanie złożone** dzieli się na segmenty po spójnikach (` i `, ` oraz `,
  ` a potem `, ` potem `, `;`, EN: ` and then `, ` and `) — każdy segment
  jest osobnym krokiem planu. Segment bez dopasowania nie blokuje całości:
  trafia do odpowiedzi jako nierozpoznany, z propozycją korekty.
- **Liczby i kwoty** przechodzą walidację typu ze schematu zdolności;
  niezgodność typu = pytanie doprecyzowujące, nigdy cicha konwersja.
- Języki: polski i angielski w jednym zdaniu (mieszanie dozwolone — reguły
  są dwujęzyczne).

### 2.2. Dwa silniki rozbioru, jedna prawda

1. **Reguły deterministyczne** (zawsze aktywne): wzorce czasowników PL/EN
   przypisane do zdolności rejestru, punktacja dopasowań, ekstrakcja
   parametrów. Działają bez żadnego modelu, bez kosztu, bez sieci.
2. **Model** (gdy skonfigurowany jako sekret Workera): wołany WYŁĄCZNIE,
   gdy reguły nie dają dopasowania albo dają remis. Model dostaje rejestr
   zdolności (id + opis + schemat) i zwraca JSON z propozycją kroków.
   Propozycja przechodzi tę samą walidację co reguły: zdolność musi
   istnieć w rejestrze, parametry muszą przejść schemat, poziom mandatu
   liczy się z rejestru, nie z odpowiedzi modelu. Model nigdy nie wykonuje
   — model proponuje rozbiór; wykonuje silnik po mandacie człowieka.

Gdy żaden dostawca czatu nie jest skonfigurowany (stan produkcji
2026-12-15: wszyscy `unconfigured`), silnik pracuje w trybie `rules`
i **każda odpowiedź API nazywa ten tryb wprost** (`parse_mode: "rules"`,
pole `model_parse.status: "unconfigured"`). Nikt nie udaje, że zdanie
zrozumiał model, gdy zrozumiały je reguły.

## 3. Rejestr zdolności (capability registry)

Rejestr jest biblioteką standardową Języka Intencji. Aplikacja rodziny
deklaruje zdolność rekordem:

```
Capability {
  id            : "core.memory.propose"     // <aplikacja>.<obiekt>.<akcja>
  app           : core | halo | saldo | lumen
  title         : "Zapis pamięci CORE"
  description   : "Co zdolność robi — językiem człowieka"
  level         : read | reversible_write | critical_write
  reversible    : boolean                   // czy istnieje Cofnij
  availability  : live | pending_deploy     // UCZCIWOŚĆ: kontrakt ≠ działanie
  params        : [{ name, type, required, hint }]
  examples      : ["Zapamiętaj: …"]         // zdania-przykłady do podpowiedzi
  handler       : core_internal | integration | http_adapter
}
```

### 3.1. Zdolności v1 (stan wdrożenia 2026-12-15)

| Zdolność | Aplikacja | Poziom | Dostępność | Handler |
|---|---|---|---|---|
| `core.status` | CORE | read | **live** | wewnętrzny: wersja, liczniki zadań/pamięci/zatwierdzeń |
| `core.approvals.list` | CORE | read | **live** | istniejąca kolejka `listPendingApprovals` |
| `core.memory.list` | CORE | read | **live** | `listMemory` Brain API |
| `core.memory.propose` | CORE | reversible_write | **live** | `proposeMemory`; Cofnij = supersede wpisu |
| `core.mission.create` | CORE | reversible_write | **live** | `createBrainTask` (szablon `market-scan`); Cofnij = anulowanie zadania przed startem misji |
| `core.forecast.accuracy` | CORE | read | **live** | `forecastAccuracy` (kalibracja prognoz) |
| `halo.secretary.task` | HALO | reversible_write | pending_deploy | kontrakt: HALO żyje (0.7.1), ale rejestr integracji CORE nie ma jeszcze zarejestrowanego kontraktu zadań sekretarki — plan powstaje, wykonanie odmawia uczciwie |
| `saldo.finance.summary` | SALDO | read | pending_deploy | kontrakt: SALDO na produkcji zwraca HTTP 500 (audyt 2026-12-15) |
| `saldo.invoice.issue` | SALDO | critical_write | pending_deploy | kontrakt jw.; poziom krytyczny: wystawienie faktury jest nieodwracalne w sensie prawnym |
| `lumen.search` | LUMEN | read | pending_deploy | kontrakt: LUMEN niewdrożony (404) |

### 3.2. Zasady rejestru

- Zdolność `pending_deploy` **może** wejść do planu (człowiek widzi, co
  będzie możliwe), ale zatwierdzenie zwraca `409 capability_pending_deploy`
  z powodem — silnik nigdy nie zwraca fałszywego dowodu wykonania.
- Nowa aplikacja rodziny wchodzi do Języka Intencji wyłącznie przez
  dopisanie zdolności do rejestru (test rodzinny, punkt: mózg = CORE).
- Poziom mandatu należy do zdolności, nie do zdania: to rejestr decyduje,
  czy „wystaw fakturę" jest krytyczne, a nie ton wypowiedzi człowieka.

## 4. Poziomy mandatu

| Poziom | Znaczenie | Przebieg |
|---|---|---|
| `read` | tylko odczyt; niczego nie zmienia | wykonanie od razu, dowód w odpowiedzi |
| `reversible_write` | zapis, który da się cofnąć | plan → zatwierdzenie → wykonanie → dowód + Cofnij |
| `critical_write` | zapis nieodwracalny albo o skutkach prawnych/finansowych | plan z jawną zapowiedzią nieodwracalności → zatwierdzenie → wykonanie → dowód; Cofnij nie istnieje i plan mówi to wprost |

Plan wielokrokowy dziedziczy **najwyższy** poziom spośród kroków.
Krok `read` w planie z zapisami czeka na zatwierdzenie razem z całością —
człowiek zatwierdza jeden plan, nie deszcz decyzji.

## 5. Cykl życia intencji

```
        ┌─ ambiguous ──(wybór opcji)──┐
        │                             ▼
zdanie ─┴─→ parsed ──→ planned ──→ awaiting_approval ──(Zatwierdź)──→ executed ──(Cofnij)──→ undone
              │              │              │
              │              │              └──(Odrzuć)──→ rejected
              │              └── read-only: executed od razu
              └── unrecognized (brak dopasowania; propozycje + korekta)
executed ──(błąd handlera)──→ failed (z kodem błędu, bez fałszywego dowodu)
```

Stany zapisuje tabela `intent_requests` (migracja 0028) wraz z planem,
dowodem i śladem cofnięcia — intencja jest rekordem z dowodem, jak wszystko
w rodzinie (DNA nr 6). Każde przejście stanu dopisuje wpis do łańcucha
audytu CORE (`appendAudit`, akcje `intent.*`).

## 6. Zapowiedź skutku (styl PROMESY) i dowód

Przed wykonaniem zapisu plan zwraca **zapowiedź skutku** — zdania
w czasie przyszłym, po jednym na krok, generowane ze schematu zdolności
i konkretnych parametrów, np.:

> „CORE zapisze wpis pamięci: «faktury od Kontomatika przychodzą w piątki».
> Zapis jest odwracalny — Cofnij zadziała po wykonaniu."

Po wykonaniu odpowiedź niesie **dowód**: per krok identyfikator utworzonego
rekordu, aplikację, czas i jednozdaniowe podsumowanie tego, co NAPRAWDĘ
powstało. Dowód bez rekordu nie istnieje: handler, który nie zwrócił
identyfikatora, kończy intencję stanem `failed`.

## 7. Niejednoznaczność: jedno pytanie, opcje do tapnięcia

Gdy dwa dopasowania reguł różnią się o mniej niż próg pewności albo model
i reguły wskazują różne zdolności, intencja dostaje stan `ambiguous`
i **dokładnie jedno pytanie** z opcjami (maks. 3 + „żadne z tych").
Wybór opcji wraca jako `POST /v1/intents` z polem `resolve_option`
albo jako korekta istniejącej intencji. System nie losuje i nie wybiera
„najbardziej prawdopodobnego" w sprawach zapisu.

## 8. Korekta → Failure Memory

`POST /v1/intents/:id/correct` z właściwą zdolnością (albo opisem błędu)
zapisuje przez istniejący `proposeMemory` wpis:

```
kind        = failure_memory
subject_key = intent-language
content     = { raw_text, parsed_capability, correct_capability, note,
                parse_mode, intent_id }
status      = proposed   // aktywacja jak cała pamięć: przez cykl nauki
```

Wpis jest propozycją (nie aktywuje się sam) — zgodnie z regułą promocji
pamięci Brain. Korekta nie zmienia już wykonanej intencji; od tego jest
Cofnij. Korekta zmienia przyszłe rozbiory: cykl nauki CORE widzi wzorzec
błędu i reguły/wagi można poprawić w kolejnym przyroście.

## 9. Powierzchnia: pasek intencji (zasada widoczności LUMEN)

W CORE PWA pasek intencji jest **smukły i zwijalny**: jedna linia na dole
ekranu rozmowy (pole + przycisk „Wykonaj"), nigdy stały panel. Po wysłaniu
zdania pasek rozwija się w kartę planu (zapowiedź skutku, Zatwierdź /
Odrzuć), po decyzji zwija się do linii dowodu z przyciskiem Cofnij, gdy
przysługuje. Intencje oczekujące pokazują licznik „Czeka na Ciebie: N" —
odpowiednik przerwanej krawędzi konstelacji. Minima UI_SYSTEM: tekst
≥ 16 px, cele ≥ 44 px, jedna akcja główna, reduced-motion = bez animacji.

Głos: przycisk mikrofonu przy pasku używa Web Speech (pl-PL) w przeglądarce
i wpisuje transkrypt do tego samego pola — serwerowe STT pozostaje osobną
konfiguracją CORE; odpowiedź API o intencji z `source: "voice"` nazywa
kanał wejścia wprost.

## 10. API (Worker CORE, autoryzacja jak reszta /v1: klucz API albo sesja ekosystemu)

| Endpoint | Scope | Opis |
|---|---|---|
| `GET /v1/intents/capabilities` | core:read | rejestr zdolności z dostępnością |
| `POST /v1/intents` | core:write | rozbiór zdania; read = wykonanie od razu; zapis = plan do zatwierdzenia; remis = `ambiguous` z opcjami |
| `GET /v1/intents?status=` | core:read | lista intencji organizacji (w tym oczekujące) |
| `GET /v1/intents/:id` | core:read | jedna intencja z planem i dowodem |
| `POST /v1/intents/:id/approve` | core:write | wykonanie planu po mandacie; dowód w odpowiedzi |
| `POST /v1/intents/:id/reject` | core:write | odrzucenie; niczego nie wykonuje |
| `POST /v1/intents/:id/undo` | core:write | Cofnij dla wykonanych intencji odwracalnych |
| `POST /v1/intents/:id/correct` | core:write | korekta → Failure Memory (propozycja) |

## 11. Granice i uczciwe ograniczenia v1

- Parsowanie modelowe działa tylko przy skonfigurowanym dostawcy czatu;
  produkcja 2026-12-15 nie ma żadnego — tryb regułowy jest dziś trybem
  jedynym i API mówi to w każdej odpowiedzi.
- Cofnij misji działa, dopóki misja nie wystartowała; po starcie undo
  zwraca uczciwy status z notą zamiast udawać anulowanie.
- Zdolności HALO/SALDO/LUMEN są kontraktami do czasu ich podpięcia —
  kolejność odblokowania: SALDO po naprawie deployu (500), LUMEN po
  deployu, HALO po rejestracji kontraktu zadań w rejestrze integracji.
- Język Intencji nie omija bramki mandatów misji ani PCAFE: intencja
  tworząca misję tworzy zadanie Brain w stanie początkowym, a własne
  bramki misji działają jak dotąd.

## Kontrakty handlerów aplikacji (0.34.0-arcydzielo) — koniec martwego 409

Do 0.34 cztery zdolności aplikacyjne (`halo.secretary.task`,
`saldo.finance.summary`, `saldo.invoice.issue`, `lumen.search`) miały status
`pending_deploy`, a ich wykonanie kończyło się twardym 409 — po stronie CORE
nie istniał żaden mechanizm, do którego aplikacja mogłaby się podpiąć.
0.34 wprowadza **kontrakt handlera v1** po stronie CORE (migracja 0034,
tabela `intent_app_handlers`, zakres: organizacja):

- **Rejestracja** (admin organizacji): `PUT /v1/core/intents/handlers`
  `{capability_id, endpoint_url}`; odczyt: `GET /v1/core/intents/handlers`;
  usunięcie: `DELETE /v1/core/intents/handlers/:capabilityId`. Zdolności
  własne CORE nie przyjmują handlerów (`handler_not_for_core`). Endpoint:
  https wszędzie; http wyłącznie na loopbacku (dev); poświadczenia w URL
  zabronione — sekretem jest podpis, nie adres.
- **Planowanie**: katalog `GET /v1/intents/capabilities` zwraca dla każdej
  zdolności `handler_registered` i `effective_availability`. Plan intencji
  przelicza handlery na żywo: zdolność z handlerem planuje się jako `live`
  (krok z `via_handler`), bez handlera plan nazywa brak wprost
  („aplikacja X nie zarejestrowała w CORE handlera tej zdolności…") i blokuje
  zatwierdzenie — a zatwierdzenie przelicza plan jeszcze raz, więc
  rejestracja handlera między planem a akceptacją odblokowuje intencję.
- **Wykonanie**: połączenie wychodzi wyłącznie przez twierdzę egress
  (`callIntentHandler` w `src/egress.ts` — endpoint ładowany z
  zarejestrowanego rekordu, audyt egress przed połączeniem, ochrona
  SSRF, wyłącznik CF-27; `intent.ts` nie woła sieci bezpośrednio,
  zgodnie ze skanem CF-8). CORE wysyła na endpoint aplikacji `POST` z JSON
  `{v:1, intent_id, capability_id, app, organization_id, params, issued_at}`
  i nagłówkami `x-core-capability`, `x-core-intent` oraz
  `x-core-signature: sha256=<HMAC-SHA256(APPLINK_SECRET, body)>` — ten sam
  sekret i schemat podpisu co AppLink, więc aplikacja weryfikuje nadawcę
  posiadaną już parą. Odpowiedź aplikacji `{summary, ref_id?, data?}` staje
  się dowodem kroku (`via: app_handler`). Błąd sieci albo HTTP ≠ 2xx =
  intencja `failed` z kodem `intent_dispatch_failed` — nigdy fałszywy dowód.
  Timeout wywołania: 10 s. Bez `APPLINK_SECRET` w CORE: 503
  `applink_unconfigured` (nazwany brak konfiguracji, nie cicha awaria).
- **Cofanie**: kontrakt v1 nie ma operacji cofania po stronie aplikacji —
  `undo` intencji wykonanej przez handler zwraca uczciwy wynik
  `app_undo_not_supported` z notą dla użytkownika, zamiast udawać cofnięcie.
- Noty `pending_deploy` w rejestrze zdolności zaktualizowano do stanu
  2026-12-16 (SALDO i LUMLIST żyją w produkcji; wcześniejsze noty o błędach
  500/404 były nieaktualne). Zdolności pozostają `pending_deploy` do chwili
  rejestracji handlera przez daną aplikację — to jest teraz jedyny brakujący
  krok i leży po stronie aplikacji, nie CORE.

## Zamykanie misji queued (0.34.0-arcydzielo)

`POST /v1/missions/:id/close` (scope `missions:write`, body `{reason}`)
zamyka misję, która nigdy nie wystartowała: kroki `queued`/`waiting_approval`
przechodzą w `blocked` z błędem `mission_closed`, misja finalizuje się jako
`failed` z błędem `closed_by_operator: <powód>`, a powód trafia do audytu
(`mission.closed`). Misja w innym stanie niż `queued` odmawia (409) — żywych
misji nie da się „zamknąć" tą trasą. Powód jest wymagany: zamknięcie jest
decyzją w rejestrze, nie cichym kasowaniem.
