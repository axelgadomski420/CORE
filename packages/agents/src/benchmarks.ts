/**
 * Model Arena benchmark fixtures (Stage 6, MODEL_ROUTING §7).
 *
 * These are benchmark DATA shipped in the repo — fixed tasks with
 * deterministic, machine-checkable expectations (JSON schema compliance
 * and exact expected values). Running them requires a configured model
 * adapter; with no configured models the runner reports
 * `no_configured_models` and records ZERO results. Results are never
 * fabricated, and a benchmark run goes through the same paid gate,
 * budget guard and data-policy checks as any other model call.
 */
import type { ChatMessage } from './router.js';

export interface BenchmarkTask {
  key: string;
  version: number;
  /** Ledger purpose prefix: benchmark:<key>. */
  purpose: string;
  description: string;
  messages: ChatMessage[];
}

export interface BenchmarkEvaluation {
  schemaValid: boolean;
  success: boolean;
  detail: Record<string, unknown>;
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    return null;
  } catch {
    return null;
  }
}

export const BENCHMARK_TASKS: BenchmarkTask[] = [
  {
    key: 'intent_classification',
    version: 1,
    purpose: 'benchmark:intent_classification',
    description: 'Classify a Polish user request into an intent; answer with JSON {"intent": "..."} only. [BENCH:intent]',
    messages: [
      {
        role: 'user',
        content:
          '[BENCH:intent] Odpowiedz wyłącznie obiektem JSON {"intent": "..."} . Sklasyfikuj polecenie użytkownika: "Zbadaj firmę Acme jako kontrahenta: sprawdź KRS, status VAT i ryzyka współpracy." Dozwolone intencje: company_research, market_analysis, legal_research, price_check, general.',
      },
    ],
  },
  {
    key: 'json_extraction',
    version: 1,
    purpose: 'benchmark:json_extraction',
    description: 'Extract company identifiers from a text fragment into an exact JSON schema. [BENCH:extraction]',
    messages: [
      {
        role: 'user',
        content:
          '[BENCH:extraction] Wyodrębnij dane z tekstu i odpowiedz wyłącznie obiektem JSON {"name": string, "nip": string, "krs": string}. Tekst: "Podmiot: PRZYKŁADOWA SPÓŁKA Z OGRANICZONĄ ODPOWIEDZIALNOŚCIĄ, NIP 5250001000, wpisana do rejestru przedsiębiorców pod numerem KRS 0000012345."',
      },
    ],
  },
  {
    key: 'cited_summary',
    version: 1,
    purpose: 'benchmark:cited_summary',
    description: 'Summarize a source fragment and cite it as [S1] in a JSON answer. [BENCH:summary]',
    messages: [
      {
        role: 'user',
        content:
          '[BENCH:summary] Odpowiedz wyłącznie obiektem JSON {"summary": string, "citations": string[]}. Streszcz w jednym zdaniu źródło [S1] i podaj "S1" w citations. Źródło [S1]: "Spółka odnotowała wzrost przychodów o 12% rok do roku, głównie dzięki eksportowi na rynki UE."',
      },
    ],
  },
];

const EXPECTED: Record<string, (obj: Record<string, unknown>) => { ok: boolean; detail: Record<string, unknown> }> = {
  intent_classification: (obj) => ({
    ok: obj.intent === 'company_research',
    detail: { expected_intent: 'company_research', got_intent: obj.intent ?? null },
  }),
  json_extraction: (obj) => ({
    ok: obj.nip === '5250001000' && obj.krs === '0000012345' && typeof obj.name === 'string' && (obj.name as string).length > 0,
    detail: { expected_nip: '5250001000', got_nip: obj.nip ?? null, expected_krs: '0000012345', got_krs: obj.krs ?? null },
  }),
  cited_summary: (obj) => ({
    ok:
      typeof obj.summary === 'string' &&
      (obj.summary as string).length > 0 &&
      Array.isArray(obj.citations) &&
      (obj.citations as unknown[]).includes('S1'),
    detail: { expected_citation: 'S1', got_citations: obj.citations ?? null },
  }),
};

const SCHEMA_KEYS: Record<string, string[]> = {
  intent_classification: ['intent'],
  json_extraction: ['name', 'nip', 'krs'],
  cited_summary: ['summary', 'citations'],
};

/** Deterministic evaluation: JSON parse + required keys (schema), then
 * the task's expected values (success). A non-JSON or off-schema answer
 * fails the schema check — it is a benchmark failure, not an error. */
export function evaluateBenchmarkOutput(task: BenchmarkTask, text: string): BenchmarkEvaluation {
  const obj = parseJsonObject(text);
  if (!obj) return { schemaValid: false, success: false, detail: { reason: 'output is not a JSON object' } };
  const keys = SCHEMA_KEYS[task.key] ?? [];
  const missing = keys.filter((k) => !(k in obj));
  if (missing.length > 0) {
    return { schemaValid: false, success: false, detail: { reason: 'missing schema keys', missing } };
  }
  const check = EXPECTED[task.key];
  if (!check) return { schemaValid: true, success: false, detail: { reason: 'no expectation defined' } };
  const { ok, detail } = check(obj);
  return { schemaValid: true, success: ok, detail };
}
