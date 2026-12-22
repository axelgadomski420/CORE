import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
import { Miniflare } from 'miniflare';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hasMainClassTools } from '../src/token-economy.js';
import { CHAT_LIGHT_MODELS, CHAT_MODELS, runChatTurn } from '../src/core-models.js';
import {
  CORE_INTERNAL_TOOL_STATUS,
  buildCoreTools,
  createCoreSession,
  executeCoreToolCall,
  runCoreTurnD1,
} from '../src/core.js';
import type { Env } from '../src/providers.js';
import type { ApiKeyContext } from '../src/auth.js';
import type { BrainApplicationRow } from '../src/brain.js';

/**
 * NAPRAWA KLASY LEKKIEJ NA ŚCIEŻCE SESJI (audyt workflow
 * 2026-12-22, luka L2 / przyrost P1).
 *
 * Stan przed naprawą: buildCoreTools ZAWSZE dokłada wewnętrzne
 * narzędzie statusu konta, runChatTurn liczył przez to
 * toolsOffered=true w każdej turze sesji, a classifyTaskWeight
 * przy hasTools nigdy nie zwraca light — ekonomia klasy lekkiej
 * była konstrukcyjnie martwa na obu wejściach sesji (DO i D1),
 * co bench 2026-12-22 zmierzył na żywo (19/19 tur modelem
 * głównym). Naprawa: narzędzie wewnętrzne niesie znacznik
 * `internal`, a klasyfikator i budżet wyjścia patrzą wyłącznie
 * na narzędzia ZEWNĘTRZNE (hasMainClassTools). Narzędzia
 * wewnętrzne zostają oferowane także małemu modelowi — są
 * read-only, D1-only i przechodzą ten sam bramkowany executor.
 *
 * Ten plik przypina zachowanie na: (1) helperze i buildCoreTools,
 * (2) silniku tury (runChatTurn), (3) wejściu D1 (runCoreTurnD1)
 * i (4) wejściu DO (prawdziwy CoreBrainDO w Miniflare).
 * Sieć: zero — CF_TEST_MODE daje deterministyczne fejki.
 */

const here = dirname(fileURLToPath(import.meta.url));
const appDir = join(here, '..');

let mf: Miniflare | undefined;
let db: D1Database;
let persistDir = '';
let mfDo: Miniflare | undefined;
let persistDirDo = '';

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

async function applyMigrations(target: D1Database): Promise<void> {
  const migrationsDir = join(appDir, 'migrations');
  for (const file of readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort()) {
    for (const statement of splitSqlStatements(readFileSync(join(migrationsDir, file), 'utf8'))) {
      await target.prepare(statement).run();
    }
  }
}

