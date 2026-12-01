import type { ItemDetailResponse, Uuid } from '@magpie/shared';

import { ApiClientError } from '../lib/api-error';
import { isTerminalStatus } from './capture-poll';

export const CAPTURE_POLL_INTERVAL_MS = 2_000;
export const CAPTURE_BACKOFF_MS = [2_000, 4_000, 8_000, 16_000, 30_000] as const;

export type CaptureRead = (itemId: Uuid, signal: AbortSignal) => Promise<ItemDetailResponse>;

export type CaptureEntry = {
  snapshot: ItemDetailResponse | null;
  removed: boolean;
  tracked: boolean;
  pending: boolean;
  failures: number;
  nextAt: number;
};

export type CaptureTrackerOptions = {
  read: CaptureRead;
  onSnapshot: (snapshot: ItemDetailResponse) => void;
  onRemoved: (itemId: Uuid) => void;
  now?: () => number;
  intervalMs?: number;
  backoffMs?: readonly number[];
};

const EMPTY_ENTRY: CaptureEntry = {
  snapshot: null,
  removed: false,
  tracked: false,
  pending: false,
  failures: 0,
  nextAt: 0,
};

function isNotFound(error: unknown): boolean {
  return error instanceof ApiClientError && error.code === 'NOT_FOUND';
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error('aborted'));

  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error('aborted'));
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

export class CaptureTracker {
  private readonly entries = new Map<Uuid, CaptureEntry>();
  private readonly listeners = new Map<Uuid, Set<() => void>>();
  private readonly now: () => number;
  private readonly intervalMs: number;
  private readonly backoffMs: readonly number[];
  private active = false;
  private disposed = false;
  private ticking = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private controller: AbortController | null = null;

  constructor(private readonly options: CaptureTrackerOptions) {
    this.now = options.now ?? (() => Date.now());
    this.intervalMs = options.intervalMs ?? CAPTURE_POLL_INTERVAL_MS;
    this.backoffMs = options.backoffMs ?? CAPTURE_BACKOFF_MS;
  }

  track(itemId: Uuid): void {
    const current = this.entries.get(itemId);
    if (!current) {
      this.entries.set(itemId, {
        ...EMPTY_ENTRY,
        tracked: true,
        pending: true,
        nextAt: this.now(),
      });
    } else if (!current.pending && !current.removed) {
      this.entries.set(itemId, {
        ...current,
        tracked: true,
        pending: true,
        failures: 0,
        nextAt: this.now(),
      });
    } else {
      return;
    }
    this.notify(itemId);
    this.schedule(0);
  }

  get(itemId: Uuid): CaptureEntry {
    return this.entries.get(itemId) ?? EMPTY_ENTRY;
  }

  subscribe(itemId: Uuid, listener: () => void): () => void {
    const listeners = this.listeners.get(itemId) ?? new Set<() => void>();
    listeners.add(listener);
    this.listeners.set(itemId, listeners);
    return () => {
      listeners.delete(listener);
    };
  }

  setActive(active: boolean): void {
    this.active = active;
    if (!active) {
      this.clearTimer();
      this.controller?.abort();
      this.controller = null;
      return;
    }
    this.schedule(0);
  }

  clear(): void {
    this.clearTimer();
    this.controller?.abort();
    this.controller = null;
    this.entries.clear();
    for (const listeners of this.listeners.values()) {
      for (const listener of listeners) listener();
    }
    this.listeners.clear();
  }

  dispose(): void {
    this.disposed = true;
    this.clear();
  }

  private notify(itemId: Uuid): void {
    for (const listener of this.listeners.get(itemId) ?? []) listener();
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private hasPending(): boolean {
    return [...this.entries.values()].some((entry) => entry.pending && !entry.removed);
  }

  private schedule(delay: number): void {
    if (!this.active || this.disposed || !this.hasPending()) {
      this.clearTimer();
      return;
    }
    this.clearTimer();
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.tick();
    }, delay);
  }

  async tick(): Promise<void> {
    if (!this.active || this.disposed || this.ticking) return;

    const due = [...this.entries.entries()].filter(
      ([, entry]) => entry.pending && !entry.removed && entry.nextAt <= this.now(),
    );
    if (due.length === 0) {
      this.schedule(this.intervalMs);
      return;
    }

    this.ticking = true;
    const controller = new AbortController();
    this.controller = controller;

    await Promise.all(
      due.map(async ([itemId, entry]) => {
        try {
          const snapshot = await raceAbort(
            this.options.read(itemId, controller.signal),
            controller.signal,
          );
          if (controller.signal.aborted) return;
          if (snapshot.item.id !== itemId) throw new Error('Capture tracker received a different item');

          entry.snapshot = snapshot;
          entry.failures = 0;
          entry.pending = !isTerminalStatus(snapshot.item.status);
          entry.nextAt = this.now() + this.intervalMs;
          this.options.onSnapshot(snapshot);
          this.notify(itemId);
        } catch (error) {
          if (controller.signal.aborted) return;
          if (isNotFound(error)) {
            entry.removed = true;
            entry.pending = false;
            this.options.onRemoved(itemId);
            this.notify(itemId);
            return;
          }
          entry.failures += 1;
          const index = Math.min(entry.failures - 1, this.backoffMs.length - 1);
          entry.nextAt = this.now() + (this.backoffMs[index] ?? this.intervalMs);
          this.notify(itemId);
        }
      }),
    );

    this.ticking = false;
    this.controller = null;
    this.schedule(this.intervalMs);
  }
}
