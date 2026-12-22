import { appendAudit, newId, nowIso } from './db.js';
import { brierBinary } from './forecast.js';
import type { Env } from './providers.js';

/**
 * CF-26 — the MODEL COLLECTIVE (design: docs/MODEL_COLLECTIVE.md).
 *
 * One organism, not a zoo of APIs. This module is the executable
 * registry of the collective and the Router v2 that consults it:
 *
 *  - the registry (MODEL_COLLECTIVE) names every model CORE may
 *    route to, its family of weights, its roles, its license, the
 *    secret it needs (NAME only — values never live here) and its
 *    honest caveats. An unregistered model does not exist for the
 *    router, exactly like the egress registry and the CF-7 policy
 *    gate.
 *  - the foundation is Qwen3-30B-A3B on the Workers AI binding:
 *    configured by the platform itself, with NO external key, so
 *    CORE with zero model secrets still talks and still runs
 *    missions (the emergency floor). Everything else is capacity
 *    and quality ABOVE the floor, never a condition of it.
 *  - Router v2 (planModelRoute) orders candidates per task type:
 *    role table first, then configuration, then the two learning
 *    loops — Failure Memory demotes a model in the domain it
 *    failed in, and calibration capital (settled per-model
 *    forecasts, Brier-scored) promotes models whose predictions
 *    proved out. Verification routes to a DIFFERENT family than
 *    the producer whenever the ladder allows it.
 *
 * This module decides and records; it never connects anywhere.
 * Every call still travels the CF-7 gates and the CF-8 egress
 * fortress through src/models.ts / src/core-models.ts.
 */

export type ModelFamily =
  | 'qwen3'
  | 'gpt-oss'
  | 'deepseek'
  | 'glm'
  | 'kimi'
  | 'muse'
  | 'nemotron'
  | 'gemini'
  | 'gemma'
  | 'llama'
  | 'minimax'
  | 'stepfun'
  | 'poolside'
  | 'inkling'
  | 'starcoder'
  | 'perplexity'
  | 'allam'
  | 'whisper'
  | 'orpheus'
  | 'snowflake'
  | 'gliner'
  | 'cosmos'
  | 'riva'
  | 'bielik'
  | 'qwen-asr'
  | 'qwen-audio'
  | 'wan'
  | 'pllum'
  | 'mmlw'
  | 'mistral'
  | 'eurollm'
  | 'bge'; // rodziny dopisane skanem katalogów 2026-12-18 (0.39.0)
export type CollectiveProvider = 'workers-ai' | 'groq' | 'openrouter' | 'nvidia' | 'gemini' | 'huggingface' | 'qwen';
export type ModelTaskType =
  | 'chat_fast'
  | 'chat_quality'
  | 'mission'
  | 'verify'
  | 'forecast'
  | 'code'
  | 'agent_tools'
  | 'agent_long'
  | 'embed'
  | 'translate'
  | 'safety'
  | 'pii_scan'
  | 'vision'
  | 'documents'
  | 'speech_to_text'
  | 'text_to_speech'
  | 'video_check'
  | 'image_generation'
  | 'realtime_voice';

/** Owner rule 2026-12-16: FREE APIs and free limits only. A route
 * is 'free' when it cannot bill the owner — the Workers AI neuron
 * pool, a verified free-tier provider account (calls past the free
 * limits are rate-limited, never charged), or an OpenRouter
 * `:free` endpoint (the egress fortress refuses paid ids). A
 * 'paid' entry stands DISABLED in this registry until the owner
 * explicitly approves paid use for it — never by default, never
 * retroactively. */
export const FREE_ONLY_RULE = 'zasada darmowych API (właściciel 2026-12-16)';

/** ZAPORA DANYCH PRZED TRENINGIEM (właściciel 2026-12-16): for
 * every provider in this registry, whether its terms allow it to
 * TRAIN on the data we send. Verified against the providers' own
 * terms on 2026-12-16:
 *  - workers-ai: Cloudflare does not train models on customer
 *    data sent to Workers AI. -> no_train
 *  - groq: the GroqCloud Services Agreement contractually bars
 *    Groq from using inputs/outputs for training or fine-tuning
 *    without explicit customer permission. -> no_train
 *  - nvidia: the hosted free endpoints run on API Trial Terms —
 *    NVIDIA may collect prompts to improve its services.
 *    -> may_train
 *  - openrouter: OpenRouter itself does not train, but a `:free`
 *    endpoint is served by an upstream provider whose policy
 *    varies per endpoint and rotates; several free endpoints are
 *    flagged "may train" in OpenRouter's own directory and the
 *    per-endpoint flag for our ids is not verified. -> unknown
 *  - gemini: Google's official pricing page (read 2026-12-16)
 *    states for the Free Tier, in the plan comparison and in
 *    every free model's own table: "Content used to improve our
 *    products: Yes" (the Paid Tier says No). The free Gemini
 *    routes are therefore may_train — consistent with the
 *    owner's earlier conscious acceptance of the Gemini free
 *    tier's data terms. -> may_train
 *  - huggingface: HF itself declares it neither stores nor
 *    trains on Inference Providers request content, BUT since
 *    2026-11-16 that routing runs through OpenRouter partners
 *    whose own policies vary and are not verified per endpoint
 *    (HF's own docs defer to partner policies) — so any future
 *    HF API route is 'unknown' until a ZDR-pinned partner set is
 *    verified. The registry's HF entries today are a WEIGHTS
 *    LIBRARY channel (Hub downloads), which sends no task data
 *    anywhere at all; the 'unknown' class additionally fences
 *    every HF entry off client and people data by construction.
 *    -> unknown
 *  - qwen (Alibaba Model Studio / DashScope, dodany 2026-12-21):
 *    the International Product Terms (§4.48, read 2026-12-21)
 *    state Alibaba Cloud "will not use your Member Content to
 *    develop or improve the models on Model Studio, unless you
 *    separately provide your consent"; the Model Studio privacy
 *    notice says the same in plain words ("will never use your
 *    data for model training"), and the Data Retention Policy
 *    repeats it for business data. That is a contractual
 *    no-training commitment for Alibaba's own models, so the
 *    first-party Qwen routes are 'no_train'. Two honest caveats
 *    that do NOT change the class: prompts/responses are RETAINED
 *    up to 30 days by default (retention is not training; Zero
 *    Data Retention is a per-workspace option), and third-party
 *    models sold through Model Studio carry their own providers'
 *    terms — the registry therefore registers ONLY Alibaba's own
 *    Qwen models under this provider. -> no_train
 * 'unknown' is treated EXACTLY like 'may_train' until verified
 * (owner rule): a may_train/unknown route carries tests only —
 * never client data, never data about people. Router v2 enforces
 * this in planModelRoute via the dataClass input. */
export type TrainingPolicy = 'no_train' | 'may_train' | 'unknown';
export const PROVIDER_TRAINING_POLICY: Record<CollectiveProvider, TrainingPolicy> = {
  'workers-ai': 'no_train',
  groq: 'no_train',
  nvidia: 'may_train',
  openrouter: 'unknown',
  gemini: 'may_train',
  huggingface: 'unknown',
  qwen: 'no_train',
};

export function trainingPolicyOf(entry: CollectiveModelEntry): TrainingPolicy {
  return PROVIDER_TRAINING_POLICY[entry.provider];
}

/** True when the data firewall bars this entry from carrying the
 * given data class: anything that is not public data may only
 * ride a no_train route. */
export function firewallBlocks(entry: CollectiveModelEntry, dataClass: 'public' | 'confidential' | 'people'): boolean {
  if (dataClass === 'public') return false;
  return trainingPolicyOf(entry) !== 'no_train';
}

export interface CollectiveModelEntry {
  key: string;
  family: ModelFamily;
  provider: CollectiveProvider;
  model: string;
  roles: readonly ModelTaskType[];
  license: string;
  /** Secret NAME the Worker needs for this entry, or null when the
   * platform binding itself is the credential (Workers AI). */
  requiresSecret: 'GROQ_API_KEY' | 'OPENROUTER_API_KEY' | 'NVIDIA_API_KEY' | 'GEMINI_API_KEY' | 'HF_TOKEN' | 'DASHSCOPE_API_KEY' | null;
  /** Free/paid classification under FREE_ONLY_RULE. 'paid' entries
   * are never configured and never serve (see disabledReason). */
  access: 'free' | 'paid';
  /** Why a 'paid' entry stands disabled. Required when
   * access === 'paid', absent otherwise. */
  disabledReason?: string;
  contextTokens: number | null;
  /** List-price valuation only (USD per 1M in/out tokens); null
   * when no price is published or the traffic rides the platform
   * neuron pool. Never a billing source. */
  costUsdPer1M: { in: number; out: number } | null;
  /** The always-available foundation entry. Exactly one. */
  base?: boolean;
  /** Reserve capacity (przyrost potwora 2026-12-16): a live,
   * verified entry that no main role table leads with — demoted
   * measured-weak chat models and specialist endpoints whose
   * execution path is registered knowledge, not yet a wired
   * route. Reserve entries stay OUT of the main ROLE_TABLE
   * lists (or at their tails) and are named honestly as such. */
  reserve?: boolean;
  /** Zweryfikowana darmowa pula (przyrost 0.47.0, 2026-12-22):
   * data odczytu konsoli dostawcy, w którym wpis miał WIERSZ
   * Free Quota ze Stop-on-Exhaust ENABLED — jedyna podstawa,
   * na której wpis Alibaby może nosić klasyfikację 'free'.
   * Brak pola = pula niezweryfikowana (wpisy czatu Qwen zdjęte
   * z aktywnych tras właśnie z tego powodu). */
  freeVerifiedAt?: string;
  /** Żywy dowód API (przyrost 0.49.0, 2026-12-22): data, w
   * której identyfikator modelu potwierdził się w ŻYWYM
   * katalogu klucza dostawcy, a kanał dał prawdziwą odpowiedź
   * generatywną — dla wpisów Gemini: lista modeli 200 i próba
   * generateContent 200 kluczem AI Studio właściciela przez
   * konektor custom.google-gemini (źródło i zakres w notach
   * wpisu). To jest warunek przywrócenia z democji 0.48.0
   * („przywrócenie wyłącznie po żywym dowodzie odpowiedzi").
   * Brak pola = wpis bez takiego dowodu. */
  liveVerifiedAt?: string;
  notes: string;
}

export const BASE_MODEL_KEY = 'qwen3.8-27b@workers-ai';
export const BASE_MODEL_ID = '@cf/qwen/qwen3.8-27b';

