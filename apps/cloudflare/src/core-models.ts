import { appendAudit, newId, nowIso } from './db.js';
import { sha256Hex } from './util.js';
import {
  callChatCompletion,
  callChatCompletionStream,
  callWorkersAiBinding,
  ChatProviderError,
  createModelPolicyDecision,
  buildModelTaskPayload,
  type ChatMessage,
  type ChatToolCall,
  type ChatToolDef,
} from './egress.js';
import { ProviderError, type Env } from './providers.js';
import { ensureModelPolicies, policyVerdict } from './models.js';
import {
  beginRun,
  endRun,
  estimateUsd,
  guardRunStep,
  planChatRoute,
  poolEntry,
  recordUsage,
  settleRunStep,
  CHAT_MAX_STEPS_PER_RUN,
  type ChatRoutePlan,
} from './llm-optimizer.js';
import { forecastPoolSkips } from './forecast.js';
import {
  budgetForServingModel,
  classifyTaskWeight,
  estimateTextTokens,
  hasMainClassTools,
  historyBudgetForClass,
  outputBudgetFor,
  trimMessagesToBudget,
  type TaskWeightClass,
} from './token-economy.js';
import { quotaExhaustion, recordQuotaExhaustionIncident } from './quota-degradation.js';
import {
  breakerFailure,
  breakerGate,
  breakerSuccess,
  cacheKeyFor,
  cacheLookup,
  cacheStore,
  failsafeEnabled,
  rulesReply,
  type BrainMode,
} from './failsafe.js';

interface PolicyRowLike {
  org_id: string;
  provider: string;
  model: string;
  data_class: string;
  decision: string;
  dpa_ref: string | null;
}

/**
 * CF-11 — CORE's conversational model plane (the talking assistant).
 *
 * This is a SECOND consumer of the CF-7 policy gate and the CF-8
 * egress fortress, not a second fortress: every chat call goes
 * through src/egress.ts (callChatCompletion / callWorkersAiBinding)
 * with a fresh, single-purpose policy decision the gateway
 * re-validates before connecting. Policies are the same D1 rows the
 * pyramid uses (model_policies), seeded per organization with the
 * same rule as CF-7: public data approved for registered chat
 * models, confidential approved for NOTHING.
 *
 * The chain (owner's CORE master prompt): the caller's preferred
 * provider first, then Groq -> NVIDIA -> Workers AI ->
 * OpenRouter -> Gemini (Gemini last since the 0.49.0
 * restoration — see the demotion/restoration note below).
 * (NVIDIA moved up to the second slot
 * on 2026-12-22 by owner order, increment 0.48.0: Nemotron 3
 * Ultra 550B is the strongest model in the registry, so it must
 * not sit fifth behind weaker routes. The order only bites once
 * NVIDIA_API_KEY exists as a Worker secret — until then the
 * ladder records nvidia as `unconfigured` and walks on, exactly
 * as before. NVIDIA's free terms stay trial-only: testing and
 * evaluation, never a commercial production channel.)
 * (Qwen/DashScope joined on 2026-12-21 by owner
 * order, in the slot before OpenRouter, and was REMOVED on
 * 2026-12-22 by the increment 0.47.0: the verified Free Quota
 * read of the Model Studio console showed NO quota row for the
 * Qwen chat models — „No data found", no Stop-on-Exhaust — so
 * their free status is unverified and CORE must not call them
 * as free routes. The registry keeps them as disabled
 * historical entries; only the verified-free Alibaba models
 * of 0.47.0 stand in the collective, all as executive reserve.)
 * Mistral and Gemini were REMOVED from the chain on
 * 2026-12-22 by the increment 0.48.0 (owner order 10:11:
 * „Wywal te niedziałające, skup się na najmocniejszych
 * darmowych i najtańszych"): Mistral's API route is billing-
 * dead (account at 0 €, every call HTTP 402
 * billing_no_api_budget_configured; the optimizer already
 * skipped it as billing_unavailable), and Gemini never once
 * confirmed a live answer (timeouts only, status forever
 * unverified_live) while its free tier trains on submitted
 * content and the owner's Google account carries a paid
 * Tier 1 auto-upgrade risk. Mistral stays removed. GEMINI
 * RETURNED the same day (increment 0.49.0-gemini-wizja,
 * owner order after live proof): the owner supplied an AI
 * Studio key through the Muse vault and the key answered
 * live (models list 200, generateContent probe 200 with a
 * Polish reply — connector custom.google-gemini), so Gemini
 * re-enters in exactly two places: as the VISION provider
 * (the 0.48.0 demotion had left vision with no route at
 * all) and as the LAST chat fallback, behind OpenRouter.
 * The pyramid head does NOT move back: Nemotron 3 Ultra
 * keeps verify/forecast/mission/chat_quality, and no
 * @gemini key re-enters the mission role tables. The chain
 * is Groq -> NVIDIA -> Workers AI -> OpenRouter -> Gemini;
 * without the Worker's own GEMINI_API_KEY secret the Gemini
 * slot reports `unconfigured` and the ladder walks past it,
 * exactly like NVIDIA today. OpenRouter was added last by owner decision
 * 2026-12-15 as a last resort only: free endpoints exclusively
 * (Meta Muse Ember `:free`), enforced in the egress registry.
 * Failover happens on 429, 5xx, timeout, network failure and
 * `unconfigured` (missing key) — silently for the conversation, but
 * never silently in the record: every attempt is listed in the turn
 * result and ledgered in model_calls (hashes and counts only, the
 * CF-7 rule), and the answer names the provider/model that served
 * the turn.
 *
 * Provider facts verified against public documentation 2026-12-15
 * (see src/egress.ts): Groq, NVIDIA and OpenRouter are
 * OpenAI-compatible chat APIs; Workers AI reuses the CF-7
 * binding path and stays `unverified_live` until a real post-deploy
 * call is observed. Without keys, Groq/NVIDIA/OpenRouter are
 * `unconfigured`. In CF_TEST_MODE the adapters are deterministic
 * fakes behind the same interface (the CF-7 pattern) — a fake
 * answer is always labelled as one.
 *
 * HEAD CHANGE 0.53.0 (owner decision 2026-12-22 20:30, tables in
 * src/model-collective.ts): the pyramid head for chat_quality and
 * verify is now Groq gpt-oss-120b — this plane's own primary Groq
 * model above — after Nemotron 3 Ultra, tried first in both live
 * POTWÓR turns that evening, timed out twice and Groq served.
 * Nemotron moves to forecast/scenarios (it still heads the
 * forecast table) and stands second in verify, where the router's
 * family-diversity rule makes it the judge of the head's own
 * work. The sentence in the 0.49.0 note above ("the pyramid head
 * does NOT move back") is superseded for chat_quality/verify by
 * this decision; the chat chain order itself does not change —
 * Groq already opened it, with this very model.
 */

export type ChatProviderId = 'groq' | 'workers-ai' | 'nvidia' | 'openrouter' | 'gemini';
export const CHAT_CHAIN: readonly ChatProviderId[] = ['groq', 'nvidia', 'workers-ai', 'openrouter', 'gemini'];

export const CHAT_MODELS: Record<Exclude<ChatProviderId, 'workers-ai'>, string> = {
  /** Groq primary (przyrost piramidy 2026-12-16): poprzedni
   * identyfikator llama-3.3-70b-versatile zniknął z katalogu Groq
   * (404 model_not_found), więc głównym modelem czatu na Groq jest
   * najmocniejszy darmowy z potwierdzonymi wywołaniami funkcyjnymi
   * — gpt-oss-120b. */
  groq: 'openai/gpt-oss-120b',
  // Slotu 'mistral' NIE MA od 0.48.0 (2026-12-22): democja
  // trasy martwej billingowo decyzją właściciela — patrz
  // komentarz nagłówkowy pliku i pustą listę egress
  // MISTRAL_CHAT_MODELS. Slot 'gemini' WRÓCIŁ tego samego
  // dnia przyrostem 0.49.0 (klucz AI Studio właściciela
  // zweryfikowany na żywo) — wpis niżej, na końcu łańcucha.
  /** NVIDIA NIM free endpoints (owner decision 2026-12-15;
   * moved to the second chain slot on 2026-12-22, increment
   * 0.48.0): Nemotron 3 Ultra on NVIDIA's trial terms — testing
   * and evaluation only, never a production channel (see
   * src/egress.ts NVIDIA_CHAT_MODELS). Sits right behind Groq;
   * OpenRouter stays the ultimate last resort. */
  nvidia: 'nvidia/nemotron-3-ultra-550b-a55b',
  /** Owner decision 2026-12-15: OpenRouter FREE endpoints only,
   * last resort — the chain reaches it only when every earlier
   * provider failed or is unconfigured. Przyrost porządkowy
   * 0.40.0 (2026-12-18): poprzedni identyfikator
   * meta/muse-ember-1.1:free zniknął z katalogu przy rotacji
   * :free (test dymny po paczce kluczy: HTTP 404 przy działającym
   * kluczu), więc głównym modelem ostatniej instancji jest żywy
   * flagowiec :free ze skanu rejestru 0.39.0 — GLM-5.3. */
  openrouter: 'z-ai/glm-5.3:free',
  /** Google Gemini (PRZYWRÓCONY 2026-12-22, przyrost
   * 0.49.0-gemini-wizja): właściciel podał klucz AI Studio
   * przez sejf Muse i klucz zweryfikowano na żywo
   * (lista modeli 200 + próba generateContent 200,
   * konektor custom.google-gemini) — warunek przywrócenia
   * z democji 0.48.0 spełniony. Model główny slotu to
   * gemini-2.5-flash z żywego katalogu klucza: multimodalny,
   * więc ten sam wpis niesie trasę WIZJI (VISION_PROVIDERS
   * niżej). W czacie Gemini jest OSTATNIM fallbackiem —
   * za OpenRouter, nie zamiast niego; głowa piramidy
   * (Nemotron 3 Ultra) bez zmian — Gemini pracuje
   * wyłącznie wykonawczo POD głową (doprecyzowanie
   * właściciela 2026-12-22 13:09). Bez sekretu
   * GEMINI_API_KEY na Workerze slot stoi `unconfigured`
   * (tryb ciemny jak NVIDIA); właściciel podmienił ten
   * sekret na działający klucz AI Studio jeszcze
   * 2026-12-22, więc po shipie przyrostu slot jest
   * skonfigurowany od razu. Zastrzeżenia z rejestru
   * obowiązują: may_train na darmowym tierze i nazwane
   * ryzyko płatnego Tier 1 po stronie konta Google. */
  gemini: 'gemini-2.5-flash',
};
/** CF-26: the chat plane's platform model IS the collective's
 * foundation — Qwen3-30B-A3B (docs/MODEL_COLLECTIVE.md). The
 * Workers AI slot of the chain is therefore the family's base
 * voice: configured by the binding alone, with no external key,
 * so a CORE with zero provider secrets still talks. */
