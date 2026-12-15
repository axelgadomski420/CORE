# CF-8 „MÓZG” — bezpieczne API inteligencji dla aplikacji, bez przekazywania danych dalej

> **Rebranding 2026-12-15:** produkt nazywa się obecnie **CORE** (decyzja właściciela). Dokument powstał pod nazwą RADAR — wystąpienia „RADAR" w treści historycznej (etapy, commity, migracje) pozostają jako zapis historii.


**Status: projekt wykonawczy, bez kodu.** CF-8 jest kolejną warstwą edycji Cloudflare CORE (dawniej RADAR) po CF-1..CF-6 i po budowanej warstwie CF-7 (piramida agentów). Dokument projektuje trzy rzeczy jako jeden system:

1. **zakaz przekazywania danych egzekwowany w kodzie**, a nie deklarowany w dokumentacji;
2. **Brain API** — stabilne API, przez które inne aplikacje właściciela zlecają zadania, odbierają zweryfikowane wyniki, przekazują rzeczywiste wyniki i korzystają z pamięci organizacji;
3. **uczenie się na błędach, wynikach i o ludziach**, przy czym dane o ludziach pozostają lokalne dla organizacji i nie stają się materiałem dla zewnętrznych modeli.

Dyrektywa właściciela (2026-12-15): „dopisać w kodzie, żeby nie wysyłały dalej danych; z tej aplikacji stworzyć mózg do wszystkich na API, ale bezpiecznie; ma się uczyć na błędach i uczyć o ludziach; to ma być mini ASI”.

> **Najważniejsza decyzja projektowa:** w CF-8 nie istnieje ogólne „wywołaj ten URL” ani ogólny klient HTTP dostępny dla agentów, misji i handlerów. Istnieją tylko trzy silnie typowane operacje wyjścia: pobranie z zarejestrowanego źródła, wywołanie modelu dopuszczone przez politykę oraz dostarczenie zaszyfrowanego, ogólnego Web Push. Każda przechodzi przez jedną bramę egress, jest rozliczana w audycie przed wykonaniem połączenia i domyślnie kończy się odmową.

---

## 0. Stan wyjściowy i luka, którą CF-8 zamyka

Projekt opiera się na faktycznym stanie `apps/cloudflare` z 2026-12-15:

- CF-1..CF-6 mają jeden Worker, D1, Workflows, Queues, Durable Object licznika kluczy, hash-chain audytu i Web Push.
- Wyjścia sieciowe są obecnie skupione głównie w dwóch miejscach:
  - `src/providers.ts` — `safeFetch()` wykonuje bezpośrednie `fetch()` dla providerów i watch;
  - `src/push.ts` — `sendPushMessage()` wykonuje bezpośrednie `fetch()` do endpointu subskrypcji.
- `safeFetch()` jest dobrym zalążkiem bramy dla odczytów: wymusza GET, ręczne przekierowania, limit odpowiedzi i reguły URL. Nie jest jednak wspólną bramą dla modeli i push, nie zna klasy danych, polityki modelu, organizacji jako kontekstu bezpieczeństwa ani nie tworzy osobnego, kompletnego rozliczenia egress.
- Klucz API w CF już niesie dokładnie jedną `organization_id`, zakresy (`scopes`), limit i status odwołania/wygaśnięcia (`src/auth.ts`). Nie ma natomiast odrębnego bytu aplikacji: nazwa klucza nie wystarcza jako tożsamość aplikacji dla Brain API.
- Misje CF-2 mają szablony, kroki, approval i budżet kroków. CF-7 dokłada kontrakty agentów, findings, Failure Memory, polityki modeli i uczenie. CF-8 ma korzystać z tych mechanizmów, a nie budować drugiego silnika.
- Monolitowy Etap 8 ma aplikacje integracyjne, klucze, webhooki i SDK (`docs/INTEGRATION.md`). CF-8 **nie kopiuje webhooków wychodzących**: serwerowy callback do aplikacji byłby kolejnym kierunkiem przekazywania danych. Aplikacja Brain API sama odpytuje wynik w odpowiedzi na własne żądanie HTTPS; Worker nie inicjuje wywołań do aplikacji.

### 0.1. Co znaczy „nie wysyła dalej danych”

Zakaz trzeba zdefiniować technicznie, inaczej będzie pustym hasłem:

- **Dozwolone pobranie** to żądanie inicjowane przez RADAR do zarejestrowanego źródła, metodą GET, bez ciała i bez danych użytkownika w nagłówkach. Sam URL zapytania może zawierać jawny identyfikator publiczny albo zapytanie wyszukiwania; dlatego zapytania powiązane z osobą podlegają osobnej blokadzie opisaną w §2.5.
- **Dozwolone wywołanie modelu** to wywołanie zatwierdzonego dostawcy i modelu przez politykę CF-7, którego ładunek powstaje wyłącznie z bieżącego zadania. Nie wolno dołączać profilu osoby, faktów o osobie, preferencji, historii interakcji, pamięci organizacji, sekretów ani wyników innych organizacji.
- **Dozwolony Web Push** to zaszyfrowany RFC 8291 komunikat o stałym, ogólnym tekście zdarzenia. Nie zawiera tytułu misji, nazwy osoby, wyniku, błędu ani danych aplikacji.
- **Odpowiedź Brain API do uwierzytelnionej aplikacji nie jest „przekazaniem dalej” w tym zakazie**, o ile aplikacja należy do tej samej organizacji / tej samej granicy zaufania i prosi o własne dane. To jest istota API. Worker nie wysyła natomiast tych danych do analityki, webhooków, kolejek zewnętrznych, modeli ani innych aplikacji.
- **Cloudflare jest dostawcą infrastruktury**: kod i dane znajdują się w D1 i Workerze na koncie właściciela. CF-8 nie udaje szyfrowania end-to-end przed operatorem platformy. Workers AI również jest usługą Cloudflare, a nie obliczeniem wewnątrz funkcji Workera; wywołanie modelu zawsze jest przetwarzaniem poza lokalnym kodem deterministycznym, nawet jeśli dostawcą jest ten sam operator platformy.

### 0.2. Model zagrożeń

Brama egress chroni przed:

- błędem programisty, który doda bezpośrednie `fetch()` do nowego adaptera;
- agentem lub krokiem misji, który na podstawie treści zadania albo pobranej strony spróbuje wywołać inny host;
- wstrzyknięciem instrukcji w treść źródła („prompt injection”), które próbuje zmienić cel, narzędzie lub zakres danych;
- przypadkowym dołączeniem pamięci, profilu osoby albo sekretu do promptu modelu;
- wyciekiem przez nagłówki, przekierowanie, webhook, telemetrię lub bibliotekę analityczną;
- pomyleniem organizacji przy fan-out push i przy pobieraniu wyniku.

Nie chroni przed złośliwym kodem celowo wdrożonym przez operatora do Workera: kod uruchomiony w tym samym realm może próbować obejść każdą bibliotekę. Dlatego bramie towarzyszy test statyczny i reguła przeglądu zależności. CF-8 nie obiecuje izolacji od właściciela kodu ani od Cloudflare.

---

## 1. Jedna brama egress — rejestr i egzekwowanie w kodzie

### 1.1. Zasada konstrukcyjna: brak ogólnego fetcha

CF-8 dodaje `src/egress.ts` jako **jedyny moduł uprawniony do wywołania globalnego `fetch()`**. Pozostałe moduły nie dostają ogólnego parametru `Request`, URL-a modelu ani możliwości przekazania własnych nagłówków.

Brama eksportuje trzy operacje zamiast jednej ogólnej:

```ts
fetchSourceRead(env, ctx, request: SourceReadRequest): Promise<EgressBytes>
callModel(env, ctx, request: ModelCallRequest): Promise<ModelCallResult>
sendWebPush(env, ctx, request: WebPushRequest): Promise<WebPushReceipt>
```

Każdy typ żądania jest zamknięty:

```ts
interface EgressContext {
  organizationId: string;
  actorType: 'api_key' | 'workflow' | 'cron' | 'queue' | 'system';
  actorId: string;              // key id / mission id / job id — nigdy sekret
  applicationId?: string;       // Brain API, od CF-8b
  missionId?: string;
  stepId?: string;
  purpose: PurposeCode;         // np. watch_check, source_verify, mission_model_step
}

interface SourceReadRequest {
  destinationId: SourceDestinationId; // identyfikator z rejestru, nie dowolny URL
  targetRef: string;                  // walidowana przez adapter i rejestr
}

interface ModelCallRequest {
  providerId: ModelProviderId;
  modelId: string;                    // dokładny model z polityki CF-7
  tier: 'worker' | 'supervisor' | 'coordinator';
  payload: ModelTaskPayload;          // obiekt budowany wyłącznie przez konstruktora z §1.6
  policyDecisionId: string;           // wynik sprawdzenia polityki przed wywołaniem
}

interface WebPushRequest {
  subscriptionId: string;             // gateway sam ładuje endpoint z D1
  eventType: 'watch_alert' | 'mission_terminal' | 'approval_required';
}
```

Nie ma pola `url` w `ModelCallRequest` ani `WebPushRequest`. Nie ma pola `headers` w żadnym z trzech typów. Nie ma pola `body: string` w `SourceReadRequest`, bo odczyt źródła nigdy nie ma ciała.

### 1.2. Rejestr egress w kodzie

Rejestr jest stałą w kodzie, wersjonowaną razem z Workerem. Nie jest tabelą edytowalną przez API, nie pochodzi z pamięci, nie może zostać rozszerzony przez wynik modelu ani przez treść pobraną ze źródła.

