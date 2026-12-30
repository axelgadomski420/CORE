import { newId, nowIso } from './db.js';
import { validateAgainstSchema } from './core.js';
import { recordCapabilityGap, shapeFromArgs } from './capability-gaps.js';

/**
 * E1 — REJESTR NARZĘDZI v1 (projekt środowiska CORE po bramce
 * CORE, 2026-12-22; migracja 0040). Do E1 narzędzia czatu żyły
 * wyłącznie w kodzie: integracje `core_integrations` plus
 * wewnętrzne `core_account_status` wpisane w src/core.ts —
 * dodanie narzędzia oznaczało przyrost kodu mózgu. Od E1 każde
 * narzędzie czatu ma wiersz w tabeli `tools` z PEŁNYM kontraktem
 * wejścia/wyjścia (JSON Schema), bramką uprawnień per scope,
 * limitem wywołań na dobę i właścicielem, a każde wywołanie
 * czatu przechodzi przez bramkę rejestru (dispatchToolCall
 * wywoływane z executeCoreToolCall w src/core.ts):
 *
 *   1. wpis rejestru jest rozwiązywany dla organizacji
 *      (wpis organizacji wygrywa nad globalnym '*');
 *   2. bramka scope: kontekst wywołującego musi nieść
 *      required_scope wpisu (albo '*', 'admin', 'tools:*').
 *      Brak scope = odrzucenie I wpis w tool_rejections —
 *      zapis logu idzie PRZED zwróceniem odrzucenia, więc
 *      odrzucenie bez wpisu w logu nie istnieje (kryterium
 *      odbioru bramki CORE: „odrzucenie bez wpisu = przyrost
 *      niekompletny");
 *   3. limit dobowy wpisu (daily_call_limit) liczony z księgi
 *      tool_invocations; przekroczenie = odrzucenie logowane
 *      z powodem 'rate_limit';
 *   4. argumenty walidowane PEŁNYM schematem wejścia wpisu
 *      (validateAgainstSchema — ten sam walidator co integracje);
 *   5. dopiero potem handler: 'internal' (kod CORE, bez egress),
 *      'integration' (dotychczasowy executor core_integrations —
 *      zachowanie bez zmian) albo 'registry' (narzędzie dodane
 *      wyłącznie wpisem; handler deterministyczny z tego modułu).
 *
 * Zachowanie wsteczne: wszystkie narzędzia istniejące przed E1
 * mają required_scope 'core:write' — dokładnie ten scope, który
 * trasa czatu i tak wymagała (requireBrain 'core:write'), więc
 * żaden dotychczasowy wywołujący nie traci dostępu. Kontekst
 * bez jawnych scope'ów (ścieżki sesji DO/D1, które autoryzację
 * klucza zrobiły na wejściu trasy) jest traktowany jako
 * niosący 'core:write' — i TYLKO ten scope: narzędzie z innym
 * wymaganym scope na takiej ścieżce jest odrzucane i logowane,
 * nigdy po cichu przepuszczane.
 */

export const GLOBAL_ORG = '*';
/** Scope, który każda autoryzowana tura czatu już dziś niesie —
 * wymagany przez narzędzia sprzed E1 (zero zmiany zachowania). */
export const LEGACY_CHAT_SCOPE = 'core:write';

export interface ToolRegistryRow {
  id: string;
  organization_id: string;
  name: string;
  description: string;
  input_schema_json: string;
  output_schema_json: string;
  required_scope: string;
  daily_call_limit: number | null;
  owner: string;
  handler_kind: 'internal' | 'integration' | 'registry';
  handler_ref: string | null;
  status: string;
  created_at: string;
  updated_at: string;
}

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
  requiredScope: string;
  dailyCallLimit: number | null;
  owner: string;
  handlerKind: ToolRegistryRow['handler_kind'];
  handlerRef: string | null;
}

/** Wspólny schemat wyjścia narzędzi integracyjnych: wynik, który
 * model i trasa czatu widzą po wywołaniu integracji, to rekord
 * core_tool_calls (toolCallDto w src/core.ts) — schemat opisuje
 * dokładnie ten kształt, bez zgadywania odpowiedzi endpointu
 * (ta zależy od usługi właściciela i wraca jako response_excerpt). */
const INTEGRATION_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    id: { type: 'string', description: 'Identyfikator wywołania (core_tool_calls.id)' },
    tool_name: { type: 'string' },
    integration_id: { type: 'string' },
    session_id: { type: ['string', 'null'] },
    params: { type: 'object', description: 'Parametry wywołania po walidacji schematem wejścia' },
    status: { type: 'string', enum: ['pending', 'queued', 'awaiting_approval', 'running', 'completed', 'failed', 'blocked', 'timeout'] },
    http_status: { type: ['integer', 'null'] },
    response_excerpt: { type: ['string', 'null'], description: 'Fragment odpowiedzi endpointu, przycięty do 2000 znaków' },
    error_code: { type: ['string', 'null'] },
    latency_ms: { type: ['number', 'null'] },
    created_at: { type: 'string' },
    updated_at: { type: 'string' },
  },
  required: ['id', 'tool_name', 'status'],
  additionalProperties: false,
};