export const MODEL_COLLECTIVE: readonly CollectiveModelEntry[] = [
  {
    key: BASE_MODEL_KEY,
    family: 'qwen3',
    provider: 'workers-ai',
    model: BASE_MODEL_ID,
    roles: ['chat_fast', 'mission', 'forecast', 'verify'],
    license: 'Apache 2.0',
    requiresSecret: null,
    access: 'free',
    contextTokens: 131_072,
    costUsdPer1M: null,
    base: true,
    notes:
      'PODSTAWA RODZINY (werdykt właściciela 2026-12-15): natywny hosting Workers AI — działa bez żadnego zewnętrznego klucza, w puli neuronów konta. Ten sam model jest poziomem worker piramidy misji i modelem czatu płaszczyzny Workers AI. PODMIANA 2026-12-16 (przyrost piramidy, polecenie właściciela): poprzedni identyfikator podstawy (@cf/qwen/qwen3-30b-a3b-fp8) Cloudflare wycofał z Workers AI (HTTP 410, deprecation 2026-11-20 — pomiar działu lokalizacji), więc podłoga stoi dziś na żywym wariancie tej samej rodziny, @cf/qwen/qwen3.8-27b — jedynym wariancie Qwen, który w sondach lokalizacji realnie odpowiedział na Workers AI (poprawnie, z /no_think). Właściciel 2026-12-16 ustanowił pierwszym darmowym workerem kolektywu Nemotrona 3 Ultra (wpis nemotron-3-ultra@nvidia) — podłoga Workers AI zostaje zerowo-kluczowym trybem awaryjnym, nie głównym workerem.',
  },
  {
    key: 'nemotron-3-ultra@nvidia',
    family: 'nemotron',
    provider: 'nvidia',
    model: 'nvidia/nemotron-3-ultra-550b-a55b',
    roles: ['mission', 'forecast', 'verify', 'chat_quality', 'code', 'agent_tools', 'agent_long'],
    license: 'NVIDIA Open Model License',
    requiresSecret: 'NVIDIA_API_KEY',
    access: 'free',
    contextTokens: null,
    costUsdPer1M: null,
    notes:
      'PIERWSZY DARMOWY WORKER KOLEKTYWU (decyzja właściciela 2026-12-16): najmocniejszy model darmowego katalogu NVIDIA (550B MoE) na kluczu Developer Program właściciela — limit ok. 40 zapytań/min wystarcza na awarie i ciężkie zadania. Zweryfikowany na żywo 2026-12-16 kluczem z sejfu: sonda czatu OK (5,3 s) oraz zadanie log-05 z zapieczętowanego benchmarku CORE rozwiązane poprawnie z dowodem optymalności (14,9 s). Pierwszy kandydat tabel ról dla zadań ciężkich (mission, forecast, verify, chat_quality, code, agent_tools, agent_long); płaszczyzna misji wykonuje dziś wyłącznie tor Workers AI, więc wpis służy płaszczyźnie czatu i planom „any” do czasu adaptera egress w models.ts. UCZCIWE ZASTRZEŻENIE: darmowe endpointy NVIDIA działają na warunkach API Trial (testy i ewaluacja; NVIDIA może zbierać prompty do ulepszania usług) — właściciel podjął decyzję o wgraniu świadomie, a wpis nie niesie danych poufnych (bramki polityk CF-7 bez zmian). ZMIANA GŁOWY 0.53.0 (decyzja właściciela 2026-12-22 20:30): wpis NIE jest już głową chat_quality ani verify — wieczorem 2026-12-22 w żywych turach trybu POTWÓR był próbowany jako pierwszy dwukrotnie i dwukrotnie padł timeoutem (odpowiadał Groq), więc właściciel przesunął go do prognoz: prowadzi dalej forecast, mission i agent_long, w verify stoi drugi jako sędzia pracy głowy (gdy producentem jest gpt-oss-120b), a w chat_quality trzeci jako ciężka rezerwa. Siła modelu bez zmian — zmieniła się rola: z głowy interaktywnej na głęboką prognozę i nadzór asynchroniczny, gdzie czas odpowiedzi nie jest wąskim gardłem.',
  },
  // 'qwq-32b@workers-ai' REMOVED 2026-12-16 (przyrost potwora):
  // the live Workers AI catalog search no longer lists
  // '@cf/qwen/qwq-32b' (checked 2026-12-16 against the account
  // catalog API) — the same withdrawal pattern as Qwen3-30B.
  // The mission pyramid's supervisor tier now rides
  // '@cf/meta/llama-3.3-70b-instruct-fp8-fast' (src/models.ts),
  // whose registry entry is 'llama-3.3-70b@workers-ai' below.
  {
    key: 'gpt-oss-120b@workers-ai',
    family: 'gpt-oss',
    provider: 'workers-ai',
    model: '@cf/openai/gpt-oss-120b',
    roles: ['verify', 'chat_quality', 'mission'],
    license: 'Apache 2.0',
    requiresSecret: null,
    access: 'free',
    contextTokens: 131_072,
    costUsdPer1M: null,
    notes:
      'Zapas rodziny na platformie i poziom coordinator piramidy: inne wagi niż podstawa Qwen, więc z definicji weryfikuje jej pracę innym zestawem wag. Bez klucza.',
  },
  {
    key: 'gpt-oss-120b@groq',
    family: 'gpt-oss',
    provider: 'groq',
    model: 'openai/gpt-oss-120b',
    roles: ['verify', 'chat_quality', 'chat_fast'],
    license: 'Apache 2.0',
    requiresSecret: 'GROQ_API_KEY',
    access: 'free',
    contextTokens: 131_072,
    costUsdPer1M: { in: 0.15, out: 0.6 },
    notes:
      'Zapas rodziny na najszybszej inferencji (model produkcyjny Groq, nie preview). Regulowany poziom rozumowania low/medium/high, natywne function calling. Dostęp: free tier konta właściciela (zweryfikowano na żywo 2026-12-16: wywołanie funkcyjne OK; konto free tier nie billuje — po limitach zwraca 429, nie rachunek). Cena w costUsdPer1M to wyłącznie cennik listowy do wartościowania. GŁOWA OD 0.53.0 (decyzja właściciela 2026-12-22 20:30): pierwszy kandydat tabel chat_quality i verify — ten sam model jest też modelem głównym slotu Groq płaszczyzny czatu (CHAT_MODELS), więc głowa kolektywu i głowa czatu to od teraz jeden model. Awans z pomiaru, nie z katalogu: wieczorem 2026-12-22 to on faktycznie obsłużył tury POTWORA i testy wiedzy po timeoutach Nemotrona 3 Ultra.',
  },
  {
    key: 'gpt-oss-20b@groq',
    family: 'gpt-oss',
    provider: 'groq',
    model: 'openai/gpt-oss-20b',
    roles: ['chat_fast'],
    license: 'Apache 2.0',
    requiresSecret: 'GROQ_API_KEY',
    access: 'free',
    contextTokens: 131_072,
    costUsdPer1M: { in: 0.05, out: 0.2 },
    notes: 'Szybki, tani szczebel zapasu: klasyfikacje i krótkie odpowiedzi, gdy liczy się czas.',
  },
  {
    key: 'qwen3.8-27b@groq',
    family: 'qwen3',
    provider: 'groq',
    model: 'qwen/qwen3.8-27b',
    roles: ['mission', 'chat_quality', 'code', 'chat_fast'],
    license: 'Apache 2.0',
    requiresSecret: 'GROQ_API_KEY',
    access: 'free',
    contextTokens: 131_072,
    costUsdPer1M: { in: 0.29, out: 0.59 },
    notes:
      'PODSTAWA DARMOWA KOLEKTYWU (werdykt właściciela 2026-12-16 po teście porównawczym): worker główny piramidy. W zapieczętowanym benchmarku CORE bench-v1 (25 zadań PL, punktacja deterministyczna) jako jedyny model zrobił 25/25 w protokole i 5/5 w każdej kategorii, śr. 1,4 s/zadanie; wywołania funkcyjne zweryfikowane na żywo na koncie free tier właściciela. Warunek pracy: pacing wywołań Groq (strażnik limitów, src/free-quota.ts) — free tier zjada 429 przy równoległości (15/25 pierwotnych wywołań testu), sekwencyjnie z odstępami zero błędów. PODMIANA 2026-12-16 (przyrost piramidy): poprzedni identyfikator qwen/qwen3-32b zniknął z katalogu konta (404 model_not_found). Podłoga Workers AI tej samej rodziny (wpis bazowy) zostaje zerowo-kluczowym trybem awaryjnym.',
  },
  {
    key: 'qwen3-32b@openrouter',
    family: 'qwen3',
    provider: 'openrouter',
    model: 'qwen/qwen3-32b:free',
    roles: ['chat_quality', 'mission', 'code', 'forecast'],
    license: 'Apache 2.0',
    requiresSecret: 'OPENROUTER_API_KEY',
    access: 'free',
    contextTokens: 131_072,
    costUsdPer1M: { in: 0, out: 0 },
    notes:
      'Darmowy endpoint OpenRouter (zasada właściciela: wyłącznie :free — bramka egress odrzuca płatne identyfikatory). Endpointy :free rotują co kilka tygodni: pojemność bonusowa, nigdy fundament.',
  },
  {
    key: 'qwen3-235b@openrouter',
    family: 'qwen3',
    provider: 'openrouter',
    model: 'qwen/qwen3-235b-a22b:free',
    roles: ['mission', 'forecast', 'verify', 'code'],
    license: 'Apache 2.0',
    requiresSecret: 'OPENROUTER_API_KEY',
    access: 'free',
    contextTokens: 131_072,
    costUsdPer1M: { in: 0, out: 0 },
    notes: 'Sufit mocy rodziny Qwen3 (235B, 22B aktywnych). Tylko :free; rotacja endpointów jak wyżej.',
  },
  {
    key: 'deepseek-r1@openrouter',
    family: 'deepseek',
    provider: 'openrouter',
    model: 'deepseek/deepseek-r1:free',
    roles: ['mission', 'forecast'],
    license: 'MIT',
    requiresSecret: 'OPENROUTER_API_KEY',
    access: 'free',
    contextTokens: 131_072,
    costUsdPer1M: { in: 0, out: 0 },
    notes:
      'Ciężka artyleria rozumowania (matematyka, dowody, głęboka analiza). Dostępność API najcieńsza z czołówki — dlatego rola specjalistyczna, nie podstawa.',
  },
  {
    key: 'glm-4.5-air@openrouter',
    family: 'glm',
    provider: 'openrouter',
    model: 'z-ai/glm-4.5-air:free',
    roles: ['agent_tools', 'mission'],
    license: 'MIT',
    requiresSecret: 'OPENROUTER_API_KEY',
    access: 'free',
    contextTokens: 131_072,
    costUsdPer1M: { in: 0, out: 0 },
    notes: 'Specjalista agentowy/tool-use (106B, 12B aktywnych) na darmowym endpoincie OpenRouter.',
  },
  {
    key: 'kimi-k2@openrouter',
    family: 'kimi',
    provider: 'openrouter',
    model: 'moonshotai/kimi-k2:free',
    roles: ['agent_long', 'agent_tools'],
    license: 'Modified MIT',
    requiresSecret: 'OPENROUTER_API_KEY',
    access: 'free',
    contextTokens: 131_072,
    costUsdPer1M: { in: 0, out: 0 },
    notes:
      'Długie łańcuchy agentowe (1T, 32B aktywnych) — najmocniejsze sekwencje narzędziowe z kolektywu, ale jeden rozmiar i zmodyfikowana licencja: rola specjalistyczna. Dostępność :free rotuje.',
  },
  // ---- Meta Muse przez OpenRouter (przyrost właściciela
  // 2026-12-16 07:16: „i Muse najtańsze dodajcie"). Żywy
  // katalog OpenRouter (441 modeli, pobrany kluczem z sejfu
  // 2026-12-16) niesie rodzinę: muse-ember-1.1:free ($0),
  // muse-ember ($0.10/$0.50 za 1M — najtańszy płatny Muse),
  // muse-glimmer-30b ($0.13/$0.90), muse-spark 1.1–1.3
  // ($1.25/$4.25), muse-wonder ($4.00/$20.00). Do rejestru
  // wchodzą tylko dwa najtańsze szczeble; reszta rodziny jest
  // odnotowana w nocie wpisu płatnego, nie jako osobne wpisy.
  {
    key: 'muse-ember-1.1@openrouter',
    family: 'muse',
    provider: 'openrouter',
    model: 'meta/muse-ember-1.1:free',
    roles: ['chat_fast', 'chat_quality'],
    license: 'Meta Muse Terms',
    requiresSecret: 'OPENROUTER_API_KEY',
    access: 'free',
    contextTokens: 1_048_576,
    costUsdPer1M: { in: 0, out: 0 },
    notes:
      'WPIS HISTORYCZNY (przyrost porządkowy 0.40.0, 2026-12-18): model był ostatnią instancją czatu od decyzji właściciela 2026-12-15 (OpenRouter wyłącznie :free) i zweryfikowano go na żywo 2026-12-16 (HTTP 200, $0, zadanie z monetami rozwiązane po polsku). Rotacja katalogu OpenRouter (skan 0.39.0) usunęła go z oferty :free, a test dymny po paczce kluczy 2026-12-18 potwierdził śmierć trasy: HTTP 404 przy działającym kluczu (nie 401). Przyrost 0.40.0 zdjął identyfikator z adresowania czatu (CHAT_MODELS, biała lista egress, tabele chat_fast/chat_quality); rolę ostatniej instancji przejęły żywe trasy :free — GLM-5.3 (główna) i Gemma 4 31B (lekka). Wpis zostaje w rejestrze jako zapis historyczny; polityka dostawcy unknown = zapora bez zmian.',
  },
  {
    key: 'muse-ember@openrouter',
    family: 'muse',
    provider: 'openrouter',
    model: 'meta/muse-ember',
    roles: ['chat_fast', 'chat_quality'],
    license: 'Meta Muse Terms',
    requiresSecret: 'OPENROUTER_API_KEY',
    access: 'paid',
    disabledReason:
      'Najtańszy płatny Muse w katalogu OpenRouter ($0.10 wejście / $0.50 wyjście za 1M tokenów, katalog 2026-12-16) — stoi wyłączony zasadą darmowych API (właściciel 2026-12-16) do jego wyraźnej decyzji o odblokowaniu płatnych tras.',
    contextTokens: 1_048_576,
    costUsdPer1M: { in: 0.1, out: 0.5 },
    notes:
      'Wpis ewidencyjny najtańszego płatnego szczebla rodziny Muse (pozostałe szczeble z katalogu 2026-12-16, bez osobnych wpisów: Glimmer 30B $0.13/$0.90, Spark 1.1–1.3 $1.25/$4.25, Wonder $4.00/$20.00 za 1M). Nigdy nie konfiguruje się i nigdy nie serwuje: zasada free-only wyłącza go konstrukcyjnie w entryConfigured, a forteca egress i tak odrzuca każdy identyfikator OpenRouter bez końcówki :free — nawet błędna konfiguracja nie może go osiągnąć. Darmowy bliźniak (muse-ember-1.1:free) wyszedł z katalogu OpenRouter przy rotacji :free (potwierdzone 404 w teście dymnym 2026-12-18); rolę ostatniej instancji czatu przejęły żywe trasy :free (GLM-5.3, Gemma 4 31B) — przyrost porządkowy 0.40.0.',
  },
  // ---- OpenRouter: rotacja katalogu :free (skan 2026-12-18,
  // 0.39.0). Żywy katalog (441 modeli) niesie już TYLKO 13
  // identyfikatorów :free — wszystkie dotychczasowe darmowe
  // trasy rejestru (qwen3-32b, qwen3-235b, deepseek-r1,
  // glm-4.5-air, kimi-k2, muse-ember-1.1) ZNIKNĘŁY z katalogu;
  // ich wpisy zostają w rejestrze jako zapis historyczny do
  // osobnego przyrostu porządkowego, a poniższe wpisy są ich
  // zweryfikowanymi następcami. Limity: pula :free konta
  // (50 zap./dobę; 1000/dobę po jednorazowych kredytach $10 —
  // AI-WYCZERPANIE), polityka dostawcy unknown = zapora.
  {
    key: 'glm-5.3@openrouter',
    family: 'glm',
    provider: 'openrouter',
    model: 'z-ai/glm-5.3:free',
    roles: ['mission', 'verify', 'agent_long', 'chat_quality'],
    license: 'MIT',
    requiresSecret: 'OPENROUTER_API_KEY',
    access: 'free',
    contextTokens: 1_048_576,
    costUsdPer1M: { in: 0, out: 0 },
    notes:
      'Skan 2026-12-18: GLM-5.3 (Z.ai) — flagowy model rozumujący z kontekstem 1M — jest na OpenRouter jako :free; to jedyna darmowa trasa wykonawcza do tych wag (bliźniak na Workers AI stoi wyłączony za bramką require_workers_paid). Następca roli po glm-4.5-air, którego :free zniknęło z katalogu. Licencja wag GLM-5.3 License (formuła MIT z klauzulą przeglądu bezpieczeństwa dla MaaS >10 mld USD; plik LICENSE w repo zai-org/GLM-5.3, odczyt 2026-12-18). AKTYWACJA 2026-12-18 (przyrost porządkowy 0.40.0, po paczce kluczy właściciela): sekret OPENROUTER_API_KEY stoi na Workerze, więc wpis wyszedł z rezerwy — jest głównym modelem OpenRouter płaszczyzny czatu (CHAT_MODELS) i zamyka tabelę chat_quality jako ostatnia instancja jakościowa. Pomiar bench-v1 nadal przed nim; tabele misyjne bez zmian.',
  },
  {
    key: 'nemotron-3-ultra@openrouter',
    family: 'nemotron',
    provider: 'openrouter',
    model: 'nvidia/nemotron-3-ultra-550b-a55b:free',
    roles: ['mission', 'verify', 'forecast'],
    license: 'NVIDIA Open Model License',
    requiresSecret: 'OPENROUTER_API_KEY',
    access: 'free',
    contextTokens: 1_000_000,
    costUsdPer1M: { in: 0, out: 0 },
    reserve: true,
    notes:
      'Skan 2026-12-18: najmocniejszy model kolektywu (Nemotron 3 Ultra 550B-A55B, głowa nadzoru przez kanał NVIDIA Trial) ma drugi, darmowy kanał: :free na OpenRouter z kontekstem 1M. Wartość wpisu to redundancja trasy dla sędziego — gdy jeden kanał padnie lub wyczerpie pulę, drugi niesie te same wagi; polityka OpenRouter unknown (zapora) zamiast trialowego may_train kanału NVIDIA. STAN 2026-12-18 (przyrost porządkowy 0.40.0): sekret OPENROUTER_API_KEY stoi na Workerze i identyfikator wszedł do białej listy egress płaszczyzny czatu jako kanał zapasowy, ale wpis ZOSTAJE rezerwą tabel ról — bez pomiaru bench nie wchodzi do tabel misyjnych; kanał NVIDIA Trial pozostaje jego operacyjną drogą.',
  },
  {
    key: 'gemma-4-31b@openrouter',
    family: 'gemma',
    provider: 'openrouter',
    model: 'google/gemma-4-31b-it:free',
    roles: ['chat_fast', 'mission'],
    license: 'Gemma Terms',
    requiresSecret: 'OPENROUTER_API_KEY',
    access: 'free',
    contextTokens: 262_144,
    costUsdPer1M: { in: 0, out: 0 },
    notes:
      'Skan 2026-12-18: Gemma 4 31B (gęsty, multimodalny, kontekst 262k, wywoływanie narzędzi) jako :free — szczebel jakościowy rodziny Gemma powyżej platformowej 26B A4B, na kanale zapasowym. Licencja Gemma Terms. AKTYWACJA 2026-12-18 (przyrost porządkowy 0.40.0, po paczce kluczy właściciela): sekret OPENROUTER_API_KEY stoi na Workerze, więc wpis wyszedł z rezerwy — jest LEKKIM modelem OpenRouter płaszczyzny czatu (CHAT_LIGHT_MODELS: lekkie tury ostatniej instancji nie palą puli flagowca) i zamyka tabelę chat_fast. Pomiar bench-v1 nadal przed nim.',
  },
  // ============================================================
  // PRZYROST POTWORA (właściciel 2026-12-16 05:41: „dodaj więcej
  // LLM, zrób potwora, daj wszystko co się da"): every free model
  // reachable from the vault keys and the free catalogs, each
  // with a role by measured strength or by specialization. One
  // base model (Qwen3.8-27B) — the rest are layers and
  // specialists of the pyramid, never standalone agents. Every
  // id below was verified against a LIVE catalog on 2026-12-16:
  // the Groq account list (11 models), the NVIDIA key's catalog
  // (33 endpoints), the Workers AI account catalog search.
  // ============================================================
  // ---- Gemini (PRZYWRÓCONE 2026-12-22 przyrostem
  // 0.49.0-gemini-wizja; wcześniej: dostawca z przyrostu
  // potwora 2026-12-16, zdemotowany rano 2026-12-22 w 0.48.0
  // za brak choćby jednej potwierdzonej żywej odpowiedzi
  // z poziomu CORE). Właściciel podał klucz Google AI Studio
  // przez sejf Muse i klucz zweryfikowano NA ŻYWO tego
  // samego dnia (konektor custom.google-gemini: lista modeli
  // 200, próba generateContent 200 z odpowiedzią po polsku)
  // — warunek przywrócenia z democji spełniony. Wpisy
  // poniżej to identyfikatory z ŻYWEGO katalogu tego klucza
  // (odczyt 2026-12-22), każdy z liveVerifiedAt. Dawne wpisy
  // (gemini-4-hydrogen, gemini-3.8-flash, gemini-3.6-flash,
  // gemini-3.5-flash-lite jako wyłączony zapis historyczny)
  // wychodzą z rejestru: ich rola głowy piramidy NIE wraca
  // (głową verify/forecast/mission/chat_quality zostaje
  // Nemotron 3 Ultra, decyzja właściciela z 2026-12-22),
  // a historia democji i przywrócenia żyje w gicie i w
  // docs/MODEL_COLLECTIVE.md (rozdz. 20–21). Nowy przydział
  // rodziny jest węższy i uczciwy: (1) WIZJA — gemini-2.5-flash
  // jest jedynym dostawcą wizji CORE (VISION_PROVIDERS);
  // (2) CZAT — ostatni fallback łańcucha, ZA OpenRouter;
  // reszta wpisów to rezerwa rejestrowa bez poprowadzonej
  // trasy. Doprecyzowanie właściciela 2026-12-22 13:09:
  // Gemini pracuje WYŁĄCZNIE wykonawczo, pod głową piramidy
  // (Nemotron 3 Ultra) — zero ról głowy/sędziowskich
  // (verify/forecast/mission/chat_quality) dla całej rodziny,
  // w tabelach ról i w metadanych wpisów. Tryb ciemny jak
  // NVIDIA: wpisy są aktywne (access free), ale bez sekretu
  // GEMINI_API_KEY na Workerze raportują `unconfigured`
  // i drabina je pomija; właściciel podmienił ten sekret na
  // działający klucz AI Studio jeszcze 2026-12-22 (produkcja
  // 0.46.0 widzi dostawcę jako skonfigurowanego), więc po
  // shipie tego przyrostu slot zapala się bez kolejnego
  // kroku właściciela.
  // Zastrzeżenia bez zmian i nazwane: polityka treningu
  // may_train jak cały darmowy Gemini (zapora: bez danych
  // klientów i osób), a API nie raportuje tieru klucza —
  // ryzyko płatnego Tier 1 po stronie konta Google
  // właściciela (auto-upgrade AI Studio odnotowany
  // 2026-12-21) zostaje na widoku; hamulcem wywołań jest
  // twardy stop strażnika free-quota (pas gemini
  // w src/free-quota.ts). ----
  {
    key: 'gemini-2.5-flash@gemini',
    family: 'gemini',
    provider: 'gemini',
    model: 'gemini-2.5-flash',
    roles: ['chat_fast', 'vision'],
    license: 'Google Gemini API Terms (free tier)',
    requiresSecret: 'GEMINI_API_KEY',
    access: 'free',
    liveVerifiedAt: '2026-12-22',
    contextTokens: 1_048_576,
    costUsdPer1M: { in: 0.3, out: 2.5 },
    notes:
      'GŁÓWNY model slotu Gemini po przywróceniu 0.49.0 (2026-12-22): CHAT_MODELS płaszczyzny czatu (ostatni fallback łańcucha, za OpenRouter) i JEDYNY dostawca wizji CORE (VISION_PROVIDERS — model jest multimodalny; to on domyka lukę vision_unconfigured po democji 0.48.0). Weryfikacja na żywo 2026-12-22, konektor custom.google-gemini: identyfikator obecny na liście modeli klucza AI Studio właściciela (GET /v1beta/models = 200), a rodzina potwierdziła generację próbą generateContent = 200 z odpowiedzią po polsku tego samego dnia. Cena to wycena katalogowa Google (wejście $0,30 / wyjście $2,50 za 1M) — wyłącznie wycena, nigdy źródło rozliczeń; ruch jedzie tierem klucza właściciela. Polityka treningu may_train jak cały darmowy Gemini: zapora routera obowiązuje (bez danych klientów i osób). Sekret GEMINI_API_KEY na Workerze właściciel podmienił na ten sam działający klucz AI Studio jeszcze 2026-12-22 (produkcja 0.46.0 raportuje dostawcę jako skonfigurowanego), więc po shipie tego przyrostu wpis jest skonfigurowany od razu; status unconfigured zostaje uczciwą degradacją na wypadek braku sekretu (klucz z sejfu Muse jest jednokierunkowy i sam się nie przepisze).',
  },
  {
    key: 'gemini-2.5-flash-lite@gemini',
    family: 'gemini',
    provider: 'gemini',
    model: 'gemini-2.5-flash-lite',
    roles: ['chat_fast'],
    license: 'Google Gemini API Terms (free tier)',
    requiresSecret: 'GEMINI_API_KEY',
    access: 'free',
    liveVerifiedAt: '2026-12-22',
    contextTokens: 1_048_576,
    costUsdPer1M: { in: 0.1, out: 0.4 },
    notes:
      'LEKKI model slotu Gemini (CHAT_LIGHT_MODELS): lekkie tury ostatniej instancji idą na Flash-Lite, żeby nie palić puli modelu głównego — ta sama ekonomia, co u pozostałych dostawców łańcucha. Weryfikacja na żywo 2026-12-22 (konektor custom.google-gemini): identyfikator na liście modeli klucza AI Studio właściciela (200). Cena katalogowa Google $0,10/$0,40 za 1M — wycena, nie rozliczenie. Polityka may_train jak cała rodzina; status unconfigured do wklejenia GEMINI_API_KEY na Workerze.',
  },
  {
    key: 'gemini-2.5-pro@gemini',
    family: 'gemini',
    provider: 'gemini',
    model: 'gemini-2.5-pro',
    roles: ['vision'],
    license: 'Google Gemini API Terms (free tier)',
    requiresSecret: 'GEMINI_API_KEY',
    access: 'free',
    liveVerifiedAt: '2026-12-22',
    contextTokens: 1_048_576,
    costUsdPer1M: { in: 1.25, out: 10 },
    reserve: true,
    notes:
      'REZERWA WYKONAWCZA rodziny po przywróceniu 0.49.0: najmocniejszy model Gemini z żywego katalogu klucza (weryfikacja 2026-12-22, konektor custom.google-gemini, lista modeli 200) — ale wyłącznie jako zapas wykonawczy (multimodalny: zapasowa wizja i ciężkie tury), NIGDY głowa ani sędzia. Doprecyzowanie właściciela 2026-12-22 13:09 („Tylko ustaw z głową agentów"): Gemini działa wyłącznie POD głową piramidy — role verify/forecast/mission/chat_quality zostają przy Nemotronie 3 Ultra jako pierwszym kandydacie, w tabelach i w metadanych wpisów; żaden wpis Gemini nie nosi roli głowy. Płaszczyzna czatu woła wyłącznie model główny slotu i model lekki, więc wpis jest wiedzą routingu na przyszły przyrost, nie poprowadzoną trasą. Cena katalogowa Google $1,25/$10,00 za 1M — wycena, nie rozliczenie. Polityka may_train jak cała rodzina.',
  },
  {
    key: 'gemini-flash-latest@gemini',
    family: 'gemini',
    provider: 'gemini',
    model: 'gemini-flash-latest',
    roles: ['chat_fast', 'vision'],
    license: 'Google Gemini API Terms (free tier)',
    requiresSecret: 'GEMINI_API_KEY',
    access: 'free',
    liveVerifiedAt: '2026-12-22',
    contextTokens: 1_048_576,
    costUsdPer1M: { in: 0.3, out: 2.5 },
    reserve: true,
    notes:
      'REZERWA: alias „najnowszy Flash" z żywego katalogu klucza (weryfikacja 2026-12-22, konektor custom.google-gemini). Google rozwiązuje alias na bieżącą generację Flash, więc wpis duplikuje rolę modelu głównego slotu bez jego stabilności identyfikatora — dlatego rezerwa, a nie trasa: płaszczyzna czatu woła przypięty gemini-2.5-flash. Cena jak bieżący Flash ($0,30/$2,50 za 1M, wycena katalogowa). Polityka may_train jak cała rodzina.',
  },
  {
    key: 'gemini-flash-lite-latest@gemini',
    family: 'gemini',
    provider: 'gemini',
    model: 'gemini-flash-lite-latest',
    roles: ['chat_fast'],
    license: 'Google Gemini API Terms (free tier)',
    requiresSecret: 'GEMINI_API_KEY',
    access: 'free',
    liveVerifiedAt: '2026-12-22',
    contextTokens: 1_048_576,
    costUsdPer1M: { in: 0.1, out: 0.4 },
    reserve: true,
    notes:
      'REZERWA: alias „najnowszy Flash-Lite" z żywego katalogu klucza (weryfikacja 2026-12-22, konektor custom.google-gemini) — to właśnie ten identyfikator odpowiedział w próbie generateContent 200 z odpowiedzią po polsku „Działa." w dniu weryfikacji, więc żywa odpowiedź rodziny jest udowodniona na tym wpisie wprost. Mimo to rezerwa: lekka trasa slotu woła przypięty gemini-2.5-flash-lite, bo alias potrafi zmienić generację bez zapowiedzi. Cena jak bieżący Flash-Lite ($0,10/$0,40 za 1M, wycena katalogowa). Polityka may_train jak cała rodzina.',
  },
  {
    key: 'gemini-2.5-flash-image@gemini',
    family: 'gemini',
    provider: 'gemini',
    model: 'gemini-2.5-flash-image',
    roles: ['image_generation'],
    license: 'Google Gemini API Terms (free tier)',
    requiresSecret: 'GEMINI_API_KEY',
    access: 'free',
    liveVerifiedAt: '2026-12-22',
    contextTokens: 32_768,
    costUsdPer1M: null,
    reserve: true,
    notes:
      'REZERWA specjalistyczna: model obrazowy rodziny („Nano Banana") z żywego katalogu klucza (weryfikacja 2026-12-22, konektor custom.google-gemini, lista modeli 200). Rola image_generation to wiedza routingu: tabela tej roli zostaje przy Wan Alibaby, a forteca egress nie ma dziś kształtu generowania obrazu przez Gemini, więc wpis jest rezerwą poza tabelą, nie trasą (jak rezerwa wykonawcza Alibaby z 0.47.0). Ceny za 1M tokenów nie podajemy: model rozlicza się per obraz, więc pole kosztu zostaje null zamiast wymyślonej przeliczeniowej liczby. Polityka may_train jak cała rodzina.',
  },
  {
    key: 'gemma-4-26b-a4b-it@gemini',
    family: 'gemma',
    provider: 'gemini',
    model: 'gemma-4-26b-a4b-it',
    roles: ['chat_fast'],
    license: 'Gemma Terms',
    requiresSecret: 'GEMINI_API_KEY',
    access: 'free',
    liveVerifiedAt: '2026-12-22',
    contextTokens: 262_144,
    costUsdPer1M: { in: 0, out: 0 },
    reserve: true,
    notes:
      'REZERWA: Gemma 4 26B A4B (otwarte wagi Google, licencja Gemma Terms) serwowana przez Gemini API tym samym kluczem AI Studio — identyfikator z żywego katalogu klucza (weryfikacja 2026-12-22, konektor custom.google-gemini, lista modeli 200; kontekst 262k wg karty katalogowej odpowiedzi). Bliźniak wag stoi też na OpenRouter jako :free (gemma-4-26b-a4b@workers-ai to z kolei pula neuronów) — ten wpis to kanał zapasowy przez API Google, bez poprowadzonej trasy w tym przyroście. Polityka treningu dostawcy gemini: may_train (zapora jak cała rodzina).',
  },
  {
    key: 'gemma-4-31b-it@gemini',
    family: 'gemma',
    provider: 'gemini',
    model: 'gemma-4-31b-it',
    roles: ['chat_fast'],
    license: 'Gemma Terms',
    requiresSecret: 'GEMINI_API_KEY',
    access: 'free',
    liveVerifiedAt: '2026-12-22',
    contextTokens: 262_144,
    costUsdPer1M: { in: 0, out: 0 },
    reserve: true,
    notes:
      'REZERWA: Gemma 4 31B (gęsty, multimodalny, kontekst 262k) przez Gemini API tym samym kluczem AI Studio — identyfikator z żywego katalogu klucza (weryfikacja 2026-12-22, konektor custom.google-gemini, lista modeli 200). Te same wagi niosą lekkie tury OpenRouter (CHAT_LIGHT_MODELS.openrouter), więc wpis jest redundancją kanału dla rodziny Gemma, nie nową zdolnością. Bez poprowadzonej trasy w tym przyroście. Polityka treningu dostawcy gemini: may_train (zapora jak cała rodzina).',
  },
  // ---- Groq: reszta żywego katalogu konta (11 modeli) ----
  {
    key: 'gpt-oss-safeguard-20b@groq',
    family: 'gpt-oss',
    provider: 'groq',
    model: 'openai/gpt-oss-safeguard-20b',
    roles: ['safety'],
    license: 'Apache 2.0',
    requiresSecret: 'GROQ_API_KEY',
    access: 'free',
    contextTokens: 131_072,
    costUsdPer1M: { in: 0.17, out: 0.36 },
    notes:
      'Specjalista bezpieczeństwa treści rodziny gpt-oss (klasyfikacja polityk bezpieczeństwa) na koncie Groq właściciela — żywy wpis katalogu 2026-12-16. Rola strażnicza, nie czat ogólny.',
  },
  {
    key: 'llama-prompt-guard-2-86m@groq',
    family: 'llama',
    provider: 'groq',
    model: 'meta-llama/llama-prompt-guard-2-86m',
    roles: ['safety', 'pii_scan'],
    license: 'Llama Community License',
    requiresSecret: 'GROQ_API_KEY',
    access: 'free',
    contextTokens: null,
    costUsdPer1M: null,
    reserve: true,
    notes:
      'Klasyfikator wstrzyknięć promptu (prompt injection / jailbreak) — warstwa strażnicza przed wejściem do modeli, nie model rozmowny. Żywy wpis katalogu Groq 2026-12-16.',
  },
  {
    key: 'llama-prompt-guard-2-22m@groq',
    family: 'llama',
    provider: 'groq',
    model: 'meta-llama/llama-prompt-guard-2-22m',
    roles: ['safety'],
    license: 'Llama Community License',
    requiresSecret: 'GROQ_API_KEY',
    access: 'free',
    contextTokens: null,
    costUsdPer1M: null,
    reserve: true,
    notes: 'Mniejszy wariant klasyfikatora wstrzyknięć promptu — rezerwa za 86M, gdy liczy się wyłącznie czas.',
  },
  {
    key: 'whisper-large-v3@groq',
    family: 'whisper',
    provider: 'groq',
    model: 'whisper-large-v3',
    roles: ['speech_to_text'],
    license: 'Apache 2.0',
    requiresSecret: 'GROQ_API_KEY',
    access: 'free',
    contextTokens: null,
    costUsdPer1M: null,
    notes:
      'Transkrypcja mowy (pełna jakość) — ścieżka wykonawcza egress transcribeAudio już go niesie (GROQ_STT_MODELS). Żywy wpis katalogu 2026-12-16.',
  },
  {
    key: 'whisper-large-v3-turbo@groq',
    family: 'whisper',
    provider: 'groq',
    model: 'whisper-large-v3-turbo',
    roles: ['speech_to_text'],
    license: 'Apache 2.0',
    requiresSecret: 'GROQ_API_KEY',
    access: 'free',
    contextTokens: null,
    costUsdPer1M: null,
    notes: 'Transkrypcja mowy (wariant szybki) — pierwszy w kolejce STT egress; HALO i notatki głosowe jadą na nim, gdy jakość v3 nie jest krytyczna.',
  },
  {
    key: 'orpheus-v1-english@groq',
    family: 'orpheus',
    provider: 'groq',
    model: 'canopylabs/orpheus-v1-english',
    roles: ['text_to_speech'],
    license: 'Apache 2.0',
    requiresSecret: 'GROQ_API_KEY',
    access: 'free',
    contextTokens: null,
    costUsdPer1M: null,
    reserve: true,
    notes:
      'Synteza mowy EN (Canopy Labs) — wpis rejestru z rolą; ścieżka TTS przez egress dla Groq nie jest jeszcze podpięta (HALO mówi dziś głosem Google/Zadarma), więc wpis jest rezerwą wykonawczą, nie obietnicą.',
  },
  {
    key: 'orpheus-arabic-saudi@groq',
    family: 'orpheus',
    provider: 'groq',
    model: 'canopylabs/orpheus-arabic-saudi',
    roles: ['text_to_speech'],
    license: 'Apache 2.0',
    requiresSecret: 'GROQ_API_KEY',
    access: 'free',
    contextTokens: null,
    costUsdPer1M: null,
    reserve: true,
    notes: 'Synteza mowy AR (wariant saudyjski) — rezerwa językowa TTS, jak wpis angielski.',
  },
  {
    key: 'allam-2-7b@groq',
    family: 'allam',
    provider: 'groq',
    model: 'allam-2-7b',
    roles: ['translate'],
    license: 'Apache 2.0',
    requiresSecret: 'GROQ_API_KEY',
    access: 'free',
    contextTokens: 4096,
    costUsdPer1M: null,
    reserve: true,
    notes: 'Model arabski SDAIA (ALLaM) — specjalista językowy AR w rezerwie; mały kontekst (4096), więc wyłącznie krótkie zadania językowe.',
  },
  // ---- Workers AI: żywy katalog konta (podłoga i rezerwa) ----
  {
    key: 'llama-3.3-70b@workers-ai',
    family: 'llama',
    provider: 'workers-ai',
    model: '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
    roles: ['mission', 'verify', 'forecast'],
    license: 'Llama Community License',
    requiresSecret: null,
    access: 'free',
    contextTokens: 131_072,
    costUsdPer1M: null,
    notes:
      'SUPERVISOR piramidy misji od 2026-12-16 (przyrost potwora): najmocniejszy zweryfikowany w żywym katalogu Workers AI generalista; zastępuje wycofanego qwq-32b. Inna rodzina wag niż worker Qwen — weryfikacja krzyżowa z definicji. Bez klucza, jak cała platforma.',
  },
  {
    key: 'gpt-oss-20b@workers-ai',
    family: 'gpt-oss',
    provider: 'workers-ai',
    model: '@cf/openai/gpt-oss-20b',
    roles: ['chat_fast', 'verify'],
    license: 'Apache 2.0',
    requiresSecret: null,
    access: 'free',
    contextTokens: 131_072,
    costUsdPer1M: null,
    reserve: true,
    notes: 'Szybki szczebel rodziny gpt-oss na platformie — rezerwa czatu i drobnej weryfikacji bez klucza. Żywy wpis katalogu 2026-12-16.',
  },
  {
    key: 'llama-4-scout@workers-ai',
    family: 'llama',
    provider: 'workers-ai',
    model: '@cf/meta/llama-4-scout-17b-16e-instruct',
    roles: ['vision', 'chat_quality'],
    license: 'Llama Community License',
    requiresSecret: null,
    access: 'free',
    contextTokens: 131_072,
    costUsdPer1M: null,
    reserve: true,
    notes: 'Model multimodalny (wizja) na platformie — rezerwa wzrokowa bez klucza. Żywy wpis katalogu 2026-12-16.',
  },
  {
    key: 'llama-3.2-11b-vision@workers-ai',
    family: 'llama',
    provider: 'workers-ai',
    model: '@cf/meta/llama-3.2-11b-vision-instruct',
    roles: ['vision'],
    license: 'Llama Community License',
    requiresSecret: null,
    access: 'free',
    contextTokens: 131_072,
    costUsdPer1M: null,
    reserve: true,
    notes: 'Mniejszy model wizyjny platformy — szybkie odczyty obrazów w rezerwie.',
  },
  {
    key: 'llama-guard-3@workers-ai',
    family: 'llama',
    provider: 'workers-ai',
    model: '@cf/meta/llama-guard-3-8b',
    roles: ['safety'],
    license: 'Llama Community License',
    requiresSecret: null,
    access: 'free',
    contextTokens: 131_072,
    costUsdPer1M: null,
    reserve: true,
    notes: 'Klasyfikator bezpieczeństwa treści na platformie — strażnik bez klucza, rezerwa za strażnikami NVIDIA/Groq.',
  },
  {
    key: 'qwen2.5-coder-32b@workers-ai',
    family: 'qwen3',
    provider: 'workers-ai',
    model: '@cf/qwen/qwen2.5-coder-32b-instruct',
    roles: ['code'],
    license: 'Apache 2.0',
    requiresSecret: null,
    access: 'free',
    contextTokens: 131_072,
    costUsdPer1M: null,
    reserve: true,
    notes: 'Specjalista kodu rodziny Qwen na platformie — rezerwa roli code bez klucza. Żywy wpis katalogu 2026-12-16.',
  },
  {
    key: 'qwen3-embedding@workers-ai',
    family: 'qwen3',
    provider: 'workers-ai',
    model: '@cf/qwen/qwen3-embedding-0.6b',
    roles: ['embed'],
    license: 'Apache 2.0',
    requiresSecret: null,
    access: 'free',
    contextTokens: null,
    costUsdPer1M: null,
    reserve: true,
    notes: 'Embeddingi platformy (0.6B) — pierwszy kandydat roli embed, bo bez klucza i z polityką no_train; ścieżka wykonawcza embed w egress do podpięcia, wpis jest wiedzą routingu.',
  },
  // ---- Workers AI: dopisane skanem katalogu 2026-12-18
  // (0.39.0-skan-modeli). Źródło prawdy: żywy katalog konta
  // (GET /ai/models/search, 54 modele) + rekordy szczegółowe
  // modeli (kontekst, ceny katalogowe, flagi). Wszystkie wpisy
  // platformy: bez klucza, polityka no_train, pula neuronów
  // z twardym stopem — dlatego trasa jest skonfigurowana z
  // definicji; wpisy stoją jako REZERWA (niezmierzone bench-em),
  // a do tabel ról wchodzą tylko ogony i kanały specjalistyczne.
  {
    key: 'glm-4.7-flash@workers-ai',
    family: 'glm',
    provider: 'workers-ai',
    model: '@cf/zai-org/glm-4.7-flash',
    roles: ['chat_fast', 'agent_tools'],
    license: 'MIT',
    requiresSecret: null,
    access: 'free',
    contextTokens: 131_072,
    costUsdPer1M: { in: 0.0605, out: 0.4 },
    reserve: true,
    notes:
      'Skan 2026-12-18: GLM-4.7-Flash (Z.ai) wszedł do katalogu Workers AI — szybki, wielojęzyczny (100+ języków) model z wywoływaniem narzędzi i kontekstem 131k; licencja MIT wg karty HF zai-org/GLM-4.7-Flash. To najtańszy katalogowo czat platformy ($0,0605/$0,40 za 1M) i pierwszy szybki GLM na trasie bezkluczowej no_train — ogon tabeli chat_fast przed ostatnią deską OpenRouter. Rezerwa do pomiaru bench-v1; drabina czatu (core-models) go jeszcze nie zna, wpis jest wiedzą routingu misji.',
  },
  {
    key: 'gemma-4-26b-a4b@workers-ai',
    family: 'gemma',
    provider: 'workers-ai',
    model: '@cf/google/gemma-4-26b-a4b-it',
    roles: ['chat_fast', 'chat_quality', 'vision'],
    license: 'Gemma Terms',
    requiresSecret: null,
    access: 'free',
    contextTokens: 256_000,
    costUsdPer1M: { in: 0.1, out: 0.3 },
    reserve: true,
    notes:
      'Skan 2026-12-18: Gemma 4 26B A4B (MoE, ~3,8B aktywnych, wizja, narzędzia, kontekst 256k wg rekordu katalogu) na platformie — rodzina Gemma miała dotąd tylko kanał NVIDIA Trial (may_train); ten wpis daje jej trasę no_train bez klucza. Licencja Gemma Terms (rekord katalogu linkuje gemma_4_license). Ogon chat_fast; rezerwa do pomiaru.',
  },
  {
    key: 'mistral-small-3.1@workers-ai',
    family: 'mistral',
    provider: 'workers-ai',
    model: '@cf/mistralai/mistral-small-3.1-24b-instruct',
    roles: ['chat_quality', 'vision'],
    license: 'Apache 2.0',
    requiresSecret: null,
    access: 'free',
    contextTokens: 128_000,
    costUsdPer1M: { in: 0.351, out: 0.555 },
    reserve: true,
    notes:
      'Skan 2026-12-18: Mistral Small 3.1 24B (wizja + tekst, kontekst 128k, polski na liście języków karty) na platformie — Apache 2.0 wg karty HF mistralai/Mistral-Small-3.1-24B-Instruct-2503. UWAGA: to NIE jest trasa API Mistrala (konto właściciela bez środków, degradacja billing_unavailable z 0.38.x) — to te same wagi liczone przez Cloudflare z puli neuronów, więc wpis omija martwą trasę API, zamiast ją udawać. Rezerwa rejestrowa, bez tabeli ról do pomiaru.',
  },
  {
    key: 'eurollm-9b@workers-ai',
    family: 'eurollm',
    provider: 'workers-ai',
    model: '@cf/utter-project/eurollm-9b-it',
    roles: ['chat_fast'],
    license: 'Apache 2.0',
    requiresSecret: null,
    access: 'free',
    contextTokens: 32_000,
    costUsdPer1M: null,
    reserve: true,
    notes:
      'Skan 2026-12-18: EuroLLM-9B-Instruct (konsorcjum UE, utter-project) na platformie — model trenowany pod języki europejskie, polski na liście języków karty HF i rekordu katalogu; Apache 2.0. Mały (9B) i krótki kontekst (32k): kandydat na lekkie zadania PL/UE na trasie no_train, nie na misje. Rezerwa rejestrowa do pomiaru na polskich zadaniach lekkich.',
  },
  {
    key: 'bge-m3@workers-ai',
    family: 'bge',
    provider: 'workers-ai',
    model: '@cf/baai/bge-m3',
    roles: ['embed'],
    license: 'MIT',
    requiresSecret: null,
    access: 'free',
    contextTokens: null,
    costUsdPer1M: null,
    reserve: true,
    notes:
      'Skan 2026-12-18: BGE-M3 (BAAI; MIT wg karty HF) w katalogu platformy — wielojęzyczne embeddingi (100+ języków, w tym polski; dense+sparse+Colbert, wejście do 8192 tokenów). Dla kanału pamięci CORE i wyszukiwania LENS to pierwszy WIELOJĘZYCZNY embedder na trasie, która już liczy (platforma, no_train) — stoi w tabeli embed zaraz za qwen3-embedding, przed kanałami may_train i biblioteką HF. Walidacja na własnych danych PL przed promocją do głowy tabeli (jak przy mmlw).',
  },
  {
    key: 'whisper-large-v3-turbo@workers-ai',
    family: 'whisper',
    provider: 'workers-ai',
    model: '@cf/openai/whisper-large-v3-turbo',
    roles: ['speech_to_text'],
    license: 'Apache 2.0',
    requiresSecret: null,
    access: 'free',
    contextTokens: null,
    costUsdPer1M: null,
    reserve: true,
    notes:
      'Skan 2026-12-18: te same wagi Whisper Large v3 Turbo, które prowadzi tabelę STT przez Groq, są też w katalogu platformy — ogon tabeli speech_to_text jako podłoga STT bez żadnego klucza (dziś cała tabela STT wisi na nieskonfigurowanym GROQ_API_KEY). Cena katalogowa platformy $0,000513 za minutę audio rozlicza się z puli neuronów. Ścieżka wykonawcza egress STT zna dziś kanał Groq — podpięcie kanału platformy to osobny przyrost; wpis jest wiedzą routingu.',
  },
  {
    key: 'glm-5.3@workers-ai',
    family: 'glm',
    provider: 'workers-ai',
    model: '@cf/zai-org/glm-5.3',
    roles: ['mission', 'verify'],
    license: 'MIT',
    requiresSecret: null,
    access: 'paid',
    disabledReason:
      'Rekord katalogu Workers AI (2026-12-18) niesie flagę require_workers_paid i cennik per-token ($1,40/$4,40 za 1M) poza pulą neuronów — trasa może obciążyć właściciela, więc stoi wyłączona zasadą darmowych API. Darmowa droga do tych samych wag: wpis glm-5.3@openrouter (:free).',
    contextTokens: 1_048_576,
    costUsdPer1M: { in: 1.4, out: 4.4 },
    reserve: true,
    notes:
      'Skan 2026-12-18: flagowy GLM-5.3 (Z.ai; kontekst 1M, rozumowanie, narzędzia) jest w katalogu platformy, ale za bramką Workers Paid i rozliczeniem per-token — rejestr zapisuje go jako dowód z powodem wyłączenia, nie jako trasę (jak najtańszy płatny Muse). Licencja wag: GLM-5.3 License (tekst w formule MIT z klauzulą przeglądu bezpieczeństwa dla usług MaaS powyżej 10 mld USD przychodu — rejestr zapisuje „MIT" jak przy wpisie GLM-5.3-Flash). Ten sam powód wyłączenia dotyczy @cf/deepseek-ai/deepseek-v4.1-flash-1214 (również require_workers_paid) — bez osobnego wpisu, odnotowany tutaj.',
  },
  // ---- NVIDIA: reszta żywego katalogu (33 endpointy) ----
  // WSZYSTKIE wpisy NVIDIA: warunki API Trial = may_train, tylko
  // testy, zero danych klientów i osób (zapora routera).
  {
    key: 'qwen4-35b@nvidia',
    family: 'qwen3',
    provider: 'nvidia',
    model: 'qwen/qwen4-35b-a3b',
    roles: ['mission', 'chat_quality'],
    license: 'Apache 2.0',
    requiresSecret: 'NVIDIA_API_KEY',
    access: 'free',
    contextTokens: null,
    costUsdPer1M: null,
    reserve: true,
    notes:
      'REZERWA (democja właściciela 2026-12-16): w benchmarku bench-v1 17/25 protokołu (68%) przy treściowym 25/25 — wszystkie straty to dyscyplina formatu. Kopia zapasowa rodziny Qwen na drugim kanale, nie rola główna.',
  },
  {
    key: 'kimi-k3.1-pro@nvidia',
    family: 'kimi',
    provider: 'nvidia',
    model: 'moonshotai/kimi-k3.1-pro',
    roles: ['agent_long'],
    license: 'Modified MIT',
    requiresSecret: 'NVIDIA_API_KEY',
    access: 'free',
    contextTokens: null,
    costUsdPer1M: null,
    reserve: true,
    notes:
      'REZERWA (democja właściciela 2026-12-16): benchmark 16/25 (64%), śr. 39,7 s/zadanie i niestabilny kanał (5/25 wywołań 503/429, naprawa trwała ~18 min). Poza rolami głównymi do czasu retestu na pełnym zestawie 50 zadań.',
  },
  {
    key: 'gemma-3-12b@nvidia',
    family: 'gemma',
    provider: 'nvidia',
    model: 'google/gemma-3-12b-it',
    roles: ['chat_quality', 'vision'],
    license: 'Gemma Terms',
    requiresSecret: 'NVIDIA_API_KEY',
    access: 'free',
    contextTokens: null,
    costUsdPer1M: null,
    reserve: true,
    notes: 'Multimodalna Gemma 3 12B — rezerwa jakościowa i wzrokowa rodziny Google na kanale NVIDIA (Trial: tylko testy).',
  },
  {
    key: 'gemma-3-4b@nvidia',
    family: 'gemma',
    provider: 'nvidia',
    model: 'google/gemma-3-4b-it',
    roles: ['chat_fast'],
    license: 'Gemma Terms',
    requiresSecret: 'NVIDIA_API_KEY',
    access: 'free',
    contextTokens: null,
    costUsdPer1M: null,
    reserve: true,
    notes: 'Mała Gemma 3 4B — szybka rezerwa czatu na kanale NVIDIA (Trial: tylko testy).',
  },
  {
    key: 'minimax-m3.1-flash@nvidia',
    family: 'minimax',
    provider: 'nvidia',
    model: 'minimaxai/minimax-m3.1-flash',
    roles: ['chat_fast', 'agent_tools'],
    license: 'MiniMax Terms',
    requiresSecret: 'NVIDIA_API_KEY',
    access: 'free',
    contextTokens: null,
    costUsdPer1M: null,
    reserve: true,
    notes: 'Szybki model agentowy MiniMax — rezerwa narzędziowa na kanale NVIDIA (Trial: tylko testy).',
  },
  {
    key: 'glm-5.3-flash@nvidia',
    family: 'glm',
    provider: 'nvidia',
    model: 'z-ai/glm-5.3-flash',
    roles: ['agent_tools', 'chat_fast'],
    license: 'MIT',
    requiresSecret: 'NVIDIA_API_KEY',
    access: 'free',
    contextTokens: null,
    costUsdPer1M: null,
    reserve: true,
    notes: 'GLM 5.3 Flash na kanale NVIDIA — drugi kanał rodziny GLM obok wpisu OpenRouter (Trial: tylko testy).',
  },
  {
    key: 'step-5-preview@nvidia',
    family: 'stepfun',
    provider: 'nvidia',
    model: 'stepfun-ai/step-5-preview',
    roles: ['chat_quality'],
    license: 'StepFun Terms',
    requiresSecret: 'NVIDIA_API_KEY',
    access: 'free',
    contextTokens: null,
    costUsdPer1M: null,
    reserve: true,
    notes: 'Step-5 Preview (StepFun) — rezerwa jakościowa; status preview = pojemność bonusowa, nie fundament.',
  },
  {
    key: 'laguna-xs-2.1@nvidia',
    family: 'poolside',
    provider: 'nvidia',
    model: 'poolside/laguna-xs-2.1',
    roles: ['code'],
    license: 'Poolside Terms',
    requiresSecret: 'NVIDIA_API_KEY',
    access: 'free',
    contextTokens: null,
    costUsdPer1M: null,
    reserve: true,
    notes: 'Laguna XS 2.1 (Poolside) — specjalista kodu w rezerwie na kanale NVIDIA.',
  },
  {
    key: 'inkling-2-mini@nvidia',
    family: 'inkling',
    provider: 'nvidia',
    model: 'thinkingmachines/inkling-2-mini',
    roles: ['chat_fast'],
    license: 'Thinking Machines Terms',
    requiresSecret: 'NVIDIA_API_KEY',
    access: 'free',
    contextTokens: null,
    costUsdPer1M: null,
    reserve: true,
    notes: 'Inkling 2 Mini — lekka rezerwa czatu na kanale NVIDIA.',
  },
  {
    key: 'inkling-2-small@nvidia',
    family: 'inkling',
    provider: 'nvidia',
    model: 'thinkingmachines/inkling-2-small',
    roles: ['chat_quality'],
    license: 'Thinking Machines Terms',
    requiresSecret: 'NVIDIA_API_KEY',
    access: 'free',
    contextTokens: null,
    costUsdPer1M: null,
    reserve: true,
    notes: 'Inkling 2 Small (MoE) — rezerwa jakościowa na kanale NVIDIA.',
  },
  {
    key: 'starcoder2-15b@nvidia',
    family: 'starcoder',
    provider: 'nvidia',
    model: 'bigcode/starcoder2-15b',
    roles: ['code'],
    license: 'BigCode OpenRAIL-M',
    requiresSecret: 'NVIDIA_API_KEY',
    access: 'free',
    contextTokens: null,
    costUsdPer1M: null,
    reserve: true,
    notes: 'StarCoder2 15B — klasyczny specjalista uzupełniania kodu w rezerwie.',
  },
  {
    key: 'nemotron-3-nano-omni@nvidia',
    family: 'nemotron',
    provider: 'nvidia',
    model: 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning',
    roles: ['vision', 'chat_quality'],
    license: 'NVIDIA Open Model License',
    requiresSecret: 'NVIDIA_API_KEY',
    access: 'free',
    contextTokens: null,
    costUsdPer1M: null,
    reserve: true,
    notes: 'Nemotron 3 Nano Omni (multimodalny, rozumujący) — rezerwa wzrokowa rodziny Nemotron.',
  },
  {
    key: 'nemotron-3.5-lightning@nvidia',
    family: 'nemotron',
    provider: 'nvidia',
    model: 'nvidia/nemotron-3.5-lightning-30b-a3b',
    roles: ['chat_fast', 'mission'],
    license: 'NVIDIA Open Model License',
    requiresSecret: 'NVIDIA_API_KEY',
    access: 'free',
    contextTokens: null,
    costUsdPer1M: null,
    reserve: true,
    notes: 'Nemotron 3.5 Lightning — szybki szczebel rodziny Nemotron; był w liście czatu egress jeszcze przed przyrostem potwora.',
  },
  {
    key: 'nemotron-3.5-bolt@nvidia',
    family: 'nemotron',
    provider: 'nvidia',
    model: 'nvidia/nemotron-3.5-bolt-e4b',
    roles: ['chat_fast'],
    license: 'NVIDIA Open Model License',
    requiresSecret: 'NVIDIA_API_KEY',
    access: 'free',
    contextTokens: null,
    costUsdPer1M: null,
    reserve: true,
    notes: 'Nemotron 3.5 Bolt (mały, szybki) — najniższy szczebel rodziny Nemotron w rezerwie.',
  },
  {
    key: 'nemotron-3.5-decision@nvidia',
    family: 'nemotron',
    provider: 'nvidia',
    model: 'nvidia/nemotron-3.5-decision-8b',
    roles: ['verify'],
    license: 'NVIDIA Open Model License',
    requiresSecret: 'NVIDIA_API_KEY',
    access: 'free',
    contextTokens: null,
    costUsdPer1M: null,
    reserve: true,
    notes: 'Nemotron 3.5 Decision — model decyzyjny rodziny; rezerwa sędziowska (inna rodzina niż Qwen/gpt-oss z definicji).',
  },
  {
    key: 'ising-calibration@nvidia',
    family: 'nemotron',
    provider: 'nvidia',
    model: 'nvidia/ising-calibration-1.5-31b',
    roles: ['forecast'],
    license: 'NVIDIA Open Model License',
    requiresSecret: 'NVIDIA_API_KEY',
    access: 'free',
    contextTokens: null,
    costUsdPer1M: null,
    reserve: true,
    notes: 'Ising Calibration 1.5 — specjalista kalibracji/prognoz rodziny NVIDIA; rezerwa roli forecast zgodna z piramidą kalibracji CF-26.',
  },
  {
    key: 'pplx-decider@nvidia',
    family: 'perplexity',
    provider: 'nvidia',
    model: 'perplexity-ai/pplx-decider-v1.3',
    roles: ['verify'],
    license: 'Perplexity Terms',
    requiresSecret: 'NVIDIA_API_KEY',
    access: 'free',
    contextTokens: null,
    costUsdPer1M: null,
    reserve: true,
    notes: 'PPLX Decider (Perplexity) — sędzia-decyzyjny w rezerwie; rodzina obca wszystkim producentom czołówki.',
  },
  {
    key: 'nemotron-3.5-embed-1b@nvidia',
    family: 'nemotron',
    provider: 'nvidia',
    model: 'nvidia/nemotron-3.5-embed-1b',
    roles: ['embed'],
    license: 'NVIDIA Open Model License',
    requiresSecret: 'NVIDIA_API_KEY',
    access: 'free',
    contextTokens: null,
    costUsdPer1M: null,
    reserve: true,
    notes: 'Embeddingi Nemotron 3.5 (1B) — specjalista embed; ścieżka wykonawcza embed w egress do podpięcia (wpis = wiedza routingu + polityka Trial).',
  },
  {
    key: 'nemotron-3.5-embed-8b@nvidia',
    family: 'nemotron',
    provider: 'nvidia',
    model: 'nvidia/nemotron-3.5-embed-8b',
    roles: ['embed'],
    license: 'NVIDIA Open Model License',
    requiresSecret: 'NVIDIA_API_KEY',
    access: 'free',
    contextTokens: null,
    costUsdPer1M: null,
    reserve: true,
    notes: 'Embeddingi Nemotron 3.5 (8B, mocniejsze) — drugi szczebel embed na kanale NVIDIA.',
  },
  {
    key: 'embed-qa-4@nvidia',
    family: 'nemotron',
    provider: 'nvidia',
    model: 'nvidia/embed-qa-4',
    roles: ['embed', 'documents'],
    license: 'NVIDIA Open Model License',
    requiresSecret: 'NVIDIA_API_KEY',
    access: 'free',
    contextTokens: null,
    costUsdPer1M: null,
    reserve: true,
    notes: 'Embed QA 4 — embeddingi pod pytania do dokumentów (RAG dokumentowy) w rezerwie.',
  },
  {
    key: 'nv-embedqa-1b@nvidia',
    family: 'nemotron',
    provider: 'nvidia',
    model: 'nvidia/llama-3.2-nv-embedqa-1b-v1',
    roles: ['embed', 'documents'],
    license: 'NVIDIA Open Model License',
    requiresSecret: 'NVIDIA_API_KEY',
    access: 'free',
    contextTokens: null,
    costUsdPer1M: null,
    reserve: true,
    notes: 'NV-EmbedQA 1B (baza Llama 3.2) — lekki embed dokumentowy w rezerwie.',
  },
  {
    key: 'nv-embedqa-mistral-7b@nvidia',
    family: 'nemotron',
    provider: 'nvidia',
    model: 'nvidia/nv-embedqa-mistral-7b-v2',
    roles: ['embed', 'documents'],
    license: 'NVIDIA Open Model License',
    requiresSecret: 'NVIDIA_API_KEY',
    access: 'free',
    contextTokens: null,
    costUsdPer1M: null,
    reserve: true,
    notes: 'NV-EmbedQA Mistral 7B v2 — mocniejszy embed dokumentowy w rezerwie.',
  },
  {
    key: 'arctic-embed-l@nvidia',
    family: 'snowflake',
    provider: 'nvidia',
    model: 'snowflake/arctic-embed-l',
    roles: ['embed'],
    license: 'Apache 2.0',
    requiresSecret: 'NVIDIA_API_KEY',
    access: 'free',
    contextTokens: null,
    costUsdPer1M: null,
    reserve: true,
    notes: 'Arctic Embed L (Snowflake) — embed z obcej rodziny w rezerwie (dywersyfikacja dostawcy tej samej roli).',
  },
  {
    key: 'riva-translate-4b@nvidia',
    family: 'riva',
    provider: 'nvidia',
    model: 'nvidia/riva-translate-4b-instruct-v2',
    roles: ['translate'],
    license: 'NVIDIA Open Model License',
    requiresSecret: 'NVIDIA_API_KEY',
    access: 'free',
    contextTokens: null,
    costUsdPer1M: null,
    reserve: true,
    notes:
      'Riva Translate 4B — specjalista tłumaczeń działu lokalizacji; tor testowy obok DeepL Free (polityka Trial: tylko testy, bez treści klientów). Ścieżka wykonawcza translate w egress do podpięcia.',
  },
  {
    key: 'nemotron-safety-guard@nvidia',
    family: 'nemotron',
    provider: 'nvidia',
    model: 'nvidia/llama-3.1-nemotron-safety-guard-8b-v3',
    roles: ['safety'],
    license: 'NVIDIA Open Model License',
    requiresSecret: 'NVIDIA_API_KEY',
    access: 'free',
    contextTokens: null,
    costUsdPer1M: null,
    notes: 'Nemotron Safety Guard 8B v3 — strażnik treści wejścia/wyjścia; pierwszy kandydat roli safety (kanał Trial: treść testowa).',
  },
  {
    key: 'nemoguard-topic-control@nvidia',
    family: 'nemotron',
    provider: 'nvidia',
    model: 'nvidia/llama-3.1-nemoguard-8b-topic-control',
    roles: ['safety'],
    license: 'NVIDIA Open Model License',
    requiresSecret: 'NVIDIA_API_KEY',
    access: 'free',
    contextTokens: null,
    costUsdPer1M: null,
    reserve: true,
    notes: 'NeMo Guard Topic Control 8B — kontrola tematu rozmowy (sekretarka HALO nie schodzi z tematu) w rezerwie strażniczej.',
  },
  {
    key: 'gliner2-pii@nvidia',
    family: 'gliner',
    provider: 'nvidia',
    model: 'fastino/gliner2-pii',
    roles: ['pii_scan'],
    license: 'Fastino Terms',
    requiresSecret: 'NVIDIA_API_KEY',
    access: 'free',
    contextTokens: null,
    costUsdPer1M: null,
    notes:
      'GLiNER2 PII — wykrywanie danych osobowych w tekście: kandydat do zapory danych (skan przed wysyłką do dostawców may_train). UWAGA uczciwa: sam skan na kanale Trial wysyłałby treść do NVIDIA, więc dla danych prawdziwych skan musi iść torem lokalnym/platformowym — wpis służy testom i ewaluacji skuteczności wykrywania, nie produkcji na danych osób.',
  },
  {
    key: 'nemoretriever-vlm@nvidia',
    family: 'nemotron',
    provider: 'nvidia',
    model: 'nvidia/llama-3.2-nemoretriever-1b-vlm-embed-v1',
    roles: ['documents', 'embed'],
    license: 'NVIDIA Open Model License',
    requiresSecret: 'NVIDIA_API_KEY',
    access: 'free',
    contextTokens: null,
    costUsdPer1M: null,
    reserve: true,
    notes: 'NeMo Retriever VLM Embed 1B — embeddingi wizualno-tekstowe dokumentów i skanów w rezerwie dokumentowej.',
  },
  {
    key: 'nemotron-super-vl@nvidia',
    family: 'nemotron',
    provider: 'nvidia',
    model: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
    roles: ['vision', 'documents'],
    license: 'NVIDIA Open Model License',
    requiresSecret: 'NVIDIA_API_KEY',
    access: 'free',
    contextTokens: null,
    costUsdPer1M: null,
    reserve: true,
    notes: 'Nemotron 3.5 Super VL 120B — ciężki model wizyjny do dokumentów/skanów w rezerwie (Trial: tylko testy).',
  },
  {
    key: 'nvclip@nvidia',
    family: 'nemotron',
    provider: 'nvidia',
    model: 'nvidia/nvclip',
    roles: ['vision', 'embed'],
    license: 'NVIDIA Open Model License',
    requiresSecret: 'NVIDIA_API_KEY',
    access: 'free',
    contextTokens: null,
    costUsdPer1M: null,
    reserve: true,
    notes: 'NVCLIP — dopasowanie obraz↔tekst (klasyfikacja i wyszukiwanie wizualne) w rezerwie.',
  },
  {
    key: 'cosmos-reason2@nvidia',
    family: 'cosmos',
    provider: 'nvidia',
    model: 'nvidia/cosmos-reason2-8b',
    roles: ['vision'],
    license: 'NVIDIA Open Model License',
    requiresSecret: 'NVIDIA_API_KEY',
    access: 'free',
    contextTokens: null,
    costUsdPer1M: null,
    notes: 'Cosmos Reason 2 8B — rozumowanie wizyjne (świat fizyczny, wideo) — pierwszy kandydat roli vision na kanale NVIDIA (Trial: tylko testy).',
  },
  {
    key: 'ai-synthetic-video-detector@nvidia',
    family: 'nemotron',
    provider: 'nvidia',
    model: 'nvidia/ai-synthetic-video-detector',
    roles: ['video_check'],
    license: 'NVIDIA Open Model License',
    requiresSecret: 'NVIDIA_API_KEY',
    access: 'free',
    contextTokens: null,
    costUsdPer1M: null,
    reserve: true,
    notes: 'Detektor syntetycznego wideo (deepfake) — specjalista weryfikacji wideo w rezerwie; rola niszowa, wpis kompletności katalogu.',
  },
  // ============================================================
  // PRZYROST HF (właściciel 2026-12-18 03:53/04:01: „znajdź
  // wszystko o Hugging Face" + „wgraj HF najlepsze modele").
  // Raport: ~/workspace/research_notes/huggingface-wszystko-
  // i-pomysly-2026-12-18/report.md.
  //
  // WERYFIKACJA NA ŻYWO 2026-12-18 (źródła prawdy, nie katalogi
  // wtórne): (1) HF Hub API — wszystkie repozytoria poniżej
  // istnieją, z licencjami odczytanymi z kart modeli; (2) żywy
  // katalog konta Groq właściciela (11 modeli) — brak Bielika
  // i PLLuM; (3) żywy katalog konta NVIDIA właściciela
  // (33 endpointy) — brak Bielika i PLLuM; (4) OpenRouter —
  // Bielik-11B-v3.0-Instruct figuruje wyłącznie jako trasa
  // PŁATNA (NanoGPT $0,48/1M, CloudFerro $0,67/1M wg lustra
  // katalogu models.dev z 2026-12-13), bez wariantu :free,
  // a forteca egress i tak odrzuca identyfikatory bez :free;
  // PLLuM w katalogu OpenRouter nie figuruje; (5) HF Inference
  // Providers — inferenceProviderMapping dla Bielika 11B v3.0
  // jest PUSTE ({}), a konto Free ma od 2026-11-16 0 $ kredytów
  // inference (wywołanie = HTTP 402).
  //
  // WNIOSEK, od którego zależy kształt wpisów: ŻADEN z polskich
  // modeli nie ma dziś darmowej trasy wykonawczej osiągalnej
  // z CORE. Dlatego wszystkie wpisy HF są REZERWĄ BIBLIOTECZNĄ
  // (reserve: true): rejestr zna model, jego licencję i rolę,
  // ale żaden nie jest aktywną trasą i żaden nie prowadzi
  // żadnej głównej tabeli ról. Kanał HF to BIBLIOTEKA WAG
  // (pomysł 1 raportu: ROBIĆ) — pobranie wag z Huba nie wysyła
  // żadnych danych zadań na zewnątrz; uruchomienie nastąpi
  // w bezpiecznym kanale (własny/ZDR), gdy taki powstanie.
  // Polityka treningu dostawcy: 'unknown' — zapora routera
  // trzyma każdy wpis HF z dala od danych klientów i osób
  // konstrukcyjnie, nie dyscypliną. Sekret: HF_TOKEN (token
  // właściciela; na Workerze — jak pozostałe sekrety dostawców —
  // dopiero po wklejeniu przez właściciela; bez niego wpisy
  // zgłaszają się unconfigured, co jest stanem uczciwym).
  // ============================================================
  {
    key: 'bielik-11b-v3.0@huggingface',
    family: 'bielik',
    provider: 'huggingface',
    model: 'speakleash/Bielik-11B-v3.0-Instruct',
    roles: ['mission', 'chat_quality'],
    license: 'Apache 2.0',
    requiresSecret: 'HF_TOKEN',
    access: 'free',
    contextTokens: 32_768,
    costUsdPer1M: null,
    reserve: true,
    notes:
      'POLSKA TRASA TESTOWA (raport HF, pomysł 2: TESTOWAĆ): flagowy Bielik 11B v3.0-Instruct (SpeakLeash + ACK Cyfronet AGH), Apache 2.0 wg karty HF (odczyt 2026-12-18; część wydań Bielika niesie dodatkowy Terms of Use — przed użyciem produkcyjnym przeczytać warunki konkretnego wydania; repo na Hubie jest bramkowane „auto" — pobranie wymaga konta i akceptacji bramki). REZERWA BIBLIOTECZNA, NIE AKTYWNA TRASA: brak darmowego kanału wykonawczego (patrz nagłówek sekcji) — wpis nie wchodzi do tabel ról i niczego nie serwuje. Przeznaczenie po powstaniu bezpiecznego kanału: pilotaż na danych nieklienckich (teksty własne/publiczne) — polska redakcja, streszczenia i klasyfikacje PL dla SALDO/LEGAL; dane klientów dopiero przez kanał zgodny z zaporą (polityka dostawcy unknown = zapora i tak ich nie puści). Na Hubie istnieje już nowsze wydanie v3.2 (2026-11) — rejestr trzyma v3.0 jako wydanie zweryfikowane tym przyrostem.',
  },
  {
    key: 'bielik-4.5b-v3.0@huggingface',
    family: 'bielik',
    provider: 'huggingface',
    model: 'speakleash/Bielik-4.5B-v3.0-Instruct',
    roles: ['mission', 'chat_fast'],
    license: 'Apache 2.0',
    requiresSecret: 'HF_TOKEN',
    access: 'free',
    contextTokens: null,
    costUsdPer1M: null,
    reserve: true,
    notes:
      'Mały Bielik 4.5B v3.0-Instruct (baza Qwen2.5-3B, Apache 2.0 wg karty HF, odczyt 2026-12-18) — lekki szczebel polskiej trasy testowej: szybkie zadania PL tam, gdzie 11B jest za ciężki. REZERWA BIBLIOTECZNA jak wpis 11B: bez aktywnej trasy do czasu bezpiecznego kanału wykonawczego; wyłącznie dane nieklienckie.',
  },
  {
    key: 'pllum-12b-chat@huggingface',
    family: 'pllum',
    provider: 'huggingface',
    model: 'CYFRAGOVPL/PLLuM-12B-chat-2412',
    roles: ['mission', 'chat_quality'],
    license: 'Apache 2.0',
    requiresSecret: 'HF_TOKEN',
    access: 'free',
    contextTokens: null,
    costUsdPer1M: null,
    reserve: true,
    notes:
      'PLLuM-12B-chat-2412 (konsorcjum PLLuM / HIVE AI, baza Mistral-Nemo) — wydanie Apache 2.0 zweryfikowane w HF API 2026-12-18 (1018 pobrań/30 dni, najżywotniejsze z wydań czatowych 12B). REZERWA BIBLIOTECZNA, trasa testowa na dane nieklienckie jak Bielik. DISCIPLINA WYDAŃ: do rejestru wchodzą wyłącznie wydania Apache 2.0 — wydania „nc" (CC-BY-NC-4.0 / licencje PLLuM-1.x, zakaz komercji) i wydania Llama-PLLuM (licencja Llama 3.1) świadomie POMINIĘTE. Nowsze wydanie tej samej linii Apache: PLLuM-12B-chat-2512 (2026-02) — kandydat do podmiany przy kolejnej weryfikacji katalogu.',
  },
  {
    key: 'pllum-4b-chat@huggingface',
    family: 'pllum',
    provider: 'huggingface',
    model: 'CYFRAGOVPL/PLLuM-4B-chat-2512',
    roles: ['mission', 'chat_fast'],
    license: 'Apache 2.0',
    requiresSecret: 'HF_TOKEN',
    access: 'free',
    contextTokens: null,
    costUsdPer1M: null,
    reserve: true,
    notes:
      'PLLuM-4B-chat-2512 (baza Gemma-3-4B; wydanie grudniowej serii 2512) — Apache 2.0 wg HF API (odczyt 2026-12-18). Lekki szczebel polskiej trasy testowej PLLuM obok wpisu 12B; ta sama dyscyplina: wyłącznie wydania Apache, wyłącznie dane nieklienckie, rezerwa biblioteczna bez aktywnej trasy.',
  },
  {
    key: 'mmlw-retrieval-roberta-large@huggingface',
    family: 'mmlw',
    provider: 'huggingface',
    model: 'sdadas/mmlw-retrieval-roberta-large',
    roles: ['embed'],
    license: 'Apache 2.0',
    requiresSecret: 'HF_TOKEN',
    access: 'free',
    contextTokens: null,
    costUsdPer1M: null,
    reserve: true,
    notes:
      'POLSKIE EMBEDDINGI — kanał pamięci CORE i wyszukiwania LENS (raport HF, pomysł 3: ROBIĆ po teście porównawczym). mmlw-retrieval-roberta-large (sdadas, RoBERTa-large; Apache 2.0 wg karty HF; ~239 tys. pobrań/30 dni — najczęściej pobierany polski model retrievalowy; czołówka polskich benchmarków PIRB/MTEB-PL). KANAŁ BIBLIOTECZNY: wagi do pobrania z Huba i liczenia w bezpiecznym kanale (własny/ZDR) — wpis NIE jest zewnętrznym API, do którego lecą teksty klientów; stoi na ogonie tabeli roli embed za kanałami, które już liczą. Walidacja na własnych danych przed decyzją (leaderboard ≠ wynik w domenie).',
  },
  {
    key: 'mmlw-retrieval-e5-large@huggingface',
    family: 'mmlw',
    provider: 'huggingface',
    model: 'sdadas/mmlw-retrieval-e5-large',
    roles: ['embed'],
    license: 'Apache 2.0',
    requiresSecret: 'HF_TOKEN',
    access: 'free',
    contextTokens: null,
    costUsdPer1M: null,
    reserve: true,
    notes:
      'Drugi polski embedder kanału pamięci: mmlw-retrieval-e5-large (destylat multilingual E5 na 60 mln par PL–EN; Apache 2.0 wg karty HF; PIRB NDCG@10 58,30). Para porównawcza dla wpisu roberta-large — test porównawczy na własnych danych rozstrzyga, który niesie rolę embed dla tekstów PL. Ten sam kanał biblioteczny: pobranie wag, liczenie w bezpiecznym kanale, zero tekstów klientów do zewnętrznego API.',
  },
  {
    key: 'polish-reranker-bge-v2@huggingface',
    family: 'mmlw',
    provider: 'huggingface',
    model: 'sdadas/polish-reranker-bge-v2',
    roles: ['embed'],
    license: 'Gemma Terms',
    requiresSecret: 'HF_TOKEN',
    access: 'free',
    contextTokens: null,
    costUsdPer1M: null,
    reserve: true,
    notes:
      'Polski reranker drugiego stopnia dla kanału retrieval (sdadas; ~92 tys. pobrań/30 dni): po embeddingach przelicza kolejność kandydatów w pamięci CORE i indeksie LENS. LICENCJA: karta HF deklaruje licencję „gemma" (Gemma Terms) — odczyt 2026-12-18; przed produkcyjnym użyciem zweryfikować warunki u źródła, bo baza modelu (XLM-RoBERTa/BGE) sugerowałaby inną licencję — rejestr zapisuje to, co deklaruje karta, nie domysł. Kanał biblioteczny jak wpisy mmlw (pobranie i liczenie lokalnie/ZDR).',
  },
  {
    key: 'bielik-guard-0.1b@huggingface',
    family: 'bielik',
    provider: 'huggingface',
    model: 'speakleash/Bielik-Guard-0.1B-v1.1',
    roles: ['safety'],
    license: 'Apache 2.0',
    requiresSecret: 'HF_TOKEN',
    access: 'free',
    contextTokens: null,
    costUsdPer1M: null,
    reserve: true,
    notes:
      'KANDYDAT ANTYFRAUDA LENS (raport HF, pomysł 7: TESTOWAĆ): Bielik Guard 0.1B v1.1 — polski klasyfikator bezpieczeństwa treści (SpeakLeash; baza sdadas/mmlw-roberta-base; Apache 2.0 wg karty HF, odczyt 2026-12-18; istnieje też wariant 0.5B v1.1 na bazie polish-roberta-8k). Mały model CPU: docelowo liczenie we własnym kanale na treściach przeglądanych w LENS (wykrywanie frauda/phishingu po polsku). REZERWA: stoi na ogonie tabeli roli safety; ewaluacja na danych publicznych/syntetycznych przed jakimkolwiek użyciem na treściach użytkowników (zapora: polityka unknown).',
  },
  // ---- HF: dopisane skanem katalogów 2026-12-18 (0.39.0) —
  // kolejna weryfikacja zapowiedziana w notach przyrostu 0.36.0:
  // nowsze wydania tych samych linii Apache 2.0, zweryfikowane
  // w HF Hub API tego dnia. Nadal REZERWA BIBLIOTECZNA (brak
  // darmowej trasy wykonawczej — patrz nagłówek sekcji HF).
  {
    key: 'bielik-11b-v3.2@huggingface',
    family: 'bielik',
    provider: 'huggingface',
    model: 'speakleash/Bielik-11B-v3.2-Instruct',
    roles: ['mission', 'chat_quality'],
    license: 'Apache 2.0',
    requiresSecret: 'HF_TOKEN',
    access: 'free',
    contextTokens: null,
    costUsdPer1M: null,
    reserve: true,
    notes:
      'Skan 2026-12-18: Bielik-11B-v3.2-Instruct — nowsze wydanie flagowego Bielika (karta HF: Apache 2.0, modyfikacja 2026-12-08; wariant „decision-model" z trybem decyzyjnym szablonu czatu i poziomami reasoning_effort). Zastępuje v3.0 jako bieżące wydanie linii w bibliotece; wpis v3.0 zostaje jako wydanie zweryfikowane przyrostem 0.36.0. REZERWA BIBLIOTECZNA jak cała sekcja HF: bez aktywnej trasy, wyłącznie dane nieklienckie po powstaniu bezpiecznego kanału.',
  },
  {
    key: 'pllum-12b-chat-2512@huggingface',
    family: 'pllum',
    provider: 'huggingface',
    model: 'CYFRAGOVPL/PLLuM-12B-chat-2512',
    roles: ['mission', 'chat_quality'],
    license: 'Apache 2.0',
    requiresSecret: 'HF_TOKEN',
    access: 'free',
    contextTokens: null,
    costUsdPer1M: null,
    reserve: true,
    notes:
      'Skan 2026-12-18: PLLuM-12B-chat-2512 — grudniowa generacja linii 12B (Apache 2.0 wg HF API; obok niej istnieje też wariant instruct-2512 — rejestr trzyma wariant chat jak przy generacji 2412). Podmiana zapowiedziana w nocie wpisu 2412 przyrostu 0.36.0, dokonana tą weryfikacją; wpis 2412 zostaje jako poprzednia generacja. Ta sama dyscyplina: wyłącznie wydania Apache 2.0 (wydania „nc" i Llama-PLLuM-70B-2512 na licencji Llama pominięte), wyłącznie dane nieklienckie, rezerwa biblioteczna.',
  },
  {
    key: 'bielik-guard-0.5b@huggingface',
    family: 'bielik',
    provider: 'huggingface',
    model: 'speakleash/Bielik-Guard-0.5B-v1.1',
    roles: ['safety'],
    license: 'Apache 2.0',
    requiresSecret: 'HF_TOKEN',
    access: 'free',
    contextTokens: null,
    costUsdPer1M: null,
    reserve: true,
    notes:
      'Skan 2026-12-18: Bielik Guard 0.5B v1.1 — większy brat wpisu 0.1B (baza PKOBP/polish-roberta-8k; Apache 2.0 wg karty HF) — ten sam kandydat antyfrauda LENS w wariancie mocniejszym. REZERWA BIBLIOTECZNA bez tabeli ról: ogon tabeli safety zostaje przy zmierzonej kolejności z 0.1B na końcu, a 0.5B czeka na ewaluację porównawczą na danych publicznych/syntetycznych (zapora: polityka unknown).',
  },
  // ============================================================
  // Qwen przez Alibaba Model Studio / DashScope (przyrost
  // 2026-12-21, polecenie właściciela: „Dodasz qwen do core
  // i wyciągnij api"). Rodzina podstawowa kolektywu (Qwen)
  // dostaje PIERWSZĄ trasę first-party: te same wagi, które
  // podłoga Workers AI i Groq serwują z drugiej ręki, prosto
  // od Alibaby — endpoint OpenAI-compatible regionu
  // międzynarodowego (Singapur), klucz DASHSCOPE_API_KEY.
  // Fakty zweryfikowane 2026-12-21 w oficjalnej dokumentacji
  // i cenniku Model Studio (rozdział 18 w docs/MODEL_COLLECTIVE.md).
  // ============================================================
  {
    key: 'qwen3.8-max@qwen',
    family: 'qwen3',
    provider: 'qwen',
    model: 'qwen3.8-max',
    roles: ['chat_quality', 'mission', 'verify', 'code', 'agent_tools'],
    license: 'Alibaba Model Studio Terms',
    requiresSecret: 'DASHSCOPE_API_KEY',
    access: 'paid',
    disabledReason:
      'Brak zweryfikowanej puli Free Quota (weryfikacja konsoli Model Studio 2026-12-22: model nie ma wiersza Free Quota — „No data found", więc nie ma na nim włączonego Stop-on-Exhaust i wywołanie mogłoby pójść jako pay-as-you-go) — trasa wstrzymana do ponownej weryfikacji puli; zasada darmowych API (właściciel 2026-12-16) zabrania wołać niezweryfikowanego modelu jako darmowego.',
    contextTokens: 1_000_000,
    costUsdPer1M: { in: 2.0, out: 6.0 },
    reserve: true,
    notes:
      'WPIS HISTORYCZNY — TRASA WSTRZYMANA (democja 2026-12-22, przyrost 0.47.0, decyzja właściciela: „Podłącz do CORE tylko zweryfikowane darmowe modele Alibaby"). Flagowiec first-party rodziny Qwen z przyrostu 2026-12-21 (cena katalogowa $2,00/$6,00 za 1M, kontekst do 1M, region Singapur). W pierwszym odczycie konsoli model figurował z pulą free, ale ZWERYFIKOWANY drugi odczyt Free Quota z 2026-12-22 nie pokazuje dla niego (ani dla qwen-plus/qwen-turbo/qwen3.5-235b) żadnego wiersza — nie ma więc wiersza, na którym dałoby się włączyć Stop-on-Exhaust, a wywołanie mogłoby zostać rozliczone pay-as-you-go od pierwszego tokenu. Żywa tura z 0.44.0 i tak dostawała od Alibaby HTTP 403 (status unverified_live). Dlatego wpis stoi wyłączony konstrukcyjnie (access paid + disabledReason, wzór muse-ember z 0.40.0), jest zdjęty z CHAT_CHAIN, CHAT_MODELS, tabel ról, fortecy egress i puli llmOptimizer — CORE go nie woła. Role powyżej to zapis historycznego przydziału, nie aktywna trasa. Przywrócenie wyłącznie po ponownej weryfikacji: wiersz Free Quota ze Stop-on-Exhaust ENABLED w konsoli Model Studio. Polityka treningu no_train bez zmian (regulamin Model Studio §4.48).',
  },
  {
    key: 'qwen3.8-flash@qwen',
    family: 'qwen3',
    provider: 'qwen',
    model: 'qwen3.8-flash',
    roles: ['chat_fast', 'chat_quality', 'mission'],
    license: 'Alibaba Model Studio Terms',
    requiresSecret: 'DASHSCOPE_API_KEY',
    access: 'paid',
    disabledReason:
      'Brak zweryfikowanej puli Free Quota (weryfikacja konsoli Model Studio 2026-12-22: brak wiersza Free Quota, brak włączonego Stop-on-Exhaust) — trasa wstrzymana do ponownej weryfikacji puli; zasada darmowych API (właściciel 2026-12-16).',
    contextTokens: 1_000_000,
    costUsdPer1M: { in: 0.15, out: 0.47 },
    reserve: true,
    notes:
      'WPIS HISTORYCZNY — TRASA WSTRZYMANA (democja 2026-12-22, przyrost 0.47.0): lekka trasa DashScope z przyrostu 2026-12-21 (model tur lekkich CHAT_LIGHT_MODELS.qwen i ogon tabel chat_fast; cena katalogowa $0,15/$0,47 za 1M, kontekst do 1M). Ten sam powód wyłączenia co wpis Max: w zweryfikowanym odczycie Free Quota z 2026-12-22 model nie ma wiersza puli („No data found"), więc jego darmowość nie jest zweryfikowana i CORE nie woła go jako darmowego. Zdjęty z CHAT_CHAIN, CHAT_LIGHT_MODELS, tabel ról, fortecy egress i puli llmOptimizer; role powyżej to zapis historyczny. Przywrócenie wyłącznie po ponownej weryfikacji puli ze Stop-on-Exhaust ENABLED.',
  },
  {
    key: 'qwen3-asr-flash@qwen',
    family: 'qwen-asr',
    provider: 'qwen',
    model: 'qwen3-asr-flash',
    roles: ['speech_to_text'],
    license: 'Alibaba Model Studio Terms',
    requiresSecret: 'DASHSCOPE_API_KEY',
    access: 'free',
    contextTokens: null,
    costUsdPer1M: null,
    reserve: true,
    notes:
      'STT Z POLSKIM (przyrost 2026-12-21) — REZERWA: Qwen3-ASR-Flash, model rozpoznawania mowy Model Studio; oficjalna lista języków API (dokumentacja Qwen-ASR, odczyt 2026-12-21) zawiera polski (pl) wśród 30 języków, cena API ok. $0,00009/s (~$0,32/h), z darmową pulą próbną regionu Singapur. Dlaczego rezerwa, a nie aktywna trasa: kanał wykonawczy NIE jest zgodny z kształtem dzisiejszych adapterów STT w src/voice.ts / src/egress.ts — Qwen-ASR woła się protokołem DashScope multimodal-generation (treść input_audio) albo compatible-mode o innym kształcie niż multipart Groq i JSON Google, więc wymaga OSOBNEGO adaptera wykonawczego (TODO w PROGRESS, przyrost 2026-12-21). Do czasu adaptera wpis jest wiedzą routingu i ogonem tabeli speech_to_text — transkrypcje nadal niosą Whisper (Groq/Workers AI), a wpis niczego nie udaje. Polityka treningu no_train jak cała trasa Model Studio.',
  },
  // ============================================================
  // Zweryfikowane darmowe modele Alibaby (przyrost 0.47.0,
  // 2026-12-22, decyzja właściciela: „Podłącz do CORE tylko
  // zweryfikowane darmowe modele Alibaby"). Kryterium wejścia
  // jest TWARDE i dowodowe: wpis musiał mieć w ZWERYFIKOWANYM
  // (drugim, potwierdzonym) odczycie strony Free Quota konsoli
  // Model Studio Intl (Singapur, 2026-12-22) własny wiersz puli
  // ze Stop-on-Exhaust ENABLED. Tylko 14 modeli ten odczyt
  // pokazał; z nich nazwane wprost w raporcie są wpisy poniżej.
  // Pozostałe identyfikatory rodziny qwen-audio-3.1 NIE zostały
  // w raporcie nazwane wprost — rejestr ich NIE zgaduje; wejdą
  // dopiero po dokładnym odczycie nazw z konsoli (nota w
  // docs/MODEL_COLLECTIVE.md rozdział 19 i w PROGRESS).
  // Wszystkie wpisy poniżej to REZERWA WYKONAWCZA: forteca
  // egress nie ma dziś ani kształtu embeddings, ani protokołu
  // DashScope multimodal-generation (obraz / audio / realtime),
  // więc żaden z nich nie ma trasy wykonawczej, kapy puli
  // llmOptimizer ani wywołań — dokładnie jak Qwen3-ASR-Flash
  // w 0.44.0 i wpisy HF w 0.36.0. Adapter = osobny przyrost.
  // ============================================================
  {
    key: 'qwen3.7-text-embedding@qwen',
    family: 'qwen3',
    provider: 'qwen',
    model: 'qwen3.7-text-embedding',
    roles: ['embed'],
    license: 'Alibaba Model Studio Terms',
    requiresSecret: 'DASHSCOPE_API_KEY',
    access: 'free',
    freeVerifiedAt: '2026-12-22',
    contextTokens: null,
    costUsdPer1M: null,
    reserve: true,
    notes:
      'ZWERYFIKOWANY DARMOWY EMBEDDING (przyrost 0.47.0): wiersz Free Quota ze Stop-on-Exhaust ENABLED w zweryfikowanym odczycie konsoli Model Studio z 2026-12-22 (pula embeddingów raportowana na 100 mln tokenów do 2027-03-21 — liczba z pierwszego odczytu, w rejestrze zapisana jako kontekst, nie jako kapa). REZERWA WYKONAWCZA: compatible-mode ma kształt /embeddings, ale forteca egress (src/egress.ts) nie ma dziś ŻADNEGO wywołania embeddings — zna tylko chat completions, binding Workers AI i kształty głosowe — więc wpis nie ma trasy wykonawczej ani kapy puli i niczego nie udaje; adapter embeddings to osobny przyrost. Docelowo: kanał pamięci CORE i wyszukiwanie LENS na trasie no_train. Polityka treningu no_train jak cała trasa Model Studio; sekret DASHSCOPE_API_KEY (klucz workspace, Singapur).',
  },
  {
    key: 'wan2.7-image-pro@qwen',
    family: 'wan',
    provider: 'qwen',
    model: 'wan2.7-image-pro',
    roles: ['image_generation'],
    license: 'Alibaba Model Studio Terms',
    requiresSecret: 'DASHSCOPE_API_KEY',
    access: 'free',
    freeVerifiedAt: '2026-12-22',
    contextTokens: null,
    costUsdPer1M: null,
    reserve: true,
    notes:
      'ZWERYFIKOWANE DARMOWE GENEROWANIE OBRAZU — szczebel Pro (przyrost 0.47.0): wiersz Free Quota ze Stop-on-Exhaust ENABLED w zweryfikowanym odczycie konsoli Model Studio z 2026-12-22. REZERWA WYKONAWCZA: generowanie obrazu Wan idzie natywnym protokołem DashScope (multimodal-generation), który nie mieści się w żadnym istniejącym kształcie adaptera egress (chat / binding / głos) — wpis nie ma trasy wykonawczej ani kapy puli i niczego nie udaje; adapter obrazu to osobny przyrost. Polityka treningu no_train; sekret DASHSCOPE_API_KEY.',
  },
  {
    key: 'wan2.7-image@qwen',
    family: 'wan',
    provider: 'qwen',
    model: 'wan2.7-image',
    roles: ['image_generation'],
    license: 'Alibaba Model Studio Terms',
    requiresSecret: 'DASHSCOPE_API_KEY',
    access: 'free',
    freeVerifiedAt: '2026-12-22',
    contextTokens: null,
    costUsdPer1M: null,
    reserve: true,
    notes:
      'ZWERYFIKOWANE DARMOWE GENEROWANIE OBRAZU — szczebel podstawowy (przyrost 0.47.0): wiersz Free Quota ze Stop-on-Exhaust ENABLED w zweryfikowanym odczycie konsoli Model Studio z 2026-12-22. REZERWA WYKONAWCZA jak wpis Pro powyżej: natywny protokół DashScope poza istniejącymi kształtami adapterów, brak trasy wykonawczej i kapy puli do czasu osobnego przyrostu adaptera. Polityka treningu no_train; sekret DASHSCOPE_API_KEY.',
  },
  {
    key: 'qwen-audio-3.1-tts-next@qwen',
    family: 'qwen-audio',
    provider: 'qwen',
    model: 'qwen-audio-3.1-tts-next',
    roles: ['text_to_speech'],
    license: 'Alibaba Model Studio Terms',
    requiresSecret: 'DASHSCOPE_API_KEY',
    access: 'free',
    freeVerifiedAt: '2026-12-22',
    contextTokens: null,
    costUsdPer1M: null,
    reserve: true,
    notes:
      'ZWERYFIKOWANY DARMOWY TTS (przyrost 0.47.0): model syntezy mowy rodziny qwen-audio-3.1 nazwany wprost w raporcie weryfikacji; wiersz Free Quota ze Stop-on-Exhaust ENABLED w odczycie konsoli z 2026-12-22. REZERWA WYKONAWCZA: synteza DashScope wymaga protokołu multimodal-generation o innym kształcie niż dzisiejsze kanały TTS w src/voice.ts (Google JSON, NVIDIA NVCF) — wpis nie ma trasy wykonawczej ani kapy puli; głos CORE/HALO nadal niosą sprawdzone kanały, a wpis niczego nie udaje. UWAGA JĘZYKOWA: polski TTS Alibaby NIE jest zweryfikowany (ocena z 2026-12-21: CosyVoice/Qwen-TTS bez polskiego) — wpis jest rezerwą technologiczną, nie obietnicą polskiego głosu. Polityka treningu no_train; sekret DASHSCOPE_API_KEY.',
  },
  {
    key: 'fun-asr-flash-2026-06-15@qwen',
    family: 'qwen-asr',
    provider: 'qwen',
    model: 'fun-asr-flash-2026-06-15',
    roles: ['speech_to_text'],
    license: 'Alibaba Model Studio Terms',
    requiresSecret: 'DASHSCOPE_API_KEY',
    access: 'free',
    freeVerifiedAt: '2026-12-22',
    contextTokens: null,
    costUsdPer1M: null,
    reserve: true,
    notes:
      'ZWERYFIKOWANE DARMOWE STT (przyrost 0.47.0): identyfikator z datą nazwany wprost w raporcie weryfikacji; wiersz Free Quota ze Stop-on-Exhaust ENABLED w odczycie konsoli Model Studio z 2026-12-22. REZERWA WYKONAWCZA: kanał ASR DashScope (multimodal-generation / input_audio) nie mieści się w dzisiejszych adapterach STT (multipart Groq, JSON Google) — wpis stoi w ogonie tabeli speech_to_text za rezerwą Qwen3-ASR-Flash, bez trasy wykonawczej i kapy puli; transkrypcje nadal niosą Whisper (Groq/Workers AI). Polityka treningu no_train; sekret DASHSCOPE_API_KEY.',
  },
  {
    key: 'qwen-audio-3.1-realtime-plus@qwen',
    family: 'qwen-audio',
    provider: 'qwen',
    model: 'qwen-audio-3.1-realtime-plus',
    roles: ['realtime_voice'],
    license: 'Alibaba Model Studio Terms',
    requiresSecret: 'DASHSCOPE_API_KEY',
    access: 'free',
    freeVerifiedAt: '2026-12-22',
    contextTokens: null,
    costUsdPer1M: null,
    reserve: true,
    notes:
      'ZWERYFIKOWANY DARMOWY REALTIME (przyrost 0.47.0): model rozmowy głosowej w czasie rzeczywistym rodziny qwen-audio-3.1 nazwany wprost w raporcie weryfikacji; wiersz Free Quota ze Stop-on-Exhaust ENABLED w odczycie konsoli z 2026-12-22. REZERWA: taksonomia kolektywu nie miała dotąd roli realtime — wpis niesie nową rolę realtime_voice jako rezerwę z tą notą; kanał realtime (sesja WebSocket DashScope) to zupełnie nowy protokół poza fortecą egress, więc brak trasy wykonawczej i kapy puli do osobnego przyrostu. Docelowo kandydat na tor rozmów głosowych CORE/HALO po weryfikacji polskiego. Polityka treningu no_train; sekret DASHSCOPE_API_KEY.',
  },
];