```ts
interface EgressDestination {
  id: string;
  class: 'source_read' | 'model_call' | 'web_push';
  hostRule:
    | { kind: 'exact'; host: string }
    | { kind: 'subdomain_pattern'; pattern: string }
    | { kind: 'stored_subscription_endpoint' }
    | { kind: 'platform_binding' };
  schemes: readonly ['https'];
  ports: readonly [443];
  methods: readonly string[];
  maxRequestBytes: number;
  maxResponseBytes: number;
  timeoutMs: number;
  redirects: 'none' | 'same_class_manual';
  requestContentTypes: readonly string[];
  responseContentTypes: readonly string[];
  credentialProfile: 'none' | 'github_token' | 'model_provider_key' | 'vapid';
  auditClass: string;
}
```

Minimalny rejestr początkowy:

| Klasa | Kierunki | Metody | Ciało | Uwagi |
|---|---|---:|---|---|
| `source_read` | hosty adapterów z `sources`: KRS, ELI, BZP, GDELT, NBP, Hacker News, Sejm, dane.gov.pl, GitHub, Wikidata, domeny językowe Wikipedii, EUR-Lex; dynamiczny URL watch typu `url`/`rss` po walidacji celu z D1 | GET | brak | URL buduje adapter z `destinationId + targetRef`; gateway ponownie waliduje finalny URL i każdy redirect |
| `model_call` | binding Workers AI; dokładny host API zatwierdzonego zewnętrznego dostawcy modeli, początkowo slot Meta Model API `api.meta.ai` po konfiguracji właściciela | POST dla API HTTP; binding dla Workers AI | wyłącznie `ModelTaskPayload` | model, klasa danych i budżet muszą mieć wcześniejszą decyzję polityki CF-7 |
| `web_push` | endpoint zapisany w `push_subscriptions` dla tej samej organizacji | POST | wyłącznie zaszyfrowany envelope zbudowany wewnątrz bramy/push | endpoint nie jest parametrem wywołującego; gateway ładuje go po `subscriptionId + organizationId` |

Nie ma klasy `webhook`, `analytics`, `email`, `social_post`, `generic_http`, `callback` ani `telemetry`. Dodanie klasy wymaga zmiany kodu, testów i decyzji właściciela; nie może wyniknąć z konfiguracji misji.

#### Dynamiczne cele watch

URL wpisany przez użytkownika nie staje się automatycznie zaufanym kierunkiem. Dla `url` i `rss`:

1. rekord celu jest ładowany z D1 po ID i organizacji;
2. gateway bierze URL z rekordu, nie z argumentu kroku;
3. `assertPublicUrl()` odrzuca schemat inny niż HTTPS w produkcji, dane uwierzytelniające, niedozwolony port, localhost, nazwy wewnętrzne i literalne IP prywatne/zastrzeżone;
4. dozwolona jest wyłącznie metoda GET bez ciała;
5. przekierowanie jest obsługiwane ręcznie, maksymalnie 3 razy; każdy kolejny URL przechodzi pełną walidację i musi pozostać w klasie `source_read`;
6. odpowiedź ma limit bajtów i czasu już znany z `safeFetch()`.

To nie usuwa znanego ograniczenia Workers: brak dostępu do rozwiązania DNS oznacza brak pełnej ochrony przed DNS rebinding. CF-8 nie opisuje walidacji URL jako równoważnej pinningowi DNS z monolitu.

#### Hosty budowane z danych

Adaptery budujące URL z `targetRef` (repo GitHuba, QID, tytuł Wikipedii, zapytanie EUR-Lex) nie przekazują bramie gotowego, dowolnego URL-a. Przekazują identyfikator destynacji i silnie walidowane składniki. Gateway składa URL według wzorca z rejestru, koduje składniki i sprawdza finalny host. Dzięki temu wartość w rodzaju `../../`, drugiego hosta, `@` albo osadzonego `?` nie może zmienić destynacji.

### 1.3. Cykl życia jednego wyjścia

Każde wyjście ma tę samą kolejność; nie wolno jej odwrócić:

1. **Klasyfikacja** — wywołujący wybiera jedną z trzech operacji i `destinationId`.
2. **Autoryzacja kontekstu** — gateway sprawdza organizację, cel, klasę i to, czy bieżący krok ma tę operację w kontrakcie CF-7.
3. **Budowa żądania wyłącznie przez gateway/adapter** — URL, metoda, nagłówki i ciało powstają z rejestru oraz typowanego wejścia.
4. **Kontrola danych** — walidator klasy sprawdza brak ciała, typ ładunku modelu albo typ envelope push.
5. **Budżet i limity** — sprawdzane są limity subrequestów, budżety providerów, kroków i Neuronów; gateway nie rozpoczyna połączenia po wyczerpaniu budżetu.
6. **Wpis audytowy przed siecią** — `appendAudit()` zapisuje zdarzenie `egress.authorized`; brak zapisu oznacza brak wyjścia (fail closed).
7. **Połączenie** — globalne `fetch()` istnieje tylko w `egress.ts`.
8. **Rozliczenie wyniku** — gateway aktualizuje wiersz `egress_events` o status HTTP, liczbę bajtów odpowiedzi, czas i klasę błędu, bez treści.
9. **Zwrot ograniczonej odpowiedzi** — wywołujący dostaje oczyszczony wynik adaptera, nie surowe nagłówki żądania, sekrety ani obiekt `Response` pozwalający na dalsze wywołania.

Dla odmowy gateway najpierw zapisuje `egress.blocked`, a potem zwraca typowany błąd, np. `egress_destination_denied`, `egress_method_denied`, `egress_payload_denied`, `egress_policy_denied`, `egress_budget_exhausted`. Zapis odmowy również jest częścią dowodu, że próba została zatrzymana przed siecią.

### 1.4. Reguły wspólne dla wszystkich klas

- Domyślna decyzja: **deny**.
- Dozwolony jest wyłącznie HTTPS na porcie 443, z wyjątkiem jawnego trybu fixture w testach lokalnych, który nie może zostać włączony przez dane żądania ani w produkcji.
- Zakaz URL-i z loginem/hasłem, fragmentem, osadzonym sekretem i niekanoniczną destynacją.
- Gateway nigdy nie kopiuje nagłówków żądania przychodzącego. W szczególności nie przekazuje `Authorization`, `Cookie`, klucza Brain API, `X-*` aplikacji ani user-agenta aplikacji.
- Nagłówki wychodzące powstają z profilu destynacji. Dozwolone są tylko potrzebne: `Accept`, stały `User-Agent` RADAR, `Content-Type` dla modelu/push, `Authorization` wstrzyknięte przez profil poświadczeń, nagłówki protokołu push.
- Poświadczenia są wstrzykiwane dopiero po walidacji dokładnego hosta. Token GitHuba może trafić wyłącznie do profilu GitHuba; klucz modelu wyłącznie do jego dostawcy; VAPID jest generowany dla dokładnego endpointu push.
- Gateway usuwa lub odrzuca nagłówki odpowiedzi, które mogłyby sterować dalszym ruchem; przekierowania POST modelu i push są zabronione.
- Treść pobrana ze źródła jest danymi, nie instrukcją. Nie może utworzyć destynacji, zmienić rejestru, wywołać narzędzia ani rozszerzyć `targetRef`. Destynacja kroku jest ustalana z kontraktu przed pobraniem treści.
- Odpowiedzi modeli i źródeł są niezaufane. Trafiają do walidatorów schematów i — dla claimów — do weryfikacji CF-7; nie są wykonywane jako kod ani instrukcje systemowe.
- Brak `WebSocket`, `EventSource`, `XMLHttpRequest`, `navigator.sendBeacon`, dynamicznego importu sieciowego i bibliotek telemetrycznych w Workerze Brain.
- Zależności pakietów są allowlistowane w teście; dodanie SDK analitycznego, crash-reportingu lub klienta HTTP omijającego bramę ma powodować porażkę CI.

### 1.5. Reguły per klasa

#### A. `source_read` — pobieranie ze źródeł

- Metoda wyłącznie GET; `body` musi być nieobecne.
- Brak `Authorization`, cookie i niestandardowych nagłówków od wywołującego. Jedyny wyjątek to poświadczenie wstrzyknięte przez gateway dla zarejestrowanego profilu, np. GitHub.
- Zapytanie jest jawne w adapterze i wynika z `targetRef`, szablonu źródła albo kroku misji.
- Limit odpowiedzi początkowo zachowuje reguły CF-1: maksymalnie 2 MB, timeout adaptera, maksymalnie 3 ręczne przekierowania.
- Wynik może zostać zapisany jako snapshot/evidence wyłącznie w organizacji właściciela celu.
- Zapytania EUR-Lex są zapytaniami źródłowymi, ale nadal nie mogą zawierać profilu osoby ani pamięci. Szablon SPARQL przechodzi istniejące reguły CF-5: SELECT, obowiązkowy LIMIT, brak Update i `SERVICE`.

#### B. `model_call` — wywołania modeli

- Wywołujący podaje `providerId`, dokładny `modelId`, warstwę i `policyDecisionId`, nie URL.
- Polityka CF-7 musi wcześniej zezwolić na: dostawcę, model, klasę danych zadania, organizację, warstwę i budżet. Gateway ponownie sprawdza decyzję i jej świeżość; decyzja dla innego modelu lub zadania jest nieważna.
- Ciało jest serializowane przez gateway z `ModelTaskPayload`. Nie wolno przekazać gotowego JSON-a, promptu systemowego od aplikacji ani surowego kontekstu.
- Odpowiedź ma limit rozmiaru i jest walidowana według `outputSchemaId`. Niezgodna odpowiedź jest błędem modelu, nie danymi do pamięci.
- Modele z trenowaniem na treści (w tym warianty Contributor znane z projektu CF-7) są zablokowane w rejestrze i polityce.
- Workers AI przechodzi przez tę samą bramę logiczną jako binding `platform_binding`, mimo że technicznie nie używa `fetch()`. Inaczej wymóg „jednego wyjścia” miałby oczywistą lukę.