/**
 * PEŁNE kontrakty KAŻDEGO narzędzia czatu istniejącego przed E1
 * (wymóg bramki CORE: schematy dla każdego, nie tylko nowych).
 * Schematy wejścia presetów są skopiowane 1:1 z migracji, które
 * je zasiały (0014: calendar/crm/telephony; 0035: evidence) —
 * rejestr nie zmienia ich ani o znak; schemat wewnętrznego
 * narzędzia statusu odpowiada jego definicji w buildCoreTools.
 */
export const BUILTIN_TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: 'core_account_status',
    description: 'Read-only: the CORE account status for this organization (active agents, minute pools per call type, add-on packs). No parameters.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    outputSchema: {
      type: 'object',
      properties: {
        tool: { type: 'string', enum: ['core_account_status'] },
        balance: {
          type: 'object',
          description: 'Saldo CORE organizacji (getCoreBalance): aktywni agenci, pule minut per typ połączenia, paczki dodatkowe',
          properties: {
            agents_active: { type: 'integer' },
            minutes_limit_total: { type: 'number' },
            minutes_used_total: { type: 'number' },
          },
        },
      },
      required: ['tool', 'balance'],
      additionalProperties: false,
    },
    requiredScope: LEGACY_CHAT_SCOPE,
    dailyCallLimit: null,
    owner: 'core',
    handlerKind: 'internal',
    handlerRef: 'core_account_status',
  },
  {
    name: 'calendar_events',
    description: 'Pobiera wydarzenia z kanału ICS (adres endpoint_url wskazuje plik .ics albo kanał CalDAV) i zwraca je jako ustrukturyzowaną listę wydarzeń. Tylko odczyt: preset wykonuje wyłącznie GET.',
    inputSchema: { type: 'object', properties: { days_ahead: { type: 'integer', minimum: 1, maximum: 90, description: 'Ile dni w przód listować (informacyjnie — parser zwraca wszystkie wydarzenia z kanału, posortowane)' } }, additionalProperties: false },
    outputSchema: INTEGRATION_OUTPUT_SCHEMA,
    requiredScope: LEGACY_CHAT_SCOPE,
    dailyCallLimit: null,
    owner: 'preset:calendar_ics',
    handlerKind: 'integration',
    handlerRef: null,
  },
  {
    name: 'crm_upsert_contact',
    description: 'Wysyła kontakt do dowolnego CRM przez REST. Mapowanie pól (config.mapping) przemianowuje klucze parametrów na nazwy oczekiwane przez CRM przed wywołaniem; odpowiedź CRM wraca bez zmian.',
    inputSchema: { type: 'object', properties: { name: { type: 'string' }, email: { type: 'string' }, phone: { type: 'string' }, company: { type: 'string' }, note: { type: 'string' } }, additionalProperties: false },
    outputSchema: INTEGRATION_OUTPUT_SCHEMA,
    requiredScope: LEGACY_CHAT_SCOPE,
    dailyCallLimit: null,
    owner: 'preset:crm_generic',
    handlerKind: 'integration',
    handlerRef: null,
  },
  {
    name: 'telephony_call_status',
    description: 'Udostępnia status połączeń mostka telefonicznego (tool_name telephony_call_status — ten sam, który czyta kokpit PWA). Bez danych dostępowych operatora preset pozostaje unconfigured i niczego nie udaje.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    outputSchema: INTEGRATION_OUTPUT_SCHEMA,
    requiredScope: LEGACY_CHAT_SCOPE,
    dailyCallLimit: null,
    owner: 'preset:telephony_status',
    handlerKind: 'integration',
    handlerRef: null,
  },
  {
    name: 'evidence_search',
    description: 'Szukanie dowodowe Tavily: zwraca wyniki z treścią i źródłami (tytuł, URL, ocena trafności, fragment) jako pakiet dowodów z cytowaniami dla zadań Brain i kroków misji EVIDENCE. Endpoint jest stały (config.endpoint_url); wymagana jest tylko NAZWA sekretu Workera z kluczem API. Zapytania nie mogą zawierać danych osobowych — dostawca przechowuje zapytania (strażnik w kroku EVIDENCE blokuje wzorce PESEL/e-mail/telefon).',
    inputSchema: { type: 'object', properties: { query: { type: 'string', minLength: 3, maxLength: 300, description: 'Zapytanie dowodowe (bez danych osobowych)' }, search_depth: { type: 'string', enum: ['basic', 'advanced'], description: 'basic = 1 kredyt, advanced = 2 kredyty' }, max_results: { type: 'integer', minimum: 1, maximum: 10 }, include_answer: { type: 'boolean', description: 'Czy dostawca ma dołączyć syntetyzowaną odpowiedź' } }, required: ['query'], additionalProperties: false },
    outputSchema: INTEGRATION_OUTPUT_SCHEMA,
    requiredScope: LEGACY_CHAT_SCOPE,
    dailyCallLimit: null,
    owner: 'preset:evidence_tavily',
    handlerKind: 'integration',
    handlerRef: null,
  },
  {
    name: 'cloudflare_workers_list',
    description:
      'Stan płaszczyzny deployu Cloudflare w trybie „CORE decyduje — Muse wykonuje" (core_decides_claude_executes): lista Workerów ekosystemu AXUI, które CORE może przygotować do wdrożenia, oraz kolejka paczek deployu z rejestru CORE (oczekujące, zatwierdzone, wykonane, nieudane, odrzucone) z ostatnimi wpisami. CORE NIE trzyma tokenu Cloudflare i nie czyta konta na żywo — żywy stan konta czyta środowisko Muse poświadczeniami z sejfu właściciela. Tylko odczyt własnego rejestru CORE.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    outputSchema: {
      type: 'object',
      properties: {
        tool: { type: 'string', enum: ['cloudflare_workers_list'] },
        execution_mode: { type: 'string', enum: ['core_decides_claude_executes'] },
        executor: { type: 'string', enum: ['claude_environment'] },
        credential_location: { type: 'string' },
        core_holds_cloudflare_token: { type: 'boolean' },
        ecosystem_scripts: { type: 'array', items: { type: 'string' }, description: 'Nazwy Workerów ekosystemu dopuszczone do deployu przez CORE' },
        self_deploy: { type: 'string', enum: ['refused'] },
        queue: {
          type: 'object',
          properties: {
            pending: { type: 'integer' },
            approved: { type: 'integer' },
            executed: { type: 'integer' },
            failed: { type: 'integer' },
            rejected: { type: 'integer' },
          },
        },
        recent: { type: 'array', items: { type: 'object' } },
      },
      required: ['tool', 'execution_mode'],
      additionalProperties: false,
    },
    requiredScope: LEGACY_CHAT_SCOPE,
    dailyCallLimit: 200,
    owner: 'core',
    handlerKind: 'internal',
    handlerRef: 'cloudflare_workers_list',
  },
  {
    name: 'cloudflare_worker_deploy',
    description:
      'Przygotowuje deploy Workera ekosystemu AXUI i PARKUJE go do akceptacji właściciela — wywołanie niczego nie wdraża. Tryb „CORE decyduje — Muse wykonuje": CORE waliduje paczkę (lista dopuszczonych Workerów, limit rozmiaru, obowiązkowa deklaracja verified_build: true, czyli paczka po pełnych testach i typechecku), zapisuje ją w rejestrze i dokłada akceptację do pending_approvals z hashem sha256 treści. Dopiero po akceptacji właściciela środowisko Muse wykonuje deploy naprawdę, poświadczeniami z sejfu właściciela, i zapisuje wynik z powrotem do CORE. Deploy Workera core przez to narzędzie jest zawsze odrzucany (CORE nie wdraża sam siebie z czatu).',
    inputSchema: {
      type: 'object',
      properties: {
        script_name: { type: 'string', minLength: 1, maxLength: 64, description: 'Nazwa Workera z listy ekosystemu (axui-home, concordia, halo, ksef-bridge, legal, lumen, purrepets, saldo, saldo-cron)' },
        script_content: { type: 'string', minLength: 1, maxLength: 900000, description: 'Pełna treść modułu Workera (bundle po buildzie) — dokładnie te bajty zobaczy właściciel przy akceptacji jako hash sha256' },
        verified_build: { type: 'boolean', description: 'Deklaracja wywołującego: paczka przeszła pełną suitę testów i typecheck. Bez wartości true handler odmawia zaparkowania.' },
      },
      required: ['script_name', 'script_content', 'verified_build'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        tool: { type: 'string', enum: ['cloudflare_worker_deploy'] },
        status: { type: 'string', description: 'Status wywołania narzędzia (awaiting_approval po zaparkowaniu; blocked przy odmowie)' },
        approval_id: { type: ['string', 'null'], description: 'Identyfikator zaparkowanej akceptacji w pending_approvals' },
        script_name: { type: 'string' },
        content_sha256: { type: 'string' },
        byte_size: { type: 'integer' },
        execution_mode: { type: 'string', enum: ['core_decides_claude_executes'] },
        error_code: { type: ['string', 'null'] },
      },
      required: ['tool'],
      additionalProperties: false,
    },
    requiredScope: LEGACY_CHAT_SCOPE,
    dailyCallLimit: 20,
    owner: 'core',
    handlerKind: 'internal',
    handlerRef: 'cloudflare_worker_deploy',
  },
  {
    name: 'core_phone_status',
    description:
      'Status numeru AXUI konta tej rozmowy (baza numerów w modelu WhatsApp, rejestr CORE): czy konto ma numer telefonu w rejestrze, jaki to numer (widzi go tylko właściciel konta), jego status (declared = zgłoszony, reachable = osiągalny po połączeniu testowym) i publiczne ID (#…). Tylko odczyt własnego konta.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    outputSchema: {
      type: 'object',
      properties: {
        tool: { type: 'string', enum: ['core_phone_status'] },
        public_id: { type: ['integer', 'null'] },
        phone: { type: ['object', 'null'] },
        hint: { type: 'string' },
      },
      required: ['tool'],
      additionalProperties: false,
    },
    requiredScope: LEGACY_CHAT_SCOPE,
    dailyCallLimit: null,
    owner: 'core',
    handlerKind: 'internal',
    handlerRef: 'core_phone_status',
  },
  {
    name: 'core_call_me',
    description:
      'CORE dzwoni na numer AXUI właściciela tego konta (połączenie w aplikacji, WebRTC — nie przez sieć GSM). Używaj, gdy użytkownik mówi „zadzwoń do mnie". Po odebraniu użytkownik rozmawia głosowo z CORE w aplikacji; gdy jest nieosiągalny, połączenie zostaje u niego jako nieodebrane z notatką głosową CORE. Bez parametrów.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    outputSchema: {
      type: 'object',
      properties: {
        tool: { type: 'string', enum: ['core_call_me'] },
        call_status: { type: 'string', description: 'ringing | missed | busy | no_signaling albo kod błędu' },
        call_id: { type: ['string', 'null'] },
        message: { type: 'string' },
      },
      required: ['tool'],
      additionalProperties: false,
    },
    requiredScope: LEGACY_CHAT_SCOPE,
    dailyCallLimit: 100,
    owner: 'core',
    handlerKind: 'internal',
    handlerRef: 'core_call_me',
  },
  {
    name: 'core_halo_call_me',
    description:
      'HALO (sekretarka ekosystemu) dzwoni na numer AXUI właściciela tego konta — połączenie w aplikacji, od początku z HALO, nie z CORE. Używaj, gdy użytkownik mówi „niech HALO do mnie zadzwoni" albo gdy sprawa jest sekretarska (wiadomość do oddzwonienia, termin, przypomnienie) i użytkownik chce ją załatwić głosowo z HALO. HALO działa w swoich granicach: tylko sekretarka, z odczytem SALDO tego samego klienta przez CORE. Gdy użytkownik jest nieosiągalny, połączenie zostaje jako nieodebrane z notatką głosową HALO. Bez parametrów.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    outputSchema: {
      type: 'object',
      properties: {
        tool: { type: 'string', enum: ['core_halo_call_me'] },
        call_status: { type: 'string' },
        call_id: { type: ['string', 'null'] },
        message: { type: 'string' },
      },
      required: ['tool'],
      additionalProperties: false,
    },
    requiredScope: LEGACY_CHAT_SCOPE,
    dailyCallLimit: 100,
    owner: 'core',
    handlerKind: 'internal',
    handlerRef: 'core_halo_call_me',
  },
  {
    name: 'core_transfer_to_halo',
    description:
      'Przekierowuje TRWAJĄCĄ rozmowę głosową użytkownika z CORE do HALO — bez rozłączania po stronie użytkownika: CORE zapowiada przekierowanie, a dalszą rozmowę prowadzi HALO swoim głosem jako sekretarka. Używaj, gdy użytkownik w trakcie rozmowy głosowej powie „przekieruj do HALO" albo gdy sprawa okaże się sekretarska (wiadomość do oddzwonienia, termin, przypomnienie) i zaproponujesz przekierowanie, a użytkownik się zgodzi. Parametr reason: krótki powód przekierowania, jeśli padł w rozmowie (zapisuje się w historii połączeń konta). Bez aktywnej rozmowy z CORE narzędzie odmawia — najpierw musi trwać rozmowa.',
    inputSchema: {
      type: 'object',
      properties: {
        reason: { type: 'string', maxLength: 500, description: 'Powód przekierowania, jeśli padł w rozmowie (np. „wiadomość do oddzwonienia", „umówienie terminu")' },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        tool: { type: 'string', enum: ['core_transfer_to_halo'] },
        call_status: { type: 'string' },
        call_id: { type: ['string', 'null'] },
        transferred_to: { type: 'string' },
        message: { type: 'string' },
      },
      required: ['tool'],
      additionalProperties: false,
    },
    requiredScope: LEGACY_CHAT_SCOPE,
    dailyCallLimit: 100,
    owner: 'core',
    handlerKind: 'internal',
    handlerRef: 'core_transfer_to_halo',
  },
  {
    name: 'core_admin_api_usage',
    description:
      'TYLKO WŁAŚCICIEL PO ODBLOKOWANIU PANELU ADMINA (step-up hasłem): prawdziwe zużycie API ekosystemu CORE z tych samych liczników, które pokazuje Panel admina (karta Zużycie API) — per dostawca i per model: wywołania, tokeny wejścia/wyjścia, błędy i odmowy 429 dostawców, procent dziennego darmowego limitu. Parametr period: today | days7 | days30. Parametr provider (opcjonalny): jeden dostawca, np. groq. Parametr model (opcjonalny, wymaga provider): jeden model. Używaj, gdy właściciel pyta „ile zużyłem Groq w tym tygodniu?", „który model zużywa najwięcej?", „czy były dziś 429?". Dla kont bez odblokowanego panelu admina narzędzie nie istnieje w ofercie i handler odmawia wykonania.',
    inputSchema: {
      type: 'object',
      properties: {
        period: { type: 'string', enum: ['today', 'days7', 'days30'], description: 'Okres: dziś, ostatnie 7 dni albo ostatnie 30 dni' },
        provider: { type: 'string', maxLength: 64, description: 'Opcjonalnie: tylko ten dostawca (np. groq, nvidia, gemini, openrouter)' },
        model: { type: 'string', maxLength: 128, description: 'Opcjonalnie (z provider): tylko ten model' },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        tool: { type: 'string', enum: ['core_admin_api_usage'] },
        period: { type: 'string' },
        models_since: { type: ['string', 'null'] },
        totals: { type: 'object' },
        providers: { type: 'array' },
        sms: { type: 'object' },
        phones: { type: 'object' },
      },
      required: ['tool', 'period'],
      additionalProperties: false,
    },
    requiredScope: LEGACY_CHAT_SCOPE,
    dailyCallLimit: 200,
    owner: 'core',
    handlerKind: 'internal',
    handlerRef: 'core_admin_api_usage',
  },
  {
    name: 'core_admin_today',
    description:
      'TYLKO WŁAŚCICIEL PO ODBLOKOWANIU PANELU ADMINA (step-up hasłem): dzisiejszy obraz ekosystemu z tych samych agregatów, które pokazuje Panel admina (Przegląd): konta (wszystkie, nowe dziś, pełne i darmowe), rozmowy dziś i minuty głosowe, zużycie API dziś i błędy 429, paczki deployów czekające na decyzję. Bez parametrów. Używaj, gdy właściciel pyta „co dziś się działo?", „ile mamy kont?", „ile było dziś rozmów?". Dla kont bez odblokowanego panelu admina narzędzie nie istnieje w ofercie i handler odmawia wykonania.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    outputSchema: {
      type: 'object',
      properties: {
        tool: { type: 'string', enum: ['core_admin_today'] },
        accounts: { type: 'object' },
        calls: { type: 'object' },
        api: { type: 'object' },
        deploy_packages_pending: { type: 'object' },
      },
      required: ['tool'],
      additionalProperties: false,
    },
    requiredScope: LEGACY_CHAT_SCOPE,
    dailyCallLimit: 200,
    owner: 'core',
    handlerKind: 'internal',
    handlerRef: 'core_admin_today',
  },
  {
    name: 'evidence_extract',
    description: 'Ekstrakcja pełnej treści strony do markdown przez Firecrawl API v2 (ścieżka /v1 jest wycofana — zwraca 410). Uzupełnia szukanie Tavily: wynik wyszukiwania -> pełna treść do cytowania. Endpoint jest stały (config.endpoint_url); wymagana jest tylko NAZWA sekretu Workera z kluczem API. Pobiera wyłącznie publiczne URL-e.',
    inputSchema: { type: 'object', properties: { url: { type: 'string', minLength: 8, maxLength: 2000, description: 'Publiczny URL strony do pobrania' }, formats: { type: 'array', items: { type: 'string', enum: ['markdown'] }, description: 'Formaty wyjściowe (v1 kroku dowodowego: markdown)' } }, required: ['url'], additionalProperties: false },
    outputSchema: INTEGRATION_OUTPUT_SCHEMA,
    requiredScope: LEGACY_CHAT_SCOPE,
    dailyCallLimit: null,
    owner: 'preset:evidence_firecrawl',
    handlerKind: 'integration',
    handlerRef: null,
  },
];