export const WORKERS_AI_CHAT_MODEL = '@cf/qwen/qwen3.8-27b';

/** EKONOMIA TOKENÓW (2026-12-18): the LIGHT-turn model per
 * provider — the small model that serves a turn whose weight
 * classified light (src/token-economy.ts), so a short question
 * never burns the big primary's pool. Every id here is already
 * in the egress chat registry AND policy-seeded below; a light
 * turn that fails over keeps walking the chain (each provider
 * serves it with its own light model), and a light model that
 * fails fails over exactly like a primary — the economy picks
 * the first attempt, the chain still guarantees the answer.
 * The Workers AI floor has no entry either: its chat model is
 * already the worker tier — the light saving there is the
 * output budget and the history trim, not a model swap.
 * (Wpis 'gemini' wrócił z przywróceniem dostawcy w 0.49.0:
 * lekka tura ostatniej instancji idzie na Flash-Lite z
 * żywego katalogu klucza.) */
export const CHAT_LIGHT_MODELS: Partial<Record<ChatProviderId, string>> = {
  groq: 'openai/gpt-oss-20b',
  nvidia: 'nvidia/nemotron-3.5-lightning-30b-a3b',
  gemini: 'gemini-2.5-flash-lite',
  // 0.40.0: lekka tura ostatniej instancji idzie na żywą Gemmę
  // 4 31B :free (poprzedni qwen/qwen3-32b:free wyszedł z
  // katalogu przy tej samej rotacji, co muse-ember-1.1:free).
  openrouter: 'google/gemma-4-31b-it:free',
};

// ------------------------------------------------------------ CORE system prompt
/**
 * The CORE voice, in code (owner's master prompt §1): Polish,
 * natural, concrete. Voice mode: 1-3 sentences, no lists read
 * aloud, no corporate filler; when one critical parameter is
 * missing, ask for exactly ONE concrete thing. Text mode keeps the
 * same character with room for structure when the user asks for it.
 * The product name is CORE — never any other name.
 */
export function buildCoreSystemPrompt(mode: 'voice' | 'text'): string {
  const common = [
    'Jesteś CORE — asystent głosowy i czatowy właściciela tej aplikacji.',
    'Mówisz po polsku: płynnie, konkretnie i naturalnie, bez korporacyjnych formułek i bez lania wody.',
    'Gdy brakuje krytycznego parametru do wykonania działania, dopytaj o JEDEN konkret, a nie o listę rzeczy.',
    'Nigdy nie wymyślaj danych, wyników ani potwierdzeń. Jeśli czegoś nie wiesz albo narzędzie nie odpowiedziało, powiedz to wprost.',
  ];
  if (mode === 'voice') {
    return [
      ...common,
      'Tryb głosowy (rozmowa jak przez telefon): odpowiadaj w 1-3 konkretnych zdaniach, ale krótkich — każde do około 20 słów, jedna myśl na zdanie. Zero list punktowanych, tabel i żargonu; nie czytaj na głos znaków interpunkcyjnych. Mów tak, żeby dało się wszystko zrozumieć bez patrzenia na ekran.',
    ].join(' ');
  }
  return [
    ...common,
    'Tryb tekstowy: odpowiadaj zwięźle; dłuższe zestawienie lub strukturę dawaj tylko, gdy rozmówca wyraźnie o nie prosi.',
  ].join(' ');
}

// ------------------------------------------------------------ policies
/** Seed the chat providers' policy rows for an organization (same
 * table and verdict function as the CF-7 pyramid plane): public
 * approved, confidential denied — free/external chat models are
 * never approved for confidential data. */
export async function ensureChatPolicies(db: D1Database, orgId: string): Promise<void> {
  await ensureModelPolicies(db, orgId);
  const rows: [string, string][] = [
    ['groq', CHAT_MODELS.groq],
    // 0.72.0/0.72.1: model wizyjny Groq (qwen/qwen3.8-27b) —
    // pierwszy kanał wizji załączników czatu (VISION_MODELS
    // niżej); polityki jak cała płaszczyzna: public approved,
    // confidential denied.
    ['groq', 'qwen/qwen3.8-27b'],
    // llama-3.1-8b-instant and meta/muse-glimmer-30b REMOVED
    // 2026-12-16 (przyrost potwora): absent from the live Groq
    // account catalog (probe: 404) and the live NVIDIA catalog
    // respectively; gemini-2.5-flash-lite superseded by the
    // verified-free 3.6 Flash.
    ['groq', 'openai/gpt-oss-safeguard-20b'],
    // Wiersze polityk 'mistral' REMOVED 2026-12-22 (0.48.0):
    // dostawca zdemotowany z płaszczyzny czatu — polityki dla
    // trasy, która nie istnieje, nie są zasiewane (wzór
    // democji 'qwen' z 0.47.0). Wiersze 'gemini' WRÓCIŁY
    // tego samego dnia (0.49.0) razem z trasą: model główny
    // slotu, model lekki i rezerwa jakości z żywego katalogu
    // klucza (polityki jak cała płaszczyzna: public approved,
    // confidential denied — Gemini jest may_train).
    ['gemini', CHAT_MODELS.gemini],
    ['gemini', 'gemini-2.5-flash-lite'],
    ['gemini', 'gemini-2.5-pro'],
    ['nvidia', CHAT_MODELS.nvidia],
    ['nvidia', 'nvidia/nemotron-3.5-lightning-30b-a3b'],
    ['nvidia', 'qwen/qwen4-35b-a3b'],
    ['nvidia', 'moonshotai/kimi-k3.1-pro'],
    ['nvidia', 'google/gemma-3-12b-it'],
    ['nvidia', 'minimaxai/minimax-m3.1-flash'],
    ['nvidia', 'z-ai/glm-5.3-flash'],
    // Wiersze polityk 'qwen' REMOVED 2026-12-22 (0.47.0): slot
    // czatu DashScope zdjęty z łańcucha (brak zweryfikowanej
    // puli Free Quota) — polityki dla tras, które nie istnieją,
    // nie są zasiewane.
    ['openrouter', CHAT_MODELS.openrouter],
    // CF-26 model collective: the reserve family and the Qwen3
    // rungs reachable through the chat plane's providers.
    ['groq', 'openai/gpt-oss-120b'],
    ['groq', 'openai/gpt-oss-20b'],
    ['groq', 'qwen/qwen3.8-27b'],
    ['openrouter', 'qwen/qwen3-32b:free'],
    ['openrouter', 'qwen/qwen3-235b-a22b:free'],
    ['openrouter', 'deepseek/deepseek-r1:free'],
    ['openrouter', 'z-ai/glm-4.5-air:free'],
    ['openrouter', 'moonshotai/kimi-k2:free'],
    // Przyrost porządkowy 0.40.0: żywe trasy :free po rotacji
    // katalogu — główna i lekka płaszczyzny czatu oraz kanał
    // zapasowy Nemotrona (polityki jak cała płaszczyzna:
    // public approved, confidential denied).
    ['openrouter', 'z-ai/glm-5.3:free'],
    ['openrouter', 'google/gemma-4-31b-it:free'],
    ['openrouter', 'nvidia/nemotron-3-ultra-550b-a55b:free'],
  ];
  await db.batch(
    rows.flatMap(([provider, model]) => [
      db
        .prepare('INSERT OR IGNORE INTO model_policies (org_id, provider, model, data_class, decision, dpa_ref) VALUES (?, ?, ?, ?, ?, NULL)')
        .bind(orgId, provider, model, 'public', 'approved'),
      db
        .prepare('INSERT OR IGNORE INTO model_policies (org_id, provider, model, data_class, decision, dpa_ref) VALUES (?, ?, ?, ?, ?, NULL)')
        .bind(orgId, provider, model, 'confidential', 'denied'),
    ]),
  );
}

