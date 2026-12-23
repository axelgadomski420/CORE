import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Miniflare } from 'miniflare';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resolveApproval } from '../src/approvals.js';
import type { ApiKeyContext } from '../src/auth.js';
import {
  CLOUDFLARE_WORKER_DEPLOY_TOOL,
  CLOUDFLARE_WORKERS_LIST_TOOL,
  DEPLOY_EXECUTION_MODE,
  ECOSYSTEM_WORKER_SCRIPTS,
} from '../src/cloudflare-deploy.js';
import { buildCoreTools, executeCoreToolCall } from '../src/core.js';
import { resolveSourceDestination } from '../src/egress.js';
import type { Env } from '../src/providers.js';
import { BUILTIN_TOOL_DEFINITIONS } from '../src/tool-registry.js';

/**
 * CF-34 — płaszczyzna deployu Cloudflare w trybie „CORE decyduje
 * — Muse wykonuje" (korekta właściciela 2026-12-23 14:35).
 * Kryteria dowodzone wprost:
 *  (1) kontrakt rejestru: oba narzędzia istnieją jako definicje
 *      builtin ze scope core:write, właścicielem core i handlerem
 *      internal, a buildCoreTools oferuje je modelowi;
 *  (2) UCZCIWOŚĆ TRYBU: Worker NIE ma destynacji egress
 *      'cloudflare-api' — żaden token Cloudflare nie siedzi
 *      w CORE i kod tego nie udaje (destynacja zwraca null);
 *  (3) bramki parkowania: bez verified_build: true, dla Workera
 *      'core' (self-deploy) i spoza listy ekosystemu wywołanie
 *      jest blokowane i NIE zostawia żadnego wiersza;
 *  (4) poprawna paczka parkuje się jako pending_approval
 *      o kind 'cloudflare_deploy' z hashem sha256 treści
 *      i trybem wykonania w detail_json — wywołanie niczego
 *      nie wdraża;
 *  (5) akceptacja właściciela NIE wykonuje deployu w Workerze:
 *      rozstrzygnięcie zwraca executed: false i execution
 *      w stage 'awaiting_execution', paczka przechodzi
 *      w 'approved' z treścią zachowaną dla wykonawcy Muse;
 *  (6) odrzucenie: paczka 'rejected', treść wyczyszczona;
 *  (7) narzędzie stanu raportuje tryb, listę ekosystemu
 *      i liczniki kolejki z rejestru CORE;
 *  (8) płaszczyzna jest TYLKO operatora: organizacja bez konta
 *      ekosystemu o roli 'owner' nie dostaje oferty narzędzi
 *      w buildCoreTools, a handlery odmawiają jej z owner_only
 *      (dzięki temu tury klientów zachowują ofertę i reguły
 *      klasy lekkiej sprzed CF-34).
 * Sieć: brak — cała płaszczyzna jest lokalna (D1 fikstury).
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
  persistDir = mkdtempSync(join(tmpdir(), 'core-cf-deploy-'));
  mf = new Miniflare({
    workers: [
      {
        config: {
          name: 'cf-deploy-harness',
          compatibilityDate: '2025-09-01',
          env: { DB: { type: 'd1', id: 'cf-deploy-test' } },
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

const envBase = (): Env =>
  ({
    DB: db,
    ALLOW_PRIVATE_TARGETS: 'true',
    CF_TEST_MODE: '1',
    WORKFLOW_STEPS_DAILY_LIMIT: '5000',
  }) as unknown as Env;

const call = (name: string, args: Record<string, unknown>) => ({ name, arguments: JSON.stringify(args) });

const toolCall = (org: string, name: string, args: Record<string, unknown>) =>
  executeCoreToolCall(envBase(), {
    organizationId: org,
    applicationId: 'app-cf34',
    actorId: 'key-cf34',
    sessionId: `session-${org}`,
    call: call(name, args),
    scopes: ['core:write'],
  });

const apiKey = (org: string): ApiKeyContext => ({
  keyId: 'key-cf34',
  organizationId: org,
  scopes: ['core:write'],
  keyName: 'cf34-test',
  applicationId: null,
});

const SCRIPT = 'export default { fetch: () => new Response("saldo") };';
const SCRIPT_SHA = createHash('sha256').update(SCRIPT).digest('hex');

/** Płaszczyzna deployu jest narzędziem operatora: organizacja
 * widzi ją tylko z kontem ekosystemu o roli 'owner'. */
async function seedOwner(org: string): Promise<void> {
  const now = new Date().toISOString();
  await db
    .prepare(
      `INSERT INTO ecosystem_accounts (id, email, password_hash, display_name, organization_id, role, created_at, updated_at)
       VALUES (?, ?, 'hash-test', 'Operator', ?, 'owner', ?, ?)`,
    )
    .bind(`acct-${org}`, `${org}@example.test`, org, now, now)
    .run();
}

