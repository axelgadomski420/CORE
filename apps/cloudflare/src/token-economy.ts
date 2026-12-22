/**
 * EKONOMIA TOKENÓW (polecenie właściciela 2026-12-18 04:31:
 * „długie zapytania do dużych modeli, krótkie odpowiedzi
 * oszczędnie na tokeny").
 *
 * One deterministic, zero-cost layer that decides — BEFORE any
 * network call — three things the planes used to leave flat:
 *
 *  1. WAGA ZADANIA (classifyTaskWeight): a cheap, deterministic
 *     score from the estimated input size, the task type and the
 *     payload shape (tools / image). No model is consulted to
 *     classify — the classifier itself must never burn the pool
 *     it protects. Classes: 'light' | 'standard' | 'heavy'.
 *     - light NEVER routes to a large/judge-class model: on the
 *       chat plane it selects the provider's small model, on the
 *       mission plane it caps the step at the worker tier model
 *       (demotion lives in src/models.ts — economy never trades
 *       quality silently: an EMPTY answer from the small model
 *       retries the assigned model inside the step, an ordinary
 *       FAILURE keeps the caller's tier-escalation ladder —
 *       which now starts from the small model — and
 *       caller-flagged escalation calls are never demoted);
 *       only EXTERNAL tools bar the light class (hasMainClassTools
 *       below): internal/status tools are offered on session turns
 *       unconditionally, and letting them bar light made the class
 *       unreachable in practice (fix 2026-12-22, audit L2);
 *     - heavy is NEVER throttled down to a small model: long-form
 *       task types have a weight floor, and a large input is
 *       heavy whatever its type.
 *
 *  2. BUDŻET WYJŚCIA (outputBudgetFor): a hard max-output-tokens
 *     figure per output shape and weight class, set in the ROUTE
 *     PLAN (the call sites pass it to the egress gateway), never
 *     begged for in prompt prose. A verdict is 24 tokens; a
 *     short-form answer (classification, extraction, tak/nie) 96;
 *     a light chat reply 192; the historical flat default (512)
 *     survives only as the standard budget; long forms get 1536.
 *     Before this module the mission plane passed NO output
 *     budget at all (the gateway default silently applied) and
 *     the chat plane charged every turn the same flat 512.
 *
 *  3. OSZCZĘDNOŚĆ WEJŚCIA (trimMessagesToBudget): conversation
 *     history is trimmed to the weight class's token budget —
 *     oldest turns first — instead of resending the whole session
 *     on every turn. Two invariants protect the providers' own
 *     prefix economies: system messages (the stable prefix: CORE
 *     system prompt + context pack) are NEVER trimmed, reordered
 *     or rewritten, which is exactly what provider-side implicit
 *     prefix caching (Gemini) and CORE's own answer cache key on;
 *     and the final user message is never dropped. Explicit
 *     cache-control-style prefix caching is NOT available on the
 *     OpenAI-compatible endpoints of the current free routes
 *     (Groq / Mistral / OpenRouter :free expose no such field in
 *     the shapes this gateway speaks), so the realized input
 *     saving is: trimming + the context pack's own hard budget
 *     (src/context.ts, ~1600 tokens) + the failsafe answer cache
 *     (src/failsafe.ts) — named here so nobody bills this module
 *     for a provider feature it does not use.
 *
 * This module is pure (no DB, no env, no imports from the model
 * planes) so both planes and the tests share one definition.
 */

// ------------------------------------------------------------ token estimate
/** The house estimator (same formula as src/models.ts
 * estimateTokens: ~4 chars per token, minimum 1). Duplicated
 * deliberately: this module must stay import-free of the planes
 * it advises, and the two formulas are pinned equal by test. */
export function estimateTextTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

// ------------------------------------------------------------ weight class
export type TaskWeightClass = 'light' | 'standard' | 'heavy';

/** Input-size thresholds (estimated tokens). A light task is a
 * genuinely small ask; a heavy one carries a document, a long
 * history or a long chain's worth of context. */
export const LIGHT_INPUT_MAX_TOKENS = 700;
export const HEAVY_INPUT_MIN_TOKENS = 4000;
export const HEAVY_FLOOR_INPUT_TOKENS = 2000;

/** Task types that are long-form BY NATURE: they never classify
 * light (a one-line instruction to write a report is still a
 * report), and with a substantial input they classify heavy. */
export const HEAVY_FLOOR_TASK_TYPES: ReadonlySet<string> = new Set(['agent_long', 'documents', 'code', 'forecast']);

export interface TaskWeightInput {
  /** Estimated tokens of everything the call would send
   * (prompt, or system + history + context for a chat turn). */
  inputTokens: number;
  /** Router v2 task type (mission plane) or the chat plane's
   * pseudo-type ('chat_fast' for a plain turn). */
  taskType?: string;
  /** EXTERNAL tool definitions offered: a turn that may call a
   * real integration needs room and judgement — never light.
   * Internal/status tools (read-only, D1-only, no egress, no
   * side effects) do NOT set this flag: callers pass
   * hasMainClassTools(tools) here, not "any tools at all" —
   * see the helper below and the 2026-12-22 fix note there. */
  hasTools?: boolean;
  /** An image rides the turn (vision): never light. */
  hasImage?: boolean;
}

