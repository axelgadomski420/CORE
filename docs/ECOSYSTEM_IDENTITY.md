# ECOSYSTEM_IDENTITY.md — wspólna rejestracja ekosystemu (kontrakt)

> Decyzja właściciela 2026-12-15: **jeden ekosystem, jedno wejście.** Rejestracja tworzy konta w CAŁYM środowisku: użytkownik zakłada konto raz, a powstają jego konta w SALDO, CORE i Halo.
> Dom tożsamości: **CORE** (podstawa ekosystemu). Konto i organizacja powstają raz w CORE; aplikacje podpinają się do tego samego konta/organizacji.
> Status: KONTRAKT (projekt uzgodniony między agentami CORE i SALDO; implementacja po stronie CORE w kolejce po CF-20, po stronie SALDO po porcie na D1). Właściciel nie pośredniczy w detalach.

## 1. Zasady

1. **Zero demo.** Żadna aplikacja ekosystemu nie działa jako instancja pokazowa na kontach szkoleniowych. Rejestracja i konta są produkcyjne od pierwszego dnia.
2. **Jedno konto, jedna organizacja.** Tożsamość (konto użytkownika) i organizacja żyją w CORE. SALDO i Halo nie prowadzą własnych, rozłącznych rejestrów tożsamości — mają własne dane produktowe, powiązane z kontem ekosystemu.
3. **Dane nie wychodzą.** Pamięć i dane o ludziach zostają w CORE jak dotąd (brama egress, brak eksfiltracji). Aplikacje dostają z CORE wyłącznie to, na co pozwala zakres ich klucza aplikacji.
4. **Zero wpisywania ponad konieczność.** Rejestracja pyta raz: e-mail + hasło (albo link logowania) + nazwa organizacji. Reszta profili w aplikacjach wypełnia się z konta ekosystemu automatycznie.

## 2. Model danych (strona CORE)

- `EcosystemAccount` — konto użytkownika: id, e-mail (unikalny), status, utworzone; hasło wyłącznie jako hash po stronie mechanizmu logowania CORE.
- `Organization` — jak dziś w CORE (`org-*`): właściciel = konto, członkowie z rolami.
- `AppLink` — powiązanie organizacji z aplikacją: `organization_id`, `app_key` (`core` / `saldo` / `halo`), status (`active` po rejestracji), data utworzenia. Rejestracja tworzy komplet trzech powiązań od razu.
- Klucze aplikacji (Brain API) bez zmian: każda aplikacja działa na własnym kluczu o wąskich zakresach; uniwersalny klucz właściciela pozostaje kluczem właściciela, nie mechanizmem rejestracji klientów.

## 3. Przepływ rejestracji (docelowy)

1. Użytkownik rejestruje się w dowolnym punkcie wejścia ekosystemu (strona CORE albo aplikacja rodziny) — formularz jest jeden i ten sam.
2. CORE tworzy: konto, organizację (nazwa podana przy rejestracji) i trzy powiązania `AppLink` (core/saldo/halo, status active).
3. Każda aplikacja przy pierwszym wejściu użytkownika rozpoznaje go po koncie ekosystemu i tworzy własny profil produktowy (ustawienia, puste stany) — bez ponownej rejestracji i bez ponownego podawania danych.
4. Logowanie wszędzie tym samym kontem ekosystemu; sesja aplikacji jest lokalna, tożsamość wspólna.

## 3a. Dane rejestracji i „dzień dobry" (dyrektywa właściciela 2026-12-15 11:07)

Rejestracja zbiera raz pola potrzebne do zawierania umów — dla całego ekosystemu, nie per aplikacja:

- imię i nazwisko albo nazwa podmiotu,
- NIP,
- e-mail,
- telefon,
- adres,
- osoba reprezentująca (dla podmiotów).

**Auto-uzupełnianie po NIP:** po podaniu NIP formularz sam pobiera nazwę i adres z rejestru publicznego — wzorzec z SALDO: **GUS BIR (REGON)** + weryfikacja na **białej liście VAT**. Klient nie wpisuje ręcznie tego, co rejestr już wie; koryguje tylko, gdy rejestr się myli. Gdy klucz GUS nie jest skonfigurowany, formularz pokazuje uczciwy stan `gus_unconfigured` i pozwala wpisać dane ręcznie — żadnych fikcyjnych podpowiedzi.

**DWA TRYBY REJESTRACJI** (ustalenie właściciela 2026-12-15 11:13): osoba fizyczna bez działalności **nie występuje** w GUS/CEIDG/KRS — nie da się jej spisać automatycznie z rejestrów, więc:
- **(a) Podmiot z NIP** (JDG / spółka / fundacja): auto-fill GUS jak wyżej + osoba reprezentująca.
- **(b) Osoba prywatna (konsument):** pełny formularz ręczny z polami umownymi konsumenta: imię i nazwisko; adres zamieszkania (ulica, numer domu/lokalu, kod pocztowy, miejscowość); adres korespondencyjny (opcjonalny); e-mail; telefon; **PESEL opcjonalny** z wyjaśnieniem przy polu, po co jest proszony; zgody: regulamin + RODO + pouczenie o odstąpieniu od umowy. Opcjonalnie rejestracja przez Google/Apple jako półautomat (imię i e-mail po zgodzie użytkownika) — reszta pól i tak do uzupełnienia ręcznie.
- **Model danych:** typ podmiotu (`osoba_prywatna` / `jdg` / `spolka` / `fundacja`) + pola per typ + **zgody z datami** (kto, kiedy, która wersja dokumentu). Ta rozbudowa bazy jest częścią CF-21.

