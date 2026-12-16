import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Miniflare } from 'miniflare';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildDrillTask, extractAnswer, runCalibrationDrill, DRILL_MAX_PER_CALL } from '../src/calibration-drill.js';
import { listModelForecasts, modelCalibrationCapital } from '../src/model-collective.js';
import { extractWorkersAiText, type ModelEnv } from '../src/models.js';

/**
 * ARCYDZIEŁO 0.34 — the calibration drill (src/calibration-drill.ts).
 *
 * Same Miniflare D1 harness as the CF-26 suite: real migrations,
 * src modules driven directly. Under CF_TEST_MODE the model plane
 * is the deterministic fake adapter, whose text never matches a
 * drill key — so every scored task settles outcome 0, which makes
 * the sequential Laplace probabilities and the Brier capital
 * exactly predictable. The generator's keys are verified by
 * INDEPENDENT recomputation from the task statements (not by
 * trusting the generator), and extraction is unit-tested against
 * prose-wrapped answers.
 */

const here = dirname(fileURLToPath(import.meta.url));
const appDir = join(here, '..');

let mf: Miniflare | undefined;
let db: D1Database;
let persistDir = '';

function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let current = '';
  let inString = false;
  let inLineComment = false;
  let inBlockComment = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i]!;
    const next = sql[i + 1] ?? '';
    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i++;
      }
      continue;
    }
    if (inString) {
      current += ch;
      if (ch === "'") {
        if (next === "'") {
          current += next;
          i++;
        } else {
          inString = false;
        }
      }
      continue;
    }
    if (ch === '-' && next === '-') {
      inLineComment = true;
      i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i++;
      continue;
    }
    if (ch === "'") {
      inString = true;
      current += ch;
      continue;
    }
    if (ch === ';') {
      if (/^\s*CREATE\s+TRIGGER/i.test(current) && !/\bEND\s*$/i.test(current.trim())) {
        current += ch;
        continue;
      }
      const trimmed = current.trim();
      if (trimmed) statements.push(trimmed);
      current = '';
      continue;
    }
    current += ch;
  }
  const tail = current.trim();
  if (tail) statements.push(tail);
  return statements;
}

beforeAll(async () => {
  persistDir = mkdtempSync(join(tmpdir(), 'core-drill-'));
  mf = new Miniflare({
    workers: [
      {
        config: {
          name: 'drill-harness',
          compatibilityDate: '2025-09-01',
          env: {
            DB: { type: 'd1', id: 'drill-test' },
          },
          manifest: {
            mainModule: 'harness.mjs',
            modulesRoot: persistDir,
            modules: {
              'harness.mjs': { type: 'esm', contents: 'export default { fetch: () => new Response("ok") };' },
            },
          },
        },
      },
    ],
    resourcePersistencePath: persistDir,
    isolatedResourcePersistencePath: persistDir,
    enableDevRegistry: false,
    logRequests: false,
  });
  await mf.ready;
  db = await mf.getD1Database('DB');
  const migrationsDir = join(appDir, 'migrations');
  for (const file of readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort()) {
    for (const statement of splitSqlStatements(readFileSync(join(migrationsDir, file), 'utf8'))) {
      await db.prepare(statement).run();
    }
  }
}, 120_000);

afterAll(async () => {
  await mf?.dispose();
  if (persistDir) rmSync(persistDir, { recursive: true, force: true });
});

const testModelEnv = { CF_TEST_MODE: '1' } as ModelEnv;

describe('drill task generator — keys verified independently', () => {
  it('is deterministic per (domain, index)', () => {
    for (const domain of ['arytmetyka', 'daty', 'porzadkowanie'] as const) {
      for (let i = 0; i < 5; i++) {
        expect(buildDrillTask(domain, i)).toEqual(buildDrillTask(domain, i));
      }
    }
  });

  it('arithmetic keys equal an independent evaluation of the stated expression', () => {
    for (let i = 0; i < 24; i++) {
      const t = buildDrillTask('arytmetyka', i);
      const expr = /wyrażenia: (.+)\. Odpowiedz/.exec(t.prompt)?.[1];
      expect(expr, t.prompt).toBeTruthy();
      expect(/^[\d\s+\-*/()]+$/.test(expr!)).toBe(true);
      const value = Function(`"use strict"; return (${expr})`)() as number;
      expect(Number.isInteger(value)).toBe(true);
      expect(t.key).toBe(String(value));
    }
  });

  it('date keys equal an independent UTC offset computation', () => {
    for (let i = 0; i < 24; i++) {
      const t = buildDrillTask('daty', i);
      const m = /dokładnie (\d+) dni po (\d{4}-\d{2}-\d{2})/.exec(t.prompt);
      expect(m, t.prompt).toBeTruthy();
      const target = new Date(Date.parse(`${m![2]}T00:00:00Z`) + Number(m![1]) * 86_400_000);
      expect(t.key).toBe(target.toISOString().slice(0, 10));
    }
  });

  it('ordering keys equal an independent sort of the stated list', () => {
    for (let i = 0; i < 24; i++) {
      const t = buildDrillTask('porzadkowanie', i);
      const m = /liczb[ay]: ([\d, ]+)\. Odpowiedz/.exec(t.prompt);
      expect(m, t.prompt).toBeTruthy();
      const list = m![1].split(',').map((x) => Number(x.trim()));
      expect(new Set(list).size).toBe(4);
      expect(t.key).toBe([...list].sort((a, b) => a - b).join(','));
    }
  });
});