const ENTRY_BY_KEY = new Map(MODEL_COLLECTIVE.map((e) => [e.key, e]));

export function collectiveEntry(key: string): CollectiveModelEntry | null {
  return ENTRY_BY_KEY.get(key) ?? null;
}

export function familyOfModel(provider: string, model: string): ModelFamily | null {
  const entry = MODEL_COLLECTIVE.find((e) => e.provider === provider && e.model === model);
  if (entry) return entry.family;
  // Off-registry models still get a family reading from their id,
  // so cross-verification can reason about a producer the registry
  // does not carry (e.g. a legacy tier model): the id prefixes are
  // the providers' own naming, not a guess about capability.
  const id = model.toLowerCase();
  if (id.includes('qwen-audio')) return 'qwen-audio';
  if (id.includes('fun-asr')) return 'qwen-asr';
  if (id.includes('wan')) return 'wan';
  if (id.includes('qwen') || id.includes('qwq')) return 'qwen3';
  if (id.includes('gpt-oss')) return 'gpt-oss';
  if (id.includes('deepseek')) return 'deepseek';
  if (id.includes('glm')) return 'glm';
  if (id.includes('kimi')) return 'kimi';
  if (id.includes('muse')) return 'muse';
  if (id.includes('nemotron')) return 'nemotron';
  if (id.includes('gemini')) return 'gemini';
  if (id.includes('gemma')) return 'gemma';
  if (id.includes('llama')) return 'llama';
  if (id.includes('minimax')) return 'minimax';
  if (id.includes('starcoder')) return 'starcoder';
  if (id.includes('whisper')) return 'whisper';
  if (id.includes('orpheus')) return 'orpheus';
  if (id.includes('inkling')) return 'inkling';
  if (id.includes('laguna')) return 'poolside';
  if (id.includes('step-')) return 'stepfun';
  if (id.includes('arctic')) return 'snowflake';
  if (id.includes('pplx')) return 'perplexity';
  if (id.includes('allam')) return 'allam';
  if (id.includes('gliner')) return 'gliner';
  if (id.includes('cosmos')) return 'cosmos';
  if (id.includes('riva')) return 'riva';
  if (id.includes('bielik')) return 'bielik';
  if (id.includes('pllum')) return 'pllum';
  if (id.includes('mmlw')) return 'mmlw';
  if (id.includes('mistral')) return 'mistral';
  if (id.includes('eurollm')) return 'eurollm';
  if (id.includes('bge')) return 'bge';
  return null;
}

