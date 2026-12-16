import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Miniflare } from 'miniflare';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  checkGuardians,
  listGuardians,
  mintGuardian,
  mintGuardianFromFailure,
  retireGuardian,
  seedKnownGuardians,
} from '../src/error-once.js';
import { recordFailure, recordModelFailure } from '../src/learning.js';

/**
 * „Błąd raz" (przyrost PIRAMIDA 2026-12-16) — the error-once
 * guardians. Same light Miniflare D1 harness as the collective
 * suite: real migrations, direct module calls, one organization
 * per scenario so guardians never leak between tests.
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
  persistDir = mkdtempSync(join(tmpdir(), 'core-error-once-'));
  mf = new Miniflare({
    workers: [
      {
        config: {
          name: 'error-once-harness',
          compatibilityDate: '2025-09-01',
          env: {
            DB: { type: 'd1', id: 'error-once-test' },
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

describe('error-once guardians', () => {
  it('minting is idempotent: the same lesson mints once', async () => {
    const first = await mintGuardian(db, { organizationId: 'org-eo-1', kind: 'strategy_repeat', subjectRef: 'A:S:research' });
    const second = await mintGuardian(db, { organizationId: 'org-eo-1', kind: 'strategy_repeat', subjectRef: 'A:S:research' });
    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.guardian.id).toBe(first.guardian.id);
    const list = await listGuardians(db, 'org-eo-1', 'active');
    expect(list).toHaveLength(1);
  });

  it('a repeated failure graduates to a guardian through recordFailure, and the guardian closes the road', async () => {
    const input = {
      organizationId: 'org-eo-2',
      agentId: 'RESEARCH',
      stepKey: 'scan',
      kind: 'research',
      errorClass: 'provider_error',
      errorMessage: 'upstream exploded 42 times',
    };
    const one = await recordFailure(db, input);
    expect(one.occurrenceCount).toBe(1);
    expect(await listGuardians(db, 'org-eo-2')).toHaveLength(0);
    const two = await recordFailure(db, input);
    expect(two.occurrenceCount).toBe(2);
    const guardians = await listGuardians(db, 'org-eo-2', 'active');
    expect(guardians).toHaveLength(1);
    expect(guardians[0]!.guardian_kind).toBe('strategy_repeat');
    expect(guardians[0]!.subject_ref).toBe('RESEARCH:scan:research');
    const check = await checkGuardians(db, { organizationId: 'org-eo-2', subjectRef: 'RESEARCH:scan:research' });
    expect(check.blocked).toBe(true);
    expect(check.reason).toContain('error_once');
    // A third identical failure does not mint a second guardian.
    await recordFailure(db, input);
    expect(await listGuardians(db, 'org-eo-2')).toHaveLength(1);
  });

  it('a repeated model failure mints a dead_model_route guardian scoped to its domain', async () => {
    const input = {
      organizationId: 'org-eo-3',
      provider: 'groq',
      model: 'gone-model',
      errorClass: 'provider_unavailable' as const,
      errorMessage: '404 model_not_found',
      domain: 'mission',
    };
    await recordModelFailure(db, input);
    await recordModelFailure(db, input);
    const guardians = await listGuardians(db, 'org-eo-3', 'active');
    expect(guardians).toHaveLength(1);
    expect(guardians[0]!.guardian_kind).toBe('dead_model_route');
    expect(guardians[0]!.subject_ref).toBe('groq/gone-model');
    expect(guardians[0]!.domain).toBe('mission');
    const inDomain = await checkGuardians(db, { organizationId: 'org-eo-3', subjectRef: 'groq/gone-model', domain: 'mission' });
    expect(inDomain.blocked).toBe(true);
    const otherDomain = await checkGuardians(db, { organizationId: 'org-eo-3', subjectRef: 'groq/gone-model', domain: 'chat_fast' });
    expect(otherDomain.blocked).toBe(false);
  });

  it('a transient model failure earns NO route guardian — weather is not a mistake', async () => {
    const res = await mintGuardianFromFailure(db, {
      id: 'failure-weather',
      org_id: 'org-eo-4',
      kind: 'model_call',
      strategy_key: 'MODEL_ROUTER:model:groq/some-model:model_call',
      model_ref: 'groq/some-model',
      error_class: 'provider_unavailable',
      error_template: 'upstream exploded [n] times',
      context_json: '{}',
    });
    expect(res).toBeNull();
    expect(await listGuardians(db, 'org-eo-4')).toHaveLength(0);
  });

  it('mintGuardianFromFailure maps step failures to strategy guardians', async () => {
    const res = await mintGuardianFromFailure(db, {
      id: 'failure-x',
      org_id: 'org-eo-4',
      kind: 'draft',
      strategy_key: 'WRITER:letter:draft',
      model_ref: null,
      error_class: 'validation_rejected',
      context_json: '{}',
    });
    expect(res).not.toBeNull();
    expect(res!.created).toBe(true);
    expect(res!.guardian.guardian_kind).toBe('strategy_repeat');
    expect(res!.guardian.failure_id).toBe('failure-x');
  });

  it('only a human retires a guardian — the system and a bare click are refused', async () => {
    const { guardian } = await mintGuardian(db, { organizationId: 'org-eo-5', kind: 'form_only_verify', subjectRef: 'mission:verify' });
    await expect(
      retireGuardian(db, { organizationId: 'org-eo-5', guardianId: guardian.id, retiredBy: 'system', reason: 'the road looks fine now, trust me' }),
    ).rejects.toThrow(/human\/admin/);
    await expect(
      retireGuardian(db, { organizationId: 'org-eo-5', guardianId: guardian.id, retiredBy: 'admin-key-1', reason: 'ok' }),
    ).rejects.toThrow(/>= 10 chars/);
    const retired = await retireGuardian(db, {
      organizationId: 'org-eo-5',
      guardianId: guardian.id,
      retiredBy: 'admin-key-1',
      reason: 'VERIFY now requires content evidence; regression set green',
    });
    expect(retired.status).toBe('retired');
    const check = await checkGuardians(db, { organizationId: 'org-eo-5', subjectRef: 'mission:verify' });
    expect(check.blocked).toBe(false);
    await expect(
      retireGuardian(db, { organizationId: 'org-eo-5', guardianId: guardian.id, retiredBy: 'admin-key-1', reason: 'second retirement attempt here' }),
    ).rejects.toThrow(/already retired/);
  });

  it('seeding the known lessons mints five named guardians, once', async () => {
    const first = await seedKnownGuardians(db, 'org-eo-6');
    expect(first.minted).toBe(5);
    expect(first.guardians.map((g) => g.guardian_kind).sort()).toEqual(
      ['dead_model_route', 'empty_result_success', 'form_only_verify', 'tool_step_required', 'unparsed_deploy'].sort(),
    );
    const second = await seedKnownGuardians(db, 'org-eo-6');
    expect(second.minted).toBe(0);
    expect(second.existing).toBe(5);
    const check = await checkGuardians(db, { organizationId: 'org-eo-6', subjectRef: 'brain:task-result' });
    expect(check.blocked).toBe(true);
  });
});
