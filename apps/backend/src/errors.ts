import type { ApiError, ApiErrorCode } from '@magpie/shared';

/** Build the single error envelope every route returns (SPEC §5). */
export function apiError(code: ApiErrorCode, message: string): ApiError {
  return { error: { code, message } };
}

export interface MappedError {
  status: 401 | 403 | 500;
  body: ApiError;
}

/**
 * Narrow an unknown thrown value to the fields PostgREST errors carry. Callers
 * should never assume an error is an object: `throw` accepts anything.
 */
export function narrowDataApiError(error: unknown): { code?: string; message?: string } {
  if (typeof error !== 'object' || error === null) return {};
  const candidate = error as Record<string, unknown>;
  return {
    code: typeof candidate.code === 'string' ? candidate.code : undefined,
    message: typeof candidate.message === 'string' ? candidate.message : undefined,
  };
}

/**
 * Translate a Supabase/PostgREST error into our envelope.
 * Upstream messages can name tables and policies, so they never reach the client.
 */
export function mapDataApiError(error: { code?: string; message?: string }): MappedError {
  if (error.code === 'PGRST301' || error.code === 'PGRST302') {
    return { status: 401, body: apiError('UNAUTHENTICATED', 'Invalid or expired session') };
  }
  if (error.code === '42501') {
    return { status: 403, body: apiError('FORBIDDEN', 'Not allowed') };
  }
  return { status: 500, body: apiError('INTERNAL', 'Something went wrong') };
}

/**
 * Narrow, log, and map any thrown value. Logging is scoped to the route so a
 * failure is attributable without ever printing credentials or request bodies.
 */
export function mapUnknownDataApiError(error: unknown, scope: string): MappedError {
  const narrowed = narrowDataApiError(error);
  console.error(`[${scope}] query failed:`, narrowed.code, narrowed.message);
  return mapDataApiError(narrowed);
}
