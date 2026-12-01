import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createHttpFetch } from './http';

function response(status: number, body = '{}'): Response {
  return new Response(status === 204 ? null : body, { status });
}

/** Headers arrive immediately; the body never finishes on its own. */
function stalledResponse(): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start() {
        // Deliberately never enqueue or close.
      },
    }),
    { status: 200 },
  );
}

beforeEach(() => {
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('createHttpFetch', () => {
  it('returns the status and buffered body on the first attempt', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(response(200, '{"ok":true}'));
    const client = createHttpFetch({ fetchImpl, baseDelayMs: 0 });

    const result = await client('https://example.test/resource');

    expect(result).toEqual({ status: 200, text: '{"ok":true}' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('retries a retryable status for a GET', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(response(503))
      .mockResolvedValueOnce(response(200));
    const client = createHttpFetch({ fetchImpl, baseDelayMs: 0 });

    const result = await client('https://example.test/resource');

    expect(result.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('does not retry a 401', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(response(401));
    const client = createHttpFetch({ fetchImpl, baseDelayMs: 0 });

    const result = await client('https://example.test/resource');

    expect(result.status).toBe(401);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('does not retry a non-idempotent request', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(response(503));
    const client = createHttpFetch({ fetchImpl, baseDelayMs: 0 });

    const result = await client('https://example.test/resource', { method: 'POST' });

    expect(result.status).toBe(503);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('does not retry a POST transport failure', async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new TypeError('fetch failed'));
    const client = createHttpFetch({ fetchImpl, retries: 2, baseDelayMs: 0 });

    await expect(
      client('https://example.test/api/capture', { method: 'POST' }),
    ).rejects.toThrow('fetch failed');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('retries network failures up to the configured limit', async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new TypeError('fetch failed'));
    const client = createHttpFetch({ fetchImpl, retries: 1, baseDelayMs: 0 });

    await expect(client('https://example.test/resource')).rejects.toThrow('fetch failed');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('aborts a request that exceeds the timeout before headers', async () => {
    const fetchImpl = vi.fn().mockImplementation(
      (_input: Parameters<typeof fetch>[0], init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(init.signal?.reason);
          });
        }),
    );
    const client = createHttpFetch({ fetchImpl, timeoutMs: 10, retries: 0 });

    await expect(client('https://example.test/resource')).rejects.toThrow('HTTP timeout');
  });

  it('applies the timeout after headers while the body is stalled', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(stalledResponse());
    const client = createHttpFetch({ fetchImpl, timeoutMs: 10, retries: 0 });

    await expect(client('https://example.test/resource')).rejects.toThrow('HTTP timeout');
  });

  it('times out when headers arrive after the deadline and the body never ends', async () => {
    let resolveHeaders: (value: Response) => void = () => {};
    const fetchImpl = vi.fn().mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolveHeaders = resolve;
        }),
    );
    const client = createHttpFetch({ fetchImpl, timeoutMs: 10, retries: 0 });

    const pending = client('https://example.test/resource');
    await new Promise((resolve) => setTimeout(resolve, 20));
    resolveHeaders(stalledResponse());

    await expect(pending).rejects.toThrow('HTTP timeout');
  });

  it('rejects when headers arrive after the caller aborts and the body never ends', async () => {
    let resolveHeaders: (value: Response) => void = () => {};
    const fetchImpl = vi.fn().mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolveHeaders = resolve;
        }),
    );
    const client = createHttpFetch({ fetchImpl, timeoutMs: 10_000, retries: 0 });
    const controller = new AbortController();

    const pending = client('https://example.test/resource', { signal: controller.signal });
    controller.abort();
    resolveHeaders(stalledResponse());

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('cancels a discarded retryable body before retrying', async () => {
    let cancelled = false;
    const first = new Response(
      new ReadableStream<Uint8Array>({
        start() {
          // The body is deliberately never read on this attempt.
        },
        cancel() {
          cancelled = true;
        },
      }),
      { status: 503 },
    );
    const fetchImpl = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(response(200));
    const client = createHttpFetch({ fetchImpl, baseDelayMs: 0 });

    await expect(client('https://example.test/resource')).resolves.toEqual({
      status: 200,
      text: '{}',
    });
    expect(cancelled).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('applies the caller abort after headers while the body is stalled', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(stalledResponse());
    const client = createHttpFetch({ fetchImpl, timeoutMs: 10_000, retries: 0 });
    const controller = new AbortController();

    const pending = client('https://example.test/resource', { signal: controller.signal });
    setTimeout(() => controller.abort(), 10);

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('cancels a retry backoff as soon as the caller aborts', async () => {
    let firstCall: () => void = () => {};
    const called = new Promise<void>((resolve) => {
      firstCall = resolve;
    });
    const fetchImpl = vi.fn().mockImplementation(() => {
      firstCall();
      return Promise.resolve(response(503));
    });
    const client = createHttpFetch({ fetchImpl, baseDelayMs: 100 });
    const controller = new AbortController();

    const pending = client('https://example.test/resource', { signal: controller.signal });
    await called;
    // Let the retryable branch reach the backoff wait.
    await new Promise((resolve) => setTimeout(resolve, 0));
    controller.abort();

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('does not open a connection when the caller signal is already aborted', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(response(200));
    const client = createHttpFetch({ fetchImpl, baseDelayMs: 0 });
    const controller = new AbortController();
    controller.abort();

    await expect(
      client('https://example.test/resource', { signal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('redacts query strings from logs', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(response(200));
    const client = createHttpFetch({ fetchImpl, baseDelayMs: 0 });

    await client('https://example.test/resource?api_key=secret');

    const logged = vi.mocked(console.info).mock.calls.flat().join(' ');
    expect(logged).toContain('https://example.test/resource');
    expect(logged).not.toContain('api_key=secret');
  });

  it('returns a bodyless response without waiting for a body', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(response(204));
    const client = createHttpFetch({ fetchImpl, timeoutMs: 10, retries: 0 });

    await expect(client('https://example.test/resource', { method: 'HEAD' })).resolves.toEqual({
      status: 204,
      text: '',
    });
  });
});