/** Base candidate order per task type (registry keys). This table
 * is the role assignment of the collective — Router v2 starts
 * here and only then applies configuration, Failure Memory and
 * calibration. Every list ends at the foundation or the platform
 * reserve, so a plan always contains the emergency floor. */
export const ROLE_TABLE: Record<ModelTaskType, readonly string[]> = {
  // Układ właściciela 2026-12-16 po teście porównawczym bench-v1:
  // podstawa darmowa = Qwen3.8-27B (Groq, 25/25), worker szybki =
  // gpt-oss-120b (Groq, 88%, 1,3 s), supervisor i zadania trudne =
  // Nemotron 3 Ultra (92%, wolny — poziom nadzoru, nie każdego
  // kroku), sędzia = zawsze inna rodzina niż producent (router
  // wymusza to w planModelRoute; kolejność poniżej stawia
  // Nemotrona przed producentami Qwen/gpt-oss, a gpt-oss przed
  // producentami NVIDIA). Podłoga Workers AI zamyka każdą listę.
  // Democja 2026-12-22 (0.47.0): qwen3.8-flash@qwen i
  // qwen3.8-max@qwen ZDJĘTE z tabel czatu — brak zweryfikowanej
  // puli Free Quota (patrz noty wpisów); żadna aktywna tabela nie
  // prowadzi niezweryfikowanego modelu Alibaby.
  // Democja 2026-12-22 (0.48.0): WSZYSTKIE wpisy @gemini ZDJĘTE
  // z tabel (decyzja właściciela: trasa nigdy nie potwierdziła
  // żywej odpowiedzi; trening na darmowym tierze; ryzyko
  // płatnego Tier 1). Głową tabel verify/forecast/agent_long
  // zostaje Nemotron 3 Ultra (najmocniejszy darmowy wpis
  // rejestru). Dostawca 'mistral' (API) nigdy nie miał wpisów
  // kolektywu — jego democja 0.48.0 dotyczy płaszczyzny czatu
  // i fortecy; wpis mistral-small-3.1@workers-ai to inne wagi
  // na innej trasie (pula neuronów) i zostaje bez zmian.
  chat_fast: ['gpt-oss-120b@groq', 'qwen3.8-27b@groq', 'gpt-oss-20b@groq', BASE_MODEL_KEY, 'gpt-oss-120b@workers-ai', 'glm-4.7-flash@workers-ai', 'gemma-4-26b-a4b@workers-ai', 'gemma-4-31b@openrouter'],
  // UZUPEŁNIENIE DECYZJI 12:27 (2026-12-22, etap 4 przyrostu
  // workflow): właściciel nakazał Nemotrona 3 Ultra PIERWSZYM
  // kandydatem ról verify/forecast/mission/chat_quality —
  // verify i forecast już go prowadziły, ale mission i
  // chat_quality nadal otwierał Qwen3.8-27B@Groq, więc decyzja
  // była wdrożona połowicznie (audyt workflow 2026-12-22).
  // Obie tabele prowadzą od teraz głową; Qwen zostaje drugim
  // kandydatem (szybki worker Groq), podłoga bez zmian.
  // ZMIANA GŁOWY 0.53.0 (decyzja właściciela 2026-12-22 20:30:
  // „Od razu ustaw gpt-oss-120b jako głowę, Nemotron do
  // prognoz"): głową chat_quality i verify zostaje
  // gpt-oss-120b@groq — model, który wieczorem 2026-12-22
  // FAKTYCZNIE obsłużył tury trybu POTWÓR i testy wiedzy, gdy
  // Nemotron 3 Ultra, próbowany jako pierwszy w obu turach,
  // dwukrotnie skończył się timeoutem (550B na darmowym
  // endpoincie NVIDIA jest najmocniejszy w rejestrze, ale za
  // wolny na tury interaktywne — głowa, która nie zdąża
  // odpowiedzieć, jest wąskim gardłem, nie głową). Nemotron
  // schodzi do roli, w której latencja nie boli: forecast
  // prowadzi jak dotąd (prognozy i scenariusze, ogon
  // workflow), w verify stoi DRUGI — gdy producentem jest
  // sam gpt-oss-120b, reguła różnorodności rodzin routera
  // i tak stawia Nemotrona sędzią pracy głowy, więc
  // najmocniejszy model nadal weryfikuje to, co głowa
  // wyprodukowała; w chat_quality stoi trzeci jako ciężka
  // rezerwa jakościowa za dwoma szybkimi workerami Groq.
  // Tabele mission i agent_long BEZ ZMIAN: decyzja nazywa
  // czat, weryfikację i prognozy — misji nie dotyczy.
  chat_quality: ['gpt-oss-120b@groq', 'qwen3.8-27b@groq', 'nemotron-3-ultra@nvidia', 'qwen3-32b@openrouter', 'gpt-oss-120b@workers-ai', BASE_MODEL_KEY, 'glm-5.3@openrouter'],
  mission: ['nemotron-3-ultra@nvidia', 'qwen3.8-27b@groq', BASE_MODEL_KEY, 'gpt-oss-120b@groq', 'llama-3.3-70b@workers-ai', 'gpt-oss-120b@workers-ai', 'qwen3-235b@openrouter', 'deepseek-r1@openrouter', 'glm-4.5-air@openrouter'],
  verify: ['gpt-oss-120b@groq', 'nemotron-3-ultra@nvidia', 'gpt-oss-120b@workers-ai', 'qwen3-235b@openrouter', 'llama-3.3-70b@workers-ai', BASE_MODEL_KEY],
  forecast: ['nemotron-3-ultra@nvidia', 'qwen3.8-27b@groq', BASE_MODEL_KEY, 'llama-3.3-70b@workers-ai', 'qwen3-235b@openrouter', 'deepseek-r1@openrouter', 'qwen3-32b@openrouter', 'gpt-oss-120b@workers-ai'],
  code: ['qwen3.8-27b@groq', 'nemotron-3-ultra@nvidia', 'gpt-oss-120b@groq', 'qwen3-235b@openrouter', BASE_MODEL_KEY],
  agent_tools: ['qwen3.8-27b@groq', 'nemotron-3-ultra@nvidia', 'glm-4.5-air@openrouter', 'kimi-k2@openrouter', 'gpt-oss-120b@groq', BASE_MODEL_KEY],
  agent_long: ['nemotron-3-ultra@nvidia', 'kimi-k2@openrouter', 'glm-4.5-air@openrouter', 'qwen3-235b@openrouter', 'qwen3.8-27b@groq', BASE_MODEL_KEY],
  // Specjaliści (przyrost potwora): role wąskie, modele dobrane
  // do zadania, nie „do wszystkiego". Wpisy rezerwowe stoją za
  // pierwszym kandydatem albo poza listą (sam wpis w rejestrze).
  // Ogon embed (przyrost HF 2026-12-18): polskie embeddingi
  // mmlw z Huba jako kanał pamięci/wyszukiwania — wpisy
  // biblioteczne (pobranie wag, liczenie w bezpiecznym kanale),
  // dlatego stoją ZA kanałami, które już liczą, i nigdy nie
  // prowadzą tabeli.
  // Ogon embed (przyrost 0.47.0): zweryfikowany darmowy
  // embedding Alibaby jako REZERWA za biblioteką HF — kanałami,
  // które dziś nie liczą; forteca egress nie ma kształtu
  // embeddings, więc wpis niczego nie prowadzi (patrz nota).
  embed: ['qwen3-embedding@workers-ai', 'bge-m3@workers-ai', 'nemotron-3.5-embed-1b@nvidia', 'nemotron-3.5-embed-8b@nvidia', 'arctic-embed-l@nvidia', 'mmlw-retrieval-roberta-large@huggingface', 'mmlw-retrieval-e5-large@huggingface', 'polish-reranker-bge-v2@huggingface', 'qwen3.7-text-embedding@qwen'],
  translate: ['riva-translate-4b@nvidia', 'qwen3.8-27b@groq', BASE_MODEL_KEY],
  // Ogon safety (przyrost HF 2026-12-18): Bielik Guard jako
  // kandydat antyfrauda LENS — rezerwa biblioteczna za
  // strażnikami z żywymi kanałami.
  safety: ['nemotron-safety-guard@nvidia', 'gpt-oss-safeguard-20b@groq', 'llama-guard-3@workers-ai', 'llama-prompt-guard-2-86m@groq', 'bielik-guard-0.1b@huggingface'],
  pii_scan: ['gliner2-pii@nvidia', 'llama-prompt-guard-2-86m@groq'],
  vision: ['cosmos-reason2@nvidia', 'nemotron-super-vl@nvidia', 'llama-4-scout@workers-ai', 'llama-3.2-11b-vision@workers-ai'],
  documents: ['nemotron-super-vl@nvidia', 'embed-qa-4@nvidia', 'nv-embedqa-mistral-7b@nvidia', 'nemoretriever-vlm@nvidia'],
  // Ogon speech_to_text (przyrost Qwen 2026-12-21): Qwen3-ASR-Flash
  // jako rezerwa z polskim — stoi za kanałami Whisper, które dziś
  // realnie transkrybują; adapter wykonawczy DashScope to osobny
  // przyrost (patrz nota wpisu w rejestrze).
  // Drugi ogon STT (przyrost 0.47.0): fun-asr-flash jako
  // zweryfikowana darmowa rezerwa za Qwen3-ASR-Flash.
  speech_to_text: ['whisper-large-v3-turbo@groq', 'whisper-large-v3@groq', 'whisper-large-v3-turbo@workers-ai', 'qwen3-asr-flash@qwen', 'fun-asr-flash-2026-06-15@qwen'],
  // Ogon TTS (przyrost 0.47.0): zweryfikowany darmowy TTS
  // Alibaby jako rezerwa — polski niezweryfikowany, głos nadal
  // niosą kanały Orpheus/Google (patrz nota wpisu).
  text_to_speech: ['orpheus-v1-english@groq', 'orpheus-arabic-saudi@groq', 'qwen-audio-3.1-tts-next@qwen'],
  video_check: ['ai-synthetic-video-detector@nvidia', 'cosmos-reason2@nvidia'],
  // Nowe tabele rezerwowe (przyrost 0.47.0): generowanie obrazu
  // Wan i głos realtime Alibaby — wyłącznie wpisy zweryfikowane
  // jako darmowe, wszystkie rezerwowe (brak adaptera wykonawczego
  // w fortecy egress), więc tabele są wiedzą routingu, nie trasą.
  image_generation: ['wan2.7-image-pro@qwen', 'wan2.7-image@qwen'],
  realtime_voice: ['qwen-audio-3.1-realtime-plus@qwen'],
};

