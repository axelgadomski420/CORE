import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Miniflare } from 'miniflare';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { executeCoreToolCall } from '../src/core.js';
import { registerRegistryTool } from '../src/tool-registry.js';
import { capabilityGapDto, listCapabilityGaps } from '../src/capability-gaps.js';
import { createScenario, settleScenario } from '../src/scenarios.js';
import type { Env } from '../src/providers.js';

/**
 * SKOK 1 rundy 2 programu „DUMA" (2026-12-22) — REJESTR BRAKÓW
 * (migracja 0041, src/capability-gaps.ts). Kryteria odbioru ze
 * specyfikacji (RUNDA2-POZASZABLONOWE.md, SKOK 1), dowodzone
 * wprost:
 *  (1) symulowane żądanie narzędzia, którego system nie ma,
 *      TWORZY propozycję w rejestrze braków (źródło missing_tool,
 *      status proposed, komplet pól kontraktu: proponowana nazwa,
 *      schemat wejścia wyprowadzony z kształtu argumentów,
 *      schemat wyjścia, kształt przykładowy, fingerprint,
 *      licznik 1, pierwsze/ostatnie wystąpienie);
 *  (2) powtórka tego samego żądania (te same klucze argumentów,
 *      INNE wartości) PODBIJA licznik do 2 i NIE tworzy duplikatu;
 *  (3) inny kształt tego samego żądania to OSOBNA propozycja
 *      (dedup jest po kształcie, nie po nazwie);
 *  (4) propozycja NIE niesie żadnych surowych wartości żądania —
 *      cały wiersz (DTO) jest przeszukiwany pod kątem wartości
 *      użytych w wywołaniach i nie może ich zawierać;
 *  (5) odrzucenie scope w rejestrze narzędzi TEŻ zasila rejestr
 *      braków (źródło scope_rejection, kontrakt = kontrakt
 *      istniejącego narzędzia z wpisu rejestru), a powtórka
 *      podbija licznik bez duplikatu;
 *  (6) rozliczenie scenariusza z detector_missed zasila rejestr
 *      (źródło detector_missed, propozycja per obszar, bez tytułu
 *      i treści sygnałów scenariusza);
 *  (7) odczyt sortuje po liczbie wystąpień malejąco — najczęstszy
 *      brak pierwszy (kolejność „brak nr 1, 2, 3" z rozmowy).
 * Sieć: brak (wywołania narzędzi kończą się na bramkach);
 * zero płatnych tras.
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
        continue;
      }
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
  persistDir = mkdtempSync(join(tmpdir(), 'core-capability-gaps-'));
  mf = new Miniflare({
    workers: [
      {
        config: {
          name: 'capability-gaps-harness',
          compatibilityDate: '2025-09-01',
          env: { DB: { type: 'd1', id: 'capability-gaps-test' } },
          manifest: {
            mainModule: 'harness.mjs',
            modulesRoot: persistDir,
            modules: { 'harness.mjs': { type: 'esm', contents: 'export default { fetch: () => new Response("ok") };' } },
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

const envBase = (extra: Record<string, unknown> = {}): Env =>
  ({
    DB: db,
    ALLOW_PRIVATE_TARGETS: 'true',
    CF_TEST_MODE: '1',
    WORKFLOW_STEPS_DAILY_LIMIT: '5000',
    ...extra,
  }) as unknown as Env;

const call = (name: string, args: Record<string, unknown>) => ({ name, arguments: JSON.stringify(args) });

describe('SKOK 1 rejestr braków: brak narzędzia w turze czatu', () => {
  it('żądanie nieistniejącego narzędzia tworzy propozycję z kompletem pól kontraktu i kształtem bez wartości', async () => {
    const org = 'org-gaps-missing';
    const res = await executeCoreToolCall(envBase(), {
      organizationId: org,
      applicationId: 'app-gaps',
      actorId: 'key-gaps',
      sessionId: 'session-gaps-1',
      call: call('weather_forecast', { city: 'Sekretowo-Wartosc-1', days: 3 }),
      scopes: ['core:write'],
    });
    expect(res.status).toBe('not_registered');

    const gaps = await listCapabilityGaps(db, org);
    expect(gaps.length).toBe(1);
    const gap = gaps[0]!;
    expect(gap.source).toBe('missing_tool');
    expect(gap.proposed_name).toBe('weather_forecast');
    expect(gap.status).toBe('proposed');
    expect(gap.occurrences).toBe(1);
    expect(gap.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(gap.first_seen_at).toBeTruthy();
    expect(gap.last_seen_at).toBeTruthy();

    const dto = capabilityGapDto(gap);
    const input = dto['proposed_input_schema'] as { type: string; properties: Record<string, { type: string }>; required: string[] };
    expect(input.type).toBe('object');
    expect(input.properties['city']).toEqual({ type: 'string' });
    expect(input.properties['days']).toEqual({ type: 'number' });
    expect(input.required).toEqual(['city', 'days']);
    const output = dto['proposed_output_schema'] as { type: string; properties: Record<string, unknown> };
    expect(output.type).toBe('object');
    expect(output.properties).toHaveProperty('ok');
    expect(dto['example_shape']).toEqual({ city: 'string', days: 'number' });

    // Reguła prywatności kształtu: ŻADNA surowa wartość żądania
    // nie występuje nigdzie w wierszu propozycji.
    expect(JSON.stringify(dto)).not.toContain('Sekretowo-Wartosc-1');
  });

  it('powtórka tego samego kształtu podbija licznik bez duplikatu; inny kształt to osobna propozycja', async () => {
    const org = 'org-gaps-missing';
    const again = await executeCoreToolCall(envBase(), {
      organizationId: org,
      applicationId: 'app-gaps',
      actorId: 'key-gaps',
      sessionId: 'session-gaps-2',
      call: call('weather_forecast', { city: 'Inna-Wartosc-2', days: 7 }),
      scopes: ['core:write'],
    });
    expect(again.status).toBe('not_registered');
    let gaps = await listCapabilityGaps(db, org);
    expect(gaps.length).toBe(1);
    expect(gaps[0]!.occurrences).toBe(2);

    const otherShape = await executeCoreToolCall(envBase(), {
      organizationId: org,
      applicationId: 'app-gaps',
      actorId: 'key-gaps',
      sessionId: 'session-gaps-3',
      call: call('weather_forecast', { city: 'Trzecia-Wartosc-3', days: 1, units: 'metric' }),
      scopes: ['core:write'],
    });
    expect(otherShape.status).toBe('not_registered');
    gaps = await listCapabilityGaps(db, org);
    expect(gaps.length).toBe(2);
    // Sortowanie odczytu: najczęstszy brak pierwszy.
    expect(gaps[0]!.occurrences).toBe(2);
    expect(gaps[1]!.occurrences).toBe(1);
    expect(JSON.stringify(gaps.map(capabilityGapDto))).not.toContain('Inna-Wartosc-2');
    expect(JSON.stringify(gaps.map(capabilityGapDto))).not.toContain('Trzecia-Wartosc-3');
  });
});

describe('SKOK 1 rejestr braków: odrzucenie scope zasila rejestr', () => {
  it('missing_scope na bramce rejestru tworzy propozycję scope_rejection z kontraktem istniejącego narzędzia; powtórka podbija licznik', async () => {
    const org = 'org-gaps-scope';
    await registerRegistryTool(db, {
      organizationId: org,
      name: 'registry_secret_echo',
      description: 'Echo rejestru za osobnym scope — cel testu odrzucenia.',
      inputSchema: { type: 'object', properties: { text: { type: 'string', minLength: 1 } }, required: ['text'], additionalProperties: false },
      outputSchema: { type: 'object', properties: { echo: { type: ['string', 'null'] } }, required: ['echo'], additionalProperties: false },
      requiredScope: 'tools:registry_secret_echo',
      owner: 'core',
      handlerRef: 'echo',
    });
    for (const session of ['session-gaps-scope-1', 'session-gaps-scope-2']) {
      const res = await executeCoreToolCall(envBase(), {
        organizationId: org,
        applicationId: 'app-gaps',
        actorId: 'key-without-scope',
        sessionId: session,
        call: call('registry_secret_echo', { text: 'Wartosc-Scope-Nie-Przejdzie' }),
        scopes: ['core:write'],
      });
      expect(res.status).toBe('missing_scope');
    }
    const gaps = await listCapabilityGaps(db, org);
    expect(gaps.length).toBe(1);
    const gap = gaps[0]!;
    expect(gap.source).toBe('scope_rejection');
    expect(gap.proposed_name).toBe('registry_secret_echo');
    expect(gap.occurrences).toBe(2);
    // Kontrakt propozycji = PEŁNY kontrakt narzędzia z wpisu
    // rejestru (nie propozycja z kształtu): schemat 1:1.
    const dto = capabilityGapDto(gap);
    const input = dto['proposed_input_schema'] as { properties: Record<string, unknown>; required: string[] };
    expect(input.properties).toHaveProperty('text');
    expect(input.required).toEqual(['text']);
    expect(JSON.stringify(dto)).not.toContain('Wartosc-Scope-Nie-Przejdzie');
    // Zdarzenie nadal ma swój wiersz w logu odrzuceń E1.
    const rejections = await db
      .prepare("SELECT COUNT(*) AS n FROM tool_rejections WHERE organization_id = ? AND reason = 'missing_scope'")
      .bind(org)
      .first<{ n: number }>();
    expect(rejections?.n).toBe(2);
  });
});

describe('SKOK 1 rejestr braków: detector_missed scenariuszy', () => {
  it("rozliczenie 'occurred' bez sygnałów tworzy propozycję detector_missed per obszar, bez treści scenariusza", async () => {
    const org = 'org-gaps-detector';
    const scenario = await createScenario(db, {
      organizationId: org,
      area: 'saldo',
      title: 'Tytul-Tajny-Testu-Detektora',
      situation: 'Sytuacja testowa detektora — treść nie może trafić do rejestru braków.',
      signals: ['sygnal-tajny-testu'],
      probability: 0.4,
      impact: 0.6,
      generatorProvider: 'groq',
      generatorModel: 'openai/gpt-oss-20b',
    });
    const settled = await settleScenario(db, { organizationId: org, scenarioId: scenario.id, outcome: 'occurred' });
    expect(settled.detector_missed).toBe(true);

    const gaps = await listCapabilityGaps(db, org);
    expect(gaps.length).toBe(1);
    const gap = gaps[0]!;
    expect(gap.source).toBe('detector_missed');
    expect(gap.proposed_name).toBe('scenario_detector:saldo');
    expect(gap.occurrences).toBe(1);
    const serialized = JSON.stringify(capabilityGapDto(gap));
    expect(serialized).not.toContain('Tytul-Tajny-Testu-Detektora');
    expect(serialized).not.toContain('sygnal-tajny-testu');

    // Drugie przeoczenie w tym samym obszarze = ten sam wiersz,
    // licznik 2 (kształt propozycji detektora jest stały).
    const second = await createScenario(db, {
      organizationId: org,
      area: 'saldo',
      title: 'Drugi scenariusz testowy',
      situation: 'Druga sytuacja testowa detektora.',
      signals: ['inny-sygnal'],
      probability: 0.3,
      impact: 0.5,
      generatorProvider: 'groq',
      generatorModel: 'openai/gpt-oss-20b',
    });
    await settleScenario(db, { organizationId: org, scenarioId: second.id, outcome: 'occurred' });
    const after = await listCapabilityGaps(db, org);
    expect(after.length).toBe(1);
    expect(after[0]!.occurrences).toBe(2);
  });

  it("rozliczenie 'occurred' Z sygnałami detektora NIE tworzy propozycji", async () => {
    const org = 'org-gaps-detector-hit';
    const scenario = await createScenario(db, {
      organizationId: org,
      area: 'halo',
      title: 'Scenariusz widziany przez detektor',
      situation: 'Sytuacja testowa z sygnałem.',
      signals: ['sygnal-widziany'],
      probability: 0.5,
      impact: 0.5,
      generatorProvider: 'groq',
      generatorModel: 'openai/gpt-oss-20b',
    });
    await db.prepare('UPDATE core_scenarios SET signal_hits = 1 WHERE id = ?').bind(scenario.id).run();
    const settled = await settleScenario(db, { organizationId: org, scenarioId: scenario.id, outcome: 'occurred' });
    expect(settled.detector_missed).toBe(false);
    expect((await listCapabilityGaps(db, org)).length).toBe(0);
  });
});
