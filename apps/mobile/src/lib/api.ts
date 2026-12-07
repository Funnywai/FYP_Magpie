import { isAuthRetryableFetchError } from '@supabase/supabase-js';
import {
  captureResponseSchema,
  itemDetailResponseSchema,
  savedItemSchema,
  uuidSchema,
  type ApiErrorCode,
  type CaptureRequest,
  type CaptureResponse,
  type ItemDetailResponse,
  type ListItemsResponse,
  type Uuid,
} from '@magpie/shared';

import { ApiClientError } from './api-error';
import { httpFetch, type HttpResult } from './http';
import { supabase } from './supabase';

export { ApiClientError } from './api-error';
export type { ApiClientErrorCode } from './api-error';

const ERROR_CODES: readonly ApiErrorCode[] = [
  'UNAUTHENTICATED',
  'FORBIDDEN',
  'NOT_FOUND',
  'VALIDATION_FAILED',
  'INTERNAL',
];

const BASE = process.env.EXPO_PUBLIC_API_BASE_URL ?? 'http://localhost:8787';
const REFRESH_DEADLINE_MS = 10_000;

/** The slice of a zod schema the client needs; importing zod here would add a mobile dependency. */
type SuccessSchema<T> = {
  safeParse: (value: unknown) => { success: true; data: T } | { success: false };
};

type RefreshResult = { ok: true } | { ok: false; sessionLost: boolean };

let refreshInFlight: Promise<RefreshResult> | null = null;

export function resetApiRefresh(): void {
  refreshInFlight = null;
}

function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) return reason;
  const error = new Error('Request aborted');
  error.name = 'AbortError';
  return error;
}

/** Let a caller stop waiting on an auth operation that does not accept a signal. */
function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal | null): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortError(signal));

  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

/** Bound an auth call that does not accept a signal so it cannot pin refreshInFlight forever. */
function withDeadline<T>(promise: Promise<T>, ms: number, fallback: () => T): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => resolve(fallback()), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function refreshOnce(signal?: AbortSignal | null): Promise<RefreshResult> {
  if (!refreshInFlight) {
    const pending = withDeadline<RefreshResult>(
      supabase.auth
        .refreshSession()
        .then(({ data, error }) => {
          if (!error && data.session) return { ok: true } as const;
          if (isAuthRetryableFetchError(error)) return { ok: false, sessionLost: false } as const;
          return { ok: false, sessionLost: !data.session } as const;
        })
        .catch(() => ({ ok: false, sessionLost: false }) as const),
      REFRESH_DEADLINE_MS,
      () => ({ ok: false, sessionLost: false }),
    );
    refreshInFlight = pending;

    const clear = () => {
      if (refreshInFlight === pending) refreshInFlight = null;
    };
    void pending.then(clear, clear);
  }

  return raceAbort(refreshInFlight, signal);
}

async function currentSession(signal?: AbortSignal | null) {
  try {
    const { data } = await raceAbort(supabase.auth.getSession(), signal);
    return data.session;
  } catch {
    if (signal?.aborted) throw abortError(signal);
    return null;
  }
}

async function bearer(expectedUserId: string, signal?: AbortSignal | null): Promise<string> {
  const session = await currentSession(signal);
  if (!session) throw new ApiClientError('UNAUTHENTICATED', 'No active session');
  if (session.user.id !== expectedUserId) {
    throw new ApiClientError('UNAUTHENTICATED', 'Session changed');
  }
  return session.access_token;
}

async function raw(
  path: string,
  init: RequestInit,
  expectedUserId: string,
): Promise<HttpResult> {
  return httpFetch(`${BASE}${path}`, {
    ...init,
    headers: {
      ...init.headers,
      Authorization: `Bearer ${await bearer(expectedUserId, init.signal)}`,
      'Content-Type': 'application/json',
    },
  });
}

function isApiErrorCode(value: string | undefined): value is ApiErrorCode {
  return value !== undefined && (ERROR_CODES as readonly string[]).includes(value);
}

function isAbort(error: unknown, signal?: AbortSignal | null): boolean {
  if (signal?.aborted) return true;
  return error instanceof Error && error.name === 'AbortError';
}

function networkError(error: unknown): ApiClientError {
  return error instanceof ApiClientError
    ? error
    : new ApiClientError('NETWORK', 'Network request failed');
}

function throwIfAborted(signal?: AbortSignal | null): void {
  if (!signal?.aborted) return;
  throw abortError(signal);
}

function parseJson(text: string, status?: number): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new ApiClientError('INVALID_RESPONSE', 'Invalid response body', status);
  }
}

function readError(text: string): { code?: string; message?: string } {
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    return {};
  }
  if (typeof value !== 'object' || value === null) return {};

  const error = (value as { error?: unknown }).error;
  if (typeof error !== 'object' || error === null) return {};

  const { code, message } = error as { code?: unknown; message?: unknown };
  return {
    ...(typeof code === 'string' ? { code } : {}),
    ...(typeof message === 'string' ? { message } : {}),
  };
}