// ------------------------------------------------------------ configuration
export type CollectiveEntryStatus = 'ready' | 'unverified_live' | 'unconfigured' | 'disabled';

export function entryConfigured(env: Env, entry: CollectiveModelEntry): boolean {
  // FREE_ONLY_RULE: a paid entry is never configured, even when
  // its secret is present — the disable is a policy fact, not a
  // configuration gap, and only the owner can lift it.
  if (entry.access === 'paid') return false;
  if (env.CF_TEST_MODE === '1') return true; // deterministic fakes serve every slot in tests
  if (entry.provider === 'workers-ai') return Boolean(env.AI);
  if (entry.requiresSecret === 'GROQ_API_KEY') return Boolean(env.GROQ_API_KEY);
  if (entry.requiresSecret === 'GEMINI_API_KEY') return Boolean(env.GEMINI_API_KEY);
  if (entry.requiresSecret === 'OPENROUTER_API_KEY') return Boolean(env.OPENROUTER_API_KEY);
  if (entry.requiresSecret === 'NVIDIA_API_KEY') return Boolean(env.NVIDIA_API_KEY);
  if (entry.requiresSecret === 'HF_TOKEN') return Boolean(env.HF_TOKEN);
  if (entry.requiresSecret === 'DASHSCOPE_API_KEY') return Boolean(env.DASHSCOPE_API_KEY);
  return false;
}

