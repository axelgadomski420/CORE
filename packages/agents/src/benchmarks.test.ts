import { describe, expect, it } from 'vitest';
import { BENCHMARK_TASKS, evaluateBenchmarkOutput } from './benchmarks.js';

const task = (key: string) => BENCHMARK_TASKS.find((t) => t.key === key)!;

describe('benchmark fixtures evaluation (Stage 6)', () => {
  it('ships the three versioned benchmark tasks as data', () => {
    expect(BENCHMARK_TASKS.map((t) => t.key)).toEqual(['intent_classification', 'json_extraction', 'cited_summary']);
    expect(BENCHMARK_TASKS.every((t) => t.version === 1 && t.messages.length > 0)).toBe(true);
  });

  it('intent classification: exact intent passes, wrong intent fails success but passes schema', () => {
    const ok = evaluateBenchmarkOutput(task('intent_classification'), JSON.stringify({ intent: 'company_research' }));
    expect(ok).toMatchObject({ schemaValid: true, success: true });
    const wrong = evaluateBenchmarkOutput(task('intent_classification'), JSON.stringify({ intent: 'general' }));
    expect(wrong.schemaValid).toBe(true);
    expect(wrong.success).toBe(false);
  });

  it('json extraction: non-JSON and missing keys fail the schema check', () => {
    expect(evaluateBenchmarkOutput(task('json_extraction'), 'not json at all')).toMatchObject({ schemaValid: false, success: false });
    expect(evaluateBenchmarkOutput(task('json_extraction'), JSON.stringify({ name: 'X' }))).toMatchObject({ schemaValid: false, success: false });
    const ok = evaluateBenchmarkOutput(
      task('json_extraction'),
      JSON.stringify({ name: 'PRZYKŁADOWA SPÓŁKA', nip: '5250001000', krs: '0000012345' }),
    );
    expect(ok).toMatchObject({ schemaValid: true, success: true });
  });

  it('cited summary: requires the S1 citation', () => {
    const noCite = evaluateBenchmarkOutput(task('cited_summary'), JSON.stringify({ summary: 'Wzrost przychodów.', citations: [] }));
    expect(noCite.schemaValid).toBe(true);
    expect(noCite.success).toBe(false);
    const ok = evaluateBenchmarkOutput(task('cited_summary'), JSON.stringify({ summary: 'Przychody wzrosły o 12% dzięki eksportowi do UE.', citations: ['S1'] }));
    expect(ok).toMatchObject({ schemaValid: true, success: true });
  });
});
