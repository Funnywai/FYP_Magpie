type Fetch = typeof fetch;
type FetchInput = Parameters<Fetch>[0];
type FetchInit = Parameters<Fetch>[1];

const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504]);
const IDEMPOTENT_METHODS = new Set(['GET', 'HEAD']);

/** A response whose body has already been read inside the attempt deadline. */
export interface HttpResult {
  status: number;
  text: string;
}

/** Cancellation from the caller's signal; never a network failure. */
export class HttpAbortError extends Error {
  constructor() {
    super('Request aborted');
    this.name = 'AbortError';
  }
}

function abortReason(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error ? reason : new HttpAbortError();
}

function requestMethod(input: FetchInput, init?: FetchInit): string {
  if (init?.method) return init.method.toUpperCase();
  return input instanceof Request ? input.method.toUpperCase() : 'GET';
}

function requestUrl(input: FetchInput): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function displayUrl(url: string): string {
  return url.split('?')[0] ?? url;
}

/** A backoff wait that the caller can cancel instead of keeping a dead request alive. */
function wait(ms: number, signal?: AbortSignal | null): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!signal) {
      setTimeout(resolve, ms);
      return;
    }
    if (signal.aborted) {
      reject(abortReason(signal));
      return;
    }

    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortReason(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** Free the socket where the runtime allows it; a text() consumer may hold the lock. */
function disposeBody(response: Response): void {
  try {
    const cancelled = response.body?.cancel();
    if (cancelled) void cancelled.catch(() => undefined);
  } catch {
    // The body is already locked by text(); the aborted request disposes it.
  }
}

/**
 * Read the body while the attempt deadline and caller signal are still armed.
 * `response.text()` alone cannot be cancelled on every runtime, so the read is
 * raced against the abort signal: whichever settles first ends the attempt.
 * The stream cancel frees the socket where the runtime supports it, and the
 * text() rejection is always observed so an abandoned read stays harmless.
 */
async function readText(
  response: Response,
  signal: AbortSignal,
  timedOut: () => boolean,
): Promise<string> {
  const failure = (): Error =>
    timedOut() ? new Error('HTTP timeout') : abortReason(signal);

  // An abort before the read starts must not wait for a body that never arrives.
  if (signal.aborted) {
    disposeBody(response);
    throw failure();
  }

  let onAbort: (() => void) | null = null;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      disposeBody(response);
      reject(failure());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  });

  try {
    return await Promise.race([response.text(), aborted]);
  } catch (error) {
    if (timedOut() || signal.aborted) throw failure();
    throw error;
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

export interface HttpOptions {
  fetchImpl?: Fetch;
  timeoutMs?: number;
  retries?: number;
  baseDelayMs?: number;
}

export function createHttpFetch(
  options: HttpOptions = {},
): (input: FetchInput, init?: FetchInit) => Promise<HttpResult> {
  const fetchImpl = options.fetchImpl;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const retries = options.retries ?? 2;
  const baseDelayMs = options.baseDelayMs ?? 200;

  return async (input, init) => {
    const method = requestMethod(input, init);
    const url = requestUrl(input);
    const logUrl = displayUrl(url);
    const attempts = IDEMPOTENT_METHODS.has(method) ? retries + 1 : 1;
    const callerSignal = init?.signal;

    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      // A cancelled caller never opens another connection.
      if (callerSignal?.aborted) throw abortReason(callerSignal);

      const controller = new AbortController();
      let timedOut = false;
      const onCallerAbort = () => controller.abort();
      callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);
      const startedAt = Date.now();

      try {
        const response = await (fetchImpl ?? fetch)(input, { ...init, signal: controller.signal });

        if (attempt < attempts && RETRYABLE_STATUS.has(response.status)) {
          console.info(
            `[api] ${method} ${logUrl} -> ${response.status} (${Date.now() - startedAt}ms, attempt ${attempt}/${attempts})`,
          );
          clearTimeout(timer);
          // The retry discards this body; never wait for it.
          await response.body?.cancel().catch(() => undefined);
          await wait(baseDelayMs * 2 ** (attempt - 1), callerSignal);
          continue;
        }

        const text = await readText(response, controller.signal, () => timedOut);
        console.info(
          `[api] ${method} ${logUrl} -> ${response.status} (${Date.now() - startedAt}ms, attempt ${attempt}/${attempts})`,
        );
        return { status: response.status, text };
      } catch (error) {
        console.warn(
          `[api] ${method} ${logUrl} failed after ${Date.now() - startedAt}ms (attempt ${attempt}/${attempts}): ${
            error instanceof Error ? error.message : 'unknown error'
          }`,
        );
        if (timedOut) throw new Error('HTTP timeout');
        if (callerSignal?.aborted) throw abortReason(callerSignal);
        if (attempt === attempts) throw error;
        clearTimeout(timer);
        await wait(baseDelayMs * 2 ** (attempt - 1), callerSignal);
      } finally {
        clearTimeout(timer);
        callerSignal?.removeEventListener('abort', onCallerAbort);
      }
    }

    throw new Error('HTTP request failed');
  };
}

export const httpFetch = createHttpFetch();
