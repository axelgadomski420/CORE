import { appendAudit, newId, nowIso } from './db.js';
import type { Env } from './providers.js';
import { sha256Hex } from './util.js';

/**
 * CF-34 — CORE's Cloudflare deploy plane in the mode
 * "CORE decyduje — Muse wykonuje" (CORE decides — Muse
 * executes). Owner correction 2026-12-23 14:35: the owner pastes
 * nothing more; Muse's vault is one-way, so NO Cloudflare token
 * sits — or will sit — inside the CORE Worker, and this module
 * never pretends otherwise. The division of labour is explicit:
 *
 *   - CORE (this module) PREPARES and GATES: it validates a
 *     deploy proposal, parks it (cloudflare_deploy_packages,
 *     migration 0048) and holds it behind the owner's approval
 *     (pending_approvals, kind 'cloudflare_deploy'). Approval
 *     marks the package 'approved' — that is the whole of
 *     CORE's power here. CORE has NO egress destination for
 *     api.cloudflare.com and knows no token value.
 *
 *   - Muse's environment EXECUTES: the script
 *     scripts/execute_approved_deploys.py picks up 'approved'
 *     packages and performs the real deploy through the no-card
 *     route with the owner's vault credentials (the deploy
 *     connection custom.cloudflare-token), then writes the
 *     outcome back into CORE's registry (package status +
 *     the approval's execution_json) and wipes the parked
 *     script text.
 *
 * Hard edges, by design and by the owner's standing rules:
 *  - the deploy target must be on the ecosystem allowlist below
 *    (code, not configuration — a new name is a code increment);
 *  - the Worker 'core' itself is ALWAYS refused here: CORE never
 *    proposes its own deploy through a chat tool. Its deploys go
 *    through the external ship (scripts/ship_core_cf.py), the
 *    owner's separate path outside this tool;
 *  - the caller must declare verified_build: true — a package
 *    that did not pass the full suite is refused before parking;
 *  - a parked package executes at most once: the executor
 *    accepts only status 'approved', verifies the parked bytes
 *    against the sha256 the owner approved, and every settle
 *    (executed / failed / rejected) wipes the script text.
 */

export const CLOUDFLARE_WORKERS_LIST_TOOL = 'cloudflare_workers_list';
export const CLOUDFLARE_WORKER_DEPLOY_TOOL = 'cloudflare_worker_deploy';

/** The execution mode of this deploy plane, named in code, in
 * the registry contracts and in every approval detail: CORE
 * decides and approves, Muse's environment executes with the
 * owner's vault credentials. CORE holds no Cloudflare token.
 * (Credential of record on Muse's side:
 * custom.cloudflare-token — the owner's token of 2026-12-22
 * that the whole no-card deploy procedure stands on. The
 * cloudflare-core/core2/core3 tokens proved zone-scoped only;
 * custom.cloudflare-global turned out NOT to hold a Global
 * API Key (error 6103) and the custom.cloudflare-tokens road
 * is closed (error 1001) — none of them is authoritative.) */
export const DEPLOY_EXECUTION_MODE = 'core_decides_claude_executes';

/** The deploy plane is an OPERATOR facility: only the
 * organization whose ecosystem account carries the 'owner'
 * role may see or use it — the same rule as accountRole in
 * src/accounts.ts (the role column, or the account e-mail
 * matching the ADMIN_EMAIL declaration). Customer
 * organizations get neither the tool offer in buildCoreTools
 * nor execution in the handlers below, so their chat turns
 * keep the pre-CF-34 offer set and the light-class rules are
 * untouched. Fail-closed: any lookup error means "not owner". */
export async function isDeployPlaneOwner(
  db: D1Database,
  organizationId: string,
  adminEmail?: string,
): Promise<boolean> {
  try {
    const account = await db
      .prepare("SELECT email, role FROM ecosystem_accounts WHERE organization_id = ? AND status = 'active'")
      .bind(organizationId)
      .first<{ email: string; role: string }>();
    if (!account) return false;
    if (account.role === 'owner') return true;
    const declared = (adminEmail ?? '').trim().toLowerCase();
    return declared !== '' && account.email.trim().toLowerCase() === declared;
  } catch {
    return false;
  }
}

/** Ecosystem Worker scripts a parked deploy may target — the
 * names on the owner's account, read live on 2026-12-23 (47
 * scripts in total; the rest are other projects and are NOT
 * deployable through CORE). 'lumen' is the LENS worker's
 * script name. */
export const ECOSYSTEM_WORKER_SCRIPTS: readonly string[] = [
  'axui-home',
  'concordia',
  'halo',
  'ksef-bridge',
  'legal',
  'lumen',
  'purrepets',
  'saldo',
  'saldo-cron',
];

/** The CORE worker's own script name — always refused by the
 * deploy tool (see the module header). */
export const SELF_DEPLOY_SCRIPT = 'core';

/** Hard cap on a script accepted as a tool-call argument
 * (characters). Bigger bundles never travel as tool arguments —
 * their road is the external ship. */
export const MAX_DEPLOY_SCRIPT_CHARS = 900_000;

