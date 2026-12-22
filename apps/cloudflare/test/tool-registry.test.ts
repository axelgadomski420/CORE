import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Miniflare } from 'miniflare';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CORE_INTERNAL_TOOL_STATUS, buildCoreTools, executeCoreToolCall } from '../src/core.js';
import { runChatTurn } from '../src/core-models.js';
import {
  BUILTIN_TOOL_DEFINITIONS,
  listToolRejections,
  listTools,
  registerRegistryTool,
  toolRegistryDto,
} from '../src/tool-registry.js';
import type { Env } from '../src/providers.js';

/**
 * E1 — REJESTR NARZĘDZI v1 (projekt środowiska CORE po bramce
 * CORE, 2026-12-22; migracja 0040, src/tool-registry.ts).
 * Kryteria odbioru sędziego, dowodzone wprost:
 *  (1) narzędzie dodane WYŁĄCZNIE wpisem rejestru działa
 *      w rozmowie — test przechodzi prawdziwą turę czatu
 *      (runChatTurn, fejk CF_TEST_MODE z markerem FC_CALL):
 *      buildCoreTools oferuje narzędzie modelowi, model je
 *      wywołuje, bramka rejestru przepuszcza, handler zwraca
 *      wynik, a księga tool_invocations ma wiersz;
 *  (2) wywołanie bez wymaganego scope jest ODRZUCANE I LOGOWANE
 *      — status 'missing_scope' oraz wiersz w tool_rejections
 *      (reason 'missing_scope', wymagany i przedstawione scope'y);
 *      odrzucenie bez wpisu w logu nie istnieje w tej konstrukcji;
 *  (3) wywołanie zgodne z kontraktem przechodzi — integracja
 *      z lokalną fiksturą HTTP: parametry zgodne ze schematem
 *      docierają do endpointu (licznik fikstury = 1) i kończą się
 *      statusem completed; parametry ŁAMIĄCE schemat są blokowane
 *      PRZED siecią (licznik fikstury bez zmian);
 *  (4) każde istniejące narzędzie czatu ma w rejestrze PEŁNY
 *      kontrakt (schemat wejścia i wyjścia jako JSON Schema),
 *      bramkę scope i właściciela — lista BUILTIN_TOOL_DEFINITIONS
 *      jest porównywana z wpisami w D1 jeden do jednego;
 *  (5) limit dobowy rejestru: drugie wywołanie ponad limit jest
 *      odrzucane i logowane z powodem 'rate_limit'.
 * Regresja: wewnętrzne narzędzie statusu i ścieżka integracji
 * sprzed E1 działają bez zmian (te same statusy i treści).
 * Sieć: wyłącznie lokalna fikstura HTTP; zero płatnych tras.
 */

const here = dirname(fileURLToPath(import.meta.url));
const appDir = join(here, '..');