async function counts(org: string): Promise<{ approvals: number; packages: number }> {
  const a = await db.prepare('SELECT COUNT(*) AS n FROM pending_approvals WHERE organization_id = ?').bind(org).first<{ n: number }>();
  const p = await db.prepare('SELECT COUNT(*) AS n FROM cloudflare_deploy_packages WHERE organization_id = ?').bind(org).first<{ n: number }>();
  return { approvals: a?.n ?? 0, packages: p?.n ?? 0 };
}

describe('CF-34: kontrakt rejestru i uczciwość trybu', () => {
  it('oba narzędzia deployu są definicjami builtin (scope core:write, owner core, handler internal)', () => {
    for (const name of [CLOUDFLARE_WORKERS_LIST_TOOL, CLOUDFLARE_WORKER_DEPLOY_TOOL]) {
      const def = BUILTIN_TOOL_DEFINITIONS.find((d) => d.name === name);
      expect(def, `brak definicji ${name}`).toBeTruthy();
      expect(def!.requiredScope).toBe('core:write');
      expect(def!.owner).toBe('core');
      expect(def!.handlerKind).toBe('internal');
      expect(def!.handlerRef).toBe(name);
    }
    expect(DEPLOY_EXECUTION_MODE).toBe('core_decides_claude_executes');
    expect(ECOSYSTEM_WORKER_SCRIPTS).toContain('saldo');
    expect(ECOSYSTEM_WORKER_SCRIPTS).not.toContain('core');
  });

  it('Worker NIE ma destynacji egress do API Cloudflare — żaden token nie siedzi w CORE', () => {
    expect(resolveSourceDestination(envBase(), 'cloudflare-api')).toBeNull();
  });

  it('buildCoreTools oferuje narzędzia deployu TYLKO organizacji operatora (konto owner)', async () => {
    const org = 'org-cf34-offer';
    const before = await buildCoreTools(db, org, 'app-cf34');
    expect(before.map((t) => t.name)).not.toContain(CLOUDFLARE_WORKER_DEPLOY_TOOL);
    await seedOwner(org);
    const tools = await buildCoreTools(db, org, 'app-cf34');
    const names = tools.map((t) => t.name);
    expect(names).toContain(CLOUDFLARE_WORKERS_LIST_TOOL);
    expect(names).toContain(CLOUDFLARE_WORKER_DEPLOY_TOOL);
  });
});

describe('CF-34: bramki parkowania deployu', () => {
  const org = 'org-cf34-gates';

  it('bez deklaracji verified_build: true — blokada i zero wierszy', async () => {
    await seedOwner(org);
    await buildCoreTools(db, org, 'app-cf34');
    const res = await toolCall(org, CLOUDFLARE_WORKER_DEPLOY_TOOL, {
      script_name: 'saldo',
      script_content: SCRIPT,
      verified_build: false,
    });
    expect(res.status).toBe('blocked');
    expect(await counts(org)).toEqual({ approvals: 0, packages: 0 });
  });

  it('deploy samego CORE jest zawsze odrzucany (self_deploy_refused)', async () => {
    const res = await toolCall(org, CLOUDFLARE_WORKER_DEPLOY_TOOL, {
      script_name: 'core',
      script_content: SCRIPT,
      verified_build: true,
    });
    expect(res.status).toBe('blocked');
    expect(res.content).toContain('self_deploy_refused');
    expect(await counts(org)).toEqual({ approvals: 0, packages: 0 });
  });

  it('Worker spoza listy ekosystemu jest odrzucany (script_not_allowlisted)', async () => {
    const res = await toolCall(org, CLOUDFLARE_WORKER_DEPLOY_TOOL, {
      script_name: 'cudzy-worker',
      script_content: SCRIPT,
      verified_build: true,
    });
    expect(res.status).toBe('blocked');
    expect(res.content).toContain('script_not_allowlisted');
    expect(await counts(org)).toEqual({ approvals: 0, packages: 0 });
  });
});