#### C. `web_push` — powiadomienia

- Wywołujący podaje tylko `subscriptionId` i typ zdarzenia.
- Gateway ładuje subskrypcję z D1 i wymaga zgodności organizacji.
- Payload jest budowany z zamkniętej mapy tekstów ogólnych CF-3, szyfrowany wewnątrz modułu push i wysyłany jako `application/octet-stream` z `Content-Encoding: aes128gcm`.
- Nie wolno wysłać tytułu misji, goal, nazwy osoby, wyniku kroku, treści alertu ani URL-a zawierającego identyfikator zasobu. URL w payloadzie jest stałą ścieżką aplikacji, bez danych.
- Statusy 404/410 usuwają subskrypcję według reguł CF-3/CF-6; inne błędy są rozliczane w `push_deliveries`, bez ponownego wysyłania treści inną drogą.

### 1.6. Kontrakt ładunku modelu — pamięć nie ma typu, którym da się ją wysłać

Najważniejsza ochrona nie polega na przeszukiwaniu promptu po fakcie, tylko na tym, że **funkcja modelu nie przyjmuje obiektu pamięci ani osoby**.

```ts
type DataClass = 'public' | 'task_internal';

interface ModelTaskPayload {
  kind: 'radar.model-task-payload.v1';
  taskCode: string;                 // kod zadania z kontraktu agenta
  instructionTemplateId: string;    // szablon systemowy z kodu, nie tekst aplikacji
  userTask: string;                 // bieżące zadanie przekazane przez aplikację
  sourceEvidence: ModelEvidence[];  // jawnie wybrane, ograniczone fragmenty źródeł
  outputSchemaId: string;
  dataClass: DataClass;
  containsPersonContext: false;     // stała, nie flaga do negocjacji
}

interface ModelEvidence {
  sourceId: string;
  evidenceId: string;
  excerpt: string;
  observedAt: string;
}
```

Konstruktor `buildModelTaskPayload()`:

- przyjmuje zadanie, kontrakt agenta i jawnie wybrane evidence;
- nie przyjmuje `personId`, `Person`, `PersonFact[]`, `MemoryRecord[]`, profilu, preferencji, historii interakcji ani sekretów;
- odrzuca pola spoza schematu zamiast je ignorować;
- ogranicza liczbę i rozmiar evidence;
- uruchamia detektor sekretów i identyfikatorów kontaktowych na `userTask` oraz evidence;
- zapisuje w ledgerze wyłącznie metadane: dostawcę, model, warstwę, liczbę bajtów, liczbę tokenów/Neuronów po odpowiedzi, status polityki — bez promptu i bez odpowiedzi.

#### Uczciwa granica tej ochrony

Jeżeli aplikacja wpisze dane osoby bezpośrednio w `userTask`, technicznie nadal jest to tekst zadania wysyłany do modelu. CF-8 nie udaje, że konstruktor rozpozna każdą daną osobową w dowolnym języku. Zamiast tego:

1. Brain API rozdziela pola zadania od pól osób; dane osoby mają osobny kanał i typy.
2. Zadanie powiązane z rekordem osoby (`person_links`) jest domyślnie klasyfikowane jako zawierające kontekst osoby.
3. Dla zadania powiązanego z osobą zewnętrzny model HTTP nie jest wywoływany.
4. Detektor odrzuca znane aliasy, identyfikatory zewnętrzne, adresy e-mail, telefony, PESEL/identyfikatory i sekrety wykryte w zadaniu przeznaczonym dla modelu.
5. Aplikacja może jawnie oznaczyć zadanie jako `task_internal`, ale nie może obniżyć klasyfikacji zadania powiązanego z osobą ani wyłączyć polityki.
6. Jeżeli zadanie nie może zostać wykonane bez semantycznego użycia profilu przez model, wynik to `blocked_person_context_external_model`, a nie obejście.

Innymi słowy: **profil nie wchodzi do promptu wcale**. Lokalne reguły mogą użyć profilu do wyboru ograniczeń lub decyzji deterministycznej, ale nie zamieniają go w tekst dla modelu.

### 1.7. Audyty egress

Migracja CF-8a dodaje tabelę operacyjną `egress_events`; nie zastępuje ona hash-chained `audit_logs`, tylko przechowuje zmienne rozliczenie po obowiązkowym wpisie przed połączeniem.

```sql
CREATE TABLE egress_events (
  id TEXT PRIMARY KEY,
  organization_id TEXT,
  audit_seq INTEGER NOT NULL,
  egress_class TEXT NOT NULL CHECK (egress_class IN ('source_read','model_call','web_push')),
  destination_id TEXT NOT NULL,
  destination_host TEXT NOT NULL,
  method TEXT NOT NULL,
  purpose TEXT NOT NULL,
  actor_type TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  application_id TEXT,
  mission_id TEXT,
  step_id TEXT,
  policy_decision_id TEXT,
  request_bytes INTEGER NOT NULL DEFAULT 0,
  response_bytes INTEGER,
  http_status INTEGER,
  outcome TEXT NOT NULL CHECK (outcome IN ('authorized','blocked','completed','failed')),
  error_code TEXT,
  latency_ms INTEGER,
  created_at TEXT NOT NULL,
  completed_at TEXT
);
CREATE INDEX egress_events_org_time_idx
  ON egress_events (organization_id, created_at DESC);
CREATE INDEX egress_events_class_time_idx
  ON egress_events (egress_class, created_at DESC);
```

Metadane wpisu `audit_logs` mają zamkniętą listę pól: `egress_id`, klasa, `destination_id`, host, metoda, rozmiar żądania, cel (`purpose`), identyfikatory misji/kroku, identyfikator decyzji polityki. **Nie wolno** zapisywać:

- pełnego URL-a, ścieżki ani query (query może zawierać zapytanie, SPARQL albo dane);
- ciała żądania ani odpowiedzi;
- nagłówków;
- sekretów i tokenów;
- pełnego endpointu push — wyłącznie host;
- promptu, jego treści ani skrótu umożliwiającego ataki słownikowe na krótkie prompty;
- faktów o osobach.

Koszt jest jawny: wpis audytowy przed każdym wyjściem dokłada zapisy D1 i może ograniczyć liczbę pobrań. To cena dowodu. CF-8a ma dodać liczniki egress per klasa i odmowę po wyczerpaniu budżetu zapisu, zamiast po cichu pomijać audyt.

### 1.8. Test statyczny i brak telemetrii

Test statyczny jest częścią bramki wdrożeniowej, a nie poradą:

- przeszukuje AST TypeScript w `apps/cloudflare/src` i odrzuca wywołania globalnego `fetch`, `globalThis.fetch`, aliasy fetcha, `WebSocket`, `EventSource`, `XMLHttpRequest` i `sendBeacon` poza `src/egress.ts`;
- sprawdza, że `src/egress.ts` nie eksportuje ogólnego `fetch(url, init)`;
- sprawdza allowlistę zależności i brak pakietów analytics/telemetry/error-reporting firm trzecich;
- sprawdza `wrangler.toml`: brak niezatwierdzonych bindingów usług zewnętrznych i brak sekretów w vars;
- skanuje kod pod kątem konstrukcji URL-i modeli poza rejestrem oraz bezpośrednich odwołań do endpointów providerów poza adapterami i rejestrem;
- testuje, że odpowiedź Brain API nie zawiera pól sekretów, promptów, pełnych endpointów push ani danych innej organizacji.

Brak telemetrii oznacza także brak zewnętrznego crash reportingu. Błędy są zapisywane lokalnie w D1/audycie w formie kodów i metadanych, a log platformowy nie może zawierać ciał żądań, promptów ani faktów o osobach.

---

## 2. Uczenie się o ludziach — lokalna pamięć osób

### 2.1. Zasady

1. **Organizacja jest absolutną granicą.** Każdy rekord osoby, fakt, preferencja i interakcja ma `organization_id`; każde zapytanie wymaga go w predykacie. Nie istnieje zapytanie globalne po osobach.
2. **Aplikacja nie jest organizacją.** Aplikacja jest aktorem wewnątrz jednej organizacji. Osoba może mieć różne identyfikatory zewnętrzne w różnych aplikacjach tej samej organizacji, ale identyfikatory nie łączą organizacji.
3. **Korekta jawna jest silniejsza niż inferencja.** Jawna korekta zamyka poprzednią wartość jako `superseded`; inferencja nigdy nie nadpisuje faktu jawnego.
4. **Inferencja jest kandydatem, nie faktem.** Ma status `candidate`, niższą pewność, termin przeglądu i nie może dotyczyć kategorii wrażliwych.
5. **Dane wrażliwe tylko z jawnego podania.** Zdrowie, genetyka, biometria, pochodzenie rasowe/etniczne, poglądy polityczne, religia/przekonania, przynależność związkowa, życie seksualne/orientacja, dane karne, precyzyjna lokalizacja, szczegółowe finanse osobiste i poświadczenia nie powstają z inferencji, wyniku misji, publicznego profilu ani feedbacku o zachowaniu.
6. **Minimalizacja.** Interakcje zapisują ustrukturyzowane zdarzenia i kody wyników. Surowe transkrypcje, pełne prompty i pełne odpowiedzi nie są domyślną pamięcią o osobie.
7. **Każdy fakt ma provenance.** Bez źródła, czasu i pewności fakt nie może zostać zapisany jako aktywny.
8. **Usunięcie jest prawdziwym usunięciem**, a nie ukryciem w UI. Szczegóły w §2.7.
9. **Brak biometrii i rozpoznawania twarzy.** CF-8 nie tworzy szablonów biometrycznych i nie identyfikuje osób ze zdjęć.
10. **Brak uczenia między organizacjami na danych ludzi.** Globalne poprawki mogą wejść wyłącznie jako zmiany kodu operatora i syntetyczne przypadki regresyjne, nigdy jako eksport profili lub faktów.