async function loadPolicy(db: D1Database, orgId: string, provider: string, model: string, dataClass: 'public' | 'confidential'): Promise<PolicyRowLike | null> {
  return db
    .prepare('SELECT * FROM model_policies WHERE org_id = ? AND provider = ? AND model = ? AND data_class = ?')
    .bind(orgId, provider, model, dataClass)
    .first<PolicyRowLike>();
}

// ------------------------------------------------------------ adapters
export interface ChatCallContext {
  organizationId: string;
  sessionId: string;
  generation: number;
}

export interface ChatCompletion {
  text: string;
  inputTokens: number;
  outputTokens: number;
  /** CF-12: tool calls the model requested in this completion. */
  toolCalls?: ChatToolCall[];
}

export interface ChatAdapter {
  readonly provider: ChatProviderId;
  readonly model: string;
  readonly configured: boolean;
  readonly unverifiedLive: boolean;
  /** CF-12: whether this adapter can carry provider tool
   * definitions (Groq/NVIDIA/OpenRouter yes; the Workers AI binding
   * path no — named degradation, the router then serves the turn
   * without offering tools). */
  readonly supportsTools: boolean;
  complete(
    env: Env,
    ctx: ChatCallContext,
    messages: ChatMessage[],
    policyDecisionId: string,
    hooks?: {
      isCancelled?: () => Promise<boolean>;
      tools?: ChatToolDef[];
      /** EKONOMIA TOKENÓW: serve this attempt with the named
       * model instead of the adapter's primary (the light-turn
       * model). The router creates the policy decision for the
       * EFFECTIVE model, so the gateway's re-validation matches. */
      modelOverride?: string;
      /** EKONOMIA TOKENÓW: the route plan's output budget. */
      maxOutputTokens?: number;
      /** 0.72.0: streaming tury — adapter HTTP płynie przez
       * callChatCompletionStream i zgłasza każdy fragment tekstu;
       * adaptery niestrumieniowe (podłoga Workers AI, fejki
       * testowe) zgłaszają gotowy tekst raz, co klient widzi jako
       * jedną deltę (nazwana degradacja, nie udawany strumień). */
      onTextDelta?: (delta: string) => void | Promise<void>;
    },
  ): Promise<ChatCompletion>;
}

function egressCtx(ctx: ChatCallContext) {
  return {
    organizationId: ctx.organizationId,
    actorType: 'api_key' as const,
    actorId: ctx.sessionId,
    stepId: `core-turn-${ctx.generation}`,
    purpose: 'core_chat_turn',
  };
}

class HttpChatAdapter implements ChatAdapter {
  readonly unverifiedLive = true;
  readonly supportsTools = true;
  constructor(
    readonly provider: Exclude<ChatProviderId, 'workers-ai'>,
    readonly model: string,
    private readonly apiKey: string | undefined,
    /** Second account key (mechanizm ogólny; historycznie dwa
     * konta Mistrala — po democji Mistrala w 0.48.0 żaden aktywny
     * adapter nie przekazuje drugiego klucza): on a
     * failover-worthy error (429/5xx/unconfigured) the SAME step is
     * retried once against the second account before the router
     * moves on — one policy decision covers the step, both calls
     * are audited separately by the gateway. */
    private readonly apiKey2?: string,
  ) {}
  get configured(): boolean {
    return Boolean(this.apiKey ?? this.apiKey2);
  }
  async complete(
    env: Env,
    ctx: ChatCallContext,
    messages: ChatMessage[],
    policyDecisionId: string,
    hooks?: { tools?: ChatToolDef[]; modelOverride?: string; maxOutputTokens?: number; onTextDelta?: (delta: string) => void | Promise<void> },
  ): Promise<ChatCompletion> {
    if (!this.apiKey && !this.apiKey2) {
      throw new ChatProviderError('unconfigured', `${this.provider} API key is not configured; nothing was called`, null, true);
    }
    const attempt = (credentialName?: string) => {
      const req = {
        providerId: this.provider,
        modelId: hooks?.modelOverride ?? this.model,
        messages,
        policyDecisionId,
        maxOutputTokens: hooks?.maxOutputTokens ?? 512,
        ...(hooks?.tools && hooks.tools.length > 0 ? { tools: hooks.tools } : {}),
        ...(credentialName ? { credentialName } : {}),
      };
      // 0.72.0: gdy tura płynie strumieniem, ta sama bramka egress
      // w postaci SSE — pre-flight i księgowość wspólne
      // (prepareChatRequest w src/egress.ts).
      return hooks?.onTextDelta
        ? callChatCompletionStream(env, egressCtx(ctx), { ...req, onDelta: hooks.onTextDelta })
        : callChatCompletion(env, egressCtx(ctx), req);
    };
    try {
      const result = await attempt();
      return { text: result.text, inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens, ...(result.toolCalls ? { toolCalls: result.toolCalls } : {}) };
    } catch (e) {
      if (this.apiKey2 && e instanceof ChatProviderError && e.failover) {
        const result = await attempt(`${this.provider.toUpperCase().replace(/-/g, '_')}_API_KEY_2`);
        return { text: result.text, inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens, ...(result.toolCalls ? { toolCalls: result.toolCalls } : {}) };
      }
      throw e;
    }
  }
}

class WorkersAiChatAdapter implements ChatAdapter {
  readonly provider = 'workers-ai' as const;
  readonly model = WORKERS_AI_CHAT_MODEL;
  readonly unverifiedLive = true;
  /** The binding path carries a ModelTaskPayload (text), not a
   * provider tool schema — function calling is not offered here
   * (named degradation, CF-12). */
  readonly supportsTools = false;
  constructor(private readonly ai: Env['AI']) {}
  get configured(): boolean {
    return Boolean(this.ai);
  }
  async complete(
    env: Env,
    ctx: ChatCallContext,
    messages: ChatMessage[],
    policyDecisionId: string,
    hooks?: { modelOverride?: string; maxOutputTokens?: number; onTextDelta?: (delta: string) => void | Promise<void> },
  ): Promise<ChatCompletion> {
    if (!this.ai) {
      throw new ChatProviderError('no_provider', 'Workers AI binding (AI) is not bound in this environment', null, true);
    }
    // The binding path carries a ModelTaskPayload (the CF-8
    // contract): the conversation is folded into the task text —
    // system prompt first, then the turns. It is the session's own
    // text; profiles and memory never enter it (design §1.6).
    const transcript = messages.map((m) => `${m.role.toUpperCase()}: ${m.content}`).join('\n');
    const payload = buildModelTaskPayload({
      taskCode: 'CORE_CHAT',
      instructionTemplateId: 'core-chat-v1',
      userTask: transcript,
      sourceEvidence: [],
      outputSchemaId: 'text-v1',
      dataClass: 'public',
    });
    const out = (await callWorkersAiBinding(env, egressCtx(ctx), {
      modelId: hooks?.modelOverride ?? this.model,
      payload,
      policyDecisionId,
      ...(hooks?.maxOutputTokens ? { maxOutputTokens: hooks.maxOutputTokens } : {}),
    })) as { response?: unknown; usage?: { prompt_tokens?: number; completion_tokens?: number } };
    const text = typeof out?.response === 'string' ? out.response : '';
    // 0.72.0: binding nie strumieniuje — gotowy tekst zgłaszamy
    // jako jedną deltę (klient widzi odpowiedź podłogi naraz;
    // nazwana degradacja strumienia, nie jego imitacja).
    if (text && hooks?.onTextDelta) await hooks.onTextDelta(text);
    return {
      text,
      inputTokens: out?.usage?.prompt_tokens ?? Math.max(1, Math.ceil(transcript.length / 4)),
      outputTokens: out?.usage?.completion_tokens ?? Math.max(1, Math.ceil(text.length / 4)),
    };
  }
}

/**
 * Deterministic fake behind the same adapter interface, used only
 * under CF_TEST_MODE (Miniflare cannot serve the real providers
 * either — the suite points the HTTP adapters at a local fixture
 * for the failover proof, and uses this fake for the Workers AI
 * slot and for slow/interruptible generations). Behaviour markers
 * (test scaffolding, not product behaviour):
 *  - user text containing `FAIL:<provider>` -> that provider throws
 *    a 429-shaped error;
 *  - user text containing `SLOW_TURN` -> the fake waits ~600 ms in
 *    small awaited slices, polling the cancellation hook between
 *    slices — this is what makes the barge-in test deterministic.
 */