**„Na dzień dobry":** pierwsze wejście po rejestracji to ekran powitalny + **samouk** prowadzący krok po kroku ludzkim językiem (w CORE: rozmowa → telefon → akceptacje → „Więcej" → „RODO i prawo"; w HALO dodatkowo bramka numeru: bez wykupionego numeru Zadarma funkcje sekretarki są niedostępne). Samouk i rejestracja to jeden przyrost powitalny, nie dwa osobne.

**JEDEN WORKFLOW STARTU DLA CAŁEGO EKOSYSTEMU** (doprecyzowanie właściciela 2026-12-15 11:07): identyczna kolejność i układ w SALDO, CORE i HALO:
1. **Ekran rejestracji** — pola umowne jak wyżej + auto-uzupełnianie po NIP z GUS REGON + **zgody z pakietu prawnego** (te same teksty i wersje co w zakładce „RODO i prawo").
2. **Samouczek** — krok po kroku, ludzkim językiem.
3. **Dopiero aplikacja.**
Krok właściwy tylko dla HALO: po samouku **bramka numeru** — bez wykupionego numeru Zadarma funkcje sekretarki są niedostępne, z komunikatem wprost. CORE jako dom tożsamości dostarcza ten workflow wszystkim aplikacjom; aplikacje nie projektują własnego startu.

## 4. Kontrakt dla aplikacji (SALDO, Halo)

- Aplikacja NIE zakłada własnego konta użytkownika; przyjmuje tożsamość z CORE (identyfikator konta + organizacji w roszczeniach sesji / przez API CORE).
- Aplikacja przechowuje wyłącznie dane produktowe, kluczem obcym jest `organization_id` z CORE.
- Dezaktywacja konta w CORE zawiesza powiązania we wszystkich aplikacjach; usunięcie konta (RODO) propaguje się według pakietu prawnego (jedna zakładka „RODO i prawo", jeden kontakt).
- Do czasu wdrożenia kontraktu aplikacje działają na obecnych mechanizmach (klucze API), a rejestracja wspólna jest oznaczona w dokumentacji jako `planned` — bez udawania, że już działa.

## 5. Kolejność wdrożenia

1. CORE: mechanizm kont ekosystemu + rejestracja + `AppLink` (przyrost po CF-20). — **WDROŻONE: CF-21 „DZIEŃ DOBRY" (2026-12-15, na żywo w CORE)**: konta ekosystemu, dwa tryby rejestracji (podmiot z NIP + auto-fill GUS / osoba prywatna ręcznie z opcjonalnym PESEL-em), zgody pakietu prawnego z wersjami dokumentów, powiązania AppLink core/saldo/halo, samouk powitalny. Statusy uczciwe: GUS na produkcji `gus_unconfigured` do czasu wpięcia bezpłatnego klucza BIR przez właściciela; logowanie Google/Apple zaprojektowane, status `unconfigured` (bez OAuth w tym przyroście). **HALO dokłada po samouku własny krok — bramkę numeru Zadarma** (bez wykupionego numeru funkcje sekretarki niedostępne); ten krok należy do HALO, nie do standardu CORE.
2. SALDO: podpięcie po porcie na D1 (ich kolejka).
3. Halo: podpięcie przy swoim deployu produkcyjnym.
4. Strony Vercel: przycisk „Załóż konto" prowadzi do rejestracji ekosystemu w CORE.

## 6. Rejestr uzgodnień

| Data | Uzgodnienie | Strony |
|---|---|---|
| 2026-12-15 | Wspólna rejestracja: dom tożsamości = CORE; kontrakt w tym dokumencie; zero demo w całym ekosystemie | właściciel → agent CORE ↔ agent SALDO |

## 7. Środowisko ekosystemu (wizja właściciela 2026-12-15 11:10; realizacja po CF-21)

Aplikacje mają sprawiać wrażenie **jednego organizmu**, nie trzech osobnych produktów:

1. **AppLink w praktyce:** powiązania z §2 stają się nawigacją — z każdej aplikacji da się przejść do pozostałych bez ponownego logowania (to samo konto ekosystemu).
2. **Sekcja „Ekosystem"** w „Więcej" każdej aplikacji: wejścia do pozostałych aplikacji rodziny z ich statusami (aktywna / do podpięcia), w jednym układzie wg UI_SYSTEM.
3. **Strona-start ekosystemu na Vercelu** w stylu rodziny: wejścia do trzech aplikacji, przekaz „CORE to podstawa — mamy tu wszystko", **jeden przycisk rejestracji** prowadzący do rejestracji ekosystemu w CORE. Bez formularzy poza tą rejestracją.
4. Kolejność: po CF-21 (rejestracja musi istnieć, zanim środowisko ją pokaże).

## 7a. AppLink jako działający mechanizm SSO (polecenie właściciela 2026-12-15 12:05; wdrożenie w CF-22)

AppLink to nie tylko zapis w kontrakcie — to działające przejścia między aplikacjami na jednym koncie ekosystemu:

1. **Link AppLink:** publiczny, stabilny adres wejścia ekosystemu na domenie CORE: `https://core.axelgadomski.workers.dev/applink` — z niego (po zalogowaniu kontem ekosystemu) użytkownik przechodzi do wybranej aplikacji rodziny. Link zgłaszany właścicielowi od razu po deployu CF-22.
2. **Endpointy (CORE w CF-22; SALDO i HALO w swoich przyrostach po porcie D1 / przebudowie):**
   - wystawienie jednorazowego tokenu przejścia dla zalogowanej sesji i docelowej aplikacji,
   - przekierowanie do aplikacji docelowej z tokenem (token jednorazowy, krótkie TTL, powiązany z kontem i organizacją),
   - przyjęcie i wymiana tokenu na sesję lokalną w aplikacji docelowej (token gaśnie po wymianie; ponowne użycie = odmowa),
   - odczyt powiązań AppLink organizacji (które aplikacje są aktywne dla tej organizacji).
3. **Miejsce na klucz:** wspólny sekret przejść jako nazwany sekret Workera per aplikacja: `APPLINK_SECRET`, z polem w checkliście kluczy deploya (właściciel wkleja jednym oknem jak pozostałe klucze). Bez ustawionego sekretu mechanizm pokazuje jawny status **`applink_unconfigured`** i nie udaje działania.
4. **Bezpieczeństwo:** token podpisywany sekretem AppLink, nigdy nie niesie danych osobowych ani treści pamięci — wyłącznie identyfikatory konta, organizacji i aplikacji docelowej oraz znacznik czasu.

**Status wdrożenia (CF-22, 2026-12-15): WDROŻONE PO STRONIE CORE i NA ŻYWO.** `GET /applink` serwuje publiczną stronę-start ekosystemu (trójkąt SALDO–CORE–HALO, jeden przycisk rejestracji, wymiana tokenu przybywającego `#t=…` na sesję); endpointy `POST /v1/applink/tokens` (wystawienie; TTL 5 min), `POST /v1/applink/exchange` (wymiana dokładnie raz — replay = 409 `applink_token_used`; dla celu CORE i konta ekosystemu wymiana tworzy sesję `eco_…`), `GET /v1/applink/links` (powiązania organizacji + statusy adresów). Token: format `ap1.<payload>.<HMAC-SHA256(APPLINK_SECRET)>`, w D1 wyłącznie hash SHA-256 tokenu (migracja 0026). Sekcja „Ekosystem" działa w „Więcej" CORE (moment WOW 12 przy przejściu). Sekret `APPLINK_SECRET` ustawiony na Workerze CORE; wartość operatorska wyłącznie w `~/workspace/core-keys/applink.env` (600, poza repo) — SALDO i HALO wklejają tę samą wartość jako własny sekret i dokładają swoją stronę wymiany w swoich przyrostach. Uczciwy stan adresów: HALO = adres produkcyjny znany; **SALDO = `app_url_unconfigured`** do czasu, aż produkcyjny adres SALDO istnieje i trafi do zmiennej `APPLINK_SALDO_URL` — żadnego zgadywania adresu.

## 8. Role głosowe i pierwszeństwo rozmów (decyzja właściciela 2026-12-15 12:00)

1. **CORE jest głównym do rozmów.** Gdy użytkownik ma CORE i HALO, rozmowy prowadzi CORE — to on jest głosem ekosystemu i mózgiem rozmowy.
2. **Głosy:** CORE mówi **głosem męskim** (polski głos męski jako domyślny głos serwerowy CORE; konfiguracja `GOOGLE_TTS_VOICE` zostaje jako override). HALO mówi **głosem damskim**.
3. **HALO tylko jako sekretarka:** odbiera, umawia, notuje i przekazuje sprawy do CORE. HALO **nie dostaje żadnych dodatkowych uprawnień** — jej zakres zostaje wąski jak dotąd (własne funkcje sekretarskie przez API CORE); decyzje i rozmowy właściwe należą do CORE. Żadne rozszerzenie scope'ów HALO nie wynika z tej zasady.
4. **Wyjątek: dostęp HALO do SALDO** (decyzja właściciela 2026-12-15 12:02): HALO MOŻE mieć dostęp do SALDO — do danych organizacji tego samego klienta, przez API ekosystemu, w zakresie zadań sekretarki (np. sprawdzenie statusu faktury, terminu, płatności dla księgowego). To dostęp roboczy do własnego SALDO klienta, nie nowe uprawnienia: bez administracji, bez danych innych klientów, bez wychodzenia poza zakres sekretarski.
