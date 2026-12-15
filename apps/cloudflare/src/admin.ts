/**
 * CF-16 — ADMIN: the owner's console logic.
 *
 * Two capabilities, both honest about their limits:
 *
 * 1. Improvement prompts. The owner types a directive in the
 *    panel ("popraw X", "dodaj Y"). The prompt is RECORDED in
 *    admin_prompts; when a chat model is configured, the router
 *    drafts an implementation plan (status 'planned', the model
 *    and provider are named on the row). The owner then approves
 *    or rejects. Approval changes NOTHING in the running code —
 *    it marks the directive as accepted into the gated build
 *    pipeline (PROPOSE -> REVIEW -> TEST -> APPROVE -> DEPLOY)
 *    that every CORE change goes through; the response says
 *    `executed: false` in exactly those words. A Worker cannot
 *    rewrite or redeploy itself, and this module does not pretend
 *    otherwise.
 *
 * 2. Provider credentials (Zadarma) live in src/vault.ts; the
 *    routes in src/index.ts wire them to the panel.
 */
import type { ApiKeyContext } from './auth.js';
import { appendAudit, newId, nowIso } from './db.js';
import { runChatTurn } from './core-models.js';
import type { Env } from './providers.js';

export interface AdminPromptRow {
  id: string;
  organization_id: string;
  prompt: string;
  status: 'recorded' | 'planned' | 'approved' | 'rejected';
  plan: string | null;
  provider: string | null;
  model: string | null;
  note: string | null;
  created_at: string;
  decided_at: string | null;
  decided_by: string | null;
}

const PLANNER_SYSTEM =
  'Jesteś architektem aplikacji CORE (Cloudflare Workers + D1, TypeScript). Właściciel zgłosił dyrektywę poprawki. Przygotuj krótki, konkretny plan wdrożenia po polsku: co zmienić, w których modułach, jakie testy dopisać, jakie ryzyka i decyzje właściciela. Bez kodu źródłowego, bez obietnic wdrożenia — plan trafia do akceptacji właściciela, a wdrożenie przechodzi bramkę PROPOSE→REVIEW→TEST→APPROVE→DEPLOY.';

export async function submitAdminPrompt(
  env: Env,
  key: ApiKeyContext,
  promptText: string,
): Promise<{ prompt: AdminPromptRow; drafted: boolean }> {
  const db = env.DB;
  const id = newId();
  const now = nowIso();
  await db
    .prepare('INSERT INTO admin_prompts (id, organization_id, prompt, status, created_at) VALUES (?, ?, ?, ?, ?)')
    .bind(id, key.organizationId, promptText, 'recorded', now)
    .run();
  await appendAudit(db, {
    organizationId: key.organizationId,
    actorType: 'api_key',
    action: 'admin.prompt_submitted',
    entityType: 'admin_prompt',
    entityId: id,
    metadata: { actor: key.keyId, prompt_chars: promptText.length },
  }).catch(() => undefined);

  // Draft a plan with the chat router when a model is configured.
  // Any failure (no provider configured, provider error) leaves
  // the prompt 'recorded' with an honest note — the directive is
  // durable either way and never lost.
  let drafted = false;
  try {
    const turn = await runChatTurn(env, {
      organizationId: key.organizationId,
      sessionId: `admin-prompt-${id}`,
      generation: 1,
      messages: [
        { role: 'system', content: PLANNER_SYSTEM },
        { role: 'user', content: promptText },
      ],
    });
    if (turn.status === 'completed' && turn.text && turn.text.trim().length > 0) {
      await db
        .prepare('UPDATE admin_prompts SET status = ?, plan = ?, provider = ?, model = ? WHERE id = ?')
        .bind('planned', turn.text.slice(0, 8000), turn.provider ?? null, turn.model ?? null, id)
        .run();
      drafted = true;
    } else {
      await db
        .prepare('UPDATE admin_prompts SET note = ? WHERE id = ?')
        .bind('Nie udało się wygenerować planu (brak skonfigurowanego modelu czatu albo błąd dostawcy) — dyrektywa jest zapisana i czeka na opracowanie.', id)
        .run();
    }
  } catch {
    await db
      .prepare('UPDATE admin_prompts SET note = ? WHERE id = ?')
      .bind('Generator planu niedostępny — dyrektywa jest zapisana i czeka na opracowanie.', id)
      .run()
      .catch(() => undefined);
  }
  const row = await db.prepare('SELECT * FROM admin_prompts WHERE id = ?').bind(id).first<AdminPromptRow>();
  return { prompt: row!, drafted };
}

export async function listAdminPrompts(env: Env, organizationId: string, limit = 30): Promise<AdminPromptRow[]> {
  const res = await env.DB
    .prepare('SELECT * FROM admin_prompts WHERE organization_id = ? ORDER BY created_at DESC LIMIT ?')
    .bind(organizationId, Math.min(Math.max(limit, 1), 100))
    .all<AdminPromptRow>();
  return res.results ?? [];
}

/** Decide a prompt. Approval queues the directive for the gated
 * build pipeline — it executes nothing (the response carries
 * executed: false), because code changes ship only through
 * build + tests + the owner's deploy decision. */
export async function decideAdminPrompt(
  env: Env,
  key: ApiKeyContext,
  promptId: string,
  decision: 'approved' | 'rejected',
): Promise<{ prompt: AdminPromptRow; executed: false } | null> {
  const db = env.DB;
  const row = await db
    .prepare('SELECT * FROM admin_prompts WHERE id = ? AND organization_id = ?')
    .bind(promptId, key.organizationId)
    .first<AdminPromptRow>();
  if (!row) return null;
  if (row.status === 'approved' || row.status === 'rejected') {
    return { prompt: row, executed: false };
  }
  await db
    .prepare('UPDATE admin_prompts SET status = ?, decided_at = ?, decided_by = ? WHERE id = ?')
    .bind(decision, nowIso(), key.keyId, promptId)
    .run();
  await appendAudit(db, {
    organizationId: key.organizationId,
    actorType: 'api_key',
    action: decision === 'approved' ? 'admin.prompt_approved' : 'admin.prompt_rejected',
    entityType: 'admin_prompt',
    entityId: promptId,
    metadata: { actor: key.keyId, executed: false },
  }).catch(() => undefined);
  const updated = await db.prepare('SELECT * FROM admin_prompts WHERE id = ?').bind(promptId).first<AdminPromptRow>();
  return { prompt: updated!, executed: false };
}
