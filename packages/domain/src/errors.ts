/** Error codes from RADAR_API.md §2 — single source for API + UI. */
export const ERROR_CODES = [
  'validation_error',
  'unauthorized',
  'forbidden',
  'not_found',
  'conflict',
  'rate_limited',
  'budget_exceeded',
  'provider_unavailable',
  'provider_not_configured',
  'push_unconfigured',
  'approval_required',
  'kill_switch_active',
  'insufficient_scope',
  'api_key_surface_forbidden',
  'internal_error',
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export class ApiError extends Error {
  constructor(
    public readonly code: ErrorCode,
    message: string,
    public readonly status: number,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export const err = {
  validation: (message = 'Validation failed', details?: Record<string, unknown>) =>
    new ApiError('validation_error', message, 400, details),
  unauthorized: (message = 'Authentication required') => new ApiError('unauthorized', message, 401),
  forbidden: (message = 'Insufficient permissions') => new ApiError('forbidden', message, 403),
  notFound: (message = 'Resource not found') => new ApiError('not_found', message, 404),
  conflict: (message = 'Conflict', details?: Record<string, unknown>) =>
    new ApiError('conflict', message, 409, details),
  rateLimited: (message = 'Too many requests') => new ApiError('rate_limited', message, 429),
  budgetExceeded: (message = 'Budget exceeded', details?: Record<string, unknown>) =>
    new ApiError('budget_exceeded', message, 402, details),
  providerNotConfigured: (message = 'Provider is not configured', details?: Record<string, unknown>) =>
    new ApiError('provider_not_configured', message, 400, details),
  approvalRequired: (message = 'Approval is required before this step can run', details?: Record<string, unknown>) =>
    new ApiError('approval_required', message, 409, details),
  killSwitchActive: (message = 'The kill switch is active: agent execution is stopped for this organization') =>
    new ApiError('kill_switch_active', message, 409),
};
