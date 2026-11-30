import type { ItemDetailResponse, ItemStatus } from '@magpie/shared';

import { getItemDetail } from '../lib/api';

/** Delay after a poll settles before the next one starts. */
export const POLL_INTERVAL_MS = 2_000;
/** A tracking run never outlives this, including in-flight reads and retry waits. */
export const POLL_DEADLINE_MS = 5 * 60_000;

const TERMINAL_STATUSES: ReadonlySet<ItemStatus> = new Set(['done', 'needs_media', 'failed']);

export function isTerminalStatus(status: ItemStatus): boolean {
  return TERMINAL_STATUSES.has(status);
}

/** `request_failed` means the client could not read a result, not that capture failed. */
export type CapturePollStopReason = 'timeout' | 'aborted' | 'request_failed';

export type CapturePollResult =
  | { readonly kind: 'terminal'; readonly snapshot: ItemDetailResponse }
  | {
      readonly kind: 'stopped';
      readonly reason: CapturePollStopReason;
      readonly snapshot: ItemDetailResponse | null;
      readonly error: Error | null;
    };

export interface CapturePollOptions {
  readonly deadlineMs?: number;
  readonly intervalMs?: number;
}

function abortReason(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error ? reason : new Error('Request aborted');
}

/** The poll's own clock must settle a read even when the callee ignores its signal. */
function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortReason(signal));

  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortReason(signal));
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

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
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

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error('Capture status check failed');
}

/**
 * Serial, bounded tracking for one capture. The screen owns UI transitions;
 * this loop only emits validated snapshots and one typed final outcome.
 */
export async function pollCapture(
  itemId: string,
  signal: AbortSignal,
  onSnapshot: (snapshot: ItemDetailResponse) => void,
  options: CapturePollOptions = {},
): Promise<CapturePollResult> {
  const deadlineMs = options.deadlineMs ?? POLL_DEADLINE_MS;
  const intervalMs = options.intervalMs ?? POLL_INTERVAL_MS;
  let last: ItemDetailResponse | null = null;
  let deadlineHit = false;
  const run = new AbortController();

  const onCallerAbort = () => run.abort();
  signal.addEventListener('abort', onCallerAbort, { once: true });
  const deadline = setTimeout(() => {
    deadlineHit = true;
    run.abort();
  }, deadlineMs);

  const stopped = (reason: CapturePollStopReason, error: Error | null): CapturePollResult => ({
    kind: 'stopped',
    reason,
    snapshot: last,
    error,
  });

  try {
    for (;;) {
      if (signal.aborted) return stopped('aborted', null);
      if (deadlineHit) return stopped('timeout', null);

      let snapshot: ItemDetailResponse;
      try {
        snapshot = await raceAbort(getItemDetail(itemId, run.signal), run.signal);
      } catch (error) {
        if (signal.aborted) return stopped('aborted', null);
        if (deadlineHit) return stopped('timeout', null);
        return stopped('request_failed', toError(error));
      }

      if (signal.aborted) return stopped('aborted', null);
      if (deadlineHit) return stopped('timeout', null);
      if (snapshot.item.id !== itemId) {
        return stopped('request_failed', new Error('Capture status returned a different item'));
      }

      last = snapshot;
      onSnapshot(snapshot);
      if (isTerminalStatus(snapshot.item.status)) return { kind: 'terminal', snapshot };

      try {
        await wait(intervalMs, run.signal);
      } catch {
        if (signal.aborted) return stopped('aborted', null);
        if (deadlineHit) return stopped('timeout', null);
        return stopped('aborted', null);
      }
    }
  } finally {
    clearTimeout(deadline);
    signal.removeEventListener('abort', onCallerAbort);
    run.abort();
  }
}