interface ToolOutcome {
  content: string;
  status: string;
}

interface DeployPackageRow {
  id: string;
  approval_id: string;
  organization_id: string;
  script_name: string;
  script_text: string;
  content_sha256: string;
  byte_size: number;
  status: string;
  created_at: string;
  updated_at: string;
}

// ------------------------------------------------------------ deploy-plane state
/** cloudflare_workers_list: the state of the deploy plane AS
 * CORE KNOWS IT — the ecosystem allowlist from code and the
 * deploy queue from CORE's own registry (parked / approved /
 * executed / failed / rejected packages). In this execution
 * mode CORE cannot and does not claim a live account listing:
 * the live account state is read by Muse's environment
 * through the owner's vault connections (verified separately),
 * never from inside the Worker. */
export async function getCloudflareDeployState(
  env: Env,
  input: { organizationId: string },
): Promise<ToolOutcome> {
  if (!env.DB) {
    return {
      status: 'failed',
      content: JSON.stringify({
        tool: CLOUDFLARE_WORKERS_LIST_TOOL,
        execution_mode: DEPLOY_EXECUTION_MODE,
        error_code: 'no_d1_binding',
        message: 'The D1 binding is absent, so the deploy queue cannot be read.',
      }),
    };
  }
  const db = env.DB;
  if (!(await isDeployPlaneOwner(db, input.organizationId, env.ADMIN_EMAIL))) {
    return {
      status: 'blocked',
      content: JSON.stringify({
        tool: CLOUDFLARE_WORKERS_LIST_TOOL,
        execution_mode: DEPLOY_EXECUTION_MODE,
        error_code: 'owner_only',
        message: 'The Cloudflare deploy plane belongs to the ecosystem operator organization only.',
      }),
    };
  }
  const { results: countRows } = await db
    .prepare('SELECT status, COUNT(*) AS n FROM cloudflare_deploy_packages WHERE organization_id = ? GROUP BY status')
    .bind(input.organizationId)
    .all<{ status: string; n: number }>();
  const queue: Record<string, number> = { pending: 0, approved: 0, executed: 0, failed: 0, rejected: 0 };
  for (const row of countRows) {
    if (row.status in queue) queue[row.status] = row.n;
  }
  const { results: recent } = await db
    .prepare(
      'SELECT script_name, status, byte_size, content_sha256, created_at, updated_at FROM cloudflare_deploy_packages WHERE organization_id = ? ORDER BY created_at DESC LIMIT 10',
    )
    .bind(input.organizationId)
    .all<{ script_name: string; status: string; byte_size: number; content_sha256: string; created_at: string; updated_at: string }>();
  return {
    status: 'completed',
    content: JSON.stringify({
      tool: CLOUDFLARE_WORKERS_LIST_TOOL,
      execution_mode: DEPLOY_EXECUTION_MODE,
      executor: 'claude_environment',
      credential_location: 'owner_vault_on_claude_side',
      core_holds_cloudflare_token: false,
      ecosystem_scripts: [...ECOSYSTEM_WORKER_SCRIPTS],
      self_deploy: 'refused',
      queue,
      recent: recent.map((r) => ({
        script_name: r.script_name,
        status: r.status,
        byte_size: r.byte_size,
        content_sha256_prefix: r.content_sha256.slice(0, 12),
        created_at: r.created_at,
        updated_at: r.updated_at,
      })),
    }),
  };
}

// ------------------------------------------------------------ deploy: park
/** cloudflare_worker_deploy: validate, then PARK. Nothing is
 * executed and nothing leaves the Worker on this call — the
 * outcome is a pending_approvals row (kind 'cloudflare_deploy')
 * plus the parked package, and the tool result tells the model
 * the deploy waits for the owner and, after approval, is
 * executed by Muse's environment (see the module header). */
