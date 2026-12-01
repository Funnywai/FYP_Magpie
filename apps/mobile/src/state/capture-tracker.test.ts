import type { ItemDetailResponse, ItemStatus } from '@magpie/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiClientError } from '../lib/api-error';
import { CaptureTracker, CAPTURE_POLL_INTERVAL_MS, type CaptureTrackerOptions } from './capture-tracker';

// `capture-poll` re-exports `isTerminalStatus` but statically imports `../lib/api`,
// which pulls React Native into the Node test runner. The tracker never calls it.
vi.mock('../lib/api', () => ({ getItemDetail: vi.fn() }));

const ID_A = '7f3c1a2e-0000-4000-8000-000000000001';
const ID_B = '7f3c1a2e-0000-4000-8000-000000000002';
const CREATED_AT = '2026-11-10T00:00:00.000+00:00';

function snapshot(status: ItemStatus, id = ID_A): ItemDetailResponse {
  return {
    item: {
      id,
      userId: '9a1b2c3d-0000-4000-8000-000000000002',
      sourceUrl: 'https://www.instagram.com/reel/abc/',
      sourcePlatform: 'instagram',
      contentType: 'place',
      title: 'Test item',
      caption: null,
      highlights: [],
      labels: [],
      status,
      transcriptStatus: 'pending',
      createdAt: CREATED_AT,
      updatedAt: CREATED_AT,
      statusReason: null,
      captureState: null,
    },
    fields: [],
    transcript: [],
  };
}

