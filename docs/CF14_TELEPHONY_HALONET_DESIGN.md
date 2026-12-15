# CF-14 — Telefonia HaloNet w CORE: projekt wykonawczy

Status: PROJEKT (research + design, bez kodu). Data: 2026-12-15.
Wymaganie właściciela: wykupione w HaloNet numery połączone z aplikacją CORE —
**1 numer główny dla CORE + 1 numer przypisany na użytkownika**; alerty =
CORE dzwoni do użytkownika; użytkownik dzwoni na numer i **CORE wykonuje
polecenia przez telefon** (rozmowa głosowa).

---

## 0. Werdykt w skrócie (uczciwie, przed szczegółami)

1. **HaloNet nie ma publicznego REST API do sterowania połączeniami.**
   Na halonet.pl nie istnieje dokumentacja API/CallAPI/webhooków (wyszukiwanie
   `site:halonet.pl API` = 0 wyników; dwa niezależne rankingi operatorów
   oznaczają HaloNet jako „brak API"). Cała automatyzacja idzie więc **przez
   SIP**: HaloNet oficjalnie wspiera podłączenie własnej centrali (Asterisk)
   przez rejestrację SIP — jest na to oficjalny, przykładowy konfig.
2. **Wniosek architektoniczny: CORE (Cloudflare) nie odbiera rozmów.**
   Workers/D1 nie mówią SIP/RTP. Potrzebny jest **mostek głosowy** (Asterisk
   lub FreeSWITCH na małym VPS poza Cloudflare), który: rejestruje się w
   HaloNet na numery właściciela, prowadzi rozmowę (ASR/TTS), a z CORE
   rozmawia przez HTTPS (istniejąca forteca egress + rejestr integracji).
   HaloNet = tylko transport numerów i minut. To jest wariant (b) z briefu;
   wariant (a) (sam IVR HaloNet) daje tylko DTMF i nagrane komunikaty, a
   wariant (c) (callback API) **nie istnieje**, bo nie ma API.
3. **Ryzyko regulaminowe nr 1:** regulaminy pakietów minut HaloNet
   (Prepaid i Abonament) **zakazują generowania ruchu maszynowego typu
   „maszyna do użytkownika"**. Automatyczne alerty głosowe CORE to dokładnie
   taki ruch. Przed uruchomieniem alertów trzeba to wyjaśnić z HaloNet
   (pisemna zgoda / właściwa taryfa), inaczej operator może zablokować konto.
   To jest decyzja i działanie właściciela, nie kod.
4. **Numery komórkowe:** HaloNet sprzedaje numery **stacjonarne
   (geograficzne, strefy 48)**. Wirtualnych numerów komórkowych (GSM) w
   ofercie nie ma (potwierdzają to rankingi; na halonet.pl nie ma takiej
   oferty). „Numer na użytkownika" w modelu CORE to więc numer stacjonarny
   VoIP przypisany osobie — a alerty dzwonią na **prawdziwy numer telefonu
   użytkownika** (jego komórkę lub stacjonarny), który CORE zna z profilu
   osoby, nie z numeru wykupionego w HaloNet.

---

## 1. Research — zweryfikowane fakty (źródła oficjalne HaloNet)

Każdy fakt poniżej był sprawdzony na stronie źródłowej 2026-12-15.
Fakty z rankingów zewnętrznych są oznaczone jako takie i służą tylko jako
potwierdzenie negatywne (brak funkcji), nigdy jako podstawa projektu.

### 1.1 API i sterowanie połączeniami

| Fakt | Źródło | Status |
|---|---|---|
| Brak publicznej dokumentacji REST API / CallAPI / webhooków na halonet.pl | wyszukiwanie `site:halonet.pl API` — 0 wyników (2026-12-15) | zweryfikowane (negatywnie) |
| Brak API i brak SMS API w ofercie HaloNet | rankingi zewnętrzne: actio.pl (maj i czerwiec 2026) — źródło NIEoficjalne, zgodne z powyższym | potwierdzenie zewnętrzne |
| Oficjalne podłączenie własnej centrali: Asterisk rejestruje się `register => KONTO:HASŁO@sip.halonet.pl`, host `sip.halonet.pl`, kodeki alaw/ulaw (g729 opcjonalnie), DTMF rfc2833 | https://www.halonet.pl/download/konfiguracja_asteriska.pdf | **zweryfikowane** |
| Prezentacja numeru (CLIP/CPA) per konto wewnętrzne: Asterisk ustawia `CALLERID(num)=48xxxxxxxxx` na numer przypisany do konta; nagłówek `X-Fid` trafia jako opis do bilingu HaloNet; możliwa prezentacja zastrzeżona `SetCallerPres(prohib)` | ten sam PDF (przykłady clip-201/202/203) | **zweryfikowane** |
| Numery przychodzące mapowane w dialplanie na konta wewnętrzne (każdy numer zewnętrzny → osobny kontekst/konto) | ten sam PDF (sekcja `[przychodzace]`) | **zweryfikowane** |
| Formy usługi: Prepaid / Postpaid / Abonamentowa; abonamentowa i postpaid wymagają **podpisanej umowy** z Tartel sp. z o.o. | Regulamin Usług Telekomunikacyjnych HaloNet (obow. od 14.03.2026): https://www.halonet.pl/wp-content/uploads/2026/02/halonet_regulamin_14.03.2026.pdf | **zweryfikowane** |

**Hipotezy do potwierdzenia z HaloNet (NIE fakty):**
- H1: czy Tartel udostępnia wybranym klientom nieudokumentowane API
  (np. do bilingu/CDR) na zapytanie — brak publicznych śladów; zapytać BOK.
- H2: czy na koncie prepaid możliwa jest równoległa rejestracja SIP tego
  samego konta z dwóch miejsc (centrala HaloNet + własny mostek) bez
  wyrejestrowywania się nawzajem — konfig Asteriska sugeruje model
  „zamiast sip trunk", czyli mostek **zastępuje** aplikacje HaloNet dla
  danego konta; do potwierdzenia przed zakupem numerów.

### 1.2 Numery i abonament

| Fakt | Źródło | Status |
|---|---|---|
| Pierwszy numer stacjonarny z polskiej strefy: **1,23 zł brutto/mies.**; każdy kolejny: **3,69 zł brutto/mies.** Strefę wybiera klient niezależnie od miejsca zamieszkania | https://www.halonet.pl/pomoc/dostepne-strefy-numeracyjne-48/ | zweryfikowane |
| Wirtualna centrala iPBX: 8/16/32 stanowisk, abonament netto 33/59/99 zł/mies., w cenie 1 numer telefoniczny; Menu (IVR), Kolejkowanie, Warunki, Przekierowania we wszystkich wersjach; dodatkowy numer telefoniczny (PSTN) w centrali: 2 zł netto/mies. | https://www.halonet.pl/oferta/wirtualna-centrala/cennik-wirtualnej-centrali/ | zweryfikowane |
| Rejestrator rozmów (tylko z iPBX): nagrywanie wychodzących i przychodzących, 33–139 zł netto/mies. wg pojemności 5–50 GB | ten sam cennik | zweryfikowane |
| Komunikaty głosowe do centrali nagrywa **lektor** (180 zł netto/strona A4) — centrala nie ma TTS; zapowiedzi to pliki audio | ten sam cennik („Komunikaty głosowe") | zweryfikowane |
| Pakiety Minut **Abonament**: ABO750 = 750 min za **29 zł brutto/mies.** (z ulgą; bez ulgi 50 zł), ABO1800 = 1800 min za **59 zł brutto/mies.** (bez ulgi 120 zł); aktywacja na podstawie podpisanej Umowy PMA; minuty nie przechodzą na kolejny okres; w PMA750 klient dostaje 1 numer, w PMA1800 numer + numer faksowy | Regulamin PMA (obow. od 02.09.2025): https://www.halonet.pl/wp-content/uploads/2025/09/Reg-Abonam-Pakiety-Minut-092025.pdf | zweryfikowane |
| Pakiety Minut **Prepaid**: PMP750 (760 min) 29 zł brutto, PMP1800 59 zł brutto, aktywacja z panelu klienta; minuty na numery stacjonarne w krajach z listy (m.in. Polska) oraz GSM tylko: Kanada, Polska, USA | Regulamin PMP (obow. od 02.06.2025): https://www.halonet.pl/wp-content/uploads/2025/09/Pakiet-Min-Reg-Prepaid-092025.pdf | zweryfikowane |
| **Zakaz ruchu maszynowego w pakietach minut** (§5 regulaminów PMP i — w analogicznym brzmieniu — PMA): zakaz „generowania ruchu maszynowo, w szczególności ruchu typu «maszyna do maszyny» lub «maszyna do użytkownika»", zakaz hurtowego zakańczania i sztucznego ruchu | oba regulaminy pakietów (URL wyżej) | **zweryfikowane — krytyczne dla alertów** |
| Brak wirtualnych numerów komórkowych w ofercie | brak takiej oferty na halonet.pl + rankingi zewnętrzne | zweryfikowane (negatywnie) |

Uwaga do ekonomii właściciela: pakiety ABO/PMP liczą minuty na **stacjonarne
PL i GSM PL** łącznie z jednej puli pakietu — model CORE (osobne pule
60 stacjonarnych + 60 komórkowych na agenta) jest warstwą produktową CORE
nad kontem HaloNet, nie odzwierciedleniem taryfy operatora. Rozjazd jest
świadomy i obsłużony w §6.

### 1.3 Rozmowa głosowa z botem — co HaloNet umie, a czego nie

| Zdolność | HaloNet | Podstawa |
|---|---|---|
| IVR DTMF (menu, kolejki, warunki czasowe, przekierowania) | TAK (iPBX) | cennik iPBX (URL wyżej) |
| Zapowiedzi głosowe | TAK, ale **nagrane pliki** (lektor/bank nagrań); brak TTS | cennik iPBX |
| Nagrywanie rozmów | TAK, płatny Rejestrator (tylko z iPBX) | cennik iPBX |
| ASR (rozpoznawanie mowy rozmówcy) | **NIE** — brak w ofercie | brak na halonet.pl |
| Streaming audio do zewnętrznego systemu (media fork) | **NIE** jako funkcja centrali | brak na halonet.pl |
| Mostkowanie SIP do własnego silnika (Asterisk/FreeSWITCH jako klient SIP HaloNet) | **TAK** — oficjalny konfig Asteriska | PDF konfiguracji |
| Webhooki o połączeniach (start/koniec/CDR) do własnego systemu | **NIE** w HaloNet; CDR istnieje tylko jako biling w panelu. Mostek SIP generuje własne zdarzenia (AMI/ARI/CDR Asteriska) — to zdarzenia mostka, nie HaloNet | PDF + brak dokumentacji webhooków |

Wniosek: pełna rozmowa głosowa (ASR + LLM + TTS) może żyć **wyłącznie
w mostku**. HaloNet dostarcza: numery, rejestrację SIP, terminację
wychodzącą z prezentacją numeru, biling.

### 1.4 Weryfikacja tożsamości i wymogi konta

| Fakt | Źródło | Status |
|---|---|---|
| Aktywacja usług HaloNet **wyłącznie po skutecznej weryfikacji danych abonenta** (obowiązek ustawowy); osoby fizyczne: imię, nazwisko, PESEL; firmy: nazwa + NIP | https://www.halonet.pl/rejestracja/ | zweryfikowane |
| Sposoby weryfikacji: (a) dokument tożsamości w siedzibie, (b) zasilenie konta przelewem z **własnego rachunku bankowego** + przesłanie potwierdzenia z danymi właściciela rachunku (rachunki typu Revolut/e-money nieakceptowane), (c) dokument na wideokonferencji po umówieniu | ten sam URL | zweryfikowane |
| Konto właściciela `axel420`: aktywacja/weryfikacja **nie została wykazana jako ukończona** (stan z pamięci projektu, 2026-12-15) | rejestr projektu CORE | do domknięcia przez właściciela |

### 1.5 Ograniczenia prawne alertów wychodzących (poza HaloNet)

- Alert głosowy do użytkownika **nie jest telemarketingiem**, gdy dotyczy
  jego własnej usługi i ma podstawę w umowie/zgodzie (komunikaty
  transakcyjne). Zgoda na kontakt telefoniczny CORE powinna być elementem
  aktywacji numeru użytkownika w CORE (§4.3) — projekt zakłada opt-in
  per osoba i per kanał, z wypisem w PWA.
- Godziny ciszy: projekt przyjmuje domyślne okno alertów głosowych
  07:00–22:00 Europe/Warsaw (poza oknem: push, chyba że alert krytyczny
  oznaczony przez właściciela organizacji) — to reguła CORE, nie HaloNet.
- Prezentacja: alert wychodzący prezentuje się **numerem głównym CORE**
  organizacji (użytkownik rozpoznaje, kto dzwoni, i może oddzwonić na ten
  sam numer = wejście do poleceń głosowych).

---

## 2. Stan CORE dziś (punkt startu, z kodu)

- `apps/cloudflare/src/presets.ts` + migracja 0014: preset
  `telephony_status` (tool_name `telephony_call_status`, GET) wymaga
  `endpoint_url` + nazwy sekretu `HALONET_API_TOKEN`. **Korekta projektowa
  CF-14:** taki token API HaloNet **nie istnieje** — sekret ma oznaczać
  token **mostka głosowego** (mostek → CORE), a nie HaloNet. Preset zostaje
  jako kanał statusów; CF-14 zmienia jego opis i nazwę wymaganego sekretu
  na `TELEPHONY_BRIDGE_TOKEN` (zmiana danych seeda, nie mechanizmu).
- `GET /v1/core/telephony` (src/index.ts): zwraca `telephony_unconfigured`,
  dopóki organizacja nie ma zarejestrowanej integracji telefonicznej;
  kokpit pokazuje tylko to, co integracja raportuje. CF-14 zasila ten
  endpoint prawdziwymi zdarzeniami mostka.
- Minuty (src/core.ts, CF-12): agent = 99 zł brutto/mies., pule
  **60 landline + 60 mobile**; pakiet dodatkowy maks. 300 min
  (200 mobile + 100 landline) za 49 zł brutto; saldo wyprowadzane
  z ledgera `core_minutes_ledger` (pool × call_type); sesja ma `call_type`
  deklarowany przy starcie (głos → domyślnie mobile, tekst → landline;
  komentarz w kodzie wprost przewiduje, że „the telephony bridge declares"
  typ). CF-14 jest konsumentem tego modelu, nie zmienia go.
- Sesje CORE (CF-11): CoreBrainDO + `core_sessions`/`core_turns`,
  function calling z bramką `pending_approvals` (CF-9/CF-12), forteca
  egress (CF-8: jedyne wyjścia to klasy source_read/model_call/web_push/
  integration_call; wywołujący podaje tylko id integracji).
- Model ludzi (CF-8, migracja 0011): `persons` + `person_external_ids`
  (application_id + external_id) — naturalne miejsce na numery telefonów
  osób; dziś **nie ma** dedykowanych pól telefonicznych.

---

## 3. Architektura docelowa

```
        ┌──────────────────────── HaloNet (Tartel) ───────────────────────┐
        │  numery DID (stacjonarne PL) • konto prepaid/abonament • biling │
        └───────────────▲───────────────────────────▲─────────────────────┘
                        │ SIP REGISTER + RTP        │ terminacja wychodząca
                        │ sip.halonet.pl            │ (prezentacja: numer główny)
        ┌───────────────┴───────────────────────────┴─────────────────────┐
        │  MOSTEK GŁOSOWY (poza Cloudflare; VPS właściciela)              │
        │  Asterisk/FreeSWITCH: dialplan per numer, nagrywanie (opcja),   │
        │  ASR (Whisper/Groq) • TTS • pętla rozmowy • DTMF • PIN           │
        │  Klient HTTPS do CORE: start sesji, tury, koniec + CDR           │
        └───────────────▲─────────────────────────────────────────────────┘
                        │ HTTPS (Bearer: TELEPHONY_BRIDGE_TOKEN,
                        │  tylko przez zarejestrowaną integrację)
        ┌───────────────┴─────────────────────────────────────────────────┐
        │  CORE (Cloudflare): sesje, minuty, pamięć, ludzie, approvals,  │
        │  alerty (kolejka core-events), audyt hash-chain, Mission Control│
        └───────────────────────────────────────────────────────────────────┘
```

Zasady:
- **Mostek jest głupi w decyzjach, mądry w głosie.** Cała logika (kim jest
  dzwoniący, co wolno, ile minut, które akcje wymagają approvala) żyje
  w CORE. Mostek robi: odbierz/zadzwoń, graj TTS, słuchaj ASR/DTMF,
  raportuj zdarzenia. Utrata mostka = brak telefonii, CORE działa dalej.
- **CORE nigdy nie dzwoni „sam".** Alert wychodzący to: zdarzenie w CORE →
  zadanie w kolejce → CORE woła integrację mostka (egress
  `integration_call`, audyt przed połączeniem) → mostek zestawia
  połączenie przez HaloNet → statusy wracają webhookiem mostka do CORE.
- **Połączenie przychodzące** zaczyna się w mostku (HaloNet nie ma
  webhooków — sygnał startu rozmowy istnieje tylko w SIP). Mostek po
  odebraniu INVITE pyta CORE „kto dzwoni i co wolno" (HTTPS), prowadzi
  rozmowę turami przez API sesji CORE i na końcu wysyła CDR.
- Mostek to **osobny komponent poza edycją CF** — tak jak deploy CORE
  wymaga konta Cloudflare właściciela, mostek wymaga małego VPS
  właściciela (poza free tier CF; koszt i utrzymanie nazwane w §9).
  Na samym Cloudflare telefonii PSTN **nie da się** zbudować — Workers
  nie obsługują SIP/RTP ani długich połączeń UDP.

---

## 4. Model numerów w CORE

### 4.1 Rejestr numerów (nowa migracja CF-14, szkic)

```sql
-- Szkic (CF-14a); kolumny zgodne ze stylem migracji 0011-0014.
CREATE TABLE phone_numbers (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  e164 TEXT NOT NULL,                    -- +48xxxxxxxxx
  kind TEXT NOT NULL CHECK (kind IN ('core_main','user_did')),
  person_id TEXT NULL,                   -- dla user_did: osoba z CF-8
  halonet_account TEXT NULL,             -- identyfikator konta HaloNet (nie hasło)
  sip_extension TEXT NULL,               -- konto wewnętrzne mostka (np. 201)
  presentation_e164 TEXT NULL,           -- numer prezentowany przy wychodzących
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active','suspended','released')),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  UNIQUE (organization_id, e164)
);
```

Reguły:
- Dokładnie **jeden** `core_main` na organizację (indeks częściowy
  UNIQUE) — numer, który widzą wszyscy użytkownicy i na który oddzwaniają.
- `user_did` = numer stacjonarny VoIP wykupiony w HaloNet i przypisany
  osobie (np. właściciel, pracownik). Dzwoniący na ten numer trafia do
  CORE **w kontekście tej osoby** (jej pamięć, jej uprawnienia).
- Osobny rejestr **numerów kontaktowych** osób (cele alertów i klucz
  identyfikacji dzwoniącego) — to nie są numery HaloNet, tylko prywatne
  numery użytkowników:

```sql
CREATE TABLE person_phones (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  person_id TEXT NOT NULL,
  e164 TEXT NOT NULL,
  phone_type TEXT NOT NULL CHECK (phone_type IN ('mobile','landline')),
  role TEXT NOT NULL DEFAULT 'alert_target'
    CHECK (role IN ('alert_target','caller_id','both')),
  verified_at TEXT NULL,                 -- NULL = niezweryfikowany
  alerts_opt_in INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  UNIQUE (organization_id, e164)
);
```

`phone_type` jest deklaracją właściciela/osoby (CORE nie umie wiarygodnie
rozpoznać typu numeru po prefiksie — numery przeniesione między sieciami
to unieważniają) i steruje pulą minut (§6).

### 4.2 Mapowanie na HaloNet i mostek

- Każdy numer z `phone_numbers` = osobne konto wewnętrzne SIP w mostku
  (wzór z oficjalnego konfigu Asteriska: numer zewnętrzny → kontekst →
  konto wewnętrzne; prezentacja wychodząca ustawiana per konto).
- Alerty wychodzące zawsze z konta numeru głównego → prezentacja =
  numer główny (rozpoznawalność + oddzwonienie działa).
- CORE nie przechowuje hasła SIP. Dane dostępowe SIP żyją wyłącznie
  w konfiguracji mostka; CORE zna tylko `sip_extension` jako identyfikator
  techniczny. Sekrety zgodne z zasadą CF-11: rejestr trzyma **nazwy**
  sekretów, nigdy wartości.

### 4.3 Weryfikacja własności numeru użytkownika

Numer kontaktowy staje się `caller_id`/celem alertów dopiero po
weryfikacji własności (osoba musi udowodnić, że to jej telefon):
1. CORE generuje 6-cyfrowy kod (TTL 10 min, hash w D1, maks. 3 próby).
2. Dostawa kodu: **połączenie głosowe z mostka** z odczytanym kodem (TTS)
   — działa też na numery stacjonarne; SMS odpada, bo HaloNet nie ma
   SMS API (fakt §1.1). Alternatywa bez mostka: właściciel organizacji
   potwierdza numer ręcznie w PWA (status `verified_by_admin`, słabszy
   poziom — akcje wrażliwe i tak wymagają PIN-u, §7).
3. Po weryfikacji: `alerts_opt_in` ustawiane osobną, jawną zgodą osoby
   (checkbox w PWA / słowne „tak" w rozmowie weryfikacyjnej, zapisane
   w audycie).

---

## 5. Alert wychodzący (CORE dzwoni do użytkownika)

### 5.1 Przepływ end-to-end

1. **Zdarzenie** w CORE (alert watch, brief poranny, approval oczekujący
   powyżej progu ważności, prognoza krytyczna) tworzy `call_alerts`
   (organizacja, osoba, cel, powód, priorytet, treść ustrukturyzowana —
   nie gotowy tekst marketingowy).
2. **Bramki przed zadzwonieniem** (deterministyczne, w CORE): zgoda
   osoby (`alerts_opt_in`), okno godzin (07:00–22:00 PL, chyba że
   priorytet krytyczny), saldo właściwej puli minut (§6), deduplikacja
   (ten sam alert nie dzwoni dwa razy; cooldown per osoba).
3. **Kolejka**: zadanie na istniejącej `core-events-queue` (jak fan-out
   push w CF-6/CF-9) — alert nie blokuje wątku zdarzenia.
4. **Wywołanie mostka**: konsument kolejki woła zarejestrowaną integrację
   telefoniczną przez egress `callIntegration` (audyt przed połączeniem,
   timeout, idempotencja po `alert_id`). Payload: numer docelowy, numer
   prezentacji (główny), `alert_id`, callback token.
5. **Rozmowa alertowa** (mostek): po odebraniu mostek odtwarza komunikat
   TTS (treść z CORE: „Tu CORE. [istota alertu]. Naciśnij 1, aby
   potwierdzić odbiór. Naciśnij 2, aby połączyć z asystentem.").
   - DTMF 1 → potwierdzenie odbioru (webhook do CORE, alert zamknięty).
   - DTMF 2 → alert przechodzi w sesję poleceń (§6 przepływ przychodzący,
     ta sama rozmowa, bez rozłączania).
   - Brak DTMF → alert oznaczony `delivered_unconfirmed`.
6. **Statusy i ponowienia**: mostek raportuje `ringing / answered /
   no_answer / busy / failed` + czas trwania. Polityka ponowień:
   no_answer/busy → maks. 2 ponowienia w odstępach (np. 15 i 45 min),
   każde ponowienie też przechodzi bramkę puli minut; po wyczerpaniu
   prób eskalacja do **Web Push** (istniejący kanał) i wpis do briefu
   porannego DREAMS. `failed` technicznie → alert wraca do kolejki ze
   statusem mostka, bez cichego gubienia.

### 5.2 Treść alertu

- Komunikat generuje CORE z szablonu per typ zdarzenia (deterministyczny
  tekst, bez LLM w ścieżce krytycznej — alert ma brzmieć zawsze tak samo
  i nie halucynować). LLM może co najwyżej skrócić opis zdarzenia, ale
  szablonowa rama (kto dzwoni, co się stało, opcje DTMF) jest stała.
- TTS żyje w mostku (silnik mostka, §8); CORE wysyła tekst + język (pl).

### 5.3 Rozliczenie minut alertu

- Alert na numer **komórkowy** osoby → pula mobile; na **stacjonarny**
  → pula landline (typ z `person_phones.phone_type`).
- Liczony jest czas **odebranej** rozmowy (od answer do hangup),
  zaokrąglenie w górę do pełnej minuty — ta sama reguła, co sesje CF-12.
  Nieodebrane próby nie zużywają puli CORE (HaloNet też ich nie taryfikuje
  jako rozmowy), ale zużywają próby ponowień.
- Wpis do `core_minutes_ledger` z `pool`/`call_type` jak sesje oraz
  `source='call_alert'` + `alert_id` — Mission Control pokazuje koszty
  alertów osobno.

---

## 6. Polecenia przez telefon (użytkownik dzwoni do CORE)

### 6.1 Przepływ

1. Użytkownik dzwoni na **numer główny CORE** albo na **swój numer
   użytkownika** (user_did). Mostek odbiera i otwiera w CORE sesję
   telefoniczną (istniejące API sesji CF-11, kanał `voice_phone`,
   `call_type` z typu numeru docelowego/użytkownika — deklaruje mostek,
   zgodnie z istniejącą regułą klasyfikacji sesji).
2. **Identyfikacja dwustopniowa**:
   - Krok 1: numer dzwoniącego (CLIP z SIP) → dopasowanie do
     `person_phones` (rola caller_id, zweryfikowany). Brak dopasowania =
     gość: CORE umie tylko odpowiedzieć ogólnie i zaprosić do weryfikacji
     w PWA; **zero akcji**.
   - Krok 2 (dla akcji): **PIN głosowy/DTMF** osoby (4–6 cyfr, hash
     w D1, ustawiany w PWA). Bez PIN-u: tylko odczyt informacji
     niekrytycznych (status, brief). Z PIN-em: pełny zakres sesji CORE.
3. **Rozmowa**: mostek strumieniuje audio → ASR → tekst tury do CORE →
   CORE odpowiada tekstem → mostek TTS. CORE używa **tego samego**
   silnika co czat: pamięć osoby (bez wysyłania profilu do modeli
   zewnętrznych — reguły CF-8 obowiązują bez zmian), function calling
   do integracji, FORECAST, briefy.
4. **Bramki akcji bez zmian**: akcje wrażliwe/nieodwracalne trafiają do
   `pending_approvals` — przez telefon użytkownik słyszy „ta akcja wymaga
   potwierdzenia w aplikacji" albo — dla akcji z listy dozwolonych do
   zatwierdzenia głosem — potwierdza PIN-em + słownym „potwierdzam"
   (ASR musi zwrócić dokładny token potwierdzenia; wątpliwość =
   brak potwierdzenia, akcja zostaje w kolejce). Zatwierdzenie głosowe
   jest zapisywane w audycie z transkryptem tury.
5. **Koniec rozmowy**: mostek wysyła CDR (czas, typ, numer) → CORE
   nalicza minuty dokładnie raz (idempotencja jak zakończenie sesji
   CF-11/CF-12) i dopisuje podsumowanie do pamięci sesji (te same reguły
   co CF-11: tylko jawne ustalenia).

### 6.2 Co da się przy samym IVR/DTMF, a co wymaga silnika głosowego

| Zdolność | IVR HaloNet / DTMF w mostku | Pełny silnik w mostku (ASR+TTS) |
|---|---|---|
| Alert z potwierdzeniem odbioru (DTMF 1) | TAK | TAK |
| Wybór z menu („powiedz status" → klawisz) | TAK (sztywne drzewo) | TAK |
| PIN DTMF | TAK | TAK |
| Polecenia w języku naturalnym | **NIE** | TAK |
| Pytania otwarte do pamięci/prognoz CORE | **NIE** | TAK |
| Dyktowanie notatki / ustalenia do pamięci | **NIE** | TAK (ASR + reguły CF-11) |

Wniosek: etap DTMF ma sens jako **tryb awaryjny i alertowy**, nie jako
realizacja wymagania właściciela. Wymaganie („CORE wykonuje polecenia
przez telefon") spełnia dopiero wariant z silnikiem głosowym w mostku.

---

## 7. Bezpieczeństwo

- **Caller ID to nie uwierzytelnienie.** Numer dzwoniącego w SIP można
  sfałszować (zwłaszcza spoza sieci HaloNet). Dlatego: identyfikacja po
  numerze daje co najwyżej poziom „rozpoznany", akcje wymagają PIN-u,
  a akcje krytyczne — approvala w PWA niezależnie od PIN-u.
- **PIN**: hash (jak hasła/tombstony w CF-8 — WebCrypto), blokada po
  3 błędnych próbach na 15 min, zmiana PIN-u tylko w PWA po zalogowaniu
  kluczem API. PIN nigdy nie przechodzi przez LLM ani do logów treści.
- **Weryfikacja zwrotna** dla akcji najwyższego ryzyka: CORE oddzwania
  na zweryfikowany numer osoby z jednorazowym kodem — posiadanie numeru
  + kod zamyka obejście przez spoofing CLIP.
- **Mostek ↔ CORE**: jeden token mostka na organizację (nazwa sekretu
  w rejestrze, wartość w konfiguracji mostka i Workera), podpisy
  webhooków HMAC (wzorzec webhooków monolitu), okno czasowe + nonce
  przeciw replay, allowlista egress po stronie CORE (integracja
  zarejestrowana przez właściciela — jak wszystkie integracje CF-11).
- **Nagrania**: mostek nagrywa tylko przy włączonej zgodzie organizacji
  i zapowiedzi głosowej na starcie rozmowy („rozmowa może być
  nagrywana"). Pliki audio: **R2** (retencja domyślnie 30 dni,
  konfigurowalna), metadane i transkrypt w D1; dostęp tylko przez API
  z audytem odczytu. Rejestrator HaloNet jest zbędny (nagrywa mostek) —
  nie kupować dwóch systemów nagrywania.
- **RODO**: transkrypty rozmów to dane osobowe; podstawa i zgody jak
  w modelu ludzi CF-8 (fakty wrażliwe tylko z jawnego podania), prawo
  usunięcia osoby obejmuje jej nagrania i transkrypty (kasacja w R2 + D1
  z tombstone). Alerty: opt-in per osoba (§4.3).
- **Audyt**: każde połączenie (kierunek, numery — w audycie tylko
  skrót numeru, nie pełny, jak `endpoint_host` w egress) w hash-chain;
  decyzje bramek (pula, zgoda, okno godzin) zapisywane z powodem.

---

## 8. Silnik głosowy w mostku (poza zakresem HaloNet)

- ASR: Whisper (Groq — ten sam dostawca, co STT w CF-11; klucz właściciela)
  albo lokalny whisper.cpp na VPS (bez kosztu API, słabsza jakość PL
  na małym CPU — hipoteza do testu, nie fakt).
- TTS: brak zweryfikowanego polskiego TTS w darmowych torach CORE
  (stan z audytu braków: serwerowe TTS = `unconfigured`). Mostek może
  użyć systemowego TTS PL na VPS albo płatnego API — **decyzja
  właściciela z kosztem**; projekt nie wybiera dostawcy bez weryfikacji.
- Asterisk vs FreeSWITCH: Asterisk ma oficjalny konfig HaloNet (fakt)
  i ARI do sterowania rozmową z aplikacji — rekomendowany na start.
  FreeSWITCH = alternatywa, bez przewagi udokumentowanej u HaloNet.

---

## 9. Plan budowy

### CF-14a — Rejestr numerów i alerty DTMF (bez silnika głosowego)
- Migracja: `phone_numbers`, `person_phones`, `call_alerts`,
  kody weryfikacyjne; API rejestru numerów + weryfikacja numeru
  (kod głosowy wymaga mostka — w 14a weryfikacja przez admina w PWA
  i kod wysyłany… tylko `verified_by_admin`; pełna weryfikacja głosowa
  wchodzi w 14b wraz z mostkiem).
- Integracja mostka jako preset: korekta seeda `telephony_status`
  (sekret `TELEPHONY_BRIDGE_TOKEN`), endpoint zdarzeń mostka
  (podpis HMAC), `GET /v1/core/telephony` pokazuje prawdziwe zdarzenia.
- Alerty: bramki (zgoda/okno/pula/dedupe), kolejka, wywołanie mostka,
  statusy, ponowienia, eskalacja do push, rozliczenie minut z CDR.
- Mostek minimalny: Asterisk z dialplanem alertowym (TTS z plików/
  prosty TTS systemowy), DTMF potwierdzeń, webhooki statusów.
- Testy: fixture webhooków mostka (podpis, replay, statusy), bramki
  alertów (brak zgody = brak zadania; pusta pula = brak wywołania;
  okno godzin), naliczenie minut per typ numeru z CDR fixture,
  idempotencja CDR.

### CF-14b — Polecenia głosowe (silnik w mostku)
- Sesje telefoniczne w CORE (kanał `voice_phone`), identyfikacja
  CLIP + PIN, pętla tur ASR/TTS przez API sesji, function calling
  z bramkami approvals (w tym potwierdzenie głosowe dla dozwolonych
  klas akcji), weryfikacja numeru kodem głosowym.
- Testy: fixture rozmowy (ASR tekst → tura CORE → odpowiedź), błędny
  PIN ×3 = blokada, gość bez dopasowania numeru = zero akcji,
  akcja wrażliwa bez approvala = zaparkowana, naliczenie po CDR raz.

### CF-14c — Twardnienie i skala
- Weryfikacja zwrotna kodem dla akcji krytycznych, retencja nagrań
  w R2 jako sekcja DREAMS, raport kosztów telefonii w Mission Control
  (minuty CORE vs minuty z bilingu HaloNet — rozjazd > próg = alert),
  tryb DTMF-awaryjny przy awarii ASR/TTS.

### Testy żywe (dopiero z zasobami właściciela)
1. Po weryfikacji konta i zakupie 2 numerów: rejestracja mostka,
   połączenie przychodzące/wychodzące, prezentacja numeru głównego.
2. Alert end-to-end na prawdziwy numer komórkowy właściciela
   z potwierdzeniem DTMF i naliczeniem 1 minuty z puli mobile.
3. Polecenie głosowe end-to-end („jaki mam status") + akcja z PIN-em.

---

## 10. Decyzje właściciela (w kolejności odblokowania)

1. **Dokończyć weryfikację konta HaloNet `axel420`** (przelew z własnego
   rachunku + potwierdzenie, albo wideokonferencja) — bez tego nie ma
   numerów ani abonamentu. (Fakt §1.4.)
2. **Wyjaśnić z HaloNet ruch maszynowy**: pisemne zapytanie do BOK/Tartel,
   czy automatyczne alerty głosowe i asystent głosowy na koncie
   (prepaid/abonament + pakiety minut) są dopuszczalne i na jakiej
   taryfie — regulaminy pakietów wprost zakazują ruchu
   „maszyna do użytkownika" (§1.2). Bez odpowiedzi NIE uruchamiać
   alertów na pakietach minut.
3. **Zakup numerów**: numer główny (strefa do wyboru) + po jednym
   numerze na użytkownika, który ma mieć własny DID (1,23 zł brutto
   pierwszy, 3,69 zł kolejne — miesięcznie; grosze wobec abonamentu).
4. **Abonament/pakiet**: ABO750 (29 zł brutto) jako start — pokrywa
   wolumen testów i pierwszych użytkowników; pamiętać, że pula operatora
   ≠ pule CORE (§1.2 uwaga).
5. **VPS pod mostek** (poza Cloudflare): najmniejszy serwer z publicznym
   IP, UDP 5060 + zakres RTP; koszt i dostawca = wybór właściciela.
6. **TTS PL dla mostka**: zaakceptować koszt płatnego TTS albo start
   na TTS systemowym z gorszą jakością (bez decyzji mostek mówi tylko
   komunikatami nagranymi/pliki).

## 11. Ryzyka i plany awaryjne

- **Brak API HaloNet (fakt)** → cała integracja zależy od mostka SIP;
  awaria mostka = brak telefonii (CORE działa). Mitigacja: mostek
  bezstanowy wobec CORE, restart wznawia rejestrację SIP.
- **Zakaz ruchu maszynowego (fakt z regulaminów)** → ryzyko blokady
  konta przy alertach bez uzgodnienia; decyzja nr 2 jest bramką startu.
- **H2 (rejestracja SIP)** → jeśli konto HaloNet nie pozwala na własną
  centralę przy danym typie usługi, plan B: osobne konto/usługa pod
  mostek albo iPBX z przekierowaniami na mostek (drożej, wolniej).
- **Plan C, gdyby HaloNet odmówił ruchu botów**: inny operator z API
  głosowym jako dostawca alertów/poleceń, numery HaloNet zostają do
  rozmów ludzkich. Projekt celowo trzyma telefonie za presetem
  i integracją — wymiana dostawcy = nowy preset, nie przebudowa CORE.
- **Jakość ASR/TTS po polsku na żywo** niezweryfikowana — testy żywe
  §9 są bramką ogłoszenia funkcji użytkownikom.

---

## Załącznik: źródła

Oficjalne HaloNet (sprawdzone 2026-12-15):
- Konfiguracja Asteriska (SIP, CLIP, X-Fid): https://www.halonet.pl/download/konfiguracja_asteriska.pdf
- Rejestracja i weryfikacja abonenta: https://www.halonet.pl/rejestracja/
- Strefy numeracyjne i ceny numerów: https://www.halonet.pl/pomoc/dostepne-strefy-numeracyjne-48/
- Cennik wirtualnej centrali iPBX: https://www.halonet.pl/oferta/wirtualna-centrala/cennik-wirtualnej-centrali/
- Regulamin Usług Telekomunikacyjnych (14.03.2026): https://www.halonet.pl/wp-content/uploads/2026/02/halonet_regulamin_14.03.2026.pdf
- Regulamin Pakietów Minut Abonament: https://www.halonet.pl/wp-content/uploads/2025/09/Reg-Abonam-Pakiety-Minut-092025.pdf
- Regulamin Pakietów Minut Prepaid: https://www.halonet.pl/wp-content/uploads/2025/09/Pakiet-Min-Reg-Prepaid-092025.pdf

Zewnętrzne (tylko potwierdzenie braku API/numerów GSM):
- https://actio.pl/blog/2026/05/14/ranking-i-porownanie-operatorow-voip-2026/
- https://cenaly.com/docs/sip-trunks-poland (parametry SIP HaloNet zgodne z oficjalnym PDF)

## Addendum 2026-12-15: dostawcy z API i darmowymi rozmowami w sieci (on-net)

Pytanie właściciela: inne API z modelem darmowych rozmów wewnątrz sieci. Zweryfikowane w źródłach:

- **Zadarma** — REST API + webhooki bezpłatne dla wszystkich użytkowników; darmowa centrala PBX; rozmowy audio/wideo wewnątrz sieci Zadarma (między abonamentami/numerami wewnętrznymi SIP) całkowicie bezpłatne i bez limitu; połączenia przychodzące bezpłatne; numery PL dostępne; rozliczenie zewnętrzne co do sekundy; plany Office/Corporation z pakietami minut. Oficjalne instrukcje Asterisk/SIP trunk. To jedyny znaleziony dostawca łączący: prawdziwe API + darmowy on-net + numery PL. Mapowanie na CORE: użytkownik jako abonament SIP Zadarma = rozmowy CORE↔użytkownik za 0 zł, pule minut CORE palą się tylko na wyjściu do PSTN.
- **ACTIO (Syntell S.A., polski operator z rejestru UKE)** — „Darmowe rozmowy w sieci ACTIO" w cenniku; SIP Trunk od 4 zł netto/mc, rozmowy od 0,03 zł netto/min; numery komórkowe +48 (czego HaloNet nie sprzedaje); pozycjonowanie pod agentów AI (SIP dla głosu, REST API dla SMS, BYOC m.in. ElevenLabs/Retell/Twilio). Do wyjaśnienia: zakres API głosowego/webhooków dla ruchu AI.
- **Telnyx / SignalWire / Twilio / Plivo / Vonage** — pełne programowalne API głosowe ze streamingiem audio (rozmowa z CORE bez mostka Asterisk), ale BEZ darmowego on-netu: każda noga płatna co do minuty (Telnyx ~0,007 USD/min all-in US; nogi SIP/WebRTC SignalWire 0,003 USD/min); kredyty próbne (Telnyx 5 USD). Numery PL i stawki PL do osobnej weryfikacji.
- Wniosek: model „darmowe wewnątrz" istnieje realnie (Zadarma, ACTIO), ale tylko u dostawców centralowych/SIP — nadal potrzebny mostek głosowy po naszej stronie; dostawcy z API głosowym z prawdziwego zdarzenia darmowego on-netu nie mają.

### Porównanie cenników (sprawdzone 2026-12-15 na stronach dostawców)

| Pozycja | Zadarma | ACTIO | HaloNet | Twilio | Telnyx |
|---|---|---|---|---|---|
| Numer stacjonarny PL | od ~2 USD/mc | 4 zł netto/mc (1 kanał w cenie) | 1,23 zł brutto/mc (pierwszy), kolejne 3,69 zł | brak numerów geograficznych PL w ofercie | od 1 USD/mc |
| Numer komórkowy PL | dostępny (cena wg kraju) | od 25 zł netto/mc + aktywacja 50 zł | nie sprzedaje | 4 USD/mc (prefiksy +4873/+4879) | wg dostępności |
| Wychodzące PL stacjonarne | 0 USD w planie Standard; w pakietach Europe w cenie puli | od 0,03 zł netto/min (trunk); 0,05 zł/min w Mobile VoIP | w abonamencie ABO750: 750 min za 29 zł brutto | 0,0315 USD/min z numeru EEA (0,1114 spoza EEA) | 0,002 USD/min API + stawka trunka wg destynacji |
| Wychodzące PL komórkowe | 0,025 USD/min (Standard), w pakietach Europe = 0 | 0,08 zł/min (Mobile VoIP) | jak wyżej (pula wspólna) | 0,0715 USD/min z EEA (0,2202 spoza) | jw. |
| Przychodzące | 0 zł | w cenie kanału | w cenie numeru | 0,0107 USD/min na numer PL | kanał Zone A (PL): 15 USD/mc = przychodzące bez limitu minut |
| Rozmowy w sieci (on-net) | 0 zł, bez limitu | 0 zł | brak danych | brak (każda noga płatna) | brak (każda noga płatna) |
| API głosowe | REST API + webhooki, bezpłatne | SIP; REST głównie SMS; trunk AI 100–150 zł netto/mc | brak publicznego API | pełne API + streaming audio | pełne API + streaming audio |
| Rozliczenie | co do sekundy | co do minuty (wg taryfy) | abonament/prepaid | co do minuty | co do minuty (AI engine zaokrągla do 60 s) |

Scenariusz CORE: pełne zużycie puli jednego agenta (60 min stac. + 60 min kom., wychodzące na PSTN):
- Zadarma: ~1,50 USD ≈ 6 zł (a w pakiecie Europe 0 zł do limitu puli minut planu)
- ACTIO: 60×0,05 + 60×0,08 = 7,80 zł netto
- HaloNet: w ramach ABO750 (29 zł brutto na całe konto, nie per agent)
- Twilio: 60×0,0315 + 60×0,0715 = 6,18 USD ≈ 25 zł + 4 USD za numer
- Przychód CORE z agenta: 99 zł brutto = 80,49 zł netto. U każdego dostawcy koszt minut zostawia marżę; różnice robią: darmowy on-net (Zadarma/ACTIO), brak API (HaloNet) i ceny numerów komórkowych.

## Decyzja i budowa CF-15 (2026-12-15)

Właściciel: „Napisz automatyzacje wykupywania numerow, podkrec aplikacje" — dostawcą provisioningu jest **Zadarma** (jedyne zweryfikowane połączenie: publiczne API z zamawianiem numerów + darmowy on-net). Zbudowano CF-15 w edycji Cloudflare (migracja 0015, 152/152 testów): rejestr numerów (core_main + user_did), zamówienia jako akcje finansowe za bramką akceptacji (pending_approvals kind number_order), bramka budżetowa, dedupe i atomowe przejęcie zamówienia, automatyczne odnawianie (sekcja DREAMS „numbers"), synchronizacja z kontem dostawcy, panel numerów w PWA. Podpisane wyjście egress klasy provider_api (podpis Zadarma liczony wyłącznie w bramie; czysty TypeScript MD5 zweryfikowany wobec node:crypto; fixture testowa weryfikuje podpis). Status żywy: unverified_live — brak jeszcze konta i kluczy Zadarma właściciela; mostek głosowy SIP/RTP pozostaje zakresem CF-14 (CF-15 kupuje numery i ustawia routing, nie prowadzi rozmów).