function parseSuccess<T>(schema: SuccessSchema<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new ApiClientError('INVALID_RESPONSE', 'Unexpected response from the server');
  }
  return parsed.data;
}

function parseListItemsResponse(value: unknown): ListItemsResponse {
  if (typeof value !== 'object' || value === null) {
    throw new ApiClientError('INVALID_RESPONSE', 'Unexpected response from the server');
  }

  const record = value as { items?: unknown; hasMore?: unknown; nextCursor?: unknown };
  const { items, hasMore, nextCursor } = record;
  if (
    !Array.isArray(items) ||
    typeof hasMore !== 'boolean' ||
    (nextCursor !== null && typeof nextCursor !== 'string')
  ) {
    throw new ApiClientError('INVALID_RESPONSE', 'Unexpected response from the server');
  }

  return {
    items: items.map((item) => parseSuccess(savedItemSchema, item)),
    hasMore,
    nextCursor,
  };
}

async function signOutLocally(): Promise<void> {
  try {
    await supabase.auth.signOut({ scope: 'local' });
  } catch (error) {
    console.warn('[api] local sign-out failed:', error instanceof Error ? error.message : error);
  }
}

export async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  throwIfAborted(init.signal);

  const session = await currentSession(init.signal);
  if (!session) throw new ApiClientError('UNAUTHENTICATED', 'No active session');
  const userId = session.user.id;

  let response: HttpResult;
  try {
    response = await raw(path, init, userId);
  } catch (error) {
    if (isAbort(error, init.signal)) throw error;
    throw networkError(error);
  }

  if (response.status === 401) {
    // A cancelled or account-switched request must not refresh or replay.
    throwIfAborted(init.signal);
    const refresh = await refreshOnce(init.signal);
    throwIfAborted(init.signal);

    if (refresh.ok) {
      try {
        response = await raw(path, init, userId);
      } catch (error) {
        if (isAbort(error, init.signal)) throw error;
        throw networkError(error);
      }
    } else if (refresh.sessionLost) {
      throw new ApiClientError('UNAUTHENTICATED', 'Session expired', 401);
    } else {
      throw new ApiClientError('NETWORK', 'Session refresh failed', 401);
    }
  }

  if (response.status === 401) {
    const latest = await currentSession(init.signal);
    throwIfAborted(init.signal);
    if (latest?.user.id === userId) await signOutLocally();
    throw new ApiClientError('UNAUTHENTICATED', 'Session expired', 401);
  }

  if (response.status < 200 || response.status >= 300) {
    const body = readError(response.text);
    const code = isApiErrorCode(body.code) ? body.code : 'INTERNAL';
    throw new ApiClientError(code, body.message ?? 'Request failed', response.status);
  }

  return parseJson(response.text, response.status) as T;
}

export async function listItems(signal?: AbortSignal): Promise<ListItemsResponse> {
  const body = await apiFetch<unknown>('/api/items', { signal });
  return parseListItemsResponse(body);
}

/** POST /api/capture. The URL is validated by the server; a 202 only means it was queued. */
export async function submitCapture(
  request: CaptureRequest,
  signal?: AbortSignal,
): Promise<CaptureResponse> {
  const body = await apiFetch<unknown>('/api/capture', {
    method: 'POST',
    body: JSON.stringify(request),
    signal,
  });
  return parseSuccess(captureResponseSchema, body);
}

/** GET /api/items/:id — the only source of per-item fields and transcript segments. */
export async function getItemDetail(
  id: Uuid,
  signal?: AbortSignal,
): Promise<ItemDetailResponse> {
  const body = await apiFetch<unknown>(`/api/items/${encodeURIComponent(id)}`, { signal });
  return parseSuccess(itemDetailResponseSchema, body);
}

/** DELETE /api/items/:id — the server removes the row and its stored thumbnail/frames. */
export async function deleteItem(id: Uuid, signal?: AbortSignal): Promise<void> {
  await apiFetch<unknown>(`/api/items/${encodeURIComponent(id)}`, { method: 'DELETE', signal });
}

const THUMBNAIL_TTL_SECONDS = 300;

/**
 * Mint a short-lived URL for the owner's committed private thumbnail. The key
 * is canonical, never supplied by the server row; the Storage RLS policy
 * refuses anything without a committed manifest.
 */
export async function getItemThumbnailUrl(
  itemId: Uuid,
  ownerId: Uuid,
  signal?: AbortSignal,
): Promise<string | null> {
  if (!uuidSchema.safeParse(itemId).success || !uuidSchema.safeParse(ownerId).success) {
    return null;
  }

  throwIfAborted(signal);
  const session = await currentSession(signal);
  throwIfAborted(signal);
  if (!session || session.user.id !== ownerId) return null;

  try {
    const result = await raceAbort(
      supabase.storage
        .from('capture-media')
        .createSignedUrl(`${ownerId}/${itemId}/thumbnail.jpg`, THUMBNAIL_TTL_SECONDS),
      signal,
    );
    if (result.error || !result.data?.signedUrl) return null;
    return result.data.signedUrl;
  } catch (error) {
    if (isAbort(error, signal)) throw error;
    return null;
  }
}
