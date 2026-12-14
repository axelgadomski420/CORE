/** Thin API client: cookie session + CSRF double-submit + active organization header. */

export interface ApiErrorBody {
  error: { code: string; message: string; details?: Record<string, unknown>; request_id: string };
}

export class ApiClientError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status: number,
  ) {
    super(message);
  }
}

function readCookie(name: string): string | null {
  const match = document.cookie.match(new RegExp(`(?:^|; )${name}=([^;]*)`));
  return match ? decodeURIComponent(match[1]!) : null;
}

let activeOrganizationId: string | null = localStorage.getItem('radar-org');

export function setActiveOrganizationId(id: string | null): void {
  activeOrganizationId = id;
  if (id) localStorage.setItem('radar-org', id);
  else localStorage.removeItem('radar-org');
}

export function getActiveOrganizationId(): string | null {
  return activeOrganizationId;
}

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set('Content-Type', 'application/json');
  const csrf = readCookie('radar_csrf');
  if (csrf && init.method && init.method !== 'GET') headers.set('X-CSRF-Token', csrf);
  if (activeOrganizationId) headers.set('X-Organization-Id', activeOrganizationId);
  const res = await fetch(path, { ...init, headers, credentials: 'include' });
  if (res.status === 204) return undefined as T;
  const body = (await res.json().catch(() => null)) as T | ApiErrorBody | null;
  if (!res.ok) {
    const e = (body as ApiErrorBody | null)?.error;
    throw new ApiClientError(e?.code ?? 'internal_error', e?.message ?? `HTTP ${res.status}`, res.status);
  }
  return body as T;
}

export interface UserDto {
  id: string;
  email: string;
  display_name: string;
  locale: string;
  theme: string;
  mfa_enabled: boolean;
  created_at: string;
}

export interface OrganizationDto {
  id: string;
  name: string;
  type: string;
  role: string;
  created_at: string;
}

export interface SearchRecordDto {
  id: string;
  query: string;
  status: string;
  created_at: string;
  results: unknown[];
  notice: string;
}

export interface MissionDto {
  id: string;
  goal: string;
  status: string;
  cost_spent: string;
  budget_amount: string | null;
  budget_currency: string | null;
  created_at: string;
  finished_at: string | null;
  notice?: string;
}

export interface ProviderStatusDto {
  code: string;
  name: string;
  category: string;
  status: string;
  last_verified_at: string | null;
  metadata: { phase?: number; note?: string };
}