### 2.2. Szkic migracji osób

CF-7 używa migracji `0008`. CF-8 rozdziela migracje według podplastrów:

- `0009_egress_apps.sql` — CF-8a: `egress_events`, rejestr aplikacji i powiązanie kluczy z aplikacją;
- `0010_brain_tasks_memory.sql` — CF-8b: zadania Brain, feedback, pamięć organizacyjna i decyzje;
- `0011_people.sql` — CF-8c: osoby, identyfikatory, fakty, preferencje, interakcje i tombstony usunięć.

Szkic `0011_people.sql`:

```sql
CREATE TABLE persons (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active','archived','deletion_pending')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX persons_org_idx ON persons (organization_id, updated_at DESC);

CREATE TABLE person_external_ids (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  application_id TEXT NOT NULL,
  person_id TEXT NOT NULL REFERENCES persons (id) ON DELETE CASCADE,
  external_ref TEXT NOT NULL,
  is_primary INTEGER NOT NULL DEFAULT 0 CHECK (is_primary IN (0,1)),
  created_at TEXT NOT NULL,
  UNIQUE (organization_id, application_id, external_ref)
);
CREATE INDEX person_external_ids_person_idx
  ON person_external_ids (organization_id, person_id);

CREATE TABLE person_aliases (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  person_id TEXT NOT NULL REFERENCES persons (id) ON DELETE CASCADE,
  alias TEXT NOT NULL,
  alias_kind TEXT NOT NULL CHECK (alias_kind IN ('name','nickname','handle','other')),
  source_kind TEXT NOT NULL,
  source_ref TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (organization_id, person_id, alias_kind, alias)
);

CREATE TABLE person_facts (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  person_id TEXT NOT NULL REFERENCES persons (id) ON DELETE CASCADE,
  category TEXT NOT NULL,
  predicate TEXT NOT NULL,
  value_json TEXT NOT NULL,
  normalized_value TEXT NOT NULL DEFAULT '',
  sensitivity TEXT NOT NULL DEFAULT 'standard'
    CHECK (sensitivity IN ('standard','sensitive')),
  assertion_state TEXT NOT NULL
    CHECK (assertion_state IN ('asserted','candidate','contested')),
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active','superseded','deleted')),
  confidence REAL NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
  source_kind TEXT NOT NULL CHECK (source_kind IN (
    'explicit_statement','explicit_correction','application_event',
    'mission_outcome','feedback','inference','import'
  )),
  source_application_id TEXT,
  source_actor_id TEXT,
  source_ref TEXT,
  source_event_id TEXT,
  evidence_json TEXT NOT NULL DEFAULT '[]',
  observed_at TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  valid_from TEXT,
  valid_to TEXT,
  review_after TEXT,
  superseded_by TEXT REFERENCES person_facts (id),
  inference_method TEXT,
  inference_version TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX person_facts_current_idx
  ON person_facts (organization_id, person_id, predicate, status, recorded_at DESC);
CREATE INDEX person_facts_source_event_idx
  ON person_facts (organization_id, source_event_id);

CREATE TABLE person_preferences (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  person_id TEXT NOT NULL REFERENCES persons (id) ON DELETE CASCADE,
  preference_key TEXT NOT NULL,
  value_json TEXT NOT NULL,
  is_explicit INTEGER NOT NULL CHECK (is_explicit IN (0,1)),
  confidence REAL NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
  source_kind TEXT NOT NULL,
  source_application_id TEXT,
  source_ref TEXT,
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active','superseded','deleted')),
  superseded_by TEXT REFERENCES person_preferences (id),
  observed_at TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  review_after TEXT
);
CREATE UNIQUE INDEX person_preferences_one_active_idx
  ON person_preferences (organization_id, person_id, preference_key)
  WHERE status = 'active';

CREATE TABLE person_interactions (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  person_id TEXT NOT NULL REFERENCES persons (id) ON DELETE CASCADE,
  application_id TEXT,
  api_key_id TEXT,
  event_type TEXT NOT NULL,
  related_type TEXT,
  related_id TEXT,
  details_json TEXT NOT NULL DEFAULT '{}',
  source_kind TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  recorded_at TEXT NOT NULL
);
CREATE INDEX person_interactions_person_time_idx
  ON person_interactions (organization_id, person_id, occurred_at DESC);

CREATE TABLE person_deletion_tombstones (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  application_id TEXT NOT NULL,
  external_ref_hmac TEXT NOT NULL,
  deleted_at TEXT NOT NULL,
  suppress_until TEXT NOT NULL,
  UNIQUE (organization_id, application_id, external_ref_hmac)
);

CREATE TABLE person_export_requests (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  person_id TEXT NOT NULL,
  requested_by_application_id TEXT,
  requested_by_key_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('completed','failed')),
  record_counts_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
```

`person_export_requests` nie przechowuje kopii eksportu. Eksport jest generowany w odpowiedzi i nie tworzy drugiej, trwałej kopii profilu.

### 2.3. Kategorie, źródła i pewność

Pewność nie jest „wiarą modelu”. Jest regułą provenance:

| Źródło | Maks. pewność początkowa | Stan | Reguły |
|---|---:|---|---|
| `explicit_correction` od uprawnionej aplikacji z identyfikatorem zdarzenia użytkownika | 1,00 | `asserted` | zamyka poprzednią wartość tego predykatu jako `superseded`; wymaga capability aplikacji do przekazywania korekt użytkownika |
| `explicit_statement` | 0,95 | `asserted` | jawne podanie wartości; jedyne źródło dozwolone dla kategorii wrażliwych |
| `application_event` | 0,80 | `asserted` albo `contested` | zdarzenie wytworzone przez aplikację, np. potwierdzony wybór w jej interfejsie; nie jest automatycznie wypowiedzią użytkownika |
| `mission_outcome` | 0,65 | `asserted` tylko dla faktów publicznych/zawodowych z claimem i cytowaniem | wynik misji nie może utworzyć faktu wrażliwego; sprzeczny claim tworzy `contested` |
| `feedback` | 0,60 | `asserted` dla wyniku zadania, `candidate` dla wniosku o osobie | feedback aplikacji jest twierdzeniem aplikacji, dopóki nie ma niezależnego potwierdzenia |
| `inference` | 0,49 | zawsze `candidate` | tylko kategorie niewrażliwe; ma metodę, wersję i `review_after`; nie nadpisuje faktów |
| `import` | 0,70 | zależnie od mapowania | import jest jawny i audytowany; nie omija reguł kategorii wrażliwych |

Dodatkowe reguły:

- sprzeczne aktywne fakty o tym samym predykacie nie są po cichu uśredniane: nowszy fakt jawny zastępuje starszy, a sprzeczność źródeł niejawnym tworzy stan `contested` i oba provenance zostają widoczne;
- preferencja wywnioskowana z jednego zdarzenia nie staje się aktywna; wymaga powtarzalnych, niezależnych obserwacji albo jawnego potwierdzenia;
- preferencje jawne mają `is_explicit=1` i wygrywają z inferencjami;
- fakt o relacji między osobami nadal należy do jednej organizacji i musi wskazywać obie osoby tej samej organizacji; nie wolno utworzyć relacji do osoby z innej organizacji;
- identyfikacja osób opiera się najpierw na `(application_id, external_ref)`. Dopasowanie po nazwie jest wyłącznie propozycją duplikatu dla operatora/aplikacji, nigdy automatycznym scaleniem;
- scalanie osób jest osobną, audytowaną operacją i nie jest częścią MVP CF-8c, jeśli nie ma jawnego żądania aplikacji.

### 2.4. Skąd mózg uczy się o osobie

Dozwolone wejścia:

1. **Jawne utworzenie i korekta przez Brain API** — najwyższy priorytet.
2. **Zdarzenia aplikacji** — np. aplikacja zgłasza potwierdzony wybór języka, strefy czasowej lub kanału kontaktu; zdarzenie ma własny identyfikator i czas.
3. **Wyniki misji** — tylko ustrukturyzowane findings/claims z CF-7, powiązane z osobą przez `person_links` zadania. Narracja modelu bez claimu nie tworzy faktu.
4. **Feedback o rzeczywistym wyniku** — może potwierdzić, obalić albo zaktualizować wcześniejszy wniosek; patrz §3.5.
5. **Inferencje lokalne** — reguły deterministyczne liczone w Workerze na interakcjach, np. wielokrotnie wybierany krótki format odpowiedzi tworzy kandydującą preferencję `communication.detail=low`.

Inferencja nie może zostać wykonana przez zewnętrzny model na podstawie profilu, bo wymagałoby to wysłania profilu. Model zewnętrzny może przetwarzać bieżące, nieosobowe zadanie; nie dostaje historii osoby jako danych wejściowych do „wymyślenia” faktu.

### 2.5. Lokalny broker kontekstu osoby

CF-8c dodaje wewnętrzny `PersonalContextBroker`, który nie jest endpointem sieciowym i nie zwraca obiektu do adaptera modelu:

```ts
interface LocalPersonalContext {
  personId: string;
  organizationId: string;
  factsForPurpose(purpose: PurposeCode): readonly PersonFact[];
  preference(key: string): PersonPreference | null;
  constraints(): readonly DecisionConstraint[];
}
```

Zastosowania lokalne:

