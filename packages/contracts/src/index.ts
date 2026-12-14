import { z } from 'zod';

export { buildOpenApiSpec } from './openapi.js';

/**
 * RADAR API contracts — single source of truth (RADAR_API.md §1).
 * The API validates runtime input with these schemas and generates the
 * OpenAPI document from them (see openapi.ts).
 */

export const moneySchema = z.object({
  amount: z.string().regex(/^\d+(\.\d{1,2})?$/, 'decimal string expected'),
  currency: z.enum(['USD', 'PLN', 'EUR']),
});
export type Money = z.infer<typeof moneySchema>;

export const errorResponseSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    details: z.record(z.string(), z.unknown()).optional(),
    request_id: z.string(),
  }),
});

// ---------- Auth (Phase 2) ----------
export const registerSchema = z.object({
  email: z.string().email().max(254),
  password: z.string().min(12).max(256),
  display_name: z.string().min(1).max(120),
  locale: z.enum(['pl', 'en']).optional(),
});
export type RegisterInput = z.infer<typeof registerSchema>;

export const loginSchema = z.object({
  email: z.string().email().max(254),
  password: z.string().min(1).max(256),
  totp_code: z.string().regex(/^\d{6}$/).optional(),
  recovery_code: z.string().min(8).max(32).optional(),
});
export type LoginInput = z.infer<typeof loginSchema>;

export const userSchema = z.object({
  id: z.string().uuid(),
  email: z.string().email(),
  display_name: z.string(),
  locale: z.string(),
  theme: z.string(),
  mfa_enabled: z.boolean(),
  created_at: z.string(),
});
export type UserDto = z.infer<typeof userSchema>;

// ---------- Organizations ----------
export const createOrganizationSchema = z.object({
  name: z.string().min(1).max(160),
  type: z.enum(['personal', 'team']).default('personal'),
});
export type CreateOrganizationInput = z.infer<typeof createOrganizationSchema>;

export const organizationSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  type: z.string(),
  role: z.enum(['owner', 'admin', 'member', 'viewer']),
  created_at: z.string(),
});

export const inviteSchema = z.object({
  email: z.string().email().max(254),
  role: z.enum(['admin', 'member', 'viewer']).default('member'),
});
export type InviteInput = z.infer<typeof inviteSchema>;

export const acceptInviteSchema = z.object({ token: z.string().min(16).max(256) });

// ---------- MFA ----------
export const mfaConfirmSchema = z.object({ code: z.string().regex(/^\d{6}$/) });

// ---------- Searches (Phase 2: record only; multi-source search is Phase 4) ----------
export const createSearchSchema = z.object({
  query: z.string().min(1).max(2000),
  project_id: z.string().uuid().nullable().optional(),
  categories: z.array(z.string().min(1).max(40)).max(10).optional(),
  region: z.string().max(10).optional(),
  languages: z.array(z.string().max(10)).max(5).optional(),
});
export type CreateSearchInput = z.infer<typeof createSearchSchema>;

export const searchRecordSchema = z.object({
  id: z.string().uuid(),
  organization_id: z.string().uuid(),
  user_id: z.string().uuid(),
  project_id: z.string().uuid().nullable(),
  query: z.string(),
  intent: z.string().nullable(),
  status: z.string(),
  cost_amount: z.string(),
  cost_currency: z.string(),
  created_at: z.string(),
  // Phase 2 honesty: no results exist yet; multi-source search is Phase 4.
  results: z.array(z.unknown()),
  notice: z.string(),
});

// ---------- Missions (Phase 2 skeleton: create/list/cancel; NEXUS is Phase 3) ----------
export const createMissionSchema = z.object({
  goal: z.string().min(3).max(4000),
  project_id: z.string().uuid().nullable().optional(),
  budget: moneySchema.optional(),
  autonomy: z.enum(['high_research']).default('high_research'),
});
export type CreateMissionInput = z.infer<typeof createMissionSchema>;

export const missionSchema = z.object({
  id: z.string().uuid(),
  organization_id: z.string().uuid(),
  project_id: z.string().uuid().nullable(),
  user_id: z.string().uuid(),
  goal: z.string(),
  status: z.string(),
  plan: z.unknown().nullable(),
  budget_amount: z.string().nullable(),
  budget_currency: z.string().nullable(),
  cost_spent: z.string(),
  autonomy_level: z.string(),
  cancel_requested_at: z.string().nullable(),
  created_at: z.string(),
  started_at: z.string().nullable().optional(),
  finished_at: z.string().nullable(),
  report: z.unknown().nullable().optional(),
});