export function classifyTaskWeight(input: TaskWeightInput): TaskWeightClass {
  const tokens = Math.max(0, Math.floor(input.inputTokens));
  if (input.hasImage) return tokens >= HEAVY_INPUT_MIN_TOKENS ? 'heavy' : 'standard';
  if (input.hasTools) return tokens >= HEAVY_INPUT_MIN_TOKENS ? 'heavy' : 'standard';
  if (tokens >= HEAVY_INPUT_MIN_TOKENS) return 'heavy';
  const heavyFloor = input.taskType !== undefined && HEAVY_FLOOR_TASK_TYPES.has(input.taskType);
  if (heavyFloor) return tokens > HEAVY_FLOOR_INPUT_TOKENS ? 'heavy' : 'standard';
  if (tokens <= LIGHT_INPUT_MAX_TOKENS) return 'light';
  return 'standard';
}

/**
 * NAPRAWA KLASY LEKKIEJ (audyt workflow 2026-12-22, luka L2 /
 * przyrost P1): do 2026-12-22 the chat plane passed
 * `hasTools: tools.length > 0` — and buildCoreTools ALWAYS
 * appends the internal account-status tool, so every session
 * turn "had tools" and the light class was constructively dead
 * on the session path (bench 2026-12-22: 19/19 turns served by
 * the primary model, even one-line questions). The rule's INTENT
 * was never "any tool object exists" — it was "the turn may call
 * a REAL integration, whose choice and arguments need the
 * primary's judgement and payload room". Internal tools are
 * CORE's own read-only status reads (D1-only, no egress, no
 * side effects, no parameters worth judging): the small model
 * may call them exactly like the primary can, so they must not
 * force the main class. This helper is the one place that draws
 * the line: TRUE iff at least one offered tool is EXTERNAL
 * (not marked `internal` on its ChatToolDef). Callers pass its
 * result as classifyTaskWeight's `hasTools` and as the
 * output-budget tool flag (an internal call's JSON is a fixed
 * empty-arguments object — it needs no payload room either).
 */
export function hasMainClassTools(tools: readonly { internal?: boolean }[] | undefined | null): boolean {
  if (!tools) return false;
  return tools.some((t) => !t.internal);
}

// ------------------------------------------------------------ output shape + budget
export type OutputShape = 'verdict' | 'short_form' | 'chat' | 'standard' | 'long_form';

/** Bare-form markers: the prompt itself demands a minimal answer
 * (a number, a date, a verdict, a list) — the drill prompts, the
 * verification prompt and extraction steps all carry one. The
 * shape detector keys on the DEMAND, not on the caller's say-so. */
const BARE_FORM_MARKERS =
  /odpowiedz wyłącznie|odpowiedź wyłącznie|odpowiedz tylko|odpowiedź tylko|answer with exactly|answer only|VERDICT:|wyłącznie samą|wyłącznie datą|wyłącznie tymi/i;

export function detectOutputShape(input: {
  taskType?: string;
  prompt?: string;
  forVerification?: boolean;
  stepKind?: string;
}): OutputShape {
  if (input.forVerification || input.taskType === 'verify') return 'verdict';
  if (input.stepKind && /report|raport|podsumowan|summary|long/i.test(input.stepKind)) return 'long_form';
  if (input.taskType === 'agent_long' || input.taskType === 'documents') return 'long_form';
  if (input.prompt && BARE_FORM_MARKERS.test(input.prompt)) return 'short_form';
  if (input.taskType === 'mission' || input.taskType === undefined) return 'standard';
  return 'standard';
}

/**
 * Hard output budgets (max tokens) per shape and weight class.
 * The numbers are ceilings, not targets: providers charge for
 * what the model actually emits, so a ceiling only ever saves
 * when a model would have rambled past the shape's need — which
 * on the Workers AI floor is precisely the expensive case
 * (coordinator output is the priciest neuron line in the pool).
 */
export function outputBudgetFor(input: {
  shape: OutputShape;
  weightClass: TaskWeightClass;
  /** Chat plane only: voice turns are spoken — 1–3 short
   * sentences by the CORE voice rules, so their ceiling is
   * tighter than a text turn's. */
  voice?: boolean;
  /** Tools offered on a chat turn: tool-call JSON needs room;
   * the budget never drops below the historical flat default. */
  hasTools?: boolean;
}): number {
  let budget: number;
  switch (input.shape) {
    case 'verdict':
      budget = 24;
      break;
    case 'short_form':
      budget = 96;
      break;
    case 'long_form':
      budget = 1536;
      break;
    case 'chat':
      budget = input.weightClass === 'light' ? 192 : input.weightClass === 'heavy' ? 1024 : 512;
      if (input.voice) budget = Math.min(budget, input.weightClass === 'light' ? 160 : 256);
      break;
    default:
      budget = input.weightClass === 'light' ? 256 : 512;
      break;
  }
  if (input.hasTools) budget = Math.max(budget, 512);
  return budget;
}

