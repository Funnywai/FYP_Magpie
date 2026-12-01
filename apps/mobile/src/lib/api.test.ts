import { AuthApiError, AuthRetryableFetchError } from '@supabase/supabase-js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const getSession = vi.fn();
const refreshSession = vi.fn();
const signOut = vi.fn();
const createSignedUrl = vi.fn();
const storageFrom = vi.fn(() => ({ createSignedUrl }));

vi.mock('./supabase', () => ({
  supabase: {
    auth: { getSession, refreshSession, signOut },
    storage: { from: storageFrom },
  },
}));

const { apiFetch, getItemDetail, getItemThumbnailUrl, listItems, submitCapture } =
  await import('./api');

const SESSION_A = { access_token: 'token-1', user: { id: 'user-a' } };
const SESSION_A2 = { access_token: 'token-2', user: { id: 'user-a' } };
const SESSION_B = { access_token: 'token-b', user: { id: 'user-b' } };

const ITEM_ID = '7f3c1a2e-0000-4000-8000-000000000001';
const USER_ID = '9a1b2c3d-0000-4000-8000-000000000002';
const FIELD_ID = '1d2e3f40-0000-4000-8000-000000000003';
const SEGMENT_ID = '2e3f4051-0000-4000-8000-000000000004';
const CREATED_AT = '2026-11-10T00:00:00.000+00:00';

const savedItem = {
  id: ITEM_ID,
  userId: USER_ID,
  sourceUrl: 'https://www.instagram.com/reel/abc/',
  sourcePlatform: 'instagram',
  contentType: 'place',
  title: 'TST Omakase',
  caption: 'caption',
  highlights: [],
  labels: [],
  status: 'done',
  transcriptStatus: 'processed',
  createdAt: CREATED_AT,
  updatedAt: CREATED_AT,
  statusReason: null,
  captureState: null,
} as const;

const detail = {
  item: savedItem,
  fields: [
    {
      id: FIELD_ID,
      itemId: ITEM_ID,
      fieldName: 'name',
      fieldValue: 'TST Omakase',
      confidence: 0.9,
      evidenceSource: 'ocr',
      evidenceRef: '0:03',
      verified: false,
      userCorrected: false,
      createdAt: CREATED_AT,
      updatedAt: CREATED_AT,
    },
  ],
  transcript: [
    {
      id: SEGMENT_ID,
      itemId: ITEM_ID,
      startSeconds: 1,
      endSeconds: 2,
      text: 'hello',
      language: 'en',
      createdAt: CREATED_AT,
      updatedAt: CREATED_AT,
    },
  ],
} as const;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

function unauthorized(): Response {
  return json({ error: { code: 'UNAUTHENTICATED', message: 'expired' } }, 401);
}