function makeTracker(
  read: (id: string, signal: AbortSignal) => Promise<ItemDetailResponse>,
  options: Partial<Pick<CaptureTrackerOptions, 'now' | 'intervalMs' | 'backoffMs'>> = {},
) {
  const snapshots: ItemDetailResponse[] = [];
  const removed: string[] = [];
  const tracker = new CaptureTracker({
    read,
    onSnapshot: (value) => snapshots.push(value),
    onRemoved: (id) => removed.push(id),
    ...options,
  });
  return { tracker, snapshots, removed };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('CaptureTracker', () => {
  it('polls a tracked item until terminal, then stops', async () => {
    const read = vi
      .fn<(id: string, signal: AbortSignal) => Promise<ItemDetailResponse>>()
      .mockResolvedValueOnce(snapshot('processing'))
      .mockResolvedValueOnce(snapshot('done'));
    const { tracker, snapshots } = makeTracker(read);

    tracker.setActive(true);
    tracker.track(ID_A);
    await vi.advanceTimersByTimeAsync(0);

    expect(read).toHaveBeenCalledTimes(1);
    expect(snapshots[0]?.item.status).toBe('processing');
    expect(tracker.get(ID_A).pending).toBe(true);

    await vi.advanceTimersByTimeAsync(CAPTURE_POLL_INTERVAL_MS);
    expect(read).toHaveBeenCalledTimes(2);
    expect(tracker.get(ID_A).pending).toBe(false);
    expect(tracker.get(ID_A).snapshot?.item.status).toBe('done');

    await vi.advanceTimersByTimeAsync(30_000);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('polls multiple pending items in one tick', async () => {
    const read = vi
      .fn<(id: string, signal: AbortSignal) => Promise<ItemDetailResponse>>()
      .mockImplementation((id) => Promise.resolve(snapshot('processing', id)));
    const { tracker } = makeTracker(read);

    tracker.setActive(true);
    tracker.track(ID_A);
    tracker.track(ID_B);
    await vi.advanceTimersByTimeAsync(0);

    expect(read).toHaveBeenCalledTimes(2);
    expect(new Set(read.mock.calls.map((call) => call[0]))).toEqual(new Set([ID_A, ID_B]));
  });

  it('stops and aborts the in-flight read when the app becomes inactive', async () => {
    let rejectRead: ((reason: unknown) => void) | null = null;
    const read = vi.fn(
      (_id: string, signal: AbortSignal) =>
        new Promise<ItemDetailResponse>((_resolve, reject) => {
          rejectRead = reject;
          signal.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    );
    const { tracker, snapshots } = makeTracker(read);

    tracker.setActive(true);
    tracker.track(ID_A);
    await vi.advanceTimersByTimeAsync(0);
    const signal = read.mock.calls[0]?.[1];
    tracker.setActive(false);
    await vi.advanceTimersByTimeAsync(0);

    expect(signal?.aborted).toBe(true);
    expect(snapshots).toHaveLength(0);
    expect(tracker.get(ID_A).pending).toBe(true);
    expect(rejectRead).not.toBeNull();
  });

  it('retries with backoff and resets the backoff after success', async () => {
    const read = vi
      .fn<(id: string, signal: AbortSignal) => Promise<ItemDetailResponse>>()
      .mockRejectedValueOnce(new Error('network'))
      .mockResolvedValueOnce(snapshot('processing'))
      .mockResolvedValueOnce(snapshot('done'));
    const { tracker } = makeTracker(read, { backoffMs: [5_000] });

    tracker.setActive(true);
    tracker.track(ID_A);
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(1);
    expect(tracker.get(ID_A).failures).toBe(1);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(read).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(read).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(read).toHaveBeenCalledTimes(2);
    expect(tracker.get(ID_A).failures).toBe(0);
    expect(tracker.get(ID_A).pending).toBe(true);
    expect(tracker.get(ID_A).snapshot?.item.status).toBe('processing');

    await vi.advanceTimersByTimeAsync(2_000);
    expect(read).toHaveBeenCalledTimes(3);
    expect(tracker.get(ID_A).pending).toBe(false);
    expect(tracker.get(ID_A).snapshot?.item.status).toBe('done');
  });

  it('notifies subscribers when a read fails so the detail can offer recovery', async () => {
    const read = vi
      .fn<(id: string, signal: AbortSignal) => Promise<ItemDetailResponse>>()
      .mockRejectedValueOnce(new Error('network'))
      .mockResolvedValueOnce(snapshot('processing'));
    const { tracker } = makeTracker(read, { backoffMs: [5_000] });
    const listener = vi.fn();
    const unsubscribe = tracker.subscribe(ID_A, listener);

    tracker.setActive(true);
    tracker.track(ID_A);
    listener.mockClear();
    await vi.advanceTimersByTimeAsync(0);
    unsubscribe();

    expect(listener).toHaveBeenCalled();
    expect(tracker.get(ID_A).failures).toBe(1);
    expect(tracker.get(ID_A).pending).toBe(true);
  });

  it('ignores a read that resolves after the tracker aborts it', async () => {
    let resolveRead: (value: ItemDetailResponse) => void = () => undefined;
    const read = vi.fn(
      () =>
        new Promise<ItemDetailResponse>((resolve) => {
          // Deliberately ignores the abort signal, like a response already in flight.
          resolveRead = resolve;
        }),
    );
    const { tracker, snapshots } = makeTracker(read);

    tracker.setActive(true);
    tracker.track(ID_A);
    await vi.advanceTimersByTimeAsync(0);
    tracker.setActive(false);

    resolveRead(snapshot('processing'));
    await vi.advanceTimersByTimeAsync(0);

    expect(snapshots).toHaveLength(0);
    expect(tracker.get(ID_A).snapshot).toBeNull();
    expect(tracker.get(ID_A).pending).toBe(true);
  });

  it('marks an item removed on 404 and does not keep polling it', async () => {
    const read = vi
      .fn<(id: string, signal: AbortSignal) => Promise<ItemDetailResponse>>()
      .mockRejectedValueOnce(new ApiClientError('NOT_FOUND', 'Item not found', 404));
    const { tracker, removed } = makeTracker(read);

    tracker.setActive(true);
    tracker.track(ID_A);
    await vi.advanceTimersByTimeAsync(0);

    expect(removed).toEqual([ID_A]);
    expect(tracker.get(ID_A).removed).toBe(true);
    expect(tracker.get(ID_A).pending).toBe(false);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('does not overlap ticks while a read is slow', async () => {
    let resolveFirst: ((value: ItemDetailResponse) => void) | undefined;
    const read = vi.fn(
      () =>
        new Promise<ItemDetailResponse>((resolve) => {
          resolveFirst = resolve;
        }),
    );
    const { tracker } = makeTracker(read);

    tracker.setActive(true);
    tracker.track(ID_A);
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(1);

    tracker.track(ID_B);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(read).toHaveBeenCalledTimes(1);

    resolveFirst?.(snapshot('done'));
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(1);

    tracker.dispose();
  });
});