class FakeChatAdapter implements ChatAdapter {
  readonly unverifiedLive = false;
  readonly configured = true;
  readonly supportsTools = true;
  constructor(
    readonly provider: ChatProviderId,
    readonly model: string,
  ) {}
  async complete(
    _env: Env,
    _ctx: ChatCallContext,
    messages: ChatMessage[],
    _policyDecisionId: string,
    hooks?: { isCancelled?: () => Promise<boolean>; tools?: ChatToolDef[]; onTextDelta?: (delta: string) => void | Promise<void> },
  ): Promise<ChatCompletion> {
    const lastUser = [...messages].reverse().find((m) => m.role === 'user')?.content ?? '';
    if (lastUser.includes(`FAIL:${this.provider}`)) {
      throw new ChatProviderError('http_error', `fake ${this.provider} rate limited (test marker)`, 429, true);
    }
    if (lastUser.includes(`EMPTY:${this.provider}`)) {
      // NAPRAWA 0.38.2 test marker: the provider completes with
      // EMPTY text (the silent light-class outcome) — the ladder
      // must move on within the turn, not serve the emptiness.
      return { text: '', inputTokens: 10, outputTokens: 0 };
    }
    if (lastUser.includes('SLOW_TURN')) {
      for (let i = 0; i < 12; i++) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        if (hooks?.isCancelled && (await hooks.isCancelled())) {
          throw new ChatProviderError('interrupted', 'generation interrupted by barge-in', null, false);
        }
      }
    }
    // 0.73.0 OCR marker (test scaffolding): a turn whose system
    // prompt is the health-booklet OCR prompt gets a deterministic
    // OCR-shaped answer. The scenario is steered by an ASCII
    // marker appended to the image bytes by the test:
    // OCRTEST:unreadable -> unreadable JSON; OCRTEST:empty ->
    // empty read; OCRTEST:prose -> non-JSON text; no marker ->
    // canonical two-entry booklet JSON.
    const imageMsg = [...messages].reverse().find((m) => m.role === 'user' && m.imageDataUrl);
    if (imageMsg?.imageDataUrl && messages.some((m) => m.role === 'system' && m.content.includes('modułem OCR CORE'))) {
      let bin = '';
      try {
        bin = atob(imageMsg.imageDataUrl.split(',')[1] ?? '');
      } catch {
        bin = '';
      }
      let text: string;
      if (bin.includes('OCRTEST:unreadable')) {
        text = JSON.stringify({ unreadable: true, text: '', entries: [], warnings: [] });
      } else if (bin.includes('OCRTEST:empty')) {
        text = JSON.stringify({ unreadable: false, text: '', entries: [], warnings: [] });
      } else if (bin.includes('OCRTEST:prose')) {
        text = 'Rozpoznany tekst bez struktury JSON (fejk testowy OCR).';
      } else {
        text = JSON.stringify({
          unreadable: false,
          text: '15.03.2026 Szczepienie przeciw wściekliźnie Rabivac 1 ml\n02.04.2026 Odrobaczenie Drontal Plus 1 tabl.',
          entries: [
            { kind: 'szczepienie', date: '2026-03-15', name: 'Rabivac — szczepienie przeciw wściekliźnie', dose: '1 ml', notes: null, confidence: 'high' },
            { kind: 'odrobaczenie', date: '2026-04-02', name: 'Drontal Plus', dose: '1 tabl.', notes: null, confidence: 'high' },
          ],
          warnings: [],
        });
      }
      if (hooks?.onTextDelta) await emitFakeDeltas(hooks.onTextDelta, text);
      return { text, inputTokens: 40, outputTokens: 30 };
    }
    // CF-22 vision marker: a user message carrying an image part
    // gets a labelled fake description (the hash covers the image
    // bytes, so different frames answer differently — still a
    // fake, and it says so in the text the tests assert on).
    if (imageMsg?.imageDataUrl) {
      const hash = await sha256Hex(imageMsg.imageDataUrl);
      const text = `core-fake-vision:${this.provider}:${hash.slice(0, 12)}`;
      if (hooks?.onTextDelta) await emitFakeDeltas(hooks.onTextDelta, text);
      return { text, inputTokens: 25, outputTokens: 8 };
    }
    // CF-12 function-calling markers (test scaffolding): a tool
    // result already in the conversation closes the loop with a
    // plain answer; `FC_CALL:{json}` in the user text makes the
    // fake request that tool call when tools are offered.
    if (messages.some((m) => m.role === 'tool')) {
      const text = `core-fake:${this.provider}:tool-done`;
      if (hooks?.onTextDelta) await emitFakeDeltas(hooks.onTextDelta, text);
      return { text, inputTokens: 10, outputTokens: 8 };
    }
    const fcAt = lastUser.indexOf('FC_CALL:');
    if (fcAt >= 0 && hooks?.tools && hooks.tools.length > 0) {
      try {
        const spec = JSON.parse(lastUser.slice(fcAt + 'FC_CALL:'.length).trim()) as { name?: string; arguments?: Record<string, unknown> };
        if (spec.name) {
          return {
            text: '',
            inputTokens: 10,
            outputTokens: 4,
            toolCalls: [{ id: 'fake-call-1', name: spec.name, arguments: JSON.stringify(spec.arguments ?? {}) }],
          };
        }
      } catch {
        /* a malformed marker falls through to a plain answer */
      }
    }
    const hash = await sha256Hex(lastUser);
    const text = `core-fake:${this.provider}:${hash.slice(0, 12)}`;
    if (hooks?.onTextDelta) await emitFakeDeltas(hooks.onTextDelta, text);
    return { text, inputTokens: Math.max(1, Math.ceil(lastUser.length / 4)), outputTokens: Math.max(1, Math.ceil(text.length / 4)) };
  }
}

/** 0.72.0: fejk testowy emituje odpowiedź w trzech kawałkach,
 * żeby testy strumienia widziały prawdziwe zdarzenia delta
 * (wciąż fejk — tekst niesie prefiks core-fake jak zawsze). */
async function emitFakeDeltas(onDelta: (delta: string) => void | Promise<void>, text: string): Promise<void> {
  const third = Math.max(1, Math.ceil(text.length / 3));
  for (let i = 0; i < text.length; i += third) {
    await onDelta(text.slice(i, i + third));
  }
}

export function chatAdapters(env: Env): ChatAdapter[] {
  // Kolejność TEJ listy to kolejność powierzchni statusu,
  // NIE kolejność prób — próbami rządzi CHAT_CHAIN (Gemini
  // jest w nim ostatnie, za OpenRouter; tu stoi przed nim
  // tylko dlatego, że status nazywa OpenRouter na końcu,
  // jak dotąd).
  if (env.CF_TEST_MODE === '1') {
    return [
      new FakeChatAdapter('groq', CHAT_MODELS.groq),
      new FakeChatAdapter('workers-ai', WORKERS_AI_CHAT_MODEL),
      new FakeChatAdapter('nvidia', CHAT_MODELS.nvidia),
      new FakeChatAdapter('gemini', CHAT_MODELS.gemini),
      new FakeChatAdapter('openrouter', CHAT_MODELS.openrouter),
    ];
  }
  return [
    new HttpChatAdapter('groq', CHAT_MODELS.groq, env.GROQ_API_KEY),
    new WorkersAiChatAdapter(env.AI),
    new HttpChatAdapter('nvidia', CHAT_MODELS.nvidia, env.NVIDIA_API_KEY),
    new HttpChatAdapter('gemini', CHAT_MODELS.gemini, env.GEMINI_API_KEY),
    new HttpChatAdapter('openrouter', CHAT_MODELS.openrouter, env.OPENROUTER_API_KEY),
  ];
}

export function chatProviderStatus(env: Env): { provider: ChatProviderId; model: string; status: 'ready' | 'unconfigured' | 'unverified_live' }[] {
  const testMode = env.CF_TEST_MODE === '1';
  return chatAdapters(env).map((a) => ({
    provider: a.provider,
    model: a.model,
    status: testMode ? ('ready' as const) : a.provider === 'workers-ai' ? (a.configured ? ('unverified_live' as const) : ('unconfigured' as const)) : a.configured ? ('unverified_live' as const) : ('unconfigured' as const),
  }));
}

// ------------------------------------------------------------ CF-22 vision (in-app video mode)
/**
 * Vision-capable providers of the chat chain, in chain order —
 * judged by the REGISTERED chat model, not by the provider's
 * whole catalogue. Do 0.48.0 listę tworzyły mistral i gemini
 * (oba multimodalne). DEMOCJA 0.48.0 (2026-12-22) zdjęła obu
 * dostawców, więc lista była PUSTA i tryb wideo raportował
 * `vision_unconfigured`. PRZYWRÓCENIE 0.49.0-gemini-wizja
 * (2026-12-22, decyzja właściciela po żywym dowodzie
 * klucza): jedynym kanałem wizji jest GEMINI — zarejestrowany
 * model slotu (gemini-2.5-flash) jest multimodalny, a klucz
 * AI Studio właściciela potwierdził żywą odpowiedź tego
 * samego dnia (konektor custom.google-gemini). [Zdanie o
 * „jedynym kanale" dotyczy stanu 0.49.0 — przyrost 0.72.0
 * dokłada Groq jako pierwszy kanał, patrz niżej.] Pozostali
 * dostawcy nadal NIE są kanałami wizji: modele Groq są
 * tekstowe, model czatu Workers AI jest tekstowy, NVIDIA
 * siedzi na warunkach trial z niezweryfikowaną wizją,
 * a wsparcie obrazu darmowego modelu OpenRouter jest
 * nieudokumentowane — nazwanie któregokolwiek byłoby
 * wymyśleniem zdolności. Bez sekretu GEMINI_API_KEY na
 * Workerze wizja raportuje uczciwie `vision_unconfigured`
 * i kamera się nie włącza (tryb ciemny, jak reszta slotu).
 *
 * 0.72.0-multimodalny-czat (polecenie właściciela 2026-12-30:
 * czytanie zdjęć w czacie, routing wizji przez Groq / Workers
 * AI free): PIERWSZYM kanałem wizji zostaje GROQ z modelem
 * multimodalnym z katalogu konta na darmowym tierze. To NIE
 * jest główny model czatu Groq (gpt-oss-120b zostaje tekstową
 * głową) — model wizyjny wchodzi wyłącznie przez VISION_MODELS
 * jako modelOverride tur obrazowych.
 *
 * 0.72.1-wizja-qwen (weryfikacja na żywo 0.72.0, 2026-12-30):
 * pierwotny wybór — meta-llama/llama-4-scout-17b-16e-instruct —
 * NIE istnieje na koncie Groq właściciela (sonda GET
 * /openai/v1/models/<id> przez konektor custom.groq: 404
 * model_not_found; katalog free tier rotuje i lista konta jest
 * jedynym źródłem prawdy). Modelem wizyjnym Groq zostaje
 * qwen/qwen3.8-27b: ta sama sonda zwraca 200 i
 * input_modalities [text, image], a model od dawna stoi
 * w rejestrze egress (GROQ_CHAT_MODELS, CF-26) i w politykach.
 * Workers AI NIE wchodzi do wizji: ścieżka bindingu niesie
 * ModelTaskPayload (tekst), nie części obrazowe — nazwanie jej
 * kanałem wizji byłoby wymyśleniem zdolności, której kontrakt
 * nie ma. NVIDIA nie jest kanałem wizji z zasady właściciela
 * (treści użytkownika nie idą do NVIDIA).
 */