let mf: Miniflare | undefined;
let db: D1Database;
let persistDir = '';
let fixture: Server | undefined;
let fixtureBase = '';
let fixtureHits = 0;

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
  fixture = createServer((req, res) => {
    fixtureHits += 1;
    res.setHeader('content-type', 'application/json');
    res.writeHead(200);
    res.end(JSON.stringify({ ok: true, fixture: 'tool-registry' }));
  });
  await new Promise<void>((resolve) => fixture!.listen(0, '127.0.0.1', resolve));
  const address = fixture.address() as AddressInfo;
  fixtureBase = `http://127.0.0.1:${address.port}`;

  persistDir = mkdtempSync(join(tmpdir(), 'core-tool-registry-'));
  mf = new Miniflare({
    workers: [
      {
        config: {
          name: 'tool-registry-harness',
          compatibilityDate: '2025-09-01',
          env: { DB: { type: 'd1', id: 'tool-registry-test' } },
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
  fixture?.close();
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

async function seedFixtureIntegration(org: string): Promise<void> {
  const now = new Date().toISOString();
  await db
    .prepare(
      `INSERT INTO core_integrations (id, organization_id, application_id, app_key, tool_name, description, parameters_json, endpoint_url, method, status, created_at, updated_at)
       VALUES (?, ?, 'app-registry', '*', 'fixture_greeting', 'Fikstura rejestru: wita po imieniu', ?, ?, 'POST', 'active', ?, ?)`,
    )
    .bind(
      `int-${org}`,
      org,
      JSON.stringify({ type: 'object', properties: { name: { type: 'string', minLength: 1 } }, required: ['name'], additionalProperties: false }),
      `${fixtureBase}/tool`,
      now,
      now,
    )
    .run();
}

const call = (name: string, args: Record<string, unknown>) => ({ name, arguments: JSON.stringify(args) });

describe('E1 rejestr narzędzi: pełne kontrakty istniejących narzędzi', () => {
  it('każde istniejące narzędzie czatu ma wpis z PEŁNYM schematem wejścia i wyjścia, scope i właścicielem', async () => {
    const org = 'org-registry-builtins';
    const tools = await listTools(db, org);
    const byName = new Map(tools.map((t) => [t.name, t]));
    for (const def of BUILTIN_TOOL_DEFINITIONS) {
      const row = byName.get(def.name);
      expect(row, `brak wpisu rejestru dla ${def.name}`).toBeTruthy();
      const dto = toolRegistryDto(row!);
      const input = dto['input_schema'] as Record<string, unknown>;
      const output = dto['output_schema'] as Record<string, unknown>;
      expect(input['type']).toBe('object');
      expect(input['properties']).toBeTypeOf('object');
      expect(output['type']).toBe('object');
      expect(output['properties']).toBeTypeOf('object');
      expect(row!.required_scope).toBe('core:write');
      expect(row!.owner).toBe(def.owner);
      expect(row!.daily_call_limit === null || typeof row!.daily_call_limit === 'number').toBe(true);
    }
    // Nazwy dowodzą zakresu: status wewnętrzny + 3 presety z 0014
    // + 2 presety dowodowe z 0035 — nic nie zgubione po drodze.
    expect([...byName.keys()]).toEqual(
      expect.arrayContaining(['core_account_status', 'calendar_events', 'crm_upsert_contact', 'telephony_call_status', 'evidence_search', 'evidence_extract']),
    );
  });
});

describe('E1 rejestr narzędzi: narzędzie dodane wyłącznie wpisem działa w rozmowie', () => {
  it('wpis registry (echo) jest oferowany modelowi, wywoływany w prawdziwej turze czatu i księgowany', async () => {
    const org = 'org-registry-echo';
    await registerRegistryTool(db, {
      organizationId: org,
      name: 'registry_echo',
      description: 'Testowe echo rejestru E1: zwraca pole text bez zmian.',
      inputSchema: { type: 'object', properties: { text: { type: 'string', minLength: 1 } }, required: ['text'], additionalProperties: false },
      outputSchema: { type: 'object', properties: { echo: { type: ['string', 'null'] } }, required: ['echo'], additionalProperties: false },
      requiredScope: 'tools:registry_echo',
      owner: 'core',
      handlerRef: 'echo',
    });
    const tools = await buildCoreTools(db, org, 'app-registry');
    expect(tools.map((t) => t.name)).toContain('registry_echo');

    const result = await runChatTurn(envBase(), {
      organizationId: org,
      sessionId: 'session-registry-echo',
      generation: 1,
      messages: [
        { role: 'system', content: 'Jesteś CORE.' },
        { role: 'user', content: 'FC_CALL:{"name":"registry_echo","arguments":{"text":"dowód E1"}}' },
      ],
      tools,
      executeTool: (toolCall) =>
        executeCoreToolCall(envBase(), {
          organizationId: org,
          applicationId: 'app-registry',
          actorId: 'key-registry',
          sessionId: 'session-registry-echo',
          call: toolCall,
          scopes: ['core:write', 'tools:registry_echo'],
        }),
    });
    expect(result.status).toBe('completed');
    const used = result.toolsUsed?.find((t) => t.name === 'registry_echo');
    expect(used?.status).toBe('completed');
    expect(result.text).toContain('tool-done');
    const invocation = await db
      .prepare("SELECT status FROM tool_invocations WHERE organization_id = ? AND tool_name = 'registry_echo'")
      .bind(org)
      .first<{ status: string }>();
    expect(invocation?.status).toBe('completed');
  }, 60_000);
});

describe('E1 rejestr narzędzi: bramka scope — odrzucenie jest logowane', () => {
  it('wywołanie bez wymaganego scope: status missing_scope + wiersz w tool_rejections, zero wywołań w księdze', async () => {
    const org = 'org-registry-echo';
    const res = await executeCoreToolCall(envBase(), {
      organizationId: org,
      applicationId: 'app-registry',
      actorId: 'key-without-scope',
      sessionId: 'session-registry-denied',
      call: call('registry_echo', { text: 'nie przejdzie' }),
      scopes: ['core:write'],
    });
    expect(res.status).toBe('missing_scope');
    const rejections = await listToolRejections(db, org);
    const mine = rejections.find((r) => r['tool_name'] === 'registry_echo' && r['reason'] === 'missing_scope');
    expect(mine).toBeTruthy();
    expect(mine!['required_scope']).toBe('tools:registry_echo');
    expect(mine!['presented_scopes']).toEqual(['core:write']);
    const invocations = await db
      .prepare("SELECT COUNT(*) AS n FROM tool_invocations WHERE organization_id = ? AND tool_name = 'registry_echo'")
      .bind(org)
      .first<{ n: number }>();
    expect(invocations?.n).toBe(1); // tylko dozwolone wywołanie z poprzedniego testu
  });

  it('ścieżka sesji bez jawnych scope niesie tylko core:write — narzędzie z innym scope też jest odrzucane i logowane', async () => {
    const org = 'org-registry-echo';
    const res = await executeCoreToolCall(envBase(), {
      organizationId: org,
      applicationId: 'app-registry',
      actorId: 'key-session-path',
      sessionId: 'session-registry-denied-legacy',
      call: call('registry_echo', { text: 'też nie przejdzie' }),
    });
    expect(res.status).toBe('missing_scope');
    const rejections = await listToolRejections(db, org);
    expect(rejections.filter((r) => r['tool_name'] === 'registry_echo' && r['reason'] === 'missing_scope').length).toBe(2);
  });
});

describe('E1 rejestr narzędzi: kontrakt wejścia na ścieżce integracji (regresja + bramka)', () => {
  it('wywołanie zgodne z kontraktem przechodzi do endpointu i kończy się completed', async () => {
    const org = 'org-registry-integration';
    await seedFixtureIntegration(org);
    await buildCoreTools(db, org, 'app-registry'); // synchronizacja integracji do rejestru
    const hitsBefore = fixtureHits;
    const res = await executeCoreToolCall(envBase(), {
      organizationId: org,
      applicationId: 'app-registry',
      actorId: 'key-registry',
      sessionId: 'session-registry-integration',
      call: call('fixture_greeting', { name: 'Ala' }),
      scopes: ['core:write'],
    });
    expect(res.status).toBe('completed');
    expect(fixtureHits).toBe(hitsBefore + 1);
    expect(res.content).toContain('fixture');
  }, 60_000);

  it('wywołanie łamiące kontrakt jest blokowane PRZED siecią (licznik fikstury bez zmian)', async () => {
    const org = 'org-registry-integration';
    const hitsBefore = fixtureHits;
    const res = await executeCoreToolCall(envBase(), {
      organizationId: org,
      applicationId: 'app-registry',
      actorId: 'key-registry',
      sessionId: 'session-registry-integration-bad',
      call: call('fixture_greeting', {}),
      scopes: ['core:write'],
    });
    expect(res.status).toBe('invalid_params');
    expect(fixtureHits).toBe(hitsBefore);
  });
});

describe('E1 rejestr narzędzi: limit dobowy i regresja narzędzia wewnętrznego', () => {
  it('drugie wywołanie ponad limit dobowy jest odrzucane i logowane z powodem rate_limit', async () => {
    const org = 'org-registry-limit';
    await registerRegistryTool(db, {
      organizationId: org,
      name: 'registry_clock',
      description: 'Zegar rejestru E1 z limitem 1 wywołania na dobę.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      outputSchema: { type: 'object', properties: { now: { type: 'string' } }, required: ['now'], additionalProperties: false },
      requiredScope: 'core:write',
      dailyCallLimit: 1,
      owner: 'core',
      handlerRef: 'core_time',
    });
    const first = await executeCoreToolCall(envBase(), {
      organizationId: org,
      applicationId: 'app-registry',
      actorId: 'key-registry',
      sessionId: 'session-registry-limit',
      call: call('registry_clock', {}),
      scopes: ['core:write'],
    });
    expect(first.status).toBe('completed');
    const second = await executeCoreToolCall(envBase(), {
      organizationId: org,
      applicationId: 'app-registry',
      actorId: 'key-registry',
      sessionId: 'session-registry-limit',
      call: call('registry_clock', {}),
      scopes: ['core:write'],
    });
    expect(second.status).toBe('rate_limit');
    const rejections = await listToolRejections(db, org);
    expect(rejections.some((r) => r['tool_name'] === 'registry_clock' && r['reason'] === 'rate_limit')).toBe(true);
  });

  it('wewnętrzne narzędzie statusu działa jak przed E1 (ścieżka sesji, bez jawnych scope)', async () => {
    const org = 'org-registry-status';
    const res = await executeCoreToolCall(envBase(), {
      organizationId: org,
      applicationId: 'app-registry',
      actorId: 'key-registry',
      sessionId: 'session-registry-status',
      call: call(CORE_INTERNAL_TOOL_STATUS, {}),
    });
    expect(res.status).toBe('completed');
    expect(res.content).toContain(CORE_INTERNAL_TOOL_STATUS);
  });
});