// ---------- NEXUS (Phase 3): agents, plans, approvals, budgets, learning ----------
export const planStepSchema = z.object({
  key: z.string(),
  agent_id: z.string(),
  kind: z.enum(['local', 'provider', 'external_draft']),
  title: z.string(),
  requires_approval: z.boolean(),
  input: z.record(z.string(), z.unknown()),
});

export const missionPlanSchema = z.object({
  version: z.literal(1),
  intent: z.string(),
  intent_agent: z.string(),
  matched_keywords: z.array(z.string()),
  provenance: z.string(),
  strategy_version: z.number().int(),
  plan_approved: z.boolean(),
  cost_estimate: z.object({ amount: z.string(), currency: z.string() }),
  steps: z.array(planStepSchema),
});

export const agentContractSchema = z.object({
  id: z.string(),
  version: z.string(),
  role: z.string(),
  description: z.string(),
  tools: z.array(z.string()),
  permissions: z.array(z.string()),
  timeout_ms: z.number(),
  max_iterations: z.number(),
  cost_limit: z.object({ amount: z.number(), currency: z.string() }),
  success_criteria: z.array(z.string()),
  runtime_status: z.enum(['active', 'skeleton', 'planned']),
  provider_phase: z.number().nullable(),
});

export const decideApprovalSchema = z.object({
  decision: z.enum(['approved', 'rejected']),
  note: z.string().max(1000).optional(),
});
export type DecideApprovalInput = z.infer<typeof decideApprovalSchema>;

export const upsertBudgetSchema = z.object({
  scope: z.enum(['org', 'user', 'mission', 'agent']),
  scope_ref: z.string().max(200).optional(),
  period: z.enum(['monthly', 'mission', 'total']).default('monthly'),
  limit_amount: z.string().regex(/^\d+(\.\d{1,4})?$/, 'decimal string expected'),
  currency: z.enum(['USD', 'PLN', 'EUR']).default('USD'),
  hard_stop: z.boolean().default(true),
});
export type UpsertBudgetInput = z.infer<typeof upsertBudgetSchema>;

export const autonomySettingsSchema = z.object({
  autonomy_level: z.number().int().min(0).max(5),
});
export type AutonomySettingsInput = z.infer<typeof autonomySettingsSchema>;

export const killSwitchSchema = z.object({ active: z.boolean() });

export const createProposalSchema = z.object({
  name: z.string().min(3).max(200),
  hypothesis: z.string().max(2000).default(''),
  // A proposal may only tune the planning strategy config. Budgets,
  // permissions and security policy are rejected by the schema (strict).
  config: z
    .object({
      critic_enabled: z.boolean().optional(),
      verify_enabled: z.boolean().optional(),
      include_search_step: z.boolean().optional(),
      max_provider_steps: z.number().int().min(0).max(10).optional(),
    })
    .strict(),
  risk: z.string().max(2000).default(''),
  rollback_plan: z.string().max(2000).default(''),
});
export type CreateProposalInput = z.infer<typeof createProposalSchema>;

export const decideProposalSchema = z.object({
  decision: z.enum(['approved', 'rejected']),
  note: z.string().max(1000).optional(),
});

export const modelTestRunSchema = z.object({
  prompt: z.string().min(1).max(4000),
  purpose: z.string().min(1).max(80).default('arena_test'),
  data_class: z.enum(['public', 'user', 'confidential']).default('public'),
  requires_json: z.boolean().default(false),
});
export type ModelTestRunInput = z.infer<typeof modelTestRunSchema>;

// ---------- Projects (foundation) ----------
export const createProjectSchema = z.object({
  name: z.string().min(1).max(160),
  description: z.string().max(2000).optional(),
});
export type CreateProjectInput = z.infer<typeof createProjectSchema>;

// ---------- Pagination ----------
export const paginationSchema = z.object({
  cursor: z.string().max(512).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});

export function encodeCursor(createdAt: string, id: string): string {
  return Buffer.from(JSON.stringify({ c: createdAt, i: id }), 'utf8').toString('base64url');
}

export function decodeCursor(cursor: string): { c: string; i: string } | null {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { c?: unknown; i?: unknown };
    if (typeof parsed.c === 'string' && typeof parsed.i === 'string') return { c: parsed.c, i: parsed.i };
    return null;
  } catch {
    return null;
  }
}