describe('answer extraction', () => {
  it('finds a date inside prose and rejects dateless text', () => {
    expect(extractAnswer('daty', 'Odpowiedź to 2026-03-05, pozdrawiam')).toBe('2026-03-05');
    expect(extractAnswer('daty', 'nie wiem')).toBeNull();
  });
  it('takes the final-answer integer for arithmetic, sign included', () => {
    expect(extractAnswer('arytmetyka', 'Wynik: -12')).toBe('-12');
    expect(extractAnswer('arytmetyka', 'to będzie 42.')).toBe('42');
    expect(extractAnswer('arytmetyka', 'brak liczby')).toBeNull();
  });
  it('grades the result of a worked equation, not its first operand', () => {
    expect(extractAnswer('arytmetyka', '162 + 120 = 282')).toBe('282');
    expect(extractAnswer('arytmetyka', '17 * 3 = 51, czyli 51')).toBe('51');
    expect(extractAnswer('arytmetyka', '\n\n38')).toBe('38');
  });
  it('takes the first four integers for ordering', () => {
    expect(extractAnswer('porzadkowanie', 'Rosnąco: 3, 7, 15, 21')).toBe('3,7,15,21');
    expect(extractAnswer('porzadkowanie', '3, 7')).toBeNull();
  });
});

describe('Workers AI envelope text extraction (the 0.34 live-drill finding)', () => {
  it('reads the classic { response } envelope', () => {
    expect(extractWorkersAiText({ response: '246' })).toBe('246');
    expect(extractWorkersAiText('plain string')).toBe('plain string');
  });

  it('reads the OpenAI-style choices envelope, string and parts content', () => {
    expect(extractWorkersAiText({ choices: [{ message: { content: '2026-05-25' } }] })).toBe('2026-05-25');
    expect(extractWorkersAiText({ choices: [{ message: { content: [{ type: 'text', text: '24' }, { type: 'text', text: ',30' }] } }] })).toBe('24,30');
    expect(extractWorkersAiText({ choices: [{ text: '143' }] })).toBe('143');
  });

  it('reads nested response and result envelopes; unknown shapes stay empty', () => {
    expect(extractWorkersAiText({ response: { response: '19' } })).toBe('19');
    expect(extractWorkersAiText({ result: { response: '106' } })).toBe('106');
    expect(extractWorkersAiText({ result: { choices: [{ message: { content: '7' } }] } })).toBe('7');
    expect(extractWorkersAiText({ usage: { total_tokens: 5 } })).toBe('');
    expect(extractWorkersAiText(null)).toBe('');
    expect(extractWorkersAiText(undefined)).toBe('');
  });
});

describe('the drill loop (CF_TEST_MODE fake plane — every answer misses the key)', () => {
  it('records, executes and settles with sequential Laplace probabilities and exact Brier capital', async () => {
    const org = 'org-drill-a';
    const run = await runCalibrationDrill(db, testModelEnv, { organizationId: org, tier: 'worker', domain: 'arytmetyka', count: 6 });
    expect(run.model).toBe('@cf/qwen/qwen3.8-27b');
    expect(run.results).toHaveLength(6);
    expect(run.scored).toBe(6);
    expect(run.correct).toBe(0);
    // Laplace track with correct = 0: p_i = 1 / (i + 2).
    const expectedP = [1 / 2, 1 / 3, 1 / 4, 1 / 5, 1 / 6, 1 / 7];
    run.results.forEach((r, i) => {
      expect(r.step_status).toBe('completed');
      expect(r.outcome).toBe(0);
      expect(r.probability).toBeCloseTo(expectedP[i]!, 10);
    });
    expect(run.capital_before).toBeNull();
    const after = run.capital_after as { settled: number; scored: number; mean_brier: number; capital: number };
    const meanBrier = expectedP.reduce((s, p) => s + p * p, 0) / expectedP.length;
    expect(after.settled).toBe(6);
    expect(after.scored).toBe(6);
    expect(after.mean_brier).toBeCloseTo(Math.round(meanBrier * 10_000) / 10_000, 4);
    expect(after.capital).toBe(Math.max(0, Math.round(100 * (1 - meanBrier / 0.25))));

    const forecasts = await listModelForecasts(db, org, 'settled');
    expect(forecasts).toHaveLength(6);
    expect(forecasts.every((f) => f.provider === 'workers-ai' && f.domain === 'arytmetyka')).toBe(true);

    // A second run continues the same track record: its first
    // probability is (0+1)/(6+2), not the 0.5 prior.
    const run2 = await runCalibrationDrill(db, testModelEnv, { organizationId: org, tier: 'worker', domain: 'arytmetyka', count: 1, startIndex: 6 });
    expect(run2.results[0]!.probability).toBeCloseTo(1 / 8, 10);
    const capital = await modelCalibrationCapital(db, org);
    expect(capital.by_model['workers-ai/@cf/qwen/qwen3.8-27b']!.settled).toBe(7);
  }, 120_000);

  it('clamps the per-call task count to the drill maximum', async () => {
    const run = await runCalibrationDrill(db, testModelEnv, { organizationId: 'org-drill-b', tier: 'supervisor', domain: 'daty', count: 99 });
    expect(run.requested).toBe(DRILL_MAX_PER_CALL);
    expect(run.results).toHaveLength(DRILL_MAX_PER_CALL);
    expect(run.model).toBe('@cf/meta/llama-3.3-70b-instruct-fp8-fast');
  }, 120_000);
});