- deterministyczny planner wybiera szablon, język odpowiedzi i ograniczenia;
- Guardian sprawdza, czy działanie jest zgodne z jawną preferencją lub zakazem;
- CEO/findings ranking używa jawnych priorytetów osoby bez wysyłania ich do modelu;
- `POST /v1/brain/decide` dla zarejestrowanych typów decyzji używa faktów lokalnie według reguł;
- system odrzuca zadanie modelu, jeżeli do poprawnego wykonania wymagałoby profilu.

#### Workers AI i kontekst osoby

Domyślna polityka to `people_context_to_models: none`, także dla Workers AI.

Po osobnej decyzji organizacji można włączyć wyłącznie **zminimalizowany kontekst preferencji** dla Workers AI:

- dozwolone są tylko wyliczeniowe preferencje, np. język, poziom szczegółowości, format, strefa czasowa zaokrąglona do nazwy strefy, preferowany kanał;
- zabronione są imię i nazwisko, aliasy, identyfikatory, kontakt, fakty biograficzne, relacje, zdrowie/finanse/poglądy i historia interakcji;
- identyfikatory zastępuje się stałym tokenem roli, np. `[PERSON_1]`, ale dokumentacja i odpowiedź provenance nazywają to **pseudonimizacją/minimalizacją**, nie pełną anonimizacją: unikalny zestaw preferencji nadal może dotyczyć jednej osoby;
- zewnętrzne modele HTTP (Meta Model API i każdy przyszły dostawca) nie dostają tego kontekstu w żadnej konfiguracji CF-8;
- jeżeli zadanie wymaga faktów o osobie, a nie tylko preferencji, Workers AI również nie jest wywoływany; praca pozostaje deterministyczna albo kończy się `insufficient_data`/`blocked_person_context`.

### 2.6. Dostęp, eksport i retencja

- Dostęp do osób jest możliwy wyłącznie przy scope `brain:people:read` albo `brain:people:write` oraz organizacji klucza.
- Sam scope nie odblokowuje kategorii wrażliwych. Klucz/aplikacja musi mieć osobno ustawioną, pozapasmową zdolność `people_sensitive_access=true`; domyślnie jest `false`. Odczyt wrażliwy jest dodatkowo audytowany kodem akcji `brain.person.sensitive_read`.
- Zapis faktu wrażliwego wymaga `source_kind='explicit_statement'` albo kwalifikowanej `explicit_correction`; inne źródła zwracają `422 sensitive_fact_requires_explicit_source`.
- Eksport `GET /v1/brain/people/{id}/export` zwraca osobę, identyfikatory, fakty aktywne i historyczne, preferencje oraz interakcje wyłącznie z organizacji klucza. Eksport jest audytowany liczbami rekordów, bez kopiowania ich do audytu.
- Retencja jest konfigurowana per kategoria i organizacja. Kandydatury inferencji mają obowiązkowy `review_after`; po terminie bez potwierdzenia przechodzą do usunięcia przez zadanie porządkowe. Interakcje mają krótszą retencję niż jawne fakty, o ile właściciel nie ustali inaczej.
- Zadania porządkowe działają lokalnie na istniejącym cronie CF; nie wysyłają raportów na zewnątrz.

### 2.7. Usunięcie osoby

`DELETE /v1/brain/people/{id}` przy `brain:people:write`:

1. w jednej operacji oznacza osobę jako `deletion_pending` i blokuje nowe uczenie;
2. twardo usuwa identyfikatory, aliasy, fakty, preferencje i interakcje tej osoby;
3. usuwa albo anonimizuje powiązania w zadaniach Brain, które nie muszą być zachowane dla rozliczenia błędu; jeżeli rekord zadania musi zostać ze względów audytowych, zostaje wyłącznie identyfikator zadania i kod wyniku, bez danych osoby;
4. zapisuje audyt `brain.person.deleted` z liczbami usuniętych rekordów, bez wartości;
5. zapisuje tombstone jako HMAC identyfikatora zewnętrznego w obrębie organizacji i aplikacji, aby przypadkowy ponowny import tej samej osoby był odrzucany do końca okresu supresji. Tombstone nie zawiera imienia ani surowego `external_ref`;
6. zwraca status i liczby rekordów. Ponowne usunięcie jest idempotentne.

Usunięcie nie usuwa hash-chained wpisu audytowego mówiącego, że usunięcie nastąpiło. Wpis nie zawiera danych osoby. To rozróżnienie trzeba pokazać w API i dokumentacji prywatności.

---

## 3. Brain API dla aplikacji właściciela

### 3.1. Tenant, aplikacja i klucz — rekomendowany model

**Rekomendacja: jedna zewnętrzna aplikacja / jedna granica zaufania = osobna organizacja; w jej obrębie osobny byt aplikacji i jeden lub więcej kluczy.**

To jest bezpieczniejszy wariant niż wiele aplikacji w jednej organizacji, ponieważ cała edycja CF już egzekwuje izolację predykatami `organization_id`: misje, watch, alerty, push, pamięć, audyt i limity mają ten kontekst. Osobna organizacja daje izolację konstrukcyjną, a nie tylko obietnicę filtrowania po `application_id`.

Zasady:

- `organization_id` oznacza granicę danych i zaufania;
- `application_id` oznacza aktora technicznego wewnątrz tej granicy;
- klucz należy do dokładnie jednej aplikacji i jednej organizacji;
- aplikacja nie może zmienić organizacji żądaniem, nagłówkiem ani polem JSON;
- jeżeli jedna aplikacja obsługuje wielu niezależnych klientów końcowych, każdy klient musi mieć osobną organizację. Sama aplikacja nie jest tenantem;
- jeżeli właściciel świadomie chce współdzielonej pamięci kilku własnych aplikacji, umieszcza je w jednej organizacji i akceptuje, że jest to jedna granica zaufania. Nie ma „prawie izolacji” w obrębie organizacji;
- klucze istniejące przed CF-8 dostają migracyjny rekord aplikacji `legacy` w swojej organizacji, ale nie uzyskują scope Brain automatycznie.

Szkic dodatku w migracji `0009_egress_apps.sql`:

```sql
CREATE TABLE brain_applications (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  people_sensitive_access INTEGER NOT NULL DEFAULT 0 CHECK (people_sensitive_access IN (0,1)),
  can_assert_user_corrections INTEGER NOT NULL DEFAULT 0
    CHECK (can_assert_user_corrections IN (0,1)),
  tasks_daily_limit INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (organization_id, name)
);

ALTER TABLE api_keys ADD COLUMN application_id TEXT REFERENCES brain_applications (id);
CREATE INDEX api_keys_application_idx ON api_keys (application_id);
```

Wyłączenie aplikacji natychmiast wyłącza jej klucze na ścieżce Brain, analogicznie do reguły aplikacji integracyjnej z monolitu.

### 3.2. Zakresy dostępu

CF-8 używa zakresów zgodnych z istniejącą konwencją CF:

| Scope | Powierzchnia |
|---|---|
| `brain:tasks:write` | utworzenie zadania Brain |
| `brain:tasks:read` | odczyt zadania, statusu i wyniku |
| `brain:feedback:write` | zgłoszenie rzeczywistego wyniku i korekty wyniku |
| `brain:memory:read` | odczyt pamięci organizacyjnej z provenance |
| `brain:memory:write` | jawne zaproponowanie rekordu pamięci organizacyjnej (od CF-8b, jako propozycja, nie automatyczny fakt globalny) |
| `brain:people:read` | odczyt osób, faktów, preferencji i eksportu |
| `brain:people:write` | tworzenie, korekty, zapis preferencji i usunięcie osoby |
| `brain:decide:write` | utworzenie i zapis decyzji Brain (CF-8c) |

Scope jest konieczny, ale niewystarczający: serwer zawsze dokłada `organization_id` klucza, status aplikacji, limity, kategorię danych i politykę modelu.

### 3.3. Wspólny format odpowiedzi i provenance

Każda odpowiedź Brain ma:

```json
{
  "contract": "radar-brain/1",
  "request_id": "uuid",
  "data": {},
  "provenance": {
    "organization_id": "org-id",
    "application_id": "app-id",
    "sources": [],
    "generated_by": [],
    "verification": { "status": "not_applicable" }
  },
  "budget": {
    "workflow_steps": { "state": "within_budget" },
    "model_neurons": { "state": "not_used" }
  }
}
```

Reguły provenance:

- każdy claim wyniku wskazuje finding/evidence albo jawnie mówi `unverified`;
- każdy fakt o osobie zwraca własne `source_kind`, źródło, czasy, pewność i stan;
- odpowiedź zadania wskazuje szablon i wersję, agentów, modele albo `model: none`, decyzję polityki, status weryfikacji i identyfikatory claimów;
- odpowiedź nie zawiera promptu, sekretu, danych innej organizacji ani identyfikatorów obiektów cudzej organizacji;
- błędy używają istniejącego kształtu `{ error: { code, message } }`, a dla Brain dodatkowo `request_id` poza danymi wrażliwymi.

Wersjonowanie: ścieżka pozostaje `/v1`, pole `contract` ma wartość `radar-brain/1`. Zmiany łamiące wymagają `/v2/brain`; zmiany addytywne mogą pozostać w v1. Zadanie zapisuje wersję kontraktu, szablonu i kontraktów agentów, więc wynik jest odtwarzalny po późniejszej zmianie konfiguracji.

### 3.4. Zadania — `POST /v1/brain/tasks`

```http
POST /v1/brain/tasks
Authorization: Bearer <key>
Idempotency-Key: <per-key unique value>
Content-Type: application/json
```

```json
{
  "template_key": "company-research",
  "goal": "Zbadać wskazaną firmę i przygotować zweryfikowany raport",
  "input": {
    "subject_ref": "KRS:0000000000",
    "data_class": "public"
  },
  "person_links": [],
  "constraints": {
    "max_workflow_steps": 20,
    "external_models": "policy_default"
  }
}
```