export async function requestCloudflareWorkerDeploy(
  env: Env,
  input: { organizationId: string; actorId: string; sessionId?: string | null; args: Record<string, unknown> },
): Promise<ToolOutcome> {
  const refused = (code: string, message: string): ToolOutcome => ({
    status: 'blocked',
    content: `Tool '${CLOUDFLARE_WORKER_DEPLOY_TOOL}' refused (${code}): ${message} The deploy was not parked and nothing was executed.`,
  });
  const scriptName = typeof input.args['script_name'] === 'string' ? input.args['script_name'] : '';
  const scriptContent = typeof input.args['script_content'] === 'string' ? input.args['script_content'] : '';
  if (!env.DB) {
    return { status: 'failed', content: `Tool '${CLOUDFLARE_WORKER_DEPLOY_TOOL}' failed: the D1 binding is absent, so the deploy cannot be parked.` };
  }
  if (!(await isDeployPlaneOwner(env.DB, input.organizationId, env.ADMIN_EMAIL))) {
    return refused('owner_only', 'the Cloudflare deploy plane belongs to the ecosystem operator organization only; this organization has no owner ecosystem account.');
  }
  if (input.args['verified_build'] !== true) {
    return refused('verified_build_required', 'the caller did not declare verified_build: true — CORE never parks a package that did not pass the full test suite and typecheck.');
  }
  if (scriptName === SELF_DEPLOY_SCRIPT) {
    return refused('self_deploy_refused', "CORE never proposes a deploy of the 'core' Worker through this tool (protection against self-modification outside the loop); CORE deploys go through the external ship after the owner's separate decision.");
  }
  if (!ECOSYSTEM_WORKER_SCRIPTS.includes(scriptName)) {
    return refused('script_not_allowlisted', `Worker '${scriptName}' is not on the ecosystem deploy allowlist (${ECOSYSTEM_WORKER_SCRIPTS.join(', ')}).`);
  }
  if (!scriptContent || scriptContent.length > MAX_DEPLOY_SCRIPT_CHARS) {
    return refused('script_size_refused', `script_content must carry 1..${MAX_DEPLOY_SCRIPT_CHARS} characters; bigger bundles deploy through the external ship, not a tool call.`);
  }
  const db = env.DB;
  const sha = await sha256Hex(scriptContent);
  const byteSize = new TextEncoder().encode(scriptContent).byteLength;
  const approvalId = newId();
  const packageId = newId();
  const now = nowIso();
  await db
    .prepare(
      `INSERT INTO cloudflare_deploy_packages (id, approval_id, organization_id, script_name, script_text, content_sha256, byte_size, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
    )
    .bind(packageId, approvalId, input.organizationId, scriptName, scriptContent, sha, byteSize, now, now)
    .run();
  await db
    .prepare(
      `INSERT INTO pending_approvals (id, organization_id, kind, title, detail_json, integration_id, tool_call_id, status, created_at, updated_at)
       VALUES (?, ?, 'cloudflare_deploy', ?, ?, NULL, NULL, 'pending', ?, ?)`,
    )
    .bind(
      approvalId,
      input.organizationId,
      `Deploy Workera ${scriptName} przygotowany przez CORE wymaga potwierdzenia`,
      JSON.stringify({
        script_name: scriptName,
        content_sha256: sha,
        byte_size: byteSize,
        verified_build: true,
        execution_mode: DEPLOY_EXECUTION_MODE,
        package_id: packageId,
        requested_by: input.actorId,
        session_id: input.sessionId ?? null,
      }),
      now,
      now,
    )
    .run();
  await appendAudit(db, {
    organizationId: input.organizationId,
    actorType: 'api_key',
    action: 'core.cloudflare_deploy_requested',
    entityType: 'pending_approval',
    entityId: approvalId,
    metadata: { script_name: scriptName, content_sha256: sha, byte_size: byteSize, execution_mode: DEPLOY_EXECUTION_MODE },
  });
  return {
    status: 'awaiting_approval',
    content:
      `Tool '${CLOUDFLARE_WORKER_DEPLOY_TOOL}' requires the owner's approval: the deploy of Worker '${scriptName}' ` +
      `(sha256 ${sha.slice(0, 12)}…, ${byteSize} bytes, verified_build declared) is parked in pending_approvals (id ${approvalId}) and has NOT been executed. ` +
      `Execution mode '${DEPLOY_EXECUTION_MODE}': after the owner approves, Muse's environment performs the deploy with the owner's vault credentials — CORE itself holds no Cloudflare token. ` +
      'Tell the user it waits for their confirmation in the approvals queue.',
  };
}

// ------------------------------------------------------------ deploy: approval handoff
/** Mark ONE parked deploy approved — called ONLY from the
 * approval resolution (src/approvals.ts) after the owner
 * approved. This does NOT deploy anything: it hands the
 * package to Muse's environment (status 'approved', script
 * text kept for the executor, which verifies its sha256
 * against the approved value before touching the account). */
export async function markCloudflareDeployApproved(
  db: D1Database,
  input: { organizationId: string; approvalId: string },
): Promise<{ handed_off: boolean; script_name: string | null; error_code: string | null }> {
  const pkg = await db
    .prepare('SELECT * FROM cloudflare_deploy_packages WHERE approval_id = ? AND organization_id = ?')
    .bind(input.approvalId, input.organizationId)
    .first<DeployPackageRow>();
  if (!pkg || pkg.status !== 'pending') {
    return { handed_off: false, script_name: pkg?.script_name ?? null, error_code: 'package_not_pending' };
  }
  await db
    .prepare("UPDATE cloudflare_deploy_packages SET status = 'approved', updated_at = ? WHERE id = ?")
    .bind(nowIso(), pkg.id)
    .run();
  return { handed_off: true, script_name: pkg.script_name, error_code: null };
}

/** Discard ONE parked deploy — called from the approval
 * resolution when the owner rejects. Nothing executes, ever:
 * the package is marked rejected and its script text wiped. */
export async function discardCloudflareWorkerDeploy(db: D1Database, approvalId: string): Promise<void> {
  await db
    .prepare("UPDATE cloudflare_deploy_packages SET status = 'rejected', script_text = '', updated_at = ? WHERE approval_id = ? AND status = 'pending'")
    .bind(nowIso(), approvalId)
    .run();
}