export function entryStatus(env: Env, entry: CollectiveModelEntry): CollectiveEntryStatus {
  if (entry.access === 'paid') return 'disabled';
  if (!entryConfigured(env, entry)) return 'unconfigured';
  return env.CF_TEST_MODE === '1' ? 'ready' : 'unverified_live';
}

/** The status block for /v1/core/status and /v1/core/models: the
 * foundation, the emergency-floor flag and every entry's honest
 * configuration state. Nothing here is inferred — configured
 * means the binding or the secret is present. */
export function modelCollectiveStatus(env: Env): {
  base: { key: string; provider: string; model: string; family: ModelFamily; status: CollectiveEntryStatus };
  emergency_mode_capable: boolean;
  entries: { key: string; provider: string; model: string; family: ModelFamily; roles: readonly ModelTaskType[]; license: string; access: 'free' | 'paid'; training_policy: TrainingPolicy; disabled_reason: string | null; status: CollectiveEntryStatus }[];
} {
  const base = collectiveEntry(BASE_MODEL_KEY)!;
  const entries = MODEL_COLLECTIVE.map((e) => ({
    key: e.key,
    provider: e.provider,
    model: e.model,
    family: e.family,
    roles: e.roles,
    license: e.license,
    access: e.access,
    training_policy: trainingPolicyOf(e),
    disabled_reason: e.access === 'paid' ? (e.disabledReason ?? FREE_ONLY_RULE) : null,
    status: entryStatus(env, e),
  }));
  return {
    base: { key: base.key, provider: base.provider, model: base.model, family: base.family, status: entryStatus(env, base) },
    emergency_mode_capable: entryConfigured(env, base),
    entries,
  };
}