/** Deterministyczne handlery narzędzi dodanych WYŁĄCZNIE wpisem
 * rejestru (handler_kind 'registry'). Żaden nie wychodzi w sieć
 * i żaden nie niesie skutków ubocznych — v1 rejestru dowodzi
 * mechanizmu (wpis → rozmowa), nie dokłada powierzchni egress. */
export const REGISTRY_HANDLERS: Record<string, (args: Record<string, unknown>) => Record<string, unknown>> = {
  echo: (args) => ({ echo: args['text'] ?? null }),
  core_time: () => ({ now: nowIso() }),
};

export function toolRegistryDto(r: ToolRegistryRow): Record<string, unknown> {
  return {
    id: r.id,
    organization_id: r.organization_id,
    name: r.name,
    description: r.description,
    input_schema: JSON.parse(r.input_schema_json) as unknown,
    output_schema: JSON.parse(r.output_schema_json) as unknown,
    required_scope: r.required_scope,
    daily_call_limit: r.daily_call_limit,
    owner: r.owner,
    handler_kind: r.handler_kind,
    handler_ref: r.handler_ref,
    status: r.status,
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}

async function upsertTool(db: D1Database, organizationId: string, def: ToolDefinition): Promise<void> {
  const now = nowIso();
  await db
    .prepare(
      `INSERT INTO tools (id, organization_id, name, description, input_schema_json, output_schema_json,
         required_scope, daily_call_limit, owner, handler_kind, handler_ref, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)
       ON CONFLICT (organization_id, name) DO UPDATE SET
         description = excluded.description,
         input_schema_json = excluded.input_schema_json,
         output_schema_json = excluded.output_schema_json,
         required_scope = excluded.required_scope,
         daily_call_limit = excluded.daily_call_limit,
         owner = excluded.owner,
         handler_kind = excluded.handler_kind,
         handler_ref = excluded.handler_ref,
         status = 'active',
         updated_at = excluded.updated_at`,
    )
    .bind(
      newId(),
      organizationId,
      def.name,
      def.description,
      JSON.stringify(def.inputSchema),
      JSON.stringify(def.outputSchema),
      def.requiredScope,
      def.dailyCallLimit,
      def.owner,
      def.handlerKind,
      def.handlerRef,
      now,
      now,
    )
    .run();
}

/** Zasiej globalne wpisy narzędzi wbudowanych (idempotentnie;
 * wołane leniwie z resolveTool i z trasy rejestru, żeby rejestr
 * istniał także na bazach, które migrację 0040 przyjęły przed
 * pierwszym wywołaniem narzędzia). */
export async function ensureBuiltinTools(db: D1Database): Promise<void> {
  for (const def of BUILTIN_TOOL_DEFINITIONS) {
    await upsertTool(db, GLOBAL_ORG, def);
  }
}

/** Przepisz integracje organizacji jako wpisy rejestru: każda
 * aktywna integracja dostaje wpis handler_kind 'integration'
 * (handler_ref = id integracji) z PEŁNYM schematem wejścia
 * integracji jako kontraktem. Istniejący wpis (np. presetowy
 * z BUILTIN_TOOL_DEFINITIONS) zachowuje właściciela i opis —
 * synchronizacja uzupełnia tylko handler i schemat, nie kasuje
 * decyzji rejestrujących. */
export async function syncIntegrationTools(db: D1Database, organizationId: string): Promise<void> {
  const { results } = await db
    .prepare("SELECT id, tool_name, description, parameters_json, application_id FROM core_integrations WHERE organization_id = ? AND status = 'active'")
    .bind(organizationId)
    .all<{ id: string; tool_name: string; description: string; parameters_json: string; application_id: string | null }>();
  for (const row of results) {
    const existing = await db
      .prepare('SELECT * FROM tools WHERE organization_id IN (?, ?) AND name = ? ORDER BY organization_id DESC')
      .bind(GLOBAL_ORG, organizationId, row.tool_name)
      .first<ToolRegistryRow>();
    const def: ToolDefinition = {
      name: row.tool_name,
      description: existing?.description || row.description || `Integration ${row.tool_name}`,
      inputSchema: JSON.parse(row.parameters_json) as Record<string, unknown>,
      outputSchema: INTEGRATION_OUTPUT_SCHEMA,
      requiredScope: existing?.required_scope ?? LEGACY_CHAT_SCOPE,
      dailyCallLimit: existing?.daily_call_limit ?? null,
      owner: existing?.owner ?? (row.application_id ?? 'core'),
      handlerKind: 'integration',
      handlerRef: row.id,
    };
    await upsertTool(db, organizationId, def);
  }
}

/** Dodaj narzędzie WYŁĄCZNIE wpisem rejestru (dowód E1): wpis
 * z handler_kind 'registry' działa w rozmowie bez żadnej zmiany
 * kodu mózgu — dispatch rozwiązuje handler po handler_ref. */
export async function registerRegistryTool(
  db: D1Database,
  input: {
    organizationId: string;
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
    outputSchema: Record<string, unknown>;
    requiredScope: string;
    dailyCallLimit?: number | null;
    owner: string;
    handlerRef: string;
  },
): Promise<ToolRegistryRow> {
  if (!(input.handlerRef in REGISTRY_HANDLERS)) {
    throw new Error(`registerRegistryTool: unknown registry handler '${input.handlerRef}' (known: ${Object.keys(REGISTRY_HANDLERS).join(', ')})`);
  }
  await upsertTool(db, input.organizationId, {
    name: input.name,
    description: input.description,
    inputSchema: input.inputSchema,
    outputSchema: input.outputSchema,
    requiredScope: input.requiredScope,
    dailyCallLimit: input.dailyCallLimit ?? null,
    owner: input.owner,
    handlerKind: 'registry',
    handlerRef: input.handlerRef,
  });
  const row = await db
    .prepare('SELECT * FROM tools WHERE organization_id = ? AND name = ?')
    .bind(input.organizationId, input.name)
    .first<ToolRegistryRow>();
  return row!;
}

/** Rozwiąż wpis narzędzia dla organizacji: wpis organizacji
 * wygrywa nad globalnym; brak wpisu = null (wywołujący decyduje:
 * ścieżka czatu degraduje do dawnego zachowania dla integracji
 * jeszcze niezsychronizowanych, patrz executeCoreToolCall). */
export async function resolveTool(db: D1Database, organizationId: string, name: string): Promise<ToolRegistryRow | null> {
  await ensureBuiltinTools(db);
  const own = await db
    .prepare('SELECT * FROM tools WHERE organization_id = ? AND name = ?')
    .bind(organizationId, name)
    .first<ToolRegistryRow>();
  if (own) return own;
  return db
    .prepare('SELECT * FROM tools WHERE organization_id = ? AND name = ?')
    .bind(GLOBAL_ORG, name)
    .first<ToolRegistryRow>();
}

export async function listTools(db: D1Database, organizationId: string): Promise<ToolRegistryRow[]> {
  await ensureBuiltinTools(db);
  await syncIntegrationTools(db, organizationId);
  const { results } = await db
    .prepare("SELECT * FROM tools WHERE organization_id IN (?, ?) AND status = 'active' ORDER BY name ASC")
    .bind(GLOBAL_ORG, organizationId)
    .all<ToolRegistryRow>();
  const byName = new Map<string, ToolRegistryRow>();
  for (const row of results) {
    if (row.organization_id === organizationId || !byName.has(row.name)) byName.set(row.name, row);
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Czy zestaw scope'ów wywołującego spełnia wymagany scope?
 * Przechodzą: dokładne dopasowanie, '*' (pełny klucz), 'admin'
 * oraz wildcard narzędzi 'tools:*'. Nic innego — w szczególności
 * 'core:write' NIE otwiera narzędzia z wymaganym 'tools:<nazwa>'
 * ani odwrotnie. */
export function scopesSatisfy(presented: string[], required: string): boolean {
  return presented.includes(required) || presented.includes('*') || presented.includes('admin') || presented.includes('tools:*');
}

/** ZAPISZ odrzucenie w logu rejestru. Ta funkcja jest wołana
 * PRZED zwróceniem każdego odrzucenia z bramki — kolejność jest
 * częścią kontraktu E1 (odrzucenie bez wpisu = przyrost
 * niekompletny), dlatego dispatch nigdy nie zwraca odrzucenia
 * inną drogą. */
export async function logToolRejection(
  db: D1Database,
  input: {
    organizationId: string;
    toolName: string;
    requiredScope: string | null;
    presentedScopes: string[];
    reason: 'missing_scope' | 'rate_limit' | 'tool_disabled';
    actorId?: string | null;
    sessionId?: string | null;
  },
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO tool_rejections (id, organization_id, tool_name, required_scope, presented_scopes_json, reason, actor_id, session_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(newId(), input.organizationId, input.toolName, input.requiredScope, JSON.stringify(input.presentedScopes), input.reason, input.actorId ?? null, input.sessionId ?? null, nowIso())
    .run();
}

export async function listToolRejections(db: D1Database, organizationId: string, limit = 100): Promise<Record<string, unknown>[]> {
  const { results } = await db
    .prepare('SELECT * FROM tool_rejections WHERE organization_id = ? ORDER BY created_at DESC LIMIT ?')
    .bind(organizationId, Math.min(500, Math.max(1, limit)))
    .all<Record<string, unknown>>();
  return results.map((r) => ({ ...r, presented_scopes: JSON.parse(String(r['presented_scopes_json'] ?? '[]')) as unknown }));
}

async function countInvocationsToday(db: D1Database, organizationId: string, toolName: string): Promise<number> {
  const day = nowIso().slice(0, 10);
  const row = await db
    .prepare("SELECT COUNT(*) AS n FROM tool_invocations WHERE organization_id = ? AND tool_name = ? AND substr(created_at, 1, 10) = ?")
    .bind(organizationId, toolName, day)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

export type ToolDispatchResult =
  | { ok: true; status: string; content: string; fillerPhrase: string | null }
  | { ok: false; status: 'missing_scope' | 'rate_limit' | 'tool_disabled' | 'invalid_params' | 'not_registered'; content: string; fillerPhrase: null };

export interface ToolDispatchHandlers {
  /** Handler narzędzi 'internal' (wstrzykuje src/core.ts —
   * status konta czyta saldo CORE, którego rejestr nie importuje,
   * żeby graf modułów został acykliczny). */
  internal: (name: string, args: Record<string, unknown>) => Promise<{ content: string; status: string }>;
  /** Handler narzędzi 'integration': dotychczasowy executor
   * integracji z src/core.ts (invokeIntegration) — zachowanie
   * bez zmian, rejestr dokłada tylko bramkę przed nim. */
  integration: (tool: ToolRegistryRow, args: Record<string, unknown>) => Promise<{ content: string; status: string; fillerPhrase: string | null }>;
}

/**
 * Bramka + dispatch rejestru dla JEDNEGO wywołania narzędzia.
 * Kolejność jest kontraktowa: scope → limit → schemat → handler,
 * a każde odrzucenie z bramki jest najpierw zapisane w
 * tool_rejections. `presentedScopes === undefined` oznacza
 * ścieżkę sesji po autoryzacji trasy (DO/D1): taka ścieżka niesie
 * wyłącznie LEGACY_CHAT_SCOPE.
 */
export async function dispatchToolCall(
  db: D1Database,
  input: {
    organizationId: string;
    toolName: string;
    args: Record<string, unknown>;
    presentedScopes?: string[];
    actorId?: string | null;
    sessionId?: string | null;
  },
  handlers: ToolDispatchHandlers,
): Promise<ToolDispatchResult> {
  const presented = input.presentedScopes ?? [LEGACY_CHAT_SCOPE];
  const tool = await resolveTool(db, input.organizationId, input.toolName);
  if (!tool) {
    return { ok: false, status: 'not_registered', content: `Tool '${input.toolName}' is not registered for this application in this organization; it was not executed.`, fillerPhrase: null };
  }
  if (tool.status !== 'active') {
    await logToolRejection(db, { organizationId: input.organizationId, toolName: tool.name, requiredScope: tool.required_scope, presentedScopes: presented, reason: 'tool_disabled', actorId: input.actorId, sessionId: input.sessionId });
    return { ok: false, status: 'tool_disabled', content: `Tool '${tool.name}' is disabled in the tool registry; it was not executed.`, fillerPhrase: null };
  }
  if (!scopesSatisfy(presented, tool.required_scope)) {
    await logToolRejection(db, { organizationId: input.organizationId, toolName: tool.name, requiredScope: tool.required_scope, presentedScopes: presented, reason: 'missing_scope', actorId: input.actorId, sessionId: input.sessionId });
    // SKOK 1 (rejestr braków, src/capability-gaps.ts): to samo
    // zdarzenie odrzucenia scope zasila rejestr braków —
    // propozycja niesie kontrakt ISTNIEJĄCEGO narzędzia (pełny
    // schemat wejścia/wyjścia z wpisu rejestru) i kształt
    // argumentów odrzuconego wywołania, bez ich wartości.
    // Odrzucenie mogło znaczyć „scope za wąski" albo „narzędzie
    // powinno istnieć w wariancie dla tego wywołującego" —
    // rozstrzyga właściciel, rejestr tylko liczy. Awaria zapisu
    // braku nigdy nie zmienia wyniku bramki.
    await recordCapabilityGap(db, {
      organizationId: input.organizationId,
      source: 'scope_rejection',
      proposedName: tool.name,
      shape: shapeFromArgs(input.args),
      proposedInputSchema: JSON.parse(tool.input_schema_json) as Record<string, unknown>,
      proposedOutputSchema: JSON.parse(tool.output_schema_json) as Record<string, unknown>,
      actorId: input.actorId,
      sessionId: input.sessionId,
    }).catch(() => undefined);
    return { ok: false, status: 'missing_scope', content: `Tool '${tool.name}' requires scope '${tool.required_scope}', which the caller does not carry; the call was rejected and the rejection was logged.`, fillerPhrase: null };
  }
  if (tool.daily_call_limit !== null) {
    const used = await countInvocationsToday(db, input.organizationId, tool.name);
    if (used >= tool.daily_call_limit) {
      await logToolRejection(db, { organizationId: input.organizationId, toolName: tool.name, requiredScope: tool.required_scope, presentedScopes: presented, reason: 'rate_limit', actorId: input.actorId, sessionId: input.sessionId });
      return { ok: false, status: 'rate_limit', content: `Tool '${tool.name}' reached its registry daily call limit (${tool.daily_call_limit}); the call was rejected and the rejection was logged.`, fillerPhrase: null };
    }
  }
  const schemaErrors = validateAgainstSchema(JSON.parse(tool.input_schema_json) as unknown, input.args);
  if (schemaErrors.length > 0) {
    return { ok: false, status: 'invalid_params', content: `Tool '${tool.name}': parameters failed registry contract validation: ${schemaErrors.join('; ')} The tool was not executed.`, fillerPhrase: null };
  }
  let result: { content: string; status: string; fillerPhrase: string | null };
  if (tool.handler_kind === 'registry') {
    const handler = tool.handler_ref ? REGISTRY_HANDLERS[tool.handler_ref] : undefined;
    if (!handler) {
      return { ok: false, status: 'not_registered', content: `Tool '${tool.name}' names unknown registry handler '${tool.handler_ref ?? ''}'; it was not executed.`, fillerPhrase: null };
    }
    const output = handler(input.args);
    result = { content: JSON.stringify({ tool: tool.name, result: output }), status: 'completed', fillerPhrase: null };
  } else if (tool.handler_kind === 'internal') {
    const inner = await handlers.internal(tool.name, input.args);
    result = { content: inner.content, status: inner.status, fillerPhrase: null };
  } else {
    result = await handlers.integration(tool, input.args);
  }
  await db
    .prepare('INSERT INTO tool_invocations (id, organization_id, tool_name, status, actor_id, session_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(newId(), input.organizationId, tool.name, result.status, input.actorId ?? null, input.sessionId ?? null, nowIso())
    .run();
  return { ok: true, status: result.status, content: result.content, fillerPhrase: result.fillerPhrase };
}