Zachowanie:

1. walidacja schematu i scope `brain:tasks:write`;
2. organizacja i aplikacja pochodzą wyłącznie z klucza;
3. idempotencja ma przestrzeń per klucz, jak CF-2 i audyt Etapu 8: ten sam klucz i nagłówek zwraca zapisany wynik utworzenia, inny klucz tworzy własne zadanie;
4. serwer tworzy rekord `brain_tasks`, a następnie misję CF-2/CF-7 z zamrożonym szablonem i wersją;
5. planner dostaje tylko pola dopuszczone przez kontrakt szablonu; pola osób nie trafiają do inputu modelu;
6. odpowiedź początkowa to `202` albo `201` ze statusem zadania i linkiem wewnętrznym API do odczytu, bez obietnicy czasu wykonania.

Szkic tabeli:

```sql
CREATE TABLE brain_tasks (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  application_id TEXT NOT NULL,
  api_key_id TEXT NOT NULL,
  mission_id TEXT UNIQUE,
  contract_version TEXT NOT NULL DEFAULT 'radar-brain/1',
  template_key TEXT NOT NULL,
  template_version INTEGER NOT NULL,
  goal TEXT NOT NULL,
  input_json TEXT NOT NULL,
  input_data_class TEXT NOT NULL,
  person_links_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL,
  result_json TEXT,
  error_code TEXT,
  idempotency_key TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  finished_at TEXT,
  UNIQUE (organization_id, api_key_id, idempotency_key)
);
```

#### Odczyt wyniku

- `GET /v1/brain/tasks/{id}` — status, kroki w formie bezpiecznego podsumowania, findings i claimy z cytowaniami, werdykt weryfikacji, błędy jako kody, zużycie budżetów.
- `GET /v1/brain/tasks?status=&limit=&cursor=` — lista wyłącznie własnej organizacji.
- Obiekt cudzej organizacji zwraca `404`, nie `403`, aby nie potwierdzać istnienia.
- Wynik bez claimów nie może zostać oznaczony jako zweryfikowany; reguła kompletności raportu z CF-7 pozostaje w mocy.

### 3.5. Feedback — `POST /v1/brain/feedback`

Feedback zamyka pętlę uczenia na rzeczywistych wynikach, ale nie jest automatycznie prawdą.

```json
{
  "task_id": "task-id",
  "outcome": "failure",
  "outcome_code": "report_missing_registry_fact",
  "actual_result": {
    "verified_claim_ids": ["claim-id"],
    "rejected_claim_ids": []
  },
  "person_updates": [],
  "observed_at": "2026-12-15T00:00:00Z",
  "idempotency_key": "feedback-id"
}
```

Reguły:

- scope `brain:feedback:write`; zadanie musi należeć do organizacji klucza;
- feedback zapisuje się jako zdarzenie z aplikacją i kluczem jako provenance;
- sukces/faktyczne potwierdzenie może utworzyć `experiences` CF-7;
- porażka może utworzyć albo zaktualizować Failure Memory po klasyfikacji błędu, ale jedna obserwacja nie zmienia strategii;
- scorecardy są przeliczane wsadowo, a propozycja uczenia nadal przechodzi bramki CF-7: dowody, test/backtest, approval, wersjonowanie i rollback;
- feedback nie może zmienić budżetu, polityki modelu, scope, reguły egress ani progu bezpieczeństwa;
- `person_updates` nie tworzy faktów wrażliwych i nie może użyć źródła wyższego niż `feedback`; korekta użytkownika wymaga dedykowanego endpointu korekty z §3.6;
- aplikacja o niskiej wiarygodności nie może „zagłosować” wyniku na zweryfikowany. Status `verified` wymaga claimu/evidence albo jawnej korekty uprawnionego aktora.

### 3.6. Ludzie — endpointy

| Endpoint | Scope | Znaczenie |
|---|---|---|
| `POST /v1/brain/people` | `brain:people:write` | tworzy osobę i co najmniej jeden identyfikator aplikacji |
| `GET /v1/brain/people/{id}` | `brain:people:read` | profil bez kategorii wrażliwych, chyba że aplikacja ma osobną zdolność |
| `GET /v1/brain/people?external_ref=` | `brain:people:read` | wyszukanie wyłącznie w obrębie aplikacji i organizacji klucza |
| `PATCH /v1/brain/people/{id}` | `brain:people:write` | jawna aktualizacja pól podstawowych; nie edytuje faktów wstecz |
| `POST /v1/brain/people/{id}/facts` | `brain:people:write` | dodaje fakt z obowiązkowym provenance |
| `GET /v1/brain/people/{id}/facts?status=&category=` | `brain:people:read` | fakty z provenance, pewnością i stanem |
| `POST /v1/brain/people/{id}/corrections` | `brain:people:write` | tworzy nowy fakt korygujący i zamyka poprzedni jako `superseded` |
| `POST /v1/brain/people/{id}/preferences` | `brain:people:write` | dodaje preferencję jawną albo propozycję preferencji zgodnie ze źródłem |
| `GET /v1/brain/people/{id}/export` | `brain:people:read` | pełny eksport własnej organizacji |
| `DELETE /v1/brain/people/{id}` | `brain:people:write` | twarde usunięcie według §2.7 |

`POST /people` nie przyjmuje `organization_id`. Jeżeli przekaże inne, serwer odrzuca żądanie jako błąd schematu zamiast je ignorować — to zapobiega cichym próbom wyboru tenanta.

Fakt w odpowiedzi zawsze ma:

```json
{
  "id": "fact-id",
  "category": "professional",
  "predicate": "works_at",
  "value": { "organization_name": "Example" },
  "confidence": 0.65,
  "assertion_state": "asserted",
  "status": "active",
  "provenance": {
    "source_kind": "mission_outcome",
    "source_ref": "claim-id",
    "observed_at": "...",
    "recorded_at": "..."
  }
}
```

### 3.7. Pamięć organizacyjna — `GET /v1/brain/memory`

Pamięć organizacyjna jest odrębna od profili osób. Zawiera ustalenia, decyzje, reguły robocze i doświadczenia organizacji z CF-7, ale nie jest wspólną pamięcią wszystkich aplikacji właściciela, jeżeli aplikacje mają osobne organizacje.

```sql
CREATE TABLE brain_memories (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  subject_key TEXT NOT NULL,
  content_json TEXT NOT NULL,
  confidence REAL NOT NULL,
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active','superseded','contested','stale','deleted')),
  source_kind TEXT NOT NULL,
  source_application_id TEXT,
  source_ref TEXT,
  evidence_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  review_after TEXT,
  superseded_by TEXT REFERENCES brain_memories (id),
  UNIQUE (organization_id, kind, subject_key)
);
```

`GET /v1/brain/memory?kind=&subject_key=&limit=&cursor=` zwraca wyłącznie rekordy organizacji klucza, z provenance i statusem. Rekord `contested` nie jest prezentowany jako ustalony fakt. Rekord `stale` nie wpływa na decyzje do rewalidacji.

`POST /v1/brain/memory` (CF-8b, scope `brain:memory:write`) tworzy **propozycję** pamięci, nie automatyczny fakt. Promocja do `active` wymaga reguły źródła: jawny zapis uprawnionej aplikacji, zweryfikowany wynik zadania albo proces uczenia CF-7. Pamięć globalna między organizacjami nie istnieje w CF-8.

### 3.8. Decyzje — `POST /v1/brain/decide` (opcjonalnie, CF-8c)

Decyzja jest wartościowa tylko jako kontrolowana funkcja kontrolna, nie jako ogólny oracle. Rekomendacja: wdrożyć dopiero w CF-8c i wyłącznie dla zarejestrowanych typów:

- `task_route` — wybór szablonu i warstwy na podstawie budżetu, ryzyka i klasyfikacji danych;
- `fact_precedence` — wybór obowiązującego faktu według provenance i reguł z §2.3;
- `memory_retrieval` — wybór rekordów pamięci dopuszczonych do lokalnej decyzji;
- `notification_priority` — priorytet powiadomienia na podstawie jawnych preferencji i severity, bez wysyłania preferencji do modelu.

Każda decyzja:

- przyjmuje `decision_type`, ustrukturyzowane opcje i odniesienia do dowodów z tej samej organizacji;
- zwraca `decision`, `abstained`, kody uzasadnienia, użyte reguły, pewność/brak danych i `trace_id`;
- zapisuje się w `brain_decisions` wraz z wersją reguł i informacją, czy model był użyty;
- **nie wykonuje działania**. Wykonanie nadal wymaga osobnego zadania, approval i bramek CF-7;
- odmawia albo wstrzymuje się (`abstained=true`) przy sprzecznych dowodach, braku danych lub konieczności użycia profilu przez zewnętrzny model;
- nie obsługuje arbitralnych decyzji prawnych, medycznych, finansowych ani kadrowych jako autorytatywny decydent.

```sql
CREATE TABLE brain_decisions (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  application_id TEXT NOT NULL,
  decision_type TEXT NOT NULL,
  request_json TEXT NOT NULL,
  decision_json TEXT,
  rationale_codes_json TEXT NOT NULL DEFAULT '[]',
  evidence_json TEXT NOT NULL DEFAULT '[]',
  confidence REAL,
  abstained INTEGER NOT NULL DEFAULT 0 CHECK (abstained IN (0,1)),
  model_used INTEGER NOT NULL DEFAULT 0 CHECK (model_used IN (0,1)),
  rules_version TEXT NOT NULL,
  trace_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);
```

Jeżeli właściciel chce najpierw mniejszego zakresu, `decide` można odłożyć bez blokowania zadań, feedbacku, pamięci i ludzi. Nie należy natomiast dodawać ogólnego endpointu `ask`, który omijałby kontrakty zadań.