function session(value: { access_token: string; user: { id: string } } | null) {
  return { data: { success: true, session: value } };
}

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn());
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  getSession.mockResolvedValue(session(SESSION_A));
  refreshSession.mockResolvedValue({ data: { session: SESSION_A2 }, error: null });
  signOut.mockResolvedValue({ error: null });
  createSignedUrl.mockResolvedValue({
    data: { signedUrl: 'https://signed.test/thumb' },
    error: null,
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('apiFetch', () => {
  it('sends the signed-in user token', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(json({ items: [], nextCursor: null }));

    await expect(apiFetch('/api/items')).resolves.toEqual({ items: [], nextCursor: null });

    const [, init] = vi.mocked(fetch).mock.calls[0]!;
    expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer token-1');
  });

  it('refreshes once and retries with the new token', async () => {
    getSession
      .mockResolvedValueOnce(session(SESSION_A))
      .mockResolvedValueOnce(session(SESSION_A))
      .mockResolvedValueOnce(session(SESSION_A2));
    vi.mocked(fetch).mockResolvedValueOnce(unauthorized()).mockResolvedValueOnce(json({ ok: true }));

    await expect(apiFetch('/api/items')).resolves.toEqual({ ok: true });

    expect(refreshSession).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(2);
    const [, retry] = vi.mocked(fetch).mock.calls[1]!;
    expect((retry?.headers as Record<string, string>).Authorization).toBe('Bearer token-2');
  });

  it('signs out locally when the retry is still 401', async () => {
    getSession
      .mockResolvedValueOnce(session(SESSION_A))
      .mockResolvedValueOnce(session(SESSION_A))
      .mockResolvedValueOnce(session(SESSION_A2))
      .mockResolvedValueOnce(session(SESSION_A2));
    vi.mocked(fetch).mockResolvedValueOnce(unauthorized()).mockResolvedValueOnce(unauthorized());

    await expect(apiFetch('/api/items')).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });

    expect(signOut).toHaveBeenCalledWith({ scope: 'local' });
  });

  it('rejects without a session before making a request', async () => {
    getSession.mockResolvedValue(session(null));

    await expect(apiFetch('/api/items')).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('does not sign out on a retryable refresh failure', async () => {
    getSession.mockResolvedValueOnce(session(SESSION_A)).mockResolvedValueOnce(session(SESSION_A));
    refreshSession.mockResolvedValueOnce({
      data: { session: null },
      error: new AuthRetryableFetchError('network', 0),
    });
    vi.mocked(fetch).mockResolvedValueOnce(unauthorized());

    await expect(apiFetch('/api/items')).rejects.toMatchObject({ code: 'NETWORK' });
    expect(signOut).not.toHaveBeenCalled();
  });

  it('rejects when the refresh reports a lost session', async () => {
    getSession.mockResolvedValueOnce(session(SESSION_A)).mockResolvedValueOnce(session(SESSION_A));
    refreshSession.mockResolvedValueOnce({
      data: { session: null },
      error: new AuthApiError('invalid refresh token', 400, 'invalid_grant'),
    });
    vi.mocked(fetch).mockResolvedValueOnce(unauthorized());

    await expect(apiFetch('/api/items')).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    expect(signOut).not.toHaveBeenCalled();
  });

  it('does not retry with a different user session', async () => {
    getSession
      .mockResolvedValueOnce(session(SESSION_A))
      .mockResolvedValueOnce(session(SESSION_A))
      .mockResolvedValueOnce(session(SESSION_B));
    vi.mocked(fetch).mockResolvedValueOnce(unauthorized());

    await expect(apiFetch('/api/items')).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(signOut).not.toHaveBeenCalled();
  });

  it('surfaces a network failure as NETWORK', async () => {
    vi.mocked(fetch).mockRejectedValue(new TypeError('Network request failed'));

    await expect(apiFetch('/api/items')).rejects.toMatchObject({ code: 'NETWORK' });
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(signOut).not.toHaveBeenCalled();
  });

  it('maps an unknown error body to INTERNAL and keeps the status', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(json({}, 400));

    await expect(apiFetch('/api/items')).rejects.toMatchObject({
      code: 'INTERNAL',
      status: 400,
    });
  });

  it('does not refresh or sign out when auth is temporarily unavailable', async () => {
    // Each GET attempt needs its own Response because the wrapper consumes the body.
    vi.mocked(fetch).mockImplementation(() =>
      Promise.resolve(
        json(
          { error: { code: 'INTERNAL', message: 'Authentication temporarily unavailable' } },
          503,
        ),
      ),
    );

    await expect(apiFetch('/api/items')).rejects.toMatchObject({
      code: 'INTERNAL',
      status: 503,
      message: 'Authentication temporarily unavailable',
      authUnavailable: true,
    });
    expect(refreshSession).not.toHaveBeenCalled();
    expect(signOut).not.toHaveBeenCalled();
  });

  it('does not replay a request aborted while the session refresh is in flight', async () => {
    getSession.mockResolvedValue(session(SESSION_A));
    let resolveRefresh: (value: unknown) => void = () => {};
    refreshSession.mockReturnValue(
      new Promise((resolve) => {
        resolveRefresh = resolve;
      }),
    );
    vi.mocked(fetch).mockResolvedValueOnce(unauthorized());
    const controller = new AbortController();

    const pending = apiFetch('/api/items', { signal: controller.signal });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    controller.abort();
    resolveRefresh({ data: { session: SESSION_A2 }, error: null });

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(signOut).not.toHaveBeenCalled();
  });

  it('does not pin later refreshes to a refresh that never settles', async () => {
    vi.useFakeTimers();
    try {
      getSession.mockResolvedValue(session(SESSION_A));
      refreshSession.mockReturnValueOnce(new Promise(() => {}));
      vi.mocked(fetch).mockResolvedValue(unauthorized());

      const first = apiFetch('/api/items');
      const firstResult = expect(first).rejects.toMatchObject({ code: 'NETWORK', status: 401 });
      await vi.advanceTimersByTimeAsync(10_000);
      await firstResult;
      expect(refreshSession).toHaveBeenCalledTimes(1);

      refreshSession.mockResolvedValueOnce({ data: { session: SESSION_A2 }, error: null });
      vi.mocked(fetch)
        .mockResolvedValueOnce(unauthorized())
        .mockResolvedValueOnce(json({ ok: true }));

      const second = apiFetch('/api/items');
      await vi.advanceTimersByTimeAsync(0);

      await expect(second).resolves.toEqual({ ok: true });
      expect(refreshSession).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('submitCapture', () => {
  it('posts the exact body to the capture endpoint with the bearer token', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(json({ itemId: ITEM_ID, status: 'queued' }, 202));

    await expect(submitCapture({ url: 'https://example.test/reel/1' })).resolves.toEqual({
      itemId: ITEM_ID,
      status: 'queued',
    });

    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = vi.mocked(fetch).mock.calls[0]!;
    expect(url).toBe('http://localhost:8787/api/capture');
    expect(init?.method).toBe('POST');
    expect(init?.body).toBe('{"url":"https://example.test/reel/1"}');
    const headers = init?.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer token-1');
    expect(headers['Content-Type']).toBe('application/json');
  });

  it('serializes the persisted submission id', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(json({ itemId: ITEM_ID, status: 'queued' }, 202));

    await submitCapture({
      url: 'https://example.test/reel/1',
      submissionId: '55555555-5555-4555-8555-555555555555',
    });

    const [, init] = vi.mocked(fetch).mock.calls[0]!;
    expect(init?.body).toBe(
      '{"url":"https://example.test/reel/1","submissionId":"55555555-5555-4555-8555-555555555555"}',
    );
  });

  it('does not retry an ambiguous POST failure', async () => {
    vi.mocked(fetch).mockRejectedValue(new TypeError('Network request failed'));

    await expect(submitCapture({ url: 'https://example.test/reel/1' })).rejects.toMatchObject({
      code: 'NETWORK',
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('returns server validation to the caller with status 400', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      json({ error: { code: 'VALIDATION_FAILED', message: 'A valid HTTP or HTTPS URL is required' } }, 400),
    );

    await expect(submitCapture({ url: 'https://example.test/reel/1' })).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
      status: 400,
    });
  });

  it('keeps a temporary auth-service 503 as a retryable INTERNAL', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      json(
        { error: { code: 'INTERNAL', message: 'Authentication temporarily unavailable' } },
        503,
      ),
    );

    await expect(submitCapture({ url: 'https://example.test/reel/1' })).rejects.toMatchObject({
      code: 'INTERNAL',
      status: 503,
      authUnavailable: true,
    });
    expect(signOut).not.toHaveBeenCalled();
  });

  it('does not mark a generic JSON 503 as safe to retry', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      json({ error: { code: 'INTERNAL', message: 'Service unavailable' } }, 503),
    );

    await expect(submitCapture({ url: 'https://example.test/reel/1' })).rejects.toMatchObject({
      code: 'INTERNAL',
      status: 503,
      authUnavailable: false,
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('does not mark a non-JSON 503 as safe to retry', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response('upstream unavailable', { status: 503 }));

    await expect(submitCapture({ url: 'https://example.test/reel/1' })).rejects.toMatchObject({
      code: 'INTERNAL',
      status: 503,
      message: 'Request failed',
      authUnavailable: false,
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('rejects a success body that does not match the capture schema', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(json({ ok: true }, 202));

    await expect(submitCapture({ url: 'https://example.test/reel/1' })).rejects.toMatchObject({
      code: 'INVALID_RESPONSE',
    });
  });

  it('rejects malformed JSON on a success status', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response('not json', { status: 202 }));

    await expect(submitCapture({ url: 'https://example.test/reel/1' })).rejects.toMatchObject({
      code: 'INVALID_RESPONSE',
      status: 202,
    });
  });
});

describe('getItemThumbnailUrl', () => {
  const SESSION_THUMB = { access_token: 'token-t', user: { id: USER_ID } };

  it('signs the canonical owner/item thumbnail with a short ttl', async () => {
    getSession.mockResolvedValue(session(SESSION_THUMB));

    await expect(getItemThumbnailUrl(ITEM_ID, USER_ID)).resolves.toBe(
      'https://signed.test/thumb',
    );
    expect(storageFrom).toHaveBeenCalledWith('capture-media');
    expect(createSignedUrl).toHaveBeenCalledWith(`${USER_ID}/${ITEM_ID}/thumbnail.jpg`, 300);
  });

  it('refuses another account without asking Storage', async () => {
    getSession.mockResolvedValue(session(SESSION_B));

    await expect(getItemThumbnailUrl(ITEM_ID, USER_ID)).resolves.toBeNull();
    expect(createSignedUrl).not.toHaveBeenCalled();
  });

  it('returns null when the thumbnail is missing or refused', async () => {
    getSession.mockResolvedValue(session(SESSION_THUMB));
    createSignedUrl.mockResolvedValueOnce({
      data: null,
      error: { message: 'Object not found' },
    });

    await expect(getItemThumbnailUrl(ITEM_ID, USER_ID)).resolves.toBeNull();
  });

  it('never signs an arbitrary path', async () => {
    getSession.mockResolvedValue(session(SESSION_THUMB));

    await expect(getItemThumbnailUrl('../other', USER_ID)).resolves.toBeNull();
    expect(createSignedUrl).not.toHaveBeenCalled();
  });
});

describe('getItemDetail', () => {
  it('gets the item by id and parses fields and transcript', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(json(detail));

    await expect(getItemDetail(ITEM_ID)).resolves.toEqual(detail);

    const [url] = vi.mocked(fetch).mock.calls[0]!;
    expect(url).toBe(`http://localhost:8787/api/items/${ITEM_ID}`);
  });

  it('reports a missing or foreign item as NOT_FOUND with status 404', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      json({ error: { code: 'NOT_FOUND', message: 'Item not found' } }, 404),
    );

    await expect(getItemDetail(ITEM_ID)).rejects.toMatchObject({
      code: 'NOT_FOUND',
      status: 404,
      message: 'Item not found',
    });
  });

  it('rejects a detail payload with a wrong item status', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      json({ ...detail, item: { ...detail.item, status: 'unknown' } }),
    );

    await expect(getItemDetail(ITEM_ID)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
  });

  it('rejects a detail payload with an invalid field confidence', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      json({ ...detail, fields: [{ ...detail.fields[0], confidence: 42 }] }),
    );

    await expect(getItemDetail(ITEM_ID)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
  });
});

describe('listItems', () => {
  it('returns a schema-validated page', async () => {
    const page = { items: [savedItem], hasMore: true, nextCursor: null };
    vi.mocked(fetch).mockResolvedValueOnce(json(page));

    await expect(listItems()).resolves.toEqual(page);
  });

  it('rejects a page whose item does not match the shared item schema', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      json({ items: [{ id: ITEM_ID }], hasMore: false, nextCursor: null }),
    );

    await expect(listItems()).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
  });

  it('rejects a page with invalid paging fields', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      json({ items: [], hasMore: 'yes', nextCursor: null }),
    );

    await expect(listItems()).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
  });

  it('cancels the in-flight request when the caller aborts', async () => {
    let requestSignal: AbortSignal | undefined;
    vi.mocked(fetch).mockImplementation((_input, init) => {
      requestSignal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        requestSignal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
    });
    const controller = new AbortController();

    const pending = listItems(controller.signal);
    await vi.waitFor(() => expect(requestSignal).toBeDefined());
    controller.abort();

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });
});