export const VISION_PROVIDERS: readonly ChatProviderId[] = ['groq', 'gemini'];

/** Model wizyjny per dostawca wizji (modelOverride tur
 * obrazowych): Groq — qwen/qwen3.8-27b (0.72.1, dowód na żywo
 * wyżej); Gemini — jego główny model slotu jest multimodalny,
 * więc nadpisanie jest tożsame z modelem czatu. */
export const VISION_MODELS: Partial<Record<ChatProviderId, string>> = {
  groq: 'qwen/qwen3.8-27b',
  gemini: 'gemini-2.5-flash',
};

export function visionProviderStatus(env: Env): { provider: ChatProviderId; model: string; status: 'ready' | 'unconfigured' | 'unverified_live' }[] {
  return chatProviderStatus(env).filter((s) => (VISION_PROVIDERS as readonly string[]).includes(s.provider));
}

export function visionConfigured(env: Env): boolean {
  return visionProviderStatus(env).some((s) => s.status !== 'unconfigured');
}

/**
 * One video-mode turn: a single camera frame + the user's
 * question, answered by the first configured vision provider in
 * the chain (the same policy gate, ledger and egress fortress as
 * a chat turn — runChatTurn with onlyProviders). The frame is
 * transient: it is never written to D1, memory or the session
 * history; only the model's text answer is returned (the PWA
 * speaks it and logs the TEXT in the call transcript).
 */
export async function runVisionTurn(
  env: Env,
  input: { organizationId: string; imageDataUrl: string; question?: string },
): Promise<ChatTurnResult> {
  const question = (input.question ?? '').trim() || 'Co widać na tym obrazie z mojej kamery? Odpowiedz krótko, po polsku.';
  return runChatTurn(env, {
    organizationId: input.organizationId,
    sessionId: `vision:${newId()}`,
    generation: 0,
    onlyProviders: VISION_PROVIDERS,
    modelOverrides: VISION_MODELS,
    messages: [
      {
        role: 'system',
        content:
          'Jesteś CORE — męski głos ekosystemu. Patrzysz na pojedynczą klatkę z kamery użytkownika w aplikacji. Opisz krótko (1–2 zdania, po polsku, prostym językiem), co widać: przedmioty, osoby ogólnie (bez rozpoznawania twarzy i bez zgadywania tożsamości), tekst — przeczytaj go wprost. Odpowiedź będzie czytana na głos. Jeśli obraz jest nieczytelny albo pusty, powiedz to wprost. Niczego nie dopowiadaj.',
      },
      { role: 'user', content: question, imageDataUrl: input.imageDataUrl },
    ],
  });
}

// ------------------------------------------------------------ the router
export interface ChatAttempt {
  provider: ChatProviderId;
  model: string;
  status: 'ok' | 'failed' | 'unconfigured' | 'blocked_policy' | 'interrupted';
  error_code?: string;
  http_status?: number | null;
}

export interface ChatToolUse {
  name: string;
  status: string;
}

export interface ChatTurnResult {
  status: 'completed' | 'interrupted' | 'failed';
  text?: string;
  provider?: ChatProviderId;
  model?: string;
  attempts: ChatAttempt[];
  error?: string;
  /** CF-12: tools the model actually used in this turn (the
   * caller reports them in the turn response and persists the
   * tool turns). */
  toolsUsed?: ChatToolUse[];
  /** CF-12: the tool-result contents, in execution order, so the
   * caller can persist them as tool turns in the history. */
  toolTurns?: { name: string; content: string }[];
  /** CF-12: how function calling was served in this turn —
   * 'model_driven' when the serving provider carried the tool
   * definitions, 'provider_unsupported' when it could not (the
   * named degradation: the turn then behaves like CF-11). */
  functionCalling?: 'model_driven' | 'provider_unsupported' | 'not_offered';
  /** CF-27: which rung of the brain ladder served this turn —
   * 'model' (the chain), 'cache' (a previous model answer to the
   * exact same question) or 'rules' (the deterministic rules
   * responder). Absent = 'model'. */
  served_by?: 'model' | 'cache' | 'rules';
  /** CF-27: the brain mode the ladder computed for this turn. */
  brain_mode?: BrainMode;
  /** CF-27: when served_by is 'cache', when the cached answer was
   * originally produced. */
  cached_at?: string;
  /** Workflow wyczerpania (2026-12-16): true when this turn was
   * served under quota degradation — a guarded free provider was
   * cut off, the paid fallback stood forbidden, and a lower rung
   * (floor/cache/rules) answered. */
  quota_degraded?: boolean;
  /** EKONOMIA TOKENÓW: the weight class this turn classified as
   * (src/token-economy.ts) — the audit/P1 measurement surface:
   * the share of session turns served light is read from
   * model_calls (the effective model is ledgered), and this
   * field names the class on the turn result itself. Absent on
   * early interrupted/failed returns. */
  weight_class?: TaskWeightClass;
}

/** CF-12: hard cap on model->tool->model iterations in one turn,
 * so a model looping on tools cannot burn the turn (or the egress
 * budget) without bound; every iteration is audited by the
 * executor path in src/core.ts. */
export const MAX_TOOL_ITERATIONS = 3;

/**
 * One conversational turn through the chain. Order: the preferred
 * provider (when named and registered) first, then the canonical
 * chain. Every provider passes the CF-7 policy gate first; a policy
 * denial or an unconfigured adapter is recorded and the chain moves
 * on — the conversation is interrupted only when EVERY provider is
 * unavailable, and then honestly (status 'failed' with the attempt
 * list), never with an invented answer.
 */