describe('CF-34: parkowanie, akceptacja (przekazanie Muse) i odrzucenie', () => {
  const org = 'org-cf34-flow';
  let approvalId = '';

  it('poprawna paczka parkuje się jako akceptacja cloudflare_deploy z hashem treści', async () => {
    await seedOwner(org);
    await buildCoreTools(db, org, 'app-cf34');
    const res = await toolCall(org, CLOUDFLARE_WORKER_DEPLOY_TOOL, {
      script_name: 'saldo',
      script_content: SCRIPT,
      verified_build: true,
    });
    expect(res.status).toBe('awaiting_approval');
    const approval = await db
      .prepare("SELECT * FROM pending_approvals WHERE organization_id = ? AND kind = 'cloudflare_deploy'")
      .bind(org)
      .first<{ id: string; status: string; detail_json: string }>();
    expect(approval).toBeTruthy();
    expect(approval!.status).toBe('pending');
    approvalId = approval!.id;
    const detail = JSON.parse(approval!.detail_json) as Record<string, unknown>;
    expect(detail['script_name']).toBe('saldo');
    expect(detail['content_sha256']).toBe(SCRIPT_SHA);
    expect(detail['execution_mode']).toBe(DEPLOY_EXECUTION_MODE);
    const pkg = await db
      .prepare('SELECT * FROM cloudflare_deploy_packages WHERE approval_id = ?')
      .bind(approvalId)
      .first<{ status: string; script_text: string; content_sha256: string }>();
    expect(pkg!.status).toBe('pending');
    expect(pkg!.script_text).toBe(SCRIPT);
    expect(pkg!.content_sha256).toBe(SCRIPT_SHA);
  });

  it('akceptacja właściciela NIE wykonuje deployu w Workerze — paczka czeka na wykonawcę Muse', async () => {
    const result = await resolveApproval(envBase(), apiKey(org), approvalId, 'approved');
    expect(result['executed']).toBe(false);
    const execution = result['execution'] as Record<string, unknown>;
    expect(execution['mode']).toBe(DEPLOY_EXECUTION_MODE);
    expect(execution['stage']).toBe('awaiting_execution');
    const approval = await db.prepare('SELECT status FROM pending_approvals WHERE id = ?').bind(approvalId).first<{ status: string }>();
    expect(approval!.status).toBe('approved');
    const pkg = await db
      .prepare('SELECT status, script_text FROM cloudflare_deploy_packages WHERE approval_id = ?')
      .bind(approvalId)
      .first<{ status: string; script_text: string }>();
    expect(pkg!.status).toBe('approved');
    // Treść zostaje — wykonawca Muse jej potrzebuje (i zweryfikuje hash).
    expect(pkg!.script_text).toBe(SCRIPT);
  });

  it('odrzucenie: paczka odrzucona, treść wyczyszczona, nic się nie wykonuje', async () => {
    const res = await toolCall(org, CLOUDFLARE_WORKER_DEPLOY_TOOL, {
      script_name: 'halo',
      script_content: SCRIPT,
      verified_build: true,
    });
    expect(res.status).toBe('awaiting_approval');
    const approval = await db
      .prepare("SELECT id FROM pending_approvals WHERE organization_id = ? AND kind = 'cloudflare_deploy' AND status = 'pending'")
      .bind(org)
      .first<{ id: string }>();
    expect(approval).toBeTruthy();
    await resolveApproval(envBase(), apiKey(org), approval!.id, 'rejected');
    const pkg = await db
      .prepare('SELECT status, script_text FROM cloudflare_deploy_packages WHERE approval_id = ?')
      .bind(approval!.id)
      .first<{ status: string; script_text: string }>();
    expect(pkg!.status).toBe('rejected');
    expect(pkg!.script_text).toBe('');
  });

  it('narzędzie stanu raportuje tryb, listę ekosystemu i kolejkę z rejestru CORE', async () => {
    const res = await toolCall(org, CLOUDFLARE_WORKERS_LIST_TOOL, {});
    expect(res.status).toBe('completed');
    const state = JSON.parse(res.content) as Record<string, unknown>;
    expect(state['execution_mode']).toBe(DEPLOY_EXECUTION_MODE);
    expect(state['core_holds_cloudflare_token']).toBe(false);
    expect(state['executor']).toBe('claude_environment');
    expect(state['ecosystem_scripts']).toContain('saldo');
    const queue = state['queue'] as Record<string, number>;
    expect(queue['approved']).toBe(1);
    expect(queue['rejected']).toBe(1);
    expect(queue['pending']).toBe(0);
  });
});

describe('CF-34: płaszczyzna deployu jest tylko dla operatora', () => {
  const org = 'org-cf34-stranger';

  it('organizacja bez konta owner: deploy i stan odmawiają z owner_only, zero wierszy', async () => {
    await buildCoreTools(db, org, 'app-cf34');
    const deploy = await toolCall(org, CLOUDFLARE_WORKER_DEPLOY_TOOL, {
      script_name: 'saldo',
      script_content: SCRIPT,
      verified_build: true,
    });
    expect(deploy.status).toBe('blocked');
    expect(deploy.content).toContain('owner_only');
    const state = await toolCall(org, CLOUDFLARE_WORKERS_LIST_TOOL, {});
    expect(state.status).toBe('blocked');
    expect(state.content).toContain('owner_only');
    expect(await counts(org)).toEqual({ approvals: 0, packages: 0 });
  });
});
