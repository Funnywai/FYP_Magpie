import type { ItemDetailResponse, ItemStatus } from '@magpie/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const getItemDetail = vi.fn();

vi.mock('../lib/api', () => ({ getItemDetail }));

const { POLL_DEADLINE_MS, POLL_INTERVAL_MS, isTerminalStatus, pollCapture } =
  await import('./capture-poll');

const ITEM_ID = '7f3c1a2e-0000-4000-8000-000000000001';
const CREATED_AT = '2026-11-10T00:00:00.000+00:00';

function snapshot(status: ItemStatus, id = ITEM_ID): ItemDetailResponse {
  return {
    item: {
      id,
      userId: '9a1b2c3d-0000-4000-8000-000000000002',
      sourceUrl: 'https://www.instagram.com/reel/abc/',
      sourcePlatform: 'instagram',
      contentType: 'place',
      title: 'TST Omakase',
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

function stalledRead(): Promise<ItemDetailResponse> {
  return new Promise((_resolve, reject) => {
    getItemDetail.mock.calls.at(-1)?.[1]?.addEventListener?.('abort', () => {
      reject(new Error('aborted'));
    });
  });
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('isTerminalStatus', () => {
  it('recognises only the three terminal capture outcomes', () => {
    expect(isTerminalStatus('done')).toBe(true);
    expect(isTerminalStatus('needs_media')).toBe(true);
    expect(isTerminalStatus('failed')).toBe(true);
    expect(isTerminalStatus('queued')).toBe(false);
    expect(isTerminalStatus('processing')).toBe(false);
  });
});

describe('pollCapture', () => {
  it('polls queued, then processing, then returns the terminal snapshot', async () => {
    getItemDetail
      .mockResolvedValueOnce(snapshot('queued'))
      .mockResolvedValueOnce(snapshot('processing'))
      .mockResolvedValueOnce(snapshot('done'));
    const seen: ItemStatus[] = [];

    const pending = pollCapture(ITEM_ID, new AbortController().signal, (value) =>
      seen.push(value.item.status),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toEqual(['queued']);

    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    expect(seen).toEqual(['queued', 'processing']);

    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    const result = await pending;

    expect(seen).toEqual(['queued', 'processing', 'done']);
    expect(result).toMatchObject({ kind: 'terminal', snapshot: { item: { status: 'done' } } });
    expect(getItemDetail).toHaveBeenCalledTimes(3);
    // Every read is for the id the caller was given.
    expect(getItemDetail.mock.calls.every((call) => call[0] === ITEM_ID)).toBe(true);
  });

  it('returns an immediate terminal response without waiting', async () => {
    getItemDetail.mockResolvedValueOnce(snapshot('done'));

    const pending = pollCapture(ITEM_ID, new AbortController().signal, () => {});
    await vi.advanceTimersByTimeAsync(0);

    await expect(pending).resolves.toMatchObject({ kind: 'terminal' });
    expect(getItemDetail).toHaveBeenCalledTimes(1);
  });

  it.each(['done', 'needs_media', 'failed'] as const)(
    'stops on the terminal %s outcome',
    async (status) => {
      getItemDetail.mockResolvedValueOnce(snapshot(status));

      const pending = pollCapture(ITEM_ID, new AbortController().signal, () => {});
      await vi.advanceTimersByTimeAsync(0);
      const result = await pending;

      expect(result).toMatchObject({ kind: 'terminal', snapshot: { item: { status } } });
      expect(getItemDetail).toHaveBeenCalledTimes(1);
    },
  );

  it('never overlaps two status reads', async () => {
    let resolveFirst: (value: ItemDetailResponse) => void = () => {};
    getItemDetail
      .mockImplementationOnce(
        () =>
          new Promise<ItemDetailResponse>((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockResolvedValueOnce(snapshot('done'));

    const pending = pollCapture(ITEM_ID, new AbortController().signal, () => {});
    await vi.advanceTimersByTimeAsync(30_000);
    expect(getItemDetail).toHaveBeenCalledTimes(1);

    resolveFirst(snapshot('queued'));
    await vi.advanceTimersByTimeAsync(0);
    expect(getItemDetail).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    await expect(pending).resolves.toMatchObject({ kind: 'terminal' });
    expect(getItemDetail).toHaveBeenCalledTimes(2);
  });

  it('ends a run at the wall-clock deadline and keeps the last snapshot', async () => {
    getItemDetail.mockResolvedValueOnce(snapshot('processing')).mockImplementationOnce(stalledRead);
    const seen: ItemStatus[] = [];

    const pending = pollCapture(ITEM_ID, new AbortController().signal, (value) =>
      seen.push(value.item.status),
    );
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    await vi.advanceTimersByTimeAsync(POLL_DEADLINE_MS);

    const result = await pending;
    expect(result).toMatchObject({
      kind: 'stopped',
      reason: 'timeout',
      snapshot: { item: { status: 'processing' } },
    });
    expect(seen).toEqual(['processing']);
  });

  it('returns a timeout when a read ignores its signal and never settles', async () => {
    getItemDetail.mockImplementation(() => new Promise<ItemDetailResponse>(() => {}));

    const pending = pollCapture(ITEM_ID, new AbortController().signal, () => {}, {
      deadlineMs: 50,
    });
    await vi.advanceTimersByTimeAsync(50);

    await expect(pending).resolves.toMatchObject({
      kind: 'stopped',
      reason: 'timeout',
      snapshot: null,
    });
    expect(getItemDetail).toHaveBeenCalledTimes(1);
  });

  it('returns aborted while a read that ignores its signal is still in flight', async () => {
    getItemDetail.mockImplementation(() => new Promise<ItemDetailResponse>(() => {}));
    const controller = new AbortController();

    const pending = pollCapture(ITEM_ID, controller.signal, () => {});
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();

    await expect(pending).resolves.toMatchObject({ kind: 'stopped', reason: 'aborted' });
  });

  it('rejects a snapshot for a different item instead of emitting it', async () => {
    getItemDetail.mockResolvedValueOnce(snapshot('done', 'another-item'));
    const seen: ItemDetailResponse[] = [];

    const pending = pollCapture(ITEM_ID, new AbortController().signal, (value) => seen.push(value));
    await vi.advanceTimersByTimeAsync(0);
    const result = await pending;

    expect(result).toMatchObject({ kind: 'stopped', reason: 'request_failed' });
    expect(result.snapshot).toBeNull();
    expect(seen).toEqual([]);
  });

  it('aborts during the delay without another read', async () => {
    getItemDetail.mockResolvedValue(snapshot('queued'));
    const controller = new AbortController();
    const pending = pollCapture(ITEM_ID, controller.signal, () => {});

    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    const result = await pending;

    expect(result).toMatchObject({ kind: 'stopped', reason: 'aborted' });
    expect(getItemDetail).toHaveBeenCalledTimes(1);
  });

  it('reports a read failure without pretending the capture failed', async () => {
    getItemDetail.mockRejectedValueOnce(Object.assign(new Error('network'), { code: 'NETWORK' }));

    const pending = pollCapture(ITEM_ID, new AbortController().signal, () => {});
    await vi.advanceTimersByTimeAsync(0);
    const result = await pending;

    expect(result).toMatchObject({
      kind: 'stopped',
      reason: 'request_failed',
      snapshot: null,
      error: { message: 'network' },
    });
  });

  it('can resume the same id after a read failure', async () => {
    getItemDetail
      .mockRejectedValueOnce(new Error('network'))
      .mockResolvedValueOnce(snapshot('done'));

    const first = pollCapture(ITEM_ID, new AbortController().signal, () => {});
    await vi.advanceTimersByTimeAsync(0);
    await expect(first).resolves.toMatchObject({ kind: 'stopped', reason: 'request_failed' });

    const second = pollCapture(ITEM_ID, new AbortController().signal, () => {});
    await vi.advanceTimersByTimeAsync(0);
    await expect(second).resolves.toMatchObject({ kind: 'terminal' });

    expect(getItemDetail.mock.calls.map((call) => call[0])).toEqual([ITEM_ID, ITEM_ID]);
  });
});