// ------------------------------------------------------------ learning loop 1: Failure Memory demotion
/** A model with at least this many recorded failures in a domain
 * loses priority IN THAT DOMAIN (the CF-7 anti-repeat threshold,
 * applied per domain). Demotion is not exclusion: the model goes
 * to the end of the candidate list for the domain and can still
 * serve when the ladder above it is unavailable. */
export const DOMAIN_DEMOTION_THRESHOLD = 2;

/** Failure occurrences per `provider/model` in one domain, read
 * from the Failure Memory records (kind 'model_call', the domain
 * carried in the record context since CF-26). Records written
 * before CF-26 carry no domain and demote nobody — an unknown
 * domain is not evidence about any domain. */
export async function domainFailureCounts(
  db: D1Database,
  organizationId: string,
  domain: ModelTaskType,
): Promise<Map<string, number>> {
  const { results } = await db
    .prepare(
      `SELECT model_ref, SUM(occurrences) AS total FROM failures
        WHERE org_id = ? AND kind = 'model_call' AND model_ref IS NOT NULL
          AND context_json LIKE ?
        GROUP BY model_ref`,
    )
    .bind(organizationId, `%"domain":"${domain}"%`)
    .all<{ model_ref: string; total: number }>()
    .catch(() => ({ results: [] as { model_ref: string; total: number }[] }));
  return new Map(results.map((r) => [r.model_ref, Number(r.total)]));
}