### 3.9. Limity i wspólne budżety

Brain API nie tworzy osobnej puli platformy. Obowiązują jednocześnie:

- limit zapytań per klucz z CF-1/CF-2 (Durable Object);
- dzienny limit zadań per aplikacja (`tasks_daily_limit`) i limit aktywnych zadań;
- account-globalny budżet kroków Workflows CF-2/CF-7;
- budżet Neuronów per warstwa CF-7;
- budżety providerów, w szczególności GitHub;
- budżet operacji Queues CF-6, jeżeli wynik generuje push;
- wspólna pula zapisów D1. Wpisy egress i audytu są częścią kosztu, nie darmowym dodatkiem.

Rezerwacja budżetu następuje przed startem zadania. Odpowiedź przy odmowie zawiera kod (`step_budget_exhausted`, `ai_budget_exhausted`, `application_task_quota_exceeded`) i czas resetu, jeżeli jest znany. Ponieważ pula kroków i Neuronów jest kontowa, jedna organizacja nie ma gwarancji dostępności przy obciążeniu przez inną; CF-8 stosuje limity per aplikacja/organizacja jako mechanizm sprawiedliwości, ale nie nazywa ich gwarancją SLA.

### 3.10. Brak callbacków i eksportów inicjowanych przez serwer

CF-8 nie dodaje:

- webhooków Brain;
- callback URL z zadania;
- automatycznego eksportu do R2 publicznej, Dysku, e-maila ani innej aplikacji;
- synchronizacji profili między organizacjami;
- endpointu „prześlij pamięć gdzieś”.

Aplikacja odpytuje status i wynik. Jeżeli w przyszłości właściciel zechce powiadomień, dozwoloną drogą jest istniejący Web Push o ogólnym zdarzeniu albo osobna decyzja projektowa — nie dowolny webhook z danymi.

---

## 4. „Mini ASI” — uczciwy zakres techniczny

„Mini ASI” może pozostać wewnętrzną nazwą ambicji, ale nie jest technicznym opisem systemu. CF-7 + CF-8 realnie dadzą:

### Będzie umiał

- przyjmować zadania od wielu aplikacji przez jedno, wersjonowane API;
- planować pracę i dzielić ją między wyspecjalizowanych agentów w piramidzie;
- pobierać dane z zarejestrowanych źródeł i cytować evidence;
- weryfikować wyniki innym agentem, regułami deterministycznymi i Guardianem;
- pamiętać ustalenia organizacji, wyniki, błędy i strategie z provenance;
- uczyć się na błędach przez Failure Memory, anty-powtórkę i przypadki regresyjne;
- uczyć się na rzeczywistych wynikach przez feedback, doświadczenia i scorecardy;
- proponować zmiany strategii wyłącznie przez test/backtest, approval, wersjonowanie i rollback;
- uczyć się ograniczonych, jawnie pozyskanych faktów i preferencji o ludziach w obrębie jednej organizacji;
- używać lokalnego kontekstu człowieka w decyzjach deterministycznych bez wysyłania profilu do modelu;
- odmawiać, wstrzymywać się i zgłaszać brak danych zamiast wymyślać wynik;
- działać w twardych budżetach darmowego Cloudflare i rozliczać każde wyjście sieciowe.

### Nie będzie

- ogólną, otwartą inteligencją ani dowodem ASI/AGI;
- świadomym podmiotem;
- systemem, który samodzielnie ustala własne cele, zdobywa zasoby, utrzymuje własne działanie albo rozszerza uprawnienia;
- systemem uczącym się dowolnej rzeczy z dowolnych danych: wejścia są kontraktowe, klasyfikowane i audytowane;
- systemem, który wysyła pamięć lub profile ludzi do modeli, innych aplikacji, analityki czy Internetu;
- wykonawcą działań zewnętrznych bez approval i bramek;
- gwarantem prawdy: model może się mylić, źródła mogą być sprzeczne, a system ma obowiązek pokazać pewność i provenance;
- pamięcią wspólną wszystkich aplikacji, jeżeli właściciel wybierze rekomendowaną izolację organizacjami;
- nieograniczonym „mózgiem” na Free: limitem są m.in. 3 000 kroków Workflows dziennie, 10 000 Neuronów Workers AI dziennie na konto i 100 000 zapisów D1 dziennie.

Poprawne zdanie produktowe brzmi: **„lokalny, wieloagentowy mózg operacyjny dla aplikacji właściciela, z pamięcią, weryfikacją i kontrolowanym uczeniem”**. Nie należy obiecywać ASI jako właściwości technicznej.

---

## 5. Plan budowy CF-8a..CF-8c

Każdy podplaster wymaga regresji wszystkich wcześniejszych testów CF, typechecka i — tam, gdzie zmienia się konfiguracja — walidacji `wrangler deploy --dry-run`. Żaden podplaster nie kończy się samym „działa u mnie”: dowodem są testy Miniflare i statyczne opisane poniżej.

### CF-8a — Egress Fortress

**Cel:** jedno wyjście sieciowe i dowód zakazu przekazywania danych, zanim Brain API zwiększy powierzchnię.

**Zakres:**

1. migracja `0009_egress_apps.sql`: `egress_events`, `brain_applications`, `api_keys.application_id`;
2. `src/egress.ts`: rejestr destynacji, trzy typowane operacje, audyt przed siecią, limity i rozliczenie;
3. refaktor `safeFetch()` tak, aby adaptery providerów korzystały z `fetchSourceRead()`; zachowanie odpowiedzi i SSRF pozostaje co najmniej tak silne jak po audycie CF;
4. refaktor `sendPushMessage()` tak, aby jedyne połączenie push przechodziło przez `sendWebPush()`;
5. logiczna brama dla bindingu Workers AI i przyszłych wywołań HTTP modeli CF-7;
6. test statyczny AST/zależności/bindingów i rejestr zakazanych klas wyjścia.

**Testy Miniflare i statyczne:**

- krok misji próbuje pobrać `https://evil.example/steal` — brak połączenia z fixturem docelowym, typowana odmowa i wpis `egress.blocked`;
- dozwolone źródło fixture odpowiada przy GET; próba POST do tego samego hosta jest zablokowana przed siecią;
- wywołujący nie może dodać `Authorization`, cookie ani własnego body do `source_read`;
- redirect źródła na host spoza klasy albo na prywatny adres jest zablokowany na kolejnym hopie;
- model fake: dokładny model i payload przechodzą; inny model, przeterminowana decyzja polityki albo payload z polem `person` kończy się odmową bez wywołania adaptera;
- push: gateway wysyła wyłącznie do endpointu subskrypcji tej samej organizacji; podmieniony `subscriptionId` cudzej organizacji nie wysyła;
- skan statyczny znajduje zero bezpośrednich `fetch()` poza `egress.ts`;
- audyt egress zawiera host, klasę, metodę i rozmiar, a nie zawiera query, promptu, ciała, sekretu ani pełnego endpointu push;
- brak pakietów i endpointów telemetrycznych w skanie zależności oraz konfiguracji.

**Kryterium wyjścia:** jeżeli jakikolwiek dotychczasowy provider lub push potrafi wykonać połączenie poza bramą, CF-8a nie jest ukończona.

### CF-8b — Brain Core: aplikacje, zadania, feedback i pamięć

**Cel:** aplikacje mogą bezpiecznie korzystać z piramidy i zamykać pętlę wyniku.

**Zakres:**

1. migracja `0010_brain_tasks_memory.sql`: `brain_tasks`, `brain_feedback`, `brain_memories`, wstępna tabela `brain_decisions` tylko, jeżeli `decide` wejdzie już w tym zakresie;
2. rozpoznawanie aplikacji z klucza i natychmiastowe wyłączanie kluczy wyłączonej aplikacji;
3. endpointy zadań, wyniku, feedbacku i pamięci z §3;
4. integracja z misjami CF-2 i findingami/Failure Memory/experiences CF-7;
5. limity per aplikacja, rezerwacje budżetów i wspólny format provenance;
6. brak callbacków i brak eksportu inicjowanego przez serwer.

**Testy Miniflare:**

- utworzenie zadania jest idempotentne per klucz; ten sam nagłówek innego klucza tworzy osobne zadanie;
- aplikacja A i B w tej samej organizacji widzą aktora poprawnie, ale klucz organizacji C dostaje `404` dla zadania A;
- wynik zawiera claimy i provenance; wynik bez claimów nie jest `verified`;
- feedback porażki tworzy Failure Memory/experience, ale nie zmienia aktywnej strategii bez procesu CF-7;
- feedback sukcesu nie może oznaczyć niezweryfikowanego claimu jako zweryfikowanego bez evidence;
- feedback z cudzym `task_id` zwraca `404` i nie zapisuje uczenia;
- propozycja pamięci nie staje się aktywna bez reguły promocji;
- wyczerpanie limitu zadań aplikacji i budżetu kroków zwraca typową odmowę przed utworzeniem misji;
- wyłączona aplikacja dostaje odmowę mimo ważnego formalnie klucza;
- odpowiedź zadania nie zawiera promptu, sekretu, danych osoby ani danych innej organizacji.

**Kryterium wyjścia:** Brain API nie ma żadnej ścieżki, w której feedback albo pamięć omija provenance, organizację lub bramki uczenia CF-7.

### CF-8c — Ludzie, lokalny kontekst i decyzje

**Cel:** kontrolowane uczenie o ludziach i lokalne użycie kontekstu bez wysyłania profili do modeli.

**Zakres:**