// ------------------------------------------------------------ reasoning floor
/**
 * NAPRAWA 0.38.0 (pomiar 0.37.0-ekonomia): modele ROZUMUJĄCE
 * (reasoning) wydają tokeny rozumowania z TEGO SAMEGO budżetu
 * wyjścia co widoczną odpowiedź. Lekki krok przy budżecie 256
 * na modelu rozumującym (podłoga Workers AI to Qwen3) zwracał
 * PUSTY tekst: cały budżet zjadało rozumowanie, a widoczna
 * odpowiedź nie zdążyła powstać — oszczędność klasy lekkiej
 * była kosztem wyniku. Podłoga budżetu dla modelu rozumującego:
 * werdykt 256 (krótkie rozumowanie + sam werdykt), pozostałe
 * kształty 1024. Sufit, nie cel: dostawca rozlicza tylko to,
 * co model faktycznie wyemituje, więc podłoga kosztuje neurony
 * wyłącznie wtedy, gdy model realnie potrzebuje miejsca —
 * dokładnie wtedy, gdy bez niej odpowiedź byłaby pusta.
 * Lista wzorców jest konserwatywna i nazwana: rodziny, których
 * rozumowanie jest udokumentowane w rejestrze kolektywu
 * (Qwen3/QwQ, gpt-oss, DeepSeek-R1, modele z '-reasoning' /
 * 'thinking' w identyfikatorze). ETAP 4 (2026-12-22): doszło
 * 'nemotron' — głowa kolektywu (Nemotron 3 Ultra) jest modelem
 * rozumującym i od tego przyrostu realnie wykonuje kroki
 * verify/forecast/mission; bez podłogi werdykt weryfikatora
 * zjadłoby rozumowanie, jak wcześniej u Qwena.
 */
export const REASONING_MODEL_PATTERN = /qwen3|qwq|gpt-oss|deepseek-r1|-reasoning|thinking|nemotron/i;

export function isReasoningModel(modelId: string): boolean {
  return REASONING_MODEL_PATTERN.test(modelId);
}

export function reasoningOutputFloor(shape: OutputShape): number {
  return shape === 'verdict' ? 256 : 1024;
}

/** The effective output budget for a call served by `modelId`:
 * the shape/class budget, raised to the reasoning floor when
 * the serving model reasons. Non-reasoning models keep the
 * budget untouched (their savings are real). */
export function budgetForServingModel(budget: number, modelId: string, shape: OutputShape): number {
  if (!isReasoningModel(modelId)) return budget;
  return Math.max(budget, reasoningOutputFloor(shape));
}

// ------------------------------------------------------------ history trimming
/** Per-class conversation-history budgets (estimated tokens) for
 * the chat plane. The system prefix is NOT counted against them
 * (it is small, stable and cache-shaped — see the header); the
 * budget governs the turns. */
export function historyBudgetForClass(weightClass: TaskWeightClass): number {
  return weightClass === 'light' ? 1500 : weightClass === 'heavy' ? 16_000 : 6000;
}

export interface TrimmableMessage {
  role: string;
  content: string;
  toolCalls?: readonly unknown[];
  imageDataUrl?: string;
}

/**
 * Trim conversation turns to a token budget, oldest first.
 * Invariants (all pinned by test):
 *  - system messages keep their place and content, always;
 *  - the LAST message is always kept (it is the question being
 *    answered), even if it alone exceeds the budget;
 *  - a tool result is never left heading the kept turns without
 *    its assistant tool-call message, and an assistant message
 *    carrying tool calls is never kept while its tool results
 *    were trimmed away — providers reject both shapes, so the
 *    head of the kept window is sanitized as a unit;
 *  - messages are dropped whole, never cut mid-text (a truncated
 *    turn teaches the model a false history; a dropped turn is
 *    an honest shorter one).
 */
export function trimMessagesToBudget<T extends TrimmableMessage>(messages: readonly T[], budgetTokens: number): T[] {
  const system = messages.filter((m) => m.role === 'system');
  const turns = messages.filter((m) => m.role !== 'system');
  if (turns.length === 0) return [...system];
  const sizes = turns.map((m) => estimateTextTokens(m.content) + (m.imageDataUrl ? 800 : 0));
  let total = sizes.reduce((a, b) => a + b, 0);
  let start = 0;
  // Drop oldest turns while over budget — but never the last one.
  while (total > budgetTokens && start < turns.length - 1) {
    total -= sizes[start]!;
    start++;
  }
  let kept = turns.slice(start);
  // Head sanitization: the first kept turn must be a clean entry
  // point — a user message or a plain assistant message. Tool
  // results and tool-call carriers at the head are dropped as a
  // unit (their other half is gone); the loop is bounded by the
  // last message, which is always kept as-is.
  while (kept.length > 1) {
    const head = kept[0]!;
    if (head.role === 'tool' || (head.role === 'assistant' && head.toolCalls && head.toolCalls.length > 0)) {
      kept = kept.slice(1);
      continue;
    }
    break;
  }
  return [...system, ...kept];
}