beforeAll(async () => {
  persistDir = mkdtempSync(join(tmpdir(), 'core-light-session-'));
  mf = new Miniflare({
    workers: [
      {
        config: {
          name: 'light-session-harness',
          compatibilityDate: '2025-09-01',
          env: {
            DB: { type: 'd1', id: 'light-session-test' },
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
  await applyMigrations(db);

  // ---- harness DO: prawdziwy CoreBrainDO zbundlowany esbuildem
  // (jak worker.test.ts bundluje src/index.ts), za cienką fasadą
  // fetch, która adresuje stub po nazwie sesji.
  persistDirDo = mkdtempSync(join(tmpdir(), 'core-light-do-'));
  const entryPath = join(persistDirDo, 'do-entry.ts');
  writeFileSync(
    entryPath,
    [
      `import { CoreBrainDO } from ${JSON.stringify(join(appDir, 'src/do/CoreBrainDO.ts'))};`,
      'export { CoreBrainDO };',
      'export default {',
      '  async fetch(req: Request, env: { CORE_BRAIN: DurableObjectNamespace }): Promise<Response> {',
      '    const url = new URL(req.url);',
      "    const name = url.searchParams.get('session') ?? 'default';",
      '    const stub = env.CORE_BRAIN.getByName(name);',
      '    return stub.fetch(new Request(`https://core.internal${url.pathname}`, req));',
      '  },',
      '};',
      '',
    ].join('\n'),
  );
  buildSync({
    entryPoints: [entryPath],
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    external: ['cloudflare:workers'],
    outfile: join(persistDirDo, 'worker.mjs'),
    logLevel: 'silent',
  });
  mfDo = new Miniflare({
    workers: [
      {
        config: {
          name: 'core-do-harness',
          compatibilityDate: '2025-09-01',
          env: {
            DB: { type: 'd1', id: 'light-do-test' },
            CORE_BRAIN: { type: 'durable-object', worker: 'core-do-harness', exportName: 'CoreBrainDO' },
            CF_TEST_MODE: { type: 'text', value: '1' },
          },
          exports: {
            CoreBrainDO: { type: 'durable-object', storage: 'sqlite' },
          },
          manifest: {
            mainModule: 'worker.mjs',
            modulesRoot: persistDirDo,
            modules: {
              'worker.mjs': { type: 'esm', contents: readFileSync(join(persistDirDo, 'worker.mjs'), 'utf8') },
            },
          },
        },
      },
    ],
    resourcePersistencePath: persistDirDo,
    isolatedResourcePersistencePath: persistDirDo,
    enableDevRegistry: false,
    logRequests: false,
  });
  await mfDo.ready;
  const doDb = await mfDo.getD1Database('DB');
  await applyMigrations(doDb);
}, 180_000);

afterAll(async () => {
  await mf?.dispose();
  await mfDo?.dispose();
  if (persistDir) rmSync(persistDir, { recursive: true, force: true });
  if (persistDirDo) rmSync(persistDirDo, { recursive: true, force: true });
});

const envBase = (extra: Record<string, unknown> = {}): Env =>
  ({
    DB: db,
    ALLOW_PRIVATE_TARGETS: 'true',
    CF_TEST_MODE: '1',
    WORKFLOW_STEPS_DAILY_LIMIT: '5000',
    ...extra,
  }) as unknown as Env;

async function seedExternalIntegration(org: string, appId: string): Promise<void> {
  const now = new Date().toISOString();
  await db
    .prepare(
      `INSERT INTO core_integrations (id, organization_id, application_id, app_key, tool_name, description, parameters_json, endpoint_url, method, status, created_at, updated_at)
       VALUES (?, ?, ?, '*', 'fixture_external_tool', 'Zewnętrzne narzędzie testowe', '{"type":"object","properties":{}}', 'https://fixture.invalid/tool', 'POST', 'active', ?, ?)`,
    )
    .bind(`int-${org}`, org, appId, now, now)
    .run();
}

describe('naprawa klasy lekkiej: helper i buildCoreTools', () => {
  it('hasMainClassTools: tylko narzędzia zewnętrzne wymuszają klasę główną', () => {
    expect(hasMainClassTools(undefined)).toBe(false);
    expect(hasMainClassTools(null)).toBe(false);
    expect(hasMainClassTools([])).toBe(false);
    expect(hasMainClassTools([{ internal: true }])).toBe(false);
    expect(hasMainClassTools([{ internal: true }, { internal: true }])).toBe(false);
    expect(hasMainClassTools([{}])).toBe(true);
    expect(hasMainClassTools([{ internal: false }])).toBe(true);
    expect(hasMainClassTools([{ internal: true }, {}])).toBe(true);
  });

  it('organizacja bez integracji: buildCoreTools zwraca wyłącznie narzędzie wewnętrzne (status) ze znacznikiem internal', async () => {
    const tools = await buildCoreTools(db, 'org-light-no-int', 'app-light');
    expect(tools.length).toBe(1);
    expect(tools[0]!.name).toBe(CORE_INTERNAL_TOOL_STATUS);
    expect(tools[0]!.internal).toBe(true);
    expect(hasMainClassTools(tools)).toBe(false);
  });

  it('organizacja z aktywną integracją: narzędzie zewnętrzne jest na liście i wymusza klasę główną', async () => {
    await seedExternalIntegration('org-light-with-int', 'app-light');
    const tools = await buildCoreTools(db, 'org-light-with-int', 'app-light');
    const external = tools.find((t) => t.name === 'fixture_external_tool');
    expect(external).toBeTruthy();
    expect(external!.internal).toBeUndefined();
    expect(tools.find((t) => t.name === CORE_INTERNAL_TOOL_STATUS)?.internal).toBe(true);
    expect(hasMainClassTools(tools)).toBe(true);
  });
});

describe('naprawa klasy lekkiej: silnik tury (runChatTurn)', () => {
  it('tura sesyjna tylko z narzędziem wewnętrznym: krótka tura idzie modelem LEKKIM i księga nazywa model efektywny', async () => {
    const org = 'org-light-engine';
    const tools = await buildCoreTools(db, org, 'app-light');
    const result = await runChatTurn(envBase(), {
      organizationId: org,
      sessionId: 'session-light-engine',
      generation: 1,
      messages: [
        { role: 'system', content: 'Jesteś CORE.' },
        { role: 'user', content: 'Cześć, krótkie pytanie.' },
      ],
      tools,
      executeTool: (call) =>
        executeCoreToolCall(envBase(), { organizationId: org, applicationId: 'app-light', actorId: 'key-light', sessionId: 'session-light-engine', call }),
    });
    expect(result.status).toBe('completed');
    expect(result.weight_class).toBe('light');
    expect(result.provider).toBe('groq');
    expect(result.model).toBe(CHAT_LIGHT_MODELS.groq);
    expect(result.model).not.toBe(CHAT_MODELS.groq);
    const row = await db
      .prepare("SELECT model FROM model_calls WHERE org_id = ? AND mission_id = 'session-light-engine' ORDER BY created_at DESC LIMIT 1")
      .bind(org)
      .first<{ model: string }>();
    expect(row?.model).toBe(CHAT_LIGHT_MODELS.groq);
  }, 60_000);

  it('mały model może wywołać narzędzie WEWNĘTRZNE w turze lekkiej (status konta działa bez klasy głównej)', async () => {
    const org = 'org-light-tool';
    const tools = await buildCoreTools(db, org, 'app-light');
    const result = await runChatTurn(envBase(), {
      organizationId: org,
      sessionId: 'session-light-tool',
      generation: 1,
      messages: [
        { role: 'system', content: 'Jesteś CORE.' },
        // Marker fejka parsuje CAŁĄ resztę wiadomości jako JSON —
        // tekst po JSON-ie zepsułby wywołanie, więc wiadomość to
        // sam marker (jak w konwencji FC_CALL adaptera testowego).
        { role: 'user', content: `FC_CALL:{"name":"${CORE_INTERNAL_TOOL_STATUS}","arguments":{}}` },
      ],
      tools,
      executeTool: (call) =>
        executeCoreToolCall(envBase(), { organizationId: org, applicationId: 'app-light', actorId: 'key-light', sessionId: 'session-light-tool', call }),
    });
    expect(result.status).toBe('completed');
    expect(result.weight_class).toBe('light');
    expect(result.model).toBe(CHAT_LIGHT_MODELS.groq);
    expect(result.toolsUsed?.map((t) => t.name)).toContain(CORE_INTERNAL_TOOL_STATUS);
    expect(result.toolsUsed?.find((t) => t.name === CORE_INTERNAL_TOOL_STATUS)?.status).toBe('completed');
    expect(result.text).toContain('tool-done');
  }, 60_000);

  it('tura sesyjna z narzędziem ZEWNĘTRZNYM: ta sama krótka tura zostaje w klasie standard i idzie modelem głównym', async () => {
    const org = 'org-light-external';
    await seedExternalIntegration(org, 'app-light');
    const tools = await buildCoreTools(db, org, 'app-light');
    const result = await runChatTurn(envBase(), {
      organizationId: org,
      sessionId: 'session-light-external',
      generation: 1,
      messages: [
        { role: 'system', content: 'Jesteś CORE.' },
        { role: 'user', content: 'Cześć, krótkie pytanie.' },
      ],
      tools,
      executeTool: (call) =>
        executeCoreToolCall(envBase(), { organizationId: org, applicationId: 'app-light', actorId: 'key-light', sessionId: 'session-light-external', call }),
    });
    expect(result.status).toBe('completed');
    expect(result.weight_class).toBe('standard');
    expect(result.model).toBe(CHAT_MODELS.groq);
  }, 60_000);

  it('długa tura z samym narzędziem wewnętrznym: klasa heavy, model główny (znacznik internal nie osłabia progu rozmiaru)', async () => {
    const org = 'org-light-heavy';
    const tools = await buildCoreTools(db, org, 'app-light');
    const longText = 'x'.repeat(20_000);
    const result = await runChatTurn(envBase(), {
      organizationId: org,
      sessionId: 'session-light-heavy',
      generation: 1,
      messages: [
        { role: 'system', content: 'Jesteś CORE.' },
        { role: 'user', content: longText },
      ],
      tools,
      executeTool: (call) =>
        executeCoreToolCall(envBase(), { organizationId: org, applicationId: 'app-light', actorId: 'key-light', sessionId: 'session-light-heavy', call }),
    });
    expect(result.status).toBe('completed');
    expect(result.weight_class).toBe('heavy');
    expect(result.model).toBe(CHAT_MODELS.groq);
  }, 60_000);
});

describe('naprawa klasy lekkiej: wejście D1 (runCoreTurnD1)', () => {
  it('krótka tura sesji D1 bez integracji jest obsługiwana modelem lekkim i zapisana w core_turns', async () => {
    const org = 'org-light-d1';
    const session = await createCoreSession(db, { organizationId: org, applicationId: 'app-light', apiKeyId: 'key-light', mode: 'text' });
    const key = { keyId: 'key-light', organizationId: org, scopes: ['core:read', 'core:write'], keyName: 'test', applicationId: 'app-light' } as ApiKeyContext;
    const app = { id: 'app-light' } as unknown as BrainApplicationRow;
    const { result } = await runCoreTurnD1(envBase(), { key, app, session, text: 'Cześć, krótkie pytanie.' });
    expect(result.status).toBe('completed');
    expect(result.weight_class).toBe('light');
    expect(result.model).toBe(CHAT_LIGHT_MODELS.groq);
    const turn = await db
      .prepare("SELECT model FROM core_turns WHERE session_id = ? AND role = 'assistant' ORDER BY generation DESC LIMIT 1")
      .bind(session.id)
      .first<{ model: string }>();
    expect(turn?.model).toBe(CHAT_LIGHT_MODELS.groq);
  }, 60_000);
});

describe('naprawa klasy lekkiej: wejście DO (CoreBrainDO)', () => {
  it('krótka tura sesji DO bez integracji jest obsługiwana modelem lekkim', async () => {
    const org = 'org-light-do';
    const sessionId = crypto.randomUUID();
    const init = await mfDo!.dispatchFetch(`http://do/init?session=${sessionId}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ organization_id: org, application_id: 'app-light', api_key_id: 'key-light', mode: 'text', session_id: sessionId }),
    });
    expect(init.status).toBe(201);
    const turn = await mfDo!.dispatchFetch(`http://do/turn?session=${sessionId}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Cześć, krótkie pytanie.' }),
    });
    const payload = (await turn.json()) as Record<string, unknown>;
    expect(turn.status).toBe(200);
    expect(payload['status']).toBe('completed');
    expect(payload['provider']).toBe('groq');
    expect(payload['model']).toBe(CHAT_LIGHT_MODELS.groq);
  }, 60_000);
});