// ------------------------------------------------------------ learning loop 2: calibration capital
/** Settled, scored forecasts needed before capital is a number
 * (below it the capital is null = unknown, never zero — absence
 * of evidence is not evidence of weakness; CF-24 parity). */
export const MODEL_FORECAST_MIN_SAMPLE = 5;

export interface CalibrationCapital {
  settled: number;
  scored: number;
  mean_brier: number | null;
  /** 0..100: 100 = perfect predictions, 0 = coin-flip (Brier
   * 0.25) or worse. Null while the sample is below the minimum. */
  capital: number | null;
  calibration_status: 'tracking' | 'insufficient_data';
}

export function capitalFromStats(settled: number, scored: number, meanBrier: number | null): CalibrationCapital {
  if (scored < MODEL_FORECAST_MIN_SAMPLE || meanBrier === null) {
    return { settled, scored, mean_brier: meanBrier, capital: null, calibration_status: 'insufficient_data' };
  }
  const capital = Math.max(0, Math.round(100 * (1 - meanBrier / 0.25)));
  return { settled, scored, mean_brier: Math.round(meanBrier * 10_000) / 10_000, capital, calibration_status: 'tracking' };
}

export interface ModelCapitalView {
  /** keyed `provider/model` */
  by_model: Record<string, CalibrationCapital>;
  /** keyed `provider/model|domain` */
  by_model_domain: Record<string, CalibrationCapital>;
  open_forecasts: number;
  overdue_forecasts: number;
}

export async function modelCalibrationCapital(db: D1Database, organizationId: string): Promise<ModelCapitalView> {
  const { results } = await db
    .prepare(
      `SELECT provider, model, domain, COUNT(*) AS settled,
              SUM(CASE WHEN brier_score IS NOT NULL THEN 1 ELSE 0 END) AS scored,
              AVG(brier_score) AS mean_brier
         FROM model_forecasts
        WHERE org_id = ? AND status = 'settled'
        GROUP BY provider, model, domain`,
    )
    .bind(organizationId)
    .all<{ provider: string; model: string; domain: string; settled: number; scored: number; mean_brier: number | null }>()
    .catch(() => ({ results: [] as { provider: string; model: string; domain: string; settled: number; scored: number; mean_brier: number | null }[] }));
  const byModelDomain: Record<string, CalibrationCapital> = {};
  const modelAgg = new Map<string, { settled: number; scored: number; brierSum: number }>();
  for (const r of results) {
    const ref = `${r.provider}/${r.model}`;
    byModelDomain[`${ref}|${r.domain}`] = capitalFromStats(Number(r.settled), Number(r.scored), r.mean_brier);
    const agg = modelAgg.get(ref) ?? { settled: 0, scored: 0, brierSum: 0 };
    agg.settled += Number(r.settled);
    agg.scored += Number(r.scored);
    if (r.mean_brier !== null && Number(r.scored) > 0) agg.brierSum += r.mean_brier * Number(r.scored);
    modelAgg.set(ref, agg);
  }
  const byModel: Record<string, CalibrationCapital> = {};
  for (const [ref, agg] of modelAgg) {
    byModel[ref] = capitalFromStats(agg.settled, agg.scored, agg.scored > 0 ? agg.brierSum / agg.scored : null);
  }
  const openRow = await db
    .prepare(
      `SELECT COUNT(*) AS open_count,
              SUM(CASE WHEN due_at < ? THEN 1 ELSE 0 END) AS overdue_count
         FROM model_forecasts WHERE org_id = ? AND status = 'open'`,
    )
    .bind(nowIso(), organizationId)
    .first<{ open_count: number; overdue_count: number | null }>()
    .catch(() => null);
  return {
    by_model: byModel,
    by_model_domain: byModelDomain,
    open_forecasts: Number(openRow?.open_count ?? 0),
    overdue_forecasts: Number(openRow?.overdue_count ?? 0),
  };
}

// ------------------------------------------------------------ forecasts (record + settle)
export interface ModelForecastRow {
  id: string;
  org_id: string;
  provider: string;
  model: string;
  domain: string;
  claim: string;
  probability: number;
  due_at: string;
  criterion: string;
  status: string;
  outcome: number | null;
  brier_score: number | null;
  created_at: string;
  settled_at: string | null;
}

/** Record a model-issued forecast. A forecast without a producer,
 * a probability, a due date or a judgement criterion is refused
 * — it could never be settled, and an unsettleable forecast is
 * decoration, not prediction (docs/MODEL_COLLECTIVE.md §6.2). */
export async function recordModelForecast(
  db: D1Database,
  input: {
    organizationId: string;
    provider: string;
    model: string;
    domain: string;
    claim: string;
    probability: number;
    dueAt: string;
    criterion: string;
  },
): Promise<ModelForecastRow> {
  const claim = (input.claim ?? '').trim();
  const criterion = (input.criterion ?? '').trim();
  const domain = (input.domain ?? '').trim();
  if (!input.provider || !input.model) throw new Error('model_forecast: provider and model (the producer) are required');
  if (!domain) throw new Error('model_forecast: domain is required — capital is earned per domain');
  if (!claim) throw new Error('model_forecast: claim is required');
  if (!criterion) throw new Error('model_forecast: criterion is required — a forecast nobody can judge can never be settled');
  if (typeof input.probability !== 'number' || !(input.probability >= 0 && input.probability <= 1)) {
    throw new Error('model_forecast: probability must be a number in [0, 1]');
  }
  if (!input.dueAt || Number.isNaN(Date.parse(input.dueAt))) {
    throw new Error('model_forecast: dueAt must be an ISO date — a forecast without a deadline is not a forecast');
  }
  const row: ModelForecastRow = {
    id: newId(),
    org_id: input.organizationId,
    provider: input.provider,
    model: input.model,
    domain,
    claim: claim.slice(0, 2000),
    probability: input.probability,
    due_at: new Date(input.dueAt).toISOString(),
    criterion: criterion.slice(0, 1000),
    status: 'open',
    outcome: null,
    brier_score: null,
    created_at: nowIso(),
    settled_at: null,
  };
  await db
    .prepare(
      `INSERT INTO model_forecasts (id, org_id, provider, model, domain, claim, probability, due_at, criterion, status, outcome, brier_score, created_at, settled_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', NULL, NULL, ?, NULL)`,
    )
    .bind(row.id, row.org_id, row.provider, row.model, row.domain, row.claim, row.probability, row.due_at, row.criterion, row.created_at)
    .run();
  await appendAudit(db, {
    organizationId: input.organizationId,
    actorType: 'system',
    action: 'model_forecast.recorded',
    entityType: 'model_forecast',
    entityId: row.id,
    metadata: { provider: row.provider, model: row.model, domain: row.domain, probability: row.probability, due_at: row.due_at },
  }).catch(() => undefined);
  return row;
}

/** Settle a forecast after its fact is known. outcome 1/0 scores
 * the Brier; outcome null settles as undecidable (counts as
 * settled, never as scored). Settling twice is refused. */
export async function settleModelForecast(
  db: D1Database,
  input: { organizationId: string; forecastId: string; outcome: 0 | 1 | null },
): Promise<ModelForecastRow> {
  const row = await db
    .prepare('SELECT * FROM model_forecasts WHERE org_id = ? AND id = ?')
    .bind(input.organizationId, input.forecastId)
    .first<ModelForecastRow>();
  if (!row) throw new Error('model_forecast: forecast not found');
  if (row.status !== 'open') throw new Error('model_forecast: forecast is already settled');
  const brier = input.outcome === null ? null : brierBinary(row.probability, input.outcome);
  const settledAt = nowIso();
  await db
    .prepare("UPDATE model_forecasts SET status = 'settled', outcome = ?, brier_score = ?, settled_at = ? WHERE id = ? AND status = 'open'")
    .bind(input.outcome, brier, settledAt, row.id)
    .run();
  await appendAudit(db, {
    organizationId: input.organizationId,
    actorType: 'system',
    action: 'model_forecast.settled',
    entityType: 'model_forecast',
    entityId: row.id,
    metadata: { provider: row.provider, model: row.model, domain: row.domain, outcome: input.outcome, brier_score: brier },
  }).catch(() => undefined);
  return { ...row, status: 'settled', outcome: input.outcome, brier_score: brier, settled_at: settledAt };
}

export async function listModelForecasts(
  db: D1Database,
  organizationId: string,
  status?: 'open' | 'settled',
): Promise<ModelForecastRow[]> {
  const query = status
    ? db.prepare('SELECT * FROM model_forecasts WHERE org_id = ? AND status = ? ORDER BY due_at ASC LIMIT 200').bind(organizationId, status)
    : db.prepare('SELECT * FROM model_forecasts WHERE org_id = ? ORDER BY due_at ASC LIMIT 200').bind(organizationId);
  const { results } = await query.all<ModelForecastRow>();
  return results;
}

// ------------------------------------------------------------ Router v2
export interface RouteCandidate {
  key: string;
  provider: string;
  model: string;
  family: ModelFamily;
  configured: boolean;
  demoted_in_domain: boolean;
  domain_failures: number;
  capital: number | null;
  /** Zapora danych: the provider's training policy, and whether
   * it bars this candidate from serving the plan's data class. */
  training_policy: TrainingPolicy;
  firewall_blocked: boolean;
  reasons: string[];
}

export interface ModelRoutePlan {
  task_type: ModelTaskType;
  candidates: RouteCandidate[];
  /** Registry key of the role table's first entry on this plane. */
  primary_key: string | null;
  /** Registry key that would serve first (first configured in the
   * final order), or null when nothing is configured. */
  serving_key: string | null;
  degraded: boolean;
  /** Why the route is what it is: every deviation from the naive
   * primary choice (unconfigured primary, demotion, calibration
   * reorder) plus the cross-verification fact when it applies. */
  degradation_reasons: string[];
}

/**
 * Router v2: order the collective for one task. Deterministic —
 * the same registry, Failure Memory and capital always produce
 * the same plan, and every reordering carries its reason:
 *  1. the role table's base order for the task type;
 *  2. `verify` with a known producer: other families first
 *     (cross-verification), then the producer's own family;
 *  3. `forecast`: calibration capital in the domain reorders
 *     (unknown capital counts as mid-scale 50, never as zero);
 *  4. Failure Memory demotion moves a model to the END of the
 *     list for the domain it failed in (never off the list);
 *  5. configuration is reported, not hidden: an unconfigured
 *     candidate stays in the plan with configured=false, so the
 *     trace shows what a pasted secret would unlock.
 * `plane: 'mission'` restricts the plan to the Workers AI track —
 * the only track the mission plane executes today.
 */
export async function planModelRoute(
  db: D1Database,
  env: Env,
  input: {
    organizationId: string;
    taskType: ModelTaskType;
    producerModel?: { provider: string; model: string };
    plane?: 'mission' | 'any';
    /** The class of data this task would send to the model.
     * Anything above 'public' may only ride a no_train route
     * (zapora danych przed treningiem, właściciel 2026-12-16).
     * Absent = 'public' (the historical behaviour for callers
     * that carry no client or people data). */
    dataClass?: 'public' | 'confidential' | 'people';
  },
): Promise<ModelRoutePlan> {
  const taskType = input.taskType;
  let keys = [...(ROLE_TABLE[taskType] ?? ROLE_TABLE.mission)];
  if (input.plane === 'mission') {
    keys = keys.filter((k) => collectiveEntry(k)?.provider === 'workers-ai');
  }
  const entries = keys.map((k) => collectiveEntry(k)!).filter(Boolean);
  const primaryKey = entries[0]?.key ?? null;

  const failures = await domainFailureCounts(db, input.organizationId, taskType);
  const capitalView = taskType === 'forecast' || taskType === 'mission' ? await modelCalibrationCapital(db, input.organizationId) : null;

  interface Working {
    entry: CollectiveModelEntry;
    baseIndex: number;
    capital: number | null;
  }
  let working: Working[] = entries.map((entry, i) => {
    const ref = `${entry.provider}/${entry.model}`;
    return { entry, baseIndex: i, capital: capitalView?.by_model_domain[`${ref}|${taskType}`]?.capital ?? capitalView?.by_model[ref]?.capital ?? null };
  });

  const reasons = new Map<string, string[]>();
  const note = (key: string, reason: string): void => {
    const list = reasons.get(key) ?? [];
    list.push(reason);
    reasons.set(key, list);
  };
  const degradationReasons: string[] = [];

  // (2) cross-verification: a different family verifies.
  if (taskType === 'verify' && input.producerModel) {
    const producerFamily = familyOfModel(input.producerModel.provider, input.producerModel.model);
    if (producerFamily) {
      const other = working.filter((w) => w.entry.family !== producerFamily);
      const same = working.filter((w) => w.entry.family === producerFamily);
      for (const w of other) note(w.entry.key, `cross_verification: inna rodzina wag niż producent (${producerFamily})`);
      working = [...other, ...same];
      if (other.length > 0) {
        // Named whenever it is in effect — even when the role
        // table already put the other family first, the trace
        // says WHY this verifier serves (it is a routing fact,
        // not only a deviation).
        degradationReasons.push(`cross_verification: treść modelu ${input.producerModel.model} weryfikuje inna rodzina (${working[0]!.entry.family})`);
      }
    }
  }

  // (3) calibration capital reorders forecasts (and breaks ties
  // on missions): known capital first, unknown counts as 50.
  if (taskType === 'forecast') {
    const scored = [...working].sort((a, b) => {
      const ca = a.capital ?? 50;
      const cb = b.capital ?? 50;
      if (cb !== ca) return cb - ca;
      return a.baseIndex - b.baseIndex;
    });
    if (scored.some((w, i) => w.entry.key !== working[i]!.entry.key)) {
      degradationReasons.push('calibration_capital: kolejność wg kapitału kalibracji w domenie');
      for (const w of scored) if (w.capital !== null) note(w.entry.key, `calibration_capital: ${w.capital}`);
    }
    working = scored;
  }

  // (4) Failure Memory demotion: the end of the list, never off it.
  const demotedKeys = new Set<string>();
  const kept: Working[] = [];
  const demoted: Working[] = [];
  for (const w of working) {
    const count = failures.get(`${w.entry.provider}/${w.entry.model}`) ?? 0;
    if (count >= DOMAIN_DEMOTION_THRESHOLD) {
      demotedKeys.add(w.entry.key);
      demoted.push(w);
      note(w.entry.key, `failure_memory: ${count} porażek w domenie '${taskType}' — koniec kolejki w tej domenie`);
    } else {
      kept.push(w);
    }
  }
  working = [...kept, ...demoted];
  if (demotedKeys.has(primaryKey ?? '')) {
    degradationReasons.push(`failure_memory: model podstawowy dla zadania zdegradowany w domenie '${taskType}'`);
  }

  const dataClass = input.dataClass ?? 'public';
  const candidates: RouteCandidate[] = working.map((w) => {
    const count = failures.get(`${w.entry.provider}/${w.entry.model}`) ?? 0;
    const configured = entryConfigured(env, w.entry);
    const policy = trainingPolicyOf(w.entry);
    const blocked = firewallBlocks(w.entry, dataClass);
    if (w.entry.access === 'paid') note(w.entry.key, `disabled: ${w.entry.disabledReason ?? FREE_ONLY_RULE} — wpis płatny wyłączony z wykonania`);
    else if (!configured) note(w.entry.key, 'unconfigured: brak sekretu/bindingu — pomijany w wykonaniu');
    if (blocked) {
      note(w.entry.key, `data_firewall: polityka treningu dostawcy '${policy}' — dane klasy '${dataClass}' nigdy na trasę, która może trenować (tylko testy, zero danych klientów i osób)`);
    } else if (policy !== 'no_train' && dataClass === 'public') {
      note(w.entry.key, `data_firewall: polityka treningu '${policy}' — trasa dopuszczona tylko dla danych publicznych i testów`);
    }
    if (w.entry.base) note(w.entry.key, 'foundation: podłoga awaryjna rodziny (Workers AI, bez klucza)');
    return {
      key: w.entry.key,
      provider: w.entry.provider,
      model: w.entry.model,
      family: w.entry.family,
      configured,
      demoted_in_domain: demotedKeys.has(w.entry.key),
      domain_failures: count,
      capital: w.capital,
      training_policy: policy,
      firewall_blocked: blocked,
      reasons: reasons.get(w.entry.key) ?? [],
    };
  });

  const serving = candidates.find((c) => c.configured && !c.firewall_blocked) ?? null;
  if (dataClass !== 'public' && candidates.some((c) => c.firewall_blocked)) {
    degradationReasons.push(`data_firewall: trasy may_train/unknown wykluczone dla danych klasy '${dataClass}'`);
  }
  if (serving && primaryKey && serving.key !== primaryKey && !degradationReasons.some((r) => r.startsWith('cross_verification'))) {
    const primary = candidates.find((c) => c.key === primaryKey);
    if (primary && !primary.configured) degradationReasons.push(`primary_unconfigured: ${primaryKey} niedostępny — ruch schodzi drabinką do ${serving.key}`);
    else if (primary && primary.demoted_in_domain) degradationReasons.push(`primary_demoted: ${primaryKey} zdegradowany przez Failure Memory w domenie '${taskType}'`);
  }
  if (!serving) degradationReasons.push('no_model_configured: żaden kandydat nie jest skonfigurowany na tej płaszczyźnie');

  return {
    task_type: taskType,
    candidates,
    primary_key: primaryKey,
    serving_key: serving?.key ?? null,
    degraded: serving !== null && serving.key !== primaryKey,
    degradation_reasons: degradationReasons,
  };
}