export async function runChatTurn(
  env: Env,
  input: {
    organizationId: string;
    sessionId: string;
    generation: number;
    messages: ChatMessage[];
    preferredProvider?: string;
    isCancelled?: () => Promise<boolean>;
    /** CF-12: the organization's tool definitions to offer the
     * model (registered integrations + safe internal tools). */
    tools?: ChatToolDef[];
    /** CF-22: restrict the turn to these providers (vision turns
     * only ever visit vision-capable providers — the others are
     * not attempted and not recorded as attempts). */
    onlyProviders?: readonly ChatProviderId[];
    /** 0.72.0: per-provider model override for the whole turn
     * (vision turns serve Groq with its vision model — 0.72.1:
     * qwen/qwen3.8-27b — not with the text primary) — wins over
     * the light-class model, and the
     * policy gate, ledger and result all name the EFFECTIVE
     * model, exactly like the light override. */
    modelOverrides?: Partial<Record<ChatProviderId, string>>;
    /** 0.72.0: providers removed from this turn's chain before
     * any attempt (turns carrying attachment content — document
     * text, transcripts — never visit 'nvidia': the owner's rule
     * that user content does not go to NVIDIA). */
    excludeProviders?: readonly ChatProviderId[];
    /** 0.72.0: this turn must be served by the FREE chain only —
     * the optimizer's paid fallback is skipped even when the
     * owner configured it (attachment content never buys a paid
     * call; the free-only rule with a hard stop). */
    freeOnly?: boolean;
    /** 0.72.0: live-answer streaming — every text fragment the
     * serving adapter produces is reported here as it arrives;
     * non-streaming rungs (Workers AI floor, cache, rules, paid
     * fallback) report their whole text once. When an attempt
     * fails AFTER emitting fragments and the ladder moves on,
     * onStreamReset fires first so the client can drop the dead
     * attempt's partial text before the next attempt streams. */
    onTextDelta?: (delta: string) => void | Promise<void>;
    onStreamReset?: () => void | Promise<void>;
    /** CF-12: executes one model-requested tool call (schema
     * validation, approval gate and the egress executor live in
     * src/core.ts) and returns the content the model continues
     * with. Never throws for a domain failure — failures come back
     * as content with an error status, so the model can say so. */
    executeTool?: (call: ChatToolCall) => Promise<{ content: string; status: string }>;
    /** EKONOMIA TOKENÓW (2026-12-18): the session is a voice
     * conversation — spoken replies carry a tighter output
     * budget (the CORE voice rules already cap them at 1–3
     * short sentences; the budget now matches the rule). */
    voiceMode?: boolean;
  },
): Promise<ChatTurnResult> {
  const db = env.DB;
  // EKONOMIA TOKENÓW (polecenie właściciela 2026-12-18 04:31):
  // the turn's weight is scored BEFORE the chain runs — from the
  // estimated size of everything that would be sent — and the
  // history is trimmed to the class budget (oldest turns first;
  // the system prefix and the last user message always survive,
  // see src/token-economy.ts). A light turn is then served by
  // each provider's SMALL model (CHAT_LIGHT_MODELS) with a
  // 192-token output budget; a heavy turn keeps the primaries
  // and gets room. Vision turns never classify light.
  //
  // NAPRAWA KLASY LEKKIEJ (audyt workflow 2026-12-22, L2/P1):
  // do dziś toolsOffered (ANY tool) fed the classifier, and
  // buildCoreTools ALWAYS offers the internal status tool — so
  // every session turn classified standard+ and the light class
  // was dead on the session path (bench: 19/19 primary). What
  // bars light is a REAL EXTERNAL tool (hasMainClassTools):
  // internal/status tools stay OFFERED on light turns (the small
  // model may call them — they are read-only, D1-only, gated by
  // the same executor), they just no longer force the main class
  // or the tool-payload output floor.
  const toolsOffered = Boolean(input.tools && input.tools.length > 0 && input.executeTool);
  const mainClassTools = toolsOffered && hasMainClassTools(input.tools);
  const hasImage = input.messages.some((m) => m.imageDataUrl);
  const turnInputTokens = input.messages.reduce(
    (sum, m) => sum + estimateTextTokens(m.content) + (m.imageDataUrl ? 800 : 0),
    0,
  );
  const weightClass = classifyTaskWeight({ inputTokens: turnInputTokens, taskType: 'chat_fast', hasTools: mainClassTools, hasImage });
  const turnMessages = trimMessagesToBudget(input.messages, historyBudgetForClass(weightClass));
  const outputBudget = outputBudgetFor({ shape: 'chat', weightClass, voice: input.voiceMode === true, hasTools: mainClassTools });
  const adapters = new Map(chatAdapters(env).map((a) => [a.provider, a]));
  const order: ChatProviderId[] = [];
  if (input.preferredProvider && (CHAT_CHAIN as readonly string[]).includes(input.preferredProvider)) {
    order.push(input.preferredProvider as ChatProviderId);
  }
  for (const p of CHAT_CHAIN) if (!order.includes(p)) order.push(p);
  // CF-22: onlyProviders (vision turns) restricts the chain BEFORE any
  // attempt, so a text-only model never receives an image payload.
  // In-place splice filter — order and the filtered copy must never be
  // the same array (an earlier aliasing bug emptied the whole chain).
  if (input.onlyProviders) {
    const allowed = new Set<string>(input.onlyProviders);
    for (let i = order.length - 1; i >= 0; i--) {
      if (!allowed.has(order[i]!)) order.splice(i, 1);
    }
  }
  // 0.72.0: excludeProviders (załączniki: treść użytkownika nie
  // idzie do NVIDIA) — ten sam filtr co onlyProviders, odwrotny
  // znak: nazwani dostawcy wypadają z kolejki PRZED próbami.
  if (input.excludeProviders) {
    const banned = new Set<string>(input.excludeProviders);
    for (let i = order.length - 1; i >= 0; i--) {
      if (banned.has(order[i]!)) order.splice(i, 1);
    }
  }

  await ensureChatPolicies(db, input.organizationId);
  const attempts: ChatAttempt[] = [];
  // llmOptimizer (CF-17): one run per turn. The plan may skip
  // providers whose free pool is at the safety margin or cooling
  // down; the guard caps the turn's model calls; every attempt is
  // recorded through the ledger below — the module's single
  // recording point for chat, next to model_calls.
  const runId = `turn:${input.sessionId}:${input.generation}`;
  const routePlan: ChatRoutePlan = await planChatRoute(db, input.organizationId, env).catch(() => ({
    skip: new Map<string, string>(),
    paid: null,
    paidSpendTodayUsd: 0,
    paidSpendMonthUsd: 0,
  }));
  // CF-24: the pool-exhaustion forecast joins the plan — a pool
  // predicted to run dry within ~2 h is skipped NOW (reason
  // 'forecast_margin') so the turn's traffic shifts to pools with
  // margin while they still have it. forecastPoolSkips never
  // skips the last healthy pool, and the optimizer's own margin /
  // cooldown skips always win (they describe the present, the
  // forecast only the near future).
  const forecastSkips = await forecastPoolSkips(db, input.organizationId).catch(() => new Map<string, string>());
  for (const [providerId, reason] of forecastSkips) {
    if (!routePlan.skip.has(providerId)) routePlan.skip.set(providerId, reason);
  }
  await beginRun(db, { organizationId: input.organizationId, runId, agentName: 'core-chat' });
  let runFinished = false;
  const finishRun = async (status: 'completed' | 'failed'): Promise<void> => {
    if (runFinished) return;
    runFinished = true;
    await endRun(db, input.organizationId, runId, status);
  };
  let hadProviderFailure = false;
  let attemptStart = 0;
  const promptHash = await sha256Hex(turnMessages.map((m) => `${m.role}:${m.content}`).join('\n'));
  // CF-27: the failsafe ladder's cache key — the last user message,
  // normalized. Successful model answers are stored under it; when
  // no model can serve, the cache rung and then the rules rung
  // answer from it (src/failsafe.ts). Fuses guard real providers
  // only: deterministic test fakes (CF_TEST_MODE=1) bypass them.
  const fusesOn = failsafeEnabled(env as { CF_TEST_MODE?: string });
  const lastUserMessage = [...turnMessages].reverse().find((m) => m.role === 'user');
  const cacheHash = lastUserMessage ? await cacheKeyFor(lastUserMessage.content).catch(() => null) : null;
  const ledger = async (
    attempt: ChatAttempt,
    usage?: { inputTokens?: number; outputTokens?: number; latencyMs?: number; errorMessage?: string },
  ): Promise<void> => {
    await db
      .prepare(
        `INSERT INTO model_calls (id, org_id, mission_id, step_id, agent_id, tier, track, provider, model, data_class,
           est_neurons, actual_neurons, est_cost_usd, status, error_class, prompt_hash, created_at)
         VALUES (?, ?, ?, ?, 'CORE_CHAT', 'worker', ?, ?, ?, 'public', 0, NULL, NULL, ?, ?, ?, ?)`,
      )
      .bind(
        newId(),
        input.organizationId,
        input.sessionId,
        `core-turn-${input.generation}`,
        attempt.provider === 'workers-ai' ? 'workers-ai' : 'core-chat',
        attempt.provider,
        attempt.model,
        attempt.status === 'ok' ? 'ok' : attempt.status === 'blocked_policy' ? 'blocked_policy' : attempt.status === 'unconfigured' ? 'blocked_no_model' : 'error',
        attempt.error_code ?? null,
        promptHash,
        nowIso(),
      )
      .run()
      .catch(() => undefined);
    // llmOptimizer telemetry: real calls and optimizer blocks are
    // recorded; 'unconfigured' and plain policy blocks are config
    // state (visible in /v1/core/status), not pool events.
    const isOptimizerBlock = attempt.status === 'blocked_policy' && (attempt.error_code ?? '').startsWith('llm_');
    if (attempt.status === 'ok' || attempt.status === 'failed' || isOptimizerBlock) {
      await recordUsage(db, {
        organizationId: input.organizationId,
        provider: attempt.provider,
        model: attempt.model,
        agentName: 'core-chat',
        runId,
        inputTokens: usage?.inputTokens ?? 0,
        outputTokens: usage?.outputTokens ?? 0,
        status: isOptimizerBlock
          ? 'blocked_limit'
          : attempt.status === 'ok'
            ? hadProviderFailure
              ? 'fallback'
              : 'ok'
            : attempt.http_status === 429
              ? 'rate_limited'
              : 'error',
        httpStatus: attempt.http_status ?? null,
        latencyMs: usage?.latencyMs ?? null,
        errorMessage: usage?.errorMessage ?? attempt.error_code ?? null,
      });
    }
    if (attempt.status === 'failed') hadProviderFailure = true;
  };

  for (const providerId of order) {
    const adapter = adapters.get(providerId)!;
    // EKONOMIA TOKENÓW: on a light turn this provider serves
    // with its small model (CHAT_LIGHT_MODELS) — the policy
    // gate, the policy decision, the ledger and the result all
    // name the EFFECTIVE model, so the record never claims the
    // primary answered when the small model did.
    const effectiveModel = input.modelOverrides?.[providerId] ?? (weightClass === 'light' ? CHAT_LIGHT_MODELS[providerId] : undefined) ?? adapter.model;
    // NAPRAWA 0.38.2 (weryfikacja na żywo 0.38.1): podłoga
    // budżetu modelu rozumującego także na płaszczyźnie czatu.
    // Lekka tura na podłodze Workers AI (Qwen3, model
    // rozumujący) przy budżecie 192 zwracała na żywo PUSTĄ
    // odpowiedź ze statusem ok — budżet zjadało rozumowanie,
    // dokładnie jak w krokach misji (naprawa 0.38.0b). Budżet
    // próby liczy więc model EFEKTYWNY tej próby.
    const attemptOutputBudget = budgetForServingModel(outputBudget, effectiveModel, 'chat');
    attemptStart = Date.now();
    if (input.isCancelled && (await input.isCancelled())) {
      attempts.push({ provider: providerId, model: effectiveModel, status: 'interrupted', error_code: 'barge_in' });
      await finishRun('failed');
      return { status: 'interrupted', attempts };
    }
    const skipReason = routePlan.skip.get(providerId);
    if (skipReason) {
      // llmOptimizer: the free pool is at its safety margin or the
      // model is cooling down after errors — do not spend the
      // attempt (and do not burn the user's remaining pool on a
      // provider-side failure streak).
      const attempt: ChatAttempt = { provider: providerId, model: effectiveModel, status: 'blocked_policy', error_code: `llm_${skipReason}` };
      attempts.push(attempt);
      await ledger(attempt);
      continue;
    }
    if (!adapter.configured) {
      const attempt: ChatAttempt = { provider: providerId, model: effectiveModel, status: 'unconfigured', error_code: 'unconfigured' };
      attempts.push(attempt);
      await ledger(attempt);
      continue;
    }
    // CF-27 circuit breaker: an open circuit refuses the attempt
    // BEFORE any connection (no timeout cascade); a half-open
    // circuit lets this call through as the recovery probe, and
    // its outcome is recorded below like every other attempt's.
    if (fusesOn) {
      const gate = await breakerGate(db, `provider:${providerId}`);
      if (!gate.allowed) {
        const attempt: ChatAttempt = { provider: providerId, model: effectiveModel, status: 'blocked_policy', error_code: 'circuit_open' };
        attempts.push(attempt);
        await ledger(attempt);
        continue;
      }
    }
    const policy = await loadPolicy(db, input.organizationId, providerId, effectiveModel, 'public');
    const verdict = policyVerdict(policy, 'public');
    if (!verdict.allowed) {
      const attempt: ChatAttempt = { provider: providerId, model: effectiveModel, status: 'blocked_policy', error_code: 'blocked_policy' };
      attempts.push(attempt);
      await ledger(attempt);
      continue;
    }
    const policyDecisionId = await createModelPolicyDecision(db, {
      organizationId: input.organizationId,
      provider: providerId,
      model: effectiveModel,
      dataClass: 'public',
      decision: 'approved',
      reason: verdict.reason,
    });
    // llmOptimizer run guard: the turn's model-call budget. A
    // stopped run ends the turn readably instead of looping.
    const guard = await guardRunStep(db, { organizationId: input.organizationId, runId, maxSteps: CHAT_MAX_STEPS_PER_RUN });
    if (!guard.allowed) {
      const attempt: ChatAttempt = { provider: providerId, model: effectiveModel, status: 'blocked_policy', error_code: 'llm_run_limit' };
      attempts.push(attempt);
      await ledger(attempt, { errorMessage: `llmOptimizer stopped the run: ${guard.reason}` });
      await finishRun('failed');
      return { status: 'failed', attempts, error: `llm_optimizer_run_limit: ${guard.reason} after ${guard.steps} model calls in this turn` };
    }
    // 0.72.0: opakowanie strumienia tej próby — liczy, czy próba
    // zdążyła wyemitować fragmenty, zanim padła; przy failoverze
    // router zgłasza reset, żeby klient wyrzucił częściowy tekst
    // martwej próby, nim następna zacznie płynąć.
    let attemptStreamed = false;
    const attemptDelta = input.onTextDelta
      ? async (d: string) => {
          if (d) attemptStreamed = true;
          await input.onTextDelta!(d);
        }
      : undefined;
    try {
      const offerTools = toolsOffered;
      const toolsForAdapter = offerTools && adapter.supportsTools ? input.tools : undefined;
      const messages: ChatMessage[] = [...turnMessages];
      let completion = await adapter.complete(
        env,
        { organizationId: input.organizationId, sessionId: input.sessionId, generation: input.generation },
        messages,
        policyDecisionId,
        {
          isCancelled: input.isCancelled,
          ...(toolsForAdapter ? { tools: toolsForAdapter } : {}),
          ...(effectiveModel !== adapter.model ? { modelOverride: effectiveModel } : {}),
          ...(attemptDelta ? { onTextDelta: attemptDelta } : {}),
          maxOutputTokens: attemptOutputBudget,
        },
      );
      await settleRunStep(db, { organizationId: input.organizationId, runId, inputTokens: completion.inputTokens, outputTokens: completion.outputTokens });
      // CF-12 function-calling loop: the model asked for tools ->
      // execute them through the caller's gated executor, feed the
      // results back, and let the SAME provider finish the turn.
      // Bounded by MAX_TOOL_ITERATIONS; if the model still wants
      // tools after the cap, the loop stops and the last text (or
      // an honest note) is the answer.
      const toolsUsed: ChatToolUse[] = [];
      const toolTurns: { name: string; content: string }[] = [];
      let iterations = 0;
      while (
        completion.toolCalls &&
        completion.toolCalls.length > 0 &&
        input.executeTool &&
        toolsForAdapter &&
        iterations < MAX_TOOL_ITERATIONS
      ) {
        iterations++;
        messages.push({ role: 'assistant', content: completion.text ?? '', toolCalls: completion.toolCalls });
        for (const call of completion.toolCalls) {
          if (input.isCancelled && (await input.isCancelled())) {
            attempts.push({ provider: providerId, model: effectiveModel, status: 'interrupted', error_code: 'barge_in' });
            await finishRun('failed');
            return { status: 'interrupted', attempts, toolsUsed, toolTurns };
          }
          const outcome = await input.executeTool(call).catch((e: unknown) => ({
            content: `Tool '${call.name}' could not be executed: ${e instanceof Error ? e.message.slice(0, 300) : String(e)}`,
            status: 'error',
          }));          toolsUsed.push({ name: call.name, status: outcome.status });
          toolTurns.push({ name: call.name, content: outcome.content });
          messages.push({ role: 'tool', toolCallId: call.id, name: call.name, content: outcome.content });
        }
        const continuationDecisionId = await createModelPolicyDecision(db, {
          organizationId: input.organizationId,
          provider: providerId,
          model: effectiveModel,
          dataClass: 'public',
          decision: 'approved',
          reason: verdict.reason,
        });
        completion = await adapter.complete(
          env,
          { organizationId: input.organizationId, sessionId: input.sessionId, generation: input.generation },
          messages,
          continuationDecisionId,
          {
            isCancelled: input.isCancelled,
            tools: toolsForAdapter,
            ...(effectiveModel !== adapter.model ? { modelOverride: effectiveModel } : {}),
            ...(attemptDelta ? { onTextDelta: attemptDelta } : {}),
            maxOutputTokens: attemptOutputBudget,
          },
        );
        await settleRunStep(db, { organizationId: input.organizationId, runId, inputTokens: completion.inputTokens, outputTokens: completion.outputTokens });
      }
      if (input.isCancelled && (await input.isCancelled())) {
        attempts.push({ provider: providerId, model: effectiveModel, status: 'interrupted', error_code: 'barge_in' });
        await finishRun('failed');
        return { status: 'interrupted', attempts, toolsUsed, toolTurns };
      }
      // NAPRAWA 0.38.2 (weryfikacja na żywo 0.38.1): PUSTA
      // odpowiedź modelu (pusty/whitespace-only tekst bez
      // wywołań narzędzi) NIE jest udaną turą — to ten sam
      // objaw klasy lekkiej co w misjach (budżet zjedzony
      // rozumowaniem albo model milczący). Próba jest
      // odnotowana jako failed/empty_response, a drabina idzie
      // dalej w tej samej turze; dopiero wyczerpanie drabiny
      // oddaje turę szczeblom cache/rules, które pustki nie
      // zwracają. Wcześniej tura kończyła się completed z
      // pustym reply — na żywo dokładnie tak odpowiedziała
      // podłoga przy budżecie 192 (patrz podłoga wyżej).
      if (!(completion.text ?? '').trim() && !(completion.toolCalls && completion.toolCalls.length > 0)) {
        const attempt: ChatAttempt = { provider: providerId, model: effectiveModel, status: 'failed', error_code: 'empty_response', http_status: null };
        attempts.push(attempt);
        await ledger(attempt, {
          inputTokens: completion.inputTokens,
          outputTokens: completion.outputTokens,
          latencyMs: Date.now() - attemptStart,
          errorMessage: 'empty_response: provider completed with empty text; the ladder moves on within the same turn',
        });
        if (attemptStreamed && input.onStreamReset) await input.onStreamReset();
        continue;
      }
      const attempt: ChatAttempt = { provider: providerId, model: effectiveModel, status: 'ok' };
      attempts.push(attempt);
      await ledger(attempt, { inputTokens: completion.inputTokens, outputTokens: completion.outputTokens, latencyMs: Date.now() - attemptStart });
      await appendAudit(db, {
        organizationId: input.organizationId,
        actorType: 'api_key',
        action: 'core.model_turn',
        entityType: 'core_session',
        entityId: input.sessionId,
        metadata: {
          provider: providerId,
          model: effectiveModel,
          generation: input.generation,
          attempts: attempts.length,
          unverified_live: adapter.unverifiedLive && env.CF_TEST_MODE !== '1',
          tools_used: toolsUsed.map((t) => t.name),
          tool_iterations: iterations,
          weight_class: weightClass,
        },
      }).catch(() => undefined);
      const finalText =
        completion.text && completion.text.length > 0
          ? completion.text
          : completion.toolCalls && completion.toolCalls.length > 0
            ? `Wykonałem ${toolsUsed.length} wywołań narzędzi, ale model nie sformułował końcowej odpowiedzi w limicie ${MAX_TOOL_ITERATIONS} iteracji.`
            : completion.text;
      // CF-27: a served turn closes the provider's circuit (a
      // half-open probe that succeeds IS the recovery) and feeds
      // the ladder's cache rung with the answer.
      if (fusesOn) {
        await breakerSuccess(db, `provider:${providerId}`);
        if (cacheHash && finalText) await cacheStore(db, input.organizationId, cacheHash, finalText, providerId, effectiveModel);
      }
      await finishRun('completed');
      return {
        status: 'completed',
        text: finalText,
        provider: providerId,
        model: effectiveModel,
        attempts,
        toolsUsed,
        toolTurns,
        functionCalling: !offerTools ? 'not_offered' : adapter.supportsTools ? 'model_driven' : 'provider_unsupported',
        served_by: 'model',
        weight_class: weightClass,
      };
    } catch (e) {
      const err = e instanceof ChatProviderError ? e : new ChatProviderError('provider_error', e instanceof Error ? e.message : String(e), null, true);
      if (err.code === 'interrupted' || (input.isCancelled && (await input.isCancelled()))) {
        attempts.push({ provider: providerId, model: effectiveModel, status: 'interrupted', error_code: 'barge_in' });
        await finishRun('failed');
        return { status: 'interrupted', attempts };
      }
      const attempt: ChatAttempt = {
        provider: providerId,
        model: effectiveModel,
        status: err.code === 'unconfigured' ? 'unconfigured' : 'failed',
        error_code: err.code,
        http_status: err.httpStatus,
      };
      attempts.push(attempt);
      await ledger(attempt, { latencyMs: Date.now() - attemptStart, errorMessage: `${err.code}: ${err.message}` });
      // CF-27: INFRASTRUCTURE failures feed the circuit breaker —
      // 5xx, timeouts, network errors. A 429 is rate-limit weather
      // (the optimizer's pool margins and cooldowns handle it) and
      // a 4xx is our request's fault; neither is an outage, and
      // counting them would fuse healthy providers (the
      // llm-optimizer draws exactly this line). A streak of
      // BREAKER_FAILURE_THRESHOLD (or one failed probe) opens the
      // circuit until the probe window.
      if (fusesOn && attempt.status === 'failed') {
        const http = err.httpStatus ?? null;
        const infrastructure = http === null ? err.code === 'timeout' || err.code === 'network_error' || err.code === 'provider_error' : http >= 500;
        if (infrastructure) {
          await breakerFailure(db, `provider:${providerId}`, `${err.code}: ${err.message}`);
        }
      }
      await settleRunStep(db, { organizationId: input.organizationId, runId });
      if (err.failover && attemptStreamed && input.onStreamReset) await input.onStreamReset();
      if (!err.failover) {
        await finishRun('failed');
        return { status: 'failed', attempts, error: `${err.code}: ${err.message}` };
      }
      // failover: 429 / 5xx / timeout / network / unconfigured —
      // the chain moves to the next provider (owner's CORE rule).
    }
  }
  // WORKFLOW WYCZERPANIA (właściciel 2026-12-16, src/quota-
  // degradation.ts): when ANY guarded free provider is currently
  // cut off by the hard stop, the paid fallback below is
  // FORBIDDEN for this turn — free-pool exhaustion must never be
  // the event that spends the owner's money (free-only rule).
  // The turn continues down the ladder (cache → rules) instead,
  // and the exhaustion leaves its incident record (rung d,
  // deduped per org/day/provider set).
  let quotaDegraded = false;
  {
    const exhaustion = await quotaExhaustion(db).catch(() => null);
    if (exhaustion?.any_exhausted) {
      quotaDegraded = true;
      await recordQuotaExhaustionIncident(db, {
        organizationId: input.organizationId,
        exhaustedProviders: exhaustion.exhausted.map((e) => e.provider),
        detectedVia: 'chat_turn',
      }).catch(() => undefined);
    }
  }
  // llmOptimizer paid fallback (owner spec §2/§6): the free chain
  // is exhausted; a configured paid candidate may answer when the
  // owner enabled paid fallback and both paid budgets have room.
  // Text-only on purpose — tool calling stays on the free chain.
  // The quota gate above narrows this spec: never on a turn where
  // a guarded provider stands quota-exhausted.
  // 0.72.0: tury freeOnly (załączniki) NIGDY nie kupują płatnego
  // fallbacku — treść użytkownika nie staje się powodem wydatku,
  // a zasada „tylko darmowe tiery, twardy stop" wygrywa z planem
  // trasy optymalizatora.
  if (routePlan.paid && !quotaDegraded && !input.freeOnly) {
    const paidEntry = routePlan.paid;
    const paidStart = Date.now();
    try {
      const policy = await loadPolicy(db, input.organizationId, paidEntry.provider, paidEntry.model, 'public');
      const verdict = policyVerdict(policy, 'public');
      if (verdict.allowed) {
        const paidDecisionId = await createModelPolicyDecision(db, {
          organizationId: input.organizationId,
          provider: paidEntry.provider,
          model: paidEntry.model,
          dataClass: 'public',
          decision: 'approved',
          reason: verdict.reason,
        });
        const completion = await callChatCompletion(
          env,
          { organizationId: input.organizationId, actorType: 'api_key', actorId: input.sessionId, stepId: runId, purpose: 'core_chat_paid_fallback' },
          {
            providerId: paidEntry.provider,
            modelId: paidEntry.model,
            messages: turnMessages.map((m) => ({ role: m.role, content: m.content })),
            policyDecisionId: paidDecisionId,
          },
        );
        const paidIn = completion.usage.inputTokens;
        const paidOut = completion.usage.outputTokens;
        const cost = estimateUsd(paidEntry, paidIn, paidOut);
        attempts.push({ provider: paidEntry.provider as ChatProviderId, model: paidEntry.model, status: 'ok' });
        await recordUsage(db, {
          organizationId: input.organizationId,
          provider: paidEntry.provider,
          model: paidEntry.model,
          billingType: 'paid',
          agentName: 'core-chat',
          runId,
          inputTokens: paidIn,
          outputTokens: paidOut,
          status: 'fallback',
          latencyMs: Date.now() - paidStart,
        });
        await settleRunStep(db, { organizationId: input.organizationId, runId, inputTokens: paidIn, outputTokens: paidOut, estCostUsd: cost });
        if (input.onTextDelta && completion.text) await input.onTextDelta(completion.text);
        await finishRun('completed');
        return {
          status: 'completed',
          text: completion.text,
          provider: paidEntry.provider as ChatProviderId,
          model: paidEntry.model,
          attempts,
          functionCalling: 'not_offered',
        };
      }
    } catch (e) {
      const err = e instanceof ChatProviderError ? e : null;
      await recordUsage(db, {
        organizationId: input.organizationId,
        provider: paidEntry.provider,
        model: paidEntry.model,
        billingType: 'paid',
        agentName: 'core-chat',
        runId,
        status: err?.httpStatus === 429 ? 'rate_limited' : 'error',
        httpStatus: err?.httpStatus ?? null,
        latencyMs: Date.now() - paidStart,
        errorMessage: e instanceof Error ? e.message : String(e),
      });
    }
  }
  // CF-27 — the ladder's lower rungs. No model could serve this
  // turn (unconfigured, policy-blocked, circuit-open or failing):
  // before declaring failure, serve (1) the cached model answer to
  // the exact same question, marked served_by='cache', or (2) the
  // deterministic rules responder, which names the mode in every
  // reply and never pretends to understand. Only when there is no
  // user message to answer does the turn fail as before.
  if (lastUserMessage) {
    if (cacheHash) {
      const hit = await cacheLookup(db, input.organizationId, cacheHash).catch(() => null);
      if (hit) {
        if (input.onTextDelta && hit.answer_text) await input.onTextDelta(hit.answer_text);
        await finishRun('completed');
        return {
          status: 'completed',
          text: hit.answer_text,
          provider: hit.provider as ChatProviderId,
          model: hit.model,
          attempts,
          served_by: 'cache',
          brain_mode: 'rules_only',
          cached_at: hit.created_at,
          weight_class: weightClass,
          ...(quotaDegraded ? { quota_degraded: true } : {}),
        };
      }
    }
    const rules = rulesReply(lastUserMessage.content);
    if (input.onTextDelta && rules.text) await input.onTextDelta(rules.text);
    await finishRun('completed');
    return { status: 'completed', text: rules.text, attempts, served_by: 'rules', brain_mode: 'rules_only', weight_class: weightClass, ...(quotaDegraded ? { quota_degraded: true } : {}) };
  }
  await finishRun('failed');
  return {
    status: 'failed',
    attempts,
    error: 'all_providers_unavailable: every provider in the CORE chain (Groq -> NVIDIA -> Workers AI -> OpenRouter -> Gemini) is unconfigured, blocked by policy or failing; no answer was invented',
  };
}
