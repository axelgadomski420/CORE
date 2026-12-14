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
  finished_at: z.string().nullable(),
});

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