1. migracja `0011_people.sql` według §2.2;
2. endpointy osób, faktów, korekt, preferencji, eksportu i usunięcia;
3. reguły źródeł, pewności, kategorii wrażliwych, kandydatur inferencji i supresji po usunięciu;
4. `PersonalContextBroker` i polityka kontekstu modeli: domyślnie `none`, opcjonalnie wyłącznie zminimalizowane preferencje dla Workers AI;
5. opcjonalny `POST /v1/brain/decide` tylko dla zarejestrowanych typów decyzji;
6. zadania retencji i wygaszania kandydatur inferencji na istniejącym cronie.

**Testy Miniflare:**

- jawna korekta zamyka poprzedni fakt jako `superseded`, a inferencja nie może go nadpisać;
- inferencja ma pewność ≤0,49 i status `candidate`; kategoria wrażliwa ze źródła `inference`, `mission_outcome` albo `feedback` jest odrzucana;
- fakt wrażliwy z jawnego źródła przechodzi tylko przy zdolności aplikacji; bez niej odpowiedź odczytu go nie ujawnia;
- dwie organizacje z tym samym `external_ref` mają rozłączne profile; klucz jednej nie widzi faktów, preferencji, interakcji ani eksportu drugiej;
- dwie aplikacje w jednej organizacji są rozróżnialne w provenance, ale nie tworzą osobnych tenantów;
- eksport zawiera wyłącznie rekordy osoby z organizacji klucza i jest audytowany liczbami;
- usunięcie kasuje fakty, preferencje, aliasy, identyfikatory i interakcje; ponowny import tego samego identyfikatora w okresie supresji jest odrzucany; audyt usunięcia nie zawiera wartości;
- fake adapter modelu otrzymuje payload bez imienia, aliasów, faktów i preferencji osoby; zadanie powiązane z osobą nie wywołuje zewnętrznego modelu HTTP;
- przy włączonej polityce Workers AI kontekst zawiera wyłącznie dozwolone preferencje wyliczeniowe i jest oznaczony jako zminimalizowany, a nie w pełni anonimowy;
- `decide` zwraca ślad reguł i `abstained=true` przy sprzecznych faktach; decyzja nie wykonuje żadnego działania;
- próba użycia usuniętej osoby w nowym zadaniu zwraca typowy błąd i nie odtwarza profilu.

**Kryterium wyjścia:** nie istnieje testowana ścieżka, w której profil osoby trafia do modelu, innej organizacji, audytu egress, pusha albo odpowiedzi dla nieuprawnionej aplikacji.

---

## 6. Ryzyka, ograniczenia i decyzje właściciela

### 6.1. Decyzja rekomendowana: organizacja jako granica aplikacji

| Wariant | Zalety | Koszt / ryzyko | Ocena |
|---|---|---|---|
| **Osobna organizacja dla każdej aplikacji / granicy zaufania** | najsilniejsza izolacja już obecna w kodzie; osobne profile, pamięć, audyt i limity; błąd filtra po aplikacji nie miesza danych klientów | więcej organizacji i kluczy; brak automatycznej wspólnej pamięci między aplikacjami | **rekomendowany** |
| Jedna organizacja, wiele aplikacji i kluczy | wygodna wspólna pamięć właściciela; jeden zestaw osób i wiedzy | aplikacje współdzielą ludzi i pamięć; izolacja zależy od dodatkowych filtrów `application_id`; kompromitacja jednego klucza ma większy zasięg | dopuszczalny tylko, gdy właściciel świadomie chce jednej granicy zaufania |

Jeżeli aplikacje są produktami dla różnych klientów, wariant drugi jest niewystarczający nawet przy osobnych kluczach. Klucz identyfikuje aktora, ale organizacja jest tenantem.

### 6.2. Decyzje wymagane przed budową

1. **Granica tenanta:** potwierdzić regułę „aplikacja / klient = osobna organizacja” albo świadomie wybrać wspólną organizację dla nazwanych aplikacji właściciela.
2. **Kontekst osoby do Workers AI:** domyślnie `none`. Czy kiedykolwiek włączać zminimalizowane preferencje? Projekt zaleca pozostawić `none` do osobnego testu prywatności i decyzji organizacji.
3. **Zewnętrzne modele:** które modele i klasy zadań mogą być używane po politykach CF-7 oraz czy operator ma wymagane warunki/DPA dostawcy. Brak decyzji oznacza wyłącznie Workers AI w granicach polityki albo tryb deterministyczny.
4. **Kategorie wrażliwe:** domyślnie wyłączone. Włączenie wymaga celu, podstawy prawnej, retencji i decyzji, które aplikacje mają `people_sensitive_access`.
5. **Retencja:** okresy dla interakcji, kandydatur inferencji, faktów, zadań i egress events. Bez decyzji CF-8c stosuje krótką retencję interakcji i obowiązkowy przegląd inferencji, ale nie zgaduje okresów prawnych.
6. **Rola prawna i RODO/GDPR:** właściciel musi ustalić, czy jest administratorem czy podmiotem przetwarzającym dla każdej aplikacji, oraz podstawy przetwarzania i procedury praw osób. Projekt techniczny nie zastępuje tej decyzji.
7. **Decide w MVP:** zadania + feedback + pamięć wystarczą na CF-8b. `decide` jest przydatny, ale opcjonalny i powinien wejść dopiero z zamkniętą listą typów decyzji.
8. **Budżety:** limity zadań per aplikacja i reguły sprawiedliwości przy wspólnej puli konta. Bez limitów jedna aplikacja może wyczerpać darmowe kroki i Neurony pozostałym.

### 6.3. Ryzyka techniczne

- **Typy TypeScript nie są granicą runtime.** Dlatego konstruktory ładunków, walidacja schematów, skan AST i testy odmów są obowiązkowe; samo pole `containsPersonContext: false` niczego nie dowodzi.
- **Audyty egress zwiększają zużycie D1.** Przy intensywnym watch może to być istotna część 100 000 zapisów dziennie. CF-8a musi raportować koszt i egzekwować budżety, a nie pomijać wpisy.
- **Prompt injection pozostaje ryzykiem.** Brama ogranicza destynacje i dane, ale nie czyni treści źródła bezpieczną instrukcją. Kontrakty CF-7, Guardian i walidacja schematów nadal są konieczne.
- **Anonimizacja pojedynczej osoby jest słaba.** Zastąpienie imienia tokenem nie usuwa identyfikowalności zestawu faktów. Dlatego fakty nie są wysyłane, a preferencje są domyślnie wyłączone.
- **Feedback może zatruwać pamięć.** Aplikacja może zgłaszać fałszywe wyniki. Provenance, limity pewności, wymóg evidence i bramki uczenia ograniczają skutki, ale nie eliminują potrzeby zaufania do aplikacji.
- **D1 i Workers AI są usługami Cloudflare.** „Lokalne” w tym dokumencie znaczy lokalne dla organizacji i kodu RADAR, nie obliczenia wyłącznie na urządzeniu użytkownika ani niezależność od dostawcy infrastruktury.
- **Brak DNS pinningu w Workers.** Reguły URL i ręczne przekierowania zmniejszają ryzyko SSRF, ale nie odtwarzają w pełni guarda z Node.
- **Usunięcie a kopie operacyjne platformy.** CF-8 twardo usuwa rekordy aplikacyjne i blokuje ich ponowne użycie; harmonogram kopii zapasowych dostawcy infrastruktury jest poza kontrolą kodu Workera i musi zostać opisany w polityce prywatności właściciela.

---

## 7. Kryteria akceptacji całego CF-8

CF-8 można nazwać ukończonym dopiero, gdy wszystkie poniższe zdania mają dowód w teście albo w kodzie:

1. W `apps/cloudflare/src` nie ma produkcyjnego wywołania sieciowego poza `src/egress.ts`.
2. Nie istnieje klasa egress dla webhooka, analityki, callbacku ani ogólnego HTTP.
3. Każde dozwolone i zablokowane wyjście ma wpis audytowy utworzony przed próbą połączenia; wpis nie zawiera treści.
4. `ModelTaskPayload` nie może przyjąć profilu, faktu, preferencji, historii interakcji ani sekretu; zadanie powiązane z osobą nie wywołuje zewnętrznego modelu.
5. Web Push zawiera wyłącznie ogólny, zaszyfrowany komunikat zdarzenia.
6. Każde zapytanie Brain filtruje po organizacji klucza; obiekty cudze zwracają `404`.
7. Aplikacja jest rozróżnialna od organizacji i klucza, a wyłączenie aplikacji działa natychmiast na ścieżce Brain.
8. Feedback zmienia Failure Memory, doświadczenia i scorecardy, ale nie omija bramek uczenia ani nie zmienia polityk.
9. Jawna korekta zawsze wygrywa z inferencją; inferencja nigdy nie tworzy faktu wrażliwego.
10. Usunięcie osoby usuwa jej fakty, preferencje, aliasy, identyfikatory i interakcje oraz blokuje cichy ponowny import.
11. Odpowiedzi Brain mają provenance, a niezweryfikowany wynik nie jest oznaczony jako zweryfikowany.
12. Dokumentacja i UI nazywają system „mózgiem operacyjnym”, a nie dowodem ASI/AGI.

---

## 8. Kolejność decyzji i budowy

1. Właściciel potwierdza model tenanta z §6.1.
2. CF-8a zamyka egress przed dodaniem nowych powierzchni.
3. CF-8b udostępnia zadania, feedback i pamięć organizacyjną aplikacjom.
4. Właściciel decyduje o wrażliwych kategoriach, retencji i kontekście Workers AI.
5. CF-8c dodaje ludzi, lokalny broker kontekstu i opcjonalne decyzje.
6. Dopiero po testach CF-8c można mówić, że edycja CF realizuje dyrektywę „mózg na API”: nie dlatego, że ma endpoint `/brain`, lecz dlatego, że zadania, pamięć, uczenie i zakaz egress działają razem pod tymi samymi bramkami.
