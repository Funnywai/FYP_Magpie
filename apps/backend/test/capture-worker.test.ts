import { lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

import {
  captureStateSchema,
  type CaptureState,
  type CaptureStep,
  type ContentType,
  type ItemStatus,
  type SavedItem,
  type SourcePlatform,
  type TranscriptStatus,
} from '@magpie/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createInstagramRunCapture } from '../src/capture/instagram.js';
import type { InstagramMediaRunner } from '../src/capture/instagram-media.js';
import type {
  InstagramEmbedDeps,
  PinnedTransport,
  PinnedTransportResponse,
} from '../src/capture/instagram-embed.js';
import {
  CaptureCleanupPending,
  createCaptureWorker,
  defaultRunCapture,
  type CaptureCheckpoint,
  type CaptureCompletionMode,
  type CaptureOutcome,
  type CaptureScanRow,
  type CaptureStore,
  type CaptureTarget,
  type CaptureWorker,
  type ClaimResult,
  type RunCapture,
  type TerminalWrite,
} from '../src/capture/worker.js';

const SAFE_FAILED = 'Capture failed. Try sharing the link again.';

const doneModes: Array<{
  mode: CaptureCompletionMode;
  steps: CaptureStep[];
  transcriptStatus: TranscriptStatus;
}> = [
  { mode: 'caption_only_video', steps: ['caption'], transcriptStatus: 'skipped' },
  { mode: 'caption_only_image', steps: ['caption'], transcriptStatus: 'not_applicable' },
  {
    mode: 'media_with_audio',
    steps: ['caption', 'transcript', 'ocr'],
    transcriptStatus: 'processed',
  },
  { mode: 'media_without_audio', steps: ['caption', 'ocr'], transcriptStatus: 'not_applicable' },
];

interface Row {
  id: string;
  userId: string;
  sourceUrl: string;
  sourcePlatform: SourcePlatform;
  contentType: ContentType;
  title: string | null;
  caption: string | null;
  highlights: unknown[];
  labels: string[];
  status: ItemStatus;
  transcriptStatus: TranscriptStatus;
  createdAt: string;
  updatedAt: string;
  statusReason: string | null;
  captureState: unknown;
}

let clock = 0;

function stamp(): string {
  clock += 1000;
  return new Date(Date.parse('2026-11-22T10:00:00.000Z') + clock).toISOString();
}

function makeRow(overrides: Partial<Row> = {}): Row {
  return {
    id: 'a',
    userId: 'user-1',
    sourceUrl: 'https://www.instagram.com/reel/abc123',
    sourcePlatform: 'instagram',
    contentType: 'media',
    title: null,
    caption: null,
    highlights: [],
    labels: [],
    status: 'queued',
    transcriptStatus: 'pending',
    createdAt: stamp(),
    updatedAt: stamp(),
    statusReason: null,
    captureState: null,
    ...overrides,
  };
}

function savedItem(overrides: Partial<SavedItem> = {}): SavedItem {
  return {
    id: 'a',
    userId: 'user-1',
    sourceUrl: 'https://www.instagram.com/reel/abc123',
    sourcePlatform: 'instagram',
    contentType: 'media',
    title: null,
    caption: null,
    highlights: [],
    labels: [],
    status: 'processing',
    transcriptStatus: 'pending',
    createdAt: '2026-11-22T10:00:00.000Z',
    updatedAt: '2026-11-22T10:00:00.000Z',
    statusReason: null,
    captureState: { completedSteps: [], failureReason: null },
    ...overrides,
  };
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
}

function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class FakeStore implements CaptureStore {
  readonly rows = new Map<string, Row>();
  readonly events: string[] = [];
  scanCalls = 0;
  claimCalls = 0;
  refreshCalls = 0;
  checkpointCalls = 0;
  readonly finishCalls: TerminalWrite[] = [];
  readonly finishInvalidCalls: TerminalWrite[] = [];
  failFinishTimes = 0;
  failClaimTimes = 0;
  failCheckpointTimes = 0;
  beforeClaim: ((row: CaptureScanRow) => void) | null = null;
  beforeRefresh: ((row: CaptureScanRow) => void) | null = null;
  beforeFinish: ((target: CaptureTarget) => void) | null = null;
  beforeCheckpoint: ((item: SavedItem, progress: CaptureCheckpoint) => void) | null = null;

  seed(row: Row): Row {
    this.rows.set(row.id, row);
    return row;
  }

  async scanBatch(afterId: string | null, limit: number): Promise<CaptureScanRow[]> {
    this.scanCalls += 1;
    return [...this.rows.values()]
      .filter((row) => row.status === 'queued' || row.status === 'processing')
      .filter((row) => afterId === null || row.id > afterId)
      .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
      .slice(0, limit)
      .map((row) => ({
        id: row.id,
        userId: row.userId,
        status: row.status as 'queued' | 'processing',
        updatedAt: row.updatedAt,
      }));
  }

  async claimQueued(row: CaptureScanRow): Promise<ClaimResult> {
    this.claimCalls += 1;
    this.events.push(`claim:${row.id}`);
    if (this.failClaimTimes > 0) {
      this.failClaimTimes -= 1;
      throw new Error('claim transport failed');
    }
    this.beforeClaim?.(row);
    const existing = this.rows.get(row.id);
    if (
      !existing ||
      existing.status !== 'queued' ||
      existing.userId !== row.userId ||
      existing.updatedAt !== row.updatedAt
    ) {
      return { kind: 'lost' };
    }
    existing.status = 'processing';
    existing.statusReason = null;
    existing.captureState = { completedSteps: [], failureReason: null };
    existing.updatedAt = stamp();
    return { kind: 'claimed', item: this.toItem(existing) };
  }

  async refreshProcessing(row: CaptureScanRow): Promise<ClaimResult> {
    this.refreshCalls += 1;
    this.events.push(`refresh:${row.id}`);
    this.beforeRefresh?.(row);
    const existing = this.rows.get(row.id);
    if (!existing || existing.status !== 'processing') return { kind: 'lost' };

    let normalized: CaptureState;
    if (existing.captureState === null) {
      normalized = { completedSteps: [], failureReason: null };
    } else {
      const parsed = captureStateSchema.safeParse(existing.captureState);
      if (!parsed.success) {
        return { kind: 'invalid_state', target: this.toTarget(existing) };
      }
      normalized = parsed.data;
    }

    existing.captureState = normalized;
    existing.updatedAt = stamp();
    this.events.push(`refresh-write:${row.id}`);
    return { kind: 'claimed', item: this.toItem(existing) };
  }

  async checkpoint(item: SavedItem, progress: CaptureCheckpoint): Promise<SavedItem | null> {
    this.checkpointCalls += 1;
    this.events.push(`checkpoint:${item.id}`);
    this.beforeCheckpoint?.(item, progress);
    if (this.failCheckpointTimes > 0) {
      this.failCheckpointTimes -= 1;
      throw new Error('checkpoint transport failed');
    }
    const existing = this.rows.get(item.id);
    if (!existing || existing.status !== 'processing' || existing.updatedAt !== item.updatedAt) {
      return null;
    }
    const previous = captureStateSchema.parse(existing.captureState);
    const state: CaptureState = {
      completedSteps: [...progress.completedSteps],
      failureReason: null,
    };
    const used = progress.embedRequestsUsed ?? previous.embedRequestsUsed;
    if (used !== undefined) state.embedRequestsUsed = used;
    const unresolved = progress.embedAttemptUnresolved ?? previous.embedAttemptUnresolved;
    if (unresolved !== undefined) state.embedAttemptUnresolved = unresolved;
    const postPending = progress.embedPostPagePending ?? previous.embedPostPagePending;
    if (postPending !== undefined) state.embedPostPagePending = postPending;
    const transientVideo = progress.igTransientVideo ?? previous.igTransientVideo;
    if (transientVideo !== undefined) state.igTransientVideo = transientVideo;
    existing.captureState = state;
    existing.transcriptStatus = progress.transcriptStatus;
    if (progress.title !== undefined) existing.title = progress.title;
    if (progress.caption !== undefined) existing.caption = progress.caption;
    existing.updatedAt = stamp();
    return this.toItem(existing);
  }

  async finish(target: CaptureTarget, terminal: TerminalWrite): Promise<boolean> {
    this.finishCalls.push(terminal);
    if (this.failFinishTimes > 0) {
      this.failFinishTimes -= 1;
      throw new Error('terminal write failed');
    }
    this.beforeFinish?.(target);
    return this.applyTerminal(target, terminal);
  }

  async finishInvalid(target: CaptureTarget, terminal: TerminalWrite): Promise<boolean> {
    this.finishInvalidCalls.push(terminal);
    this.beforeFinish?.(target);
    return this.applyTerminal(target, terminal);
  }

  row(id: string): Row {
    const found = this.rows.get(id);
    if (!found) throw new Error(`missing row ${id}`);
    return found;
  }

  private applyTerminal(target: CaptureTarget, terminal: TerminalWrite): boolean {
    const existing = this.rows.get(target.id);
    if (!existing || existing.status !== 'processing' || existing.updatedAt !== target.updatedAt) {
      return false;
    }
    existing.status = terminal.status;
    existing.statusReason = terminal.statusReason;
    existing.transcriptStatus = terminal.transcriptStatus;
    existing.captureState = terminal.captureState;
    existing.updatedAt = stamp();
    this.events.push(`finish:${target.id}`);
    return true;
  }

  private toTarget(row: Row): CaptureTarget {
    return { id: row.id, userId: row.userId, updatedAt: row.updatedAt };
  }

  private toItem(row: Row): SavedItem {
    const captureState = captureStateSchema.nullable().parse(row.captureState);
    return {
      id: row.id,
      userId: row.userId,
      sourceUrl: row.sourceUrl,
      sourcePlatform: row.sourcePlatform,
      contentType: row.contentType,
      title: row.title,
      caption: row.caption,
      highlights: row.highlights,
      labels: row.labels,
      status: row.status,
      transcriptStatus: row.transcriptStatus,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      statusReason: row.statusReason,
      captureState,
    };
  }
}

function doneRunner(
  mode: CaptureCompletionMode,
  steps: CaptureStep[],
  transcriptStatus: TranscriptStatus,
): RunCapture {
  const ocrRows = [
    {
      assetType: 'thumbnail' as const,
      storagePath: 'user-1/a/thumbnail.jpg',
      timestampSeconds: null,
      ocrText: null,
    },
  ];

  return async (_item, checkpoint) => {
    if (steps.includes('transcript')) {
      await checkpoint({
        completedSteps: ['caption'],
        transcriptStatus: 'pending',
        igTransientVideo: true,
      });
      await checkpoint({
        completedSteps: ['caption', 'transcript'],
        transcriptStatus: 'processed',
        stage: { stage: 'transcript', rows: [] },
      });
      await checkpoint({
        completedSteps: steps,
        transcriptStatus,
        stage: { stage: 'ocr', rows: ocrRows },
      });
      return { kind: 'done', mode };
    }

    if (steps.includes('ocr')) {
      await checkpoint({
        completedSteps: ['caption'],
        transcriptStatus: 'pending',
        igTransientVideo: true,
      });
      await checkpoint({
        completedSteps: steps,
        transcriptStatus,
        stage: { stage: 'ocr', rows: ocrRows },
      });
      return { kind: 'done', mode };
    }

    await checkpoint({ completedSteps: steps, transcriptStatus });
    return { kind: 'done', mode };
  };
}

let store: FakeStore;

beforeEach(() => {
  clock = 0;
  store = new FakeStore();
});

function makeWorker(runCapture: RunCapture, intervalMs?: number): CaptureWorker {
  return createCaptureWorker({ store, runCapture, intervalMs: intervalMs ?? 1_000_000 });
}

function embedHtml(mediaType: 'GraphImage' | 'GraphVideo' | null, caption: string | null): string {
  const media = mediaType === null ? '' : `<div data-media-type="${mediaType}"></div>`;
  const text =
    caption === null
      ? ''
      : `<script>{"edge_media_to_caption":{"edges":[{"node":{"text":${JSON.stringify(caption)}}}]}}</script>`;
  return `<html><head>${media}</head><body>${text}</body></html>`;
}

function embedResponse(status: number, html = ''): PinnedTransportResponse {
  return { status, headers: {}, body: Readable.from([Buffer.from(html)]) };
}

function embedTransport(responses: PinnedTransportResponse[]): PinnedTransport {
  let index = 0;
  return async () => {
    const response = responses[index];
    index += 1;
    if (!response) throw new Error('unexpected extra embed request');
    return response;
  };
}

function instagramRunner(
  transport: PinnedTransport,
  parsePost?: InstagramEmbedDeps['parsePost'],
): RunCapture {
  return createInstagramRunCapture({
    resolveAddresses: async () => [{ address: '93.184.216.34', family: 4 }],
    transport,
    sleep: async () => undefined,
    parsePost,
    mediaPolicy: 'never',
  });
}

describe('defaultRunCapture', () => {
  it('reports any non-Instagram item as capture_not_implemented', async () => {
    const outcome = await defaultRunCapture(
      savedItem({ sourcePlatform: 'youtube', sourceUrl: 'https://www.instagram.com/reel/abc' }),
      async () => undefined,
    );

    expect(outcome.kind).toBe('failed');
    if (outcome.kind === 'failed') {
      expect(outcome.failureReason).toBe('capture_not_implemented');
    }
  });
});

describe('Instagram caption runner', () => {
  it('captures an image caption as done/not_applicable with one reserved request', async () => {
    store.seed(makeRow({ id: 'a' }));
    const worker = makeWorker(
      instagramRunner(
        embedTransport([embedResponse(200, embedHtml('GraphImage', 'A noodle bowl'))]),
      ),
    );

    worker.wake();
    await worker.drain();

    const row = store.row('a');
    expect(row.status).toBe('done');
    expect(row.statusReason).toBeNull();
    expect(row.transcriptStatus).toBe('not_applicable');
    expect(row.caption).toBe('A noodle bowl');
    expect(row.captureState).toEqual({
      completedSteps: ['caption'],
      failureReason: null,
      embedRequestsUsed: 1,
    });
  });

  it('captures a video caption as done/skipped', async () => {
    store.seed(makeRow({ id: 'a' }));
    const worker = makeWorker(
      instagramRunner(
        embedTransport([embedResponse(200, embedHtml('GraphVideo', 'A reel caption'))]),
      ),
    );

    worker.wake();
    await worker.drain();

    const row = store.row('a');
    expect(row.status).toBe('done');
    expect(row.transcriptStatus).toBe('skipped');
    expect(row.caption).toBe('A reel caption');
    expect(row.captureState).toEqual({
      completedSteps: ['caption'],
      failureReason: null,
      embedRequestsUsed: 1,
    });
  });

  it('captures a post-page fallback caption after an embed shell', async () => {
    store.seed(makeRow({ id: 'a' }));
    const worker = makeWorker(
      instagramRunner(
        embedTransport([
          embedResponse(200, embedHtml(null, null)),
          embedResponse(200, '<html>post</html>'),
        ]),
        () => ({
          caption: 'Fallback caption',
          mediaType: 'GraphVideo',
          carousel: false,
          videoUrl: null,
        }),
      ),
    );

    worker.wake();
    await worker.drain();

    const row = store.row('a');
    expect(row.status).toBe('done');
    expect(row.transcriptStatus).toBe('skipped');
    expect(row.caption).toBe('Fallback caption');
    expect(row.captureState).toEqual({
      completedSteps: ['caption'],
      failureReason: null,
      embedRequestsUsed: 2,
    });
  });

  it('resumes a durably resolved embed shell directly in post mode', async () => {
    store.seed(
      makeRow({
        id: 'a',
        status: 'processing',
        captureState: {
          completedSteps: [],
          failureReason: null,
          embedRequestsUsed: 1,
          embedPostPagePending: true,
        },
      }),
    );
    const paths: string[] = [];
    const transport: PinnedTransport = async (request) => {
      paths.push(request.path);
      return embedResponse(200, '<html>post</html>');
    };
    const worker = makeWorker(
      instagramRunner(transport, () => ({
        caption: 'Resumed caption',
        mediaType: 'GraphVideo',
        carousel: false,
        videoUrl: 'https://scontent.cdninstagram.com/v/resumed.mp4?efg=signed',
      })),
    );

    worker.wake();
    await worker.drain();

    const row = store.row('a');
    expect(paths).toEqual(['/reel/abc123/']);
    expect(row.status).toBe('done');
    expect(row.caption).toBe('Resumed caption');
    expect(row.captureState).toEqual({
      completedSteps: ['caption'],
      failureReason: null,
      embedRequestsUsed: 2,
    });
  });

  it('fails closed when a post-page request was sent but never resolved', async () => {
    store.seed(
      makeRow({
        id: 'a',
        status: 'processing',
        captureState: {
          completedSteps: [],
          failureReason: null,
          embedRequestsUsed: 2,
          embedAttemptUnresolved: true,
          embedPostPagePending: true,
        },
      }),
    );
    let sends = 0;
    const worker = makeWorker(
      instagramRunner(async () => {
        sends += 1;
        return embedResponse(200, '<html>post</html>');
      }),
    );

    worker.wake();
    await worker.drain();

    const row = store.row('a');
    expect(sends).toBe(0);
    expect(row.status).toBe('failed');
    expect(row.captureState).toMatchObject({ failureReason: 'embed_interrupted' });
  });

  it('maps a post-page carousel to a readable unsupported_media_type failure', async () => {
    store.seed(makeRow({ id: 'a' }));
    const worker = makeWorker(
      instagramRunner(
        embedTransport([
          embedResponse(200, embedHtml(null, null)),
          embedResponse(200, '<html>post</html>'),
        ]),
        () => ({ caption: 'Carousel caption', mediaType: null, carousel: true, videoUrl: null }),
      ),
    );

    worker.wake();
    await worker.drain();

    const row = store.row('a');
    expect(row.status).toBe('failed');
    expect(row.statusReason).toBe(
      'This Instagram post type is not supported yet. Share a single image or reel instead.',
    );
    expect(row.captureState).toEqual({
      completedSteps: [],
      failureReason: 'unsupported_media_type',
      embedRequestsUsed: 2,
    });
    expect(row.caption).toBeNull();
  });

  it('maps an unavailable post to a readable terminal failure', async () => {
    store.seed(makeRow({ id: 'a' }));
    const worker = makeWorker(instagramRunner(embedTransport([embedResponse(404)])));

    worker.wake();
    await worker.drain();

    const row = store.row('a');
    expect(row.status).toBe('failed');
    expect(row.statusReason).toBe(
      'Instagram did not make this post available. Check that the link opens publicly and share it again.',
    );
    expect(row.captureState).toEqual({
      completedSteps: [],
      failureReason: 'embed_unavailable',
      embedRequestsUsed: 1,
    });
    expect(row.caption).toBeNull();
  });

  it('maps a missing caption to a readable terminal failure without progress', async () => {
    store.seed(makeRow({ id: 'a' }));
    const worker = makeWorker(
      instagramRunner(embedTransport([embedResponse(200, embedHtml('GraphImage', null))])),
    );

    worker.wake();
    await worker.drain();

    const row = store.row('a');
    expect(row.status).toBe('failed');
    expect(row.statusReason).toBe(
      'Magpie could not read a caption from this Instagram post. Try sharing another public post or reel.',
    );
    expect(row.captureState).toEqual({
      completedSteps: [],
      failureReason: 'caption_missing',
      embedRequestsUsed: 1,
    });
  });

  it('rejects unknown media type evidence instead of guessing from the path', async () => {
    store.seed(makeRow({ id: 'a' }));
    const worker = makeWorker(
      instagramRunner(embedTransport([embedResponse(200, embedHtml(null, 'A caption'))])),
    );

    worker.wake();
    await worker.drain();

    const row = store.row('a');
    expect(row.status).toBe('failed');
    expect(row.captureState).toEqual({
      completedSteps: [],
      failureReason: 'embed_media_type_unsupported',
      embedRequestsUsed: 1,
    });
  });

  it('rejects a valid Instagram URL with no shortcode before any network work', async () => {
    store.seed(makeRow({ id: 'a', sourceUrl: 'https://www.instagram.com/explore/x' }));
    let sends = 0;
    const transport: PinnedTransport = async () => {
      sends += 1;
      return embedResponse(200, embedHtml('GraphImage', 'never'));
    };

    const worker = makeWorker(instagramRunner(transport));
    worker.wake();
    await worker.drain();

    const row = store.row('a');
    expect(row.status).toBe('failed');
    expect(row.captureState).toEqual({ completedSteps: [], failureReason: 'unsupported_url' });
    expect(sends).toBe(0);
  });

  it('leaves non-Instagram platforms on capture_not_implemented', async () => {
    store.seed(
      makeRow({
        id: 'a',
        sourcePlatform: 'youtube',
        sourceUrl: 'https://www.youtube.com/watch?v=abc',
      }),
    );

    const worker = makeWorker(instagramRunner(embedTransport([])));
    worker.wake();
    await worker.drain();

    const row = store.row('a');
    expect(row.status).toBe('failed');
    expect(row.captureState).toEqual({
      completedSteps: [],
      failureReason: 'capture_not_implemented',
    });
  });

  it('resumes from a partial budget, starts at the canonical URL, and preserves the counter', async () => {
    store.seed(
      makeRow({
        id: 'a',
        status: 'processing',
        captureState: {
          completedSteps: [],
          failureReason: null,
          embedRequestsUsed: 1,
          embedAttemptUnresolved: false,
        },
      }),
    );

    const paths: string[] = [];
    const transport: PinnedTransport = async (request) => {
      paths.push(request.path);
      return embedResponse(200, embedHtml('GraphVideo', 'Resumed caption'));
    };

    const worker = makeWorker(instagramRunner(transport));
    worker.wake();
    await worker.drain();

    const row = store.row('a');
    expect(paths).toEqual(['/reel/abc123/embed/captioned/']);
    expect(row.status).toBe('done');
    expect(row.captureState).toEqual({
      completedSteps: ['caption'],
      failureReason: null,
      embedRequestsUsed: 2,
    });
  });

  it('fails closed from an unresolved reservation without DNS or HTTP', async () => {
    store.seed(
      makeRow({
        id: 'a',
        status: 'processing',
        captureState: {
          completedSteps: [],
          failureReason: null,
          embedRequestsUsed: 1,
          embedAttemptUnresolved: true,
        },
      }),
    );

    let sends = 0;
    let lookups = 0;
    const runner = createInstagramRunCapture({
      mediaPolicy: 'never',
      resolveAddresses: async () => {
        lookups += 1;
        return [{ address: '93.184.216.34', family: 4 }];
      },
      transport: async () => {
        sends += 1;
        return embedResponse(200, embedHtml('GraphImage', 'never'));
      },
      sleep: async () => undefined,
    });

    const worker = makeWorker(runner);
    worker.wake();
    await worker.drain();

    const row = store.row('a');
    expect(sends).toBe(0);
    expect(lookups).toBe(0);
    expect(row.status).toBe('failed');
    expect(row.statusReason).toBe(
      'Instagram capture could not finish. Check that the link is public and share it again.',
    );
    expect(row.captureState).toEqual({
      completedSteps: [],
      failureReason: 'embed_interrupted',
      embedRequestsUsed: 1,
    });
  });

  it('does not fetch after a completed caption checkpoint', async () => {
    store.seed(
      makeRow({
        id: 'a',
        status: 'processing',
        caption: 'Saved caption',
        transcriptStatus: 'skipped',
        captureState: {
          completedSteps: ['caption'],
          failureReason: null,
          embedRequestsUsed: 2,
        },
      }),
    );

    let sends = 0;
    let lookups = 0;
    const runner = createInstagramRunCapture({
      mediaPolicy: 'never',
      resolveAddresses: async () => {
        lookups += 1;
        return [{ address: '93.184.216.34', family: 4 }];
      },
      transport: async () => {
        sends += 1;
        return embedResponse(200, embedHtml('GraphVideo', 'never'));
      },
      sleep: async () => undefined,
    });

    const worker = makeWorker(runner);
    worker.wake();
    await worker.drain();

    const row = store.row('a');
    expect(sends).toBe(0);
    expect(lookups).toBe(0);
    expect(row.status).toBe('done');
    expect(row.transcriptStatus).toBe('skipped');
    expect(row.captureState).toEqual({
      completedSteps: ['caption'],
      failureReason: null,
      embedRequestsUsed: 2,
    });
  });

  it('fails an inconsistent caption checkpoint instead of fetching again', async () => {
    store.seed(
      makeRow({
        id: 'a',
        status: 'processing',
        caption: null,
        transcriptStatus: 'skipped',
        captureState: {
          completedSteps: ['caption'],
          failureReason: null,
          embedRequestsUsed: 1,
        },
      }),
    );

    let sends = 0;
    const worker = makeWorker(
      instagramRunner(async () => {
        sends += 1;
        return embedResponse(200, embedHtml('GraphVideo', 'never'));
      }),
    );

    worker.wake();
    await worker.drain();

    const row = store.row('a');
    expect(sends).toBe(0);
    expect(row.status).toBe('failed');
    expect(row.statusReason).toBe(
      'The saved caption could not be recovered. Try sharing the link again.',
    );
    expect(row.captureState).toEqual({
      completedSteps: ['caption'],
      failureReason: 'caption_checkpoint_invalid',
      embedRequestsUsed: 1,
    });
  });

  it('does not fetch when resuming with an exhausted budget', async () => {
    store.seed(
      makeRow({
        id: 'a',
        status: 'processing',
        captureState: {
          completedSteps: [],
          failureReason: null,
          embedRequestsUsed: 3,
          embedAttemptUnresolved: false,
        },
      }),
    );

    let sends = 0;
    const worker = makeWorker(
      instagramRunner(async () => {
        sends += 1;
        return embedResponse(200, embedHtml('GraphImage', 'never'));
      }),
    );

    worker.wake();
    await worker.drain();

    const row = store.row('a');
    expect(sends).toBe(0);
    expect(row.status).toBe('failed');
    expect(row.captureState).toEqual({
      completedSteps: [],
      failureReason: 'embed_budget_exhausted',
      embedRequestsUsed: 3,
    });
  });

  it('issues zero GETs on restart after a body was received but the caption was not saved', async () => {
    store.seed(makeRow({ id: 'a' }));

    let firstSends = 0;
    const firstTransport: PinnedTransport = async () => {
      firstSends += 1;
      return embedResponse(200, embedHtml('GraphImage', 'Body that will be lost'));
    };
    store.beforeCheckpoint = (_item, progress) => {
      if (progress.caption !== undefined) throw new Error('caption write failed');
    };

    const firstWorker = makeWorker(instagramRunner(firstTransport));
    firstWorker.wake();
    await firstWorker.drain();

    expect(firstSends).toBe(1);
    expect(store.row('a').status).toBe('processing');
    expect(store.row('a').captureState).toEqual({
      completedSteps: [],
      failureReason: null,
      embedRequestsUsed: 1,
      embedAttemptUnresolved: true,
    });

    store.beforeCheckpoint = null;
    let replacementSends = 0;
    let replacementLookups = 0;
    const replacement = makeWorker(
      createInstagramRunCapture({
        mediaPolicy: 'never',
        resolveAddresses: async () => {
          replacementLookups += 1;
          return [{ address: '93.184.216.34', family: 4 }];
        },
        transport: async () => {
          replacementSends += 1;
          return embedResponse(200, embedHtml('GraphImage', 'must not be fetched'));
        },
        sleep: async () => undefined,
      }),
    );

    replacement.wake();
    await replacement.drain();

    expect(replacementSends).toBe(0);
    expect(replacementLookups).toBe(0);
    const row = store.row('a');
    expect(row.status).toBe('failed');
    expect(row.statusReason).toBe(
      'Instagram capture could not finish. Check that the link is public and share it again.',
    );
    expect(row.captureState).toEqual({
      completedSteps: [],
      failureReason: 'embed_interrupted',
      embedRequestsUsed: 1,
    });
  });
});

describe('claim before work', () => {
  it('claims a queued row into processing with empty state before invoking the runner', async () => {
    store.seed(makeRow({ id: 'a' }));

    let seen: SavedItem | null = null;
    const runner: RunCapture = async (item, checkpoint) => {
      seen = item;
      store.events.push('runner:start');
      await checkpoint({ completedSteps: ['caption'], transcriptStatus: 'not_applicable' });
      return { kind: 'done', mode: 'caption_only_image' };
    };

    const worker = makeWorker(runner);
    worker.wake();
    await worker.drain();

    expect(seen).not.toBeNull();
    const claimed = seen as unknown as SavedItem;
    expect(claimed.status).toBe('processing');
    expect(claimed.captureState).toEqual({ completedSteps: [], failureReason: null });
    expect(store.events.indexOf('claim:a')).toBeLessThan(store.events.indexOf('runner:start'));

    const row = store.row('a');
    expect(row.status).toBe('done');
    expect(row.statusReason).toBeNull();
    expect(row.transcriptStatus).toBe('not_applicable');
    expect(row.captureState).toEqual({ completedSteps: ['caption'], failureReason: null });
  });
});

describe('partial progress on restart', () => {
  it('keeps persisted completed steps and only adds later steps', async () => {
    store.seed(
      makeRow({
        id: 'a',
        status: 'processing',
        transcriptStatus: 'processed',
        captureState: {
          completedSteps: ['caption', 'transcript'],
          failureReason: null,
          igTransientVideo: true,
        },
      }),
    );

    let seenSteps: CaptureStep[] = [];
    const runner: RunCapture = async (item, checkpoint) => {
      seenSteps = item.captureState?.completedSteps ?? [];
      await checkpoint({
        completedSteps: ['caption', 'transcript', 'ocr'],
        transcriptStatus: 'processed',
        stage: {
          stage: 'ocr',
          rows: [
            {
              assetType: 'thumbnail',
              storagePath: 'user-1/a/thumbnail.jpg',
              timestampSeconds: null,
              ocrText: null,
            },
          ],
        },
      });
      return { kind: 'done', mode: 'media_with_audio' };
    };

    const worker = makeWorker(runner);
    worker.wake();
    await worker.drain();

    expect(seenSteps).toEqual(['caption', 'transcript']);
    expect(store.refreshCalls).toBe(1);
    const row = store.row('a');
    expect(row.status).toBe('done');
    expect(row.captureState).toEqual({
      completedSteps: ['caption', 'transcript', 'ocr'],
      failureReason: null,
    });
  });

  it('rejects a non-monotonic checkpoint before it reaches storage', async () => {
    store.seed(
      makeRow({
        id: 'a',
        status: 'processing',
        captureState: { completedSteps: ['caption'], failureReason: null },
      }),
    );

    let rejected = false;
    const runner: RunCapture = async (_item, checkpoint) => {
      try {
        await checkpoint({ completedSteps: ['ocr'], transcriptStatus: 'not_applicable' });
      } catch {
        rejected = true;
      }
      return {
        kind: 'failed',
        failureReason: 'provider_error',
        statusReason: 'Capture processing failed. Try sharing the link again.',
      };
    };

    const worker = makeWorker(runner);
    worker.wake();
    await worker.drain();

    expect(rejected).toBe(true);
    expect(store.checkpointCalls).toBe(0);
    expect(store.row('a').captureState).toEqual({
      completedSteps: ['caption'],
      failureReason: 'provider_error',
    });
  });
});

describe('embed request budget checkpoints', () => {
  it('persists a reservation and keeps the counter while dropping the marker at terminal', async () => {
    store.seed(makeRow({ id: 'a' }));

    const runner: RunCapture = async (_item, checkpoint) => {
      await checkpoint({
        completedSteps: [],
        transcriptStatus: 'pending',
        embedRequestsUsed: 1,
        embedAttemptUnresolved: true,
      });
      return {
        kind: 'failed',
        failureReason: 'provider_error',
        statusReason: 'Capture processing failed. Try sharing the link again.',
      };
    };

    const worker = makeWorker(runner);
    worker.wake();
    await worker.drain();

    expect(store.row('a').captureState).toEqual({
      completedSteps: [],
      failureReason: 'provider_error',
      embedRequestsUsed: 1,
    });
  });

  it('preserves an omitted counter and resolves the marker without touching it', async () => {
    store.seed(
      makeRow({
        id: 'a',
        status: 'processing',
        captureState: {
          completedSteps: [],
          failureReason: null,
          embedRequestsUsed: 1,
          embedAttemptUnresolved: true,
        },
      }),
    );

    let seen: CaptureState | null = null;
    const runner: RunCapture = async (item, checkpoint) => {
      seen = item.captureState;
      await checkpoint({
        completedSteps: [],
        transcriptStatus: 'pending',
        embedAttemptUnresolved: false,
      });
      await checkpoint({
        completedSteps: ['caption'],
        transcriptStatus: 'not_applicable',
        caption: 'hello',
      });
      return { kind: 'done', mode: 'caption_only_image' };
    };

    const worker = makeWorker(runner);
    worker.wake();
    await worker.drain();

    expect(seen).toEqual({
      completedSteps: [],
      failureReason: null,
      embedRequestsUsed: 1,
      embedAttemptUnresolved: true,
    });
    expect(store.row('a').captureState).toEqual({
      completedSteps: ['caption'],
      failureReason: null,
      embedRequestsUsed: 1,
    });
  });

  it('rejects a budget jump, a decrease, and a marker without a reservation', async () => {
    const attempts: Array<[number | undefined, boolean | undefined]> = [
      [2, true],
      [-1, true],
      [1, undefined],
      [undefined, true],
    ];

    for (const [used, unresolved] of attempts) {
      store = new FakeStore();
      store.seed(makeRow({ id: 'a', status: 'processing' }));

      let rejected = false;
      const runner: RunCapture = async (_item, checkpoint) => {
        try {
          await checkpoint({
            completedSteps: [],
            transcriptStatus: 'pending',
            embedRequestsUsed: used,
            embedAttemptUnresolved: unresolved,
          });
        } catch {
          rejected = true;
        }
        return {
          kind: 'failed',
          failureReason: 'provider_error',
          statusReason: 'Capture processing failed. Try sharing the link again.',
        };
      };

      const worker = makeWorker(runner);
      worker.wake();
      await worker.drain();

      expect(rejected).toBe(true);
      expect(store.checkpointCalls).toBe(0);
      expect(store.row('a').captureState).toEqual({
        completedSteps: [],
        failureReason: 'provider_error',
      });
    }
  });

  it('treats an out-of-range stored budget as invalid state without running capture', async () => {
    store.seed(
      makeRow({
        id: 'a',
        status: 'processing',
        captureState: { completedSteps: [], failureReason: null, embedRequestsUsed: 4 },
      }),
    );
    let runs = 0;
    const runner: RunCapture = async () => {
      runs += 1;
      return {
        kind: 'failed',
        failureReason: 'provider_error',
        statusReason: 'Capture processing failed. Try sharing the link again.',
      };
    };

    const worker = makeWorker(runner);
    worker.wake();
    await worker.drain();

    expect(runs).toBe(0);
    expect(store.finishInvalidCalls).toHaveLength(1);
    expect(store.row('a').status).toBe('failed');
  });
});

describe('terminal persistence for every done mode', () => {
  it.each(doneModes)(
    'persists $mode with the required steps and transcript status',
    async ({ mode, steps, transcriptStatus }) => {
      store.seed(makeRow({ id: 'a' }));

      const worker = makeWorker(doneRunner(mode, steps, transcriptStatus));
      worker.wake();
      await worker.drain();

      const row = store.row('a');
      expect(row.status).toBe('done');
      expect(row.statusReason).toBeNull();
      expect(row.transcriptStatus).toBe(transcriptStatus);
      expect(row.captureState).toEqual({ completedSteps: steps, failureReason: null });

      expect(store.finishCalls).toHaveLength(1);
      const terminal = store.finishCalls[0] as unknown as TerminalWrite;
      expect(terminal.status).toBe('done');
      expect(terminal.statusReason).toBeNull();
      expect(terminal.transcriptStatus).toBe(transcriptStatus);
      expect(terminal.captureState).toEqual({ completedSteps: steps, failureReason: null });
    },
  );
});

describe('needs_media and failed terminals', () => {
  it('persists needs_media while preserving progress and the current transcript status', async () => {
    store.seed(makeRow({ id: 'a' }));

    const runner: RunCapture = async (_item, checkpoint) => {
      await checkpoint({
        completedSteps: ['caption'],
        transcriptStatus: 'pending',
        igTransientVideo: true,
      });
      return {
        kind: 'needs_media',
        failureReason: 'media_unavailable',
        statusReason: 'We could not fetch the media. Save the link again.',
      };
    };

    const worker = makeWorker(runner);
    worker.wake();
    await worker.drain();

    const row = store.row('a');
    expect(row.status).toBe('needs_media');
    expect(row.statusReason).toBe('We could not fetch the media. Save the link again.');
    expect(row.transcriptStatus).toBe('pending');
    expect(row.captureState).toEqual({
      completedSteps: ['caption'],
      failureReason: 'media_unavailable',
    });
  });

  it('does not mark transcript skipped just because media was unavailable', async () => {
    store.seed(makeRow({ id: 'a' }));

    const runner: RunCapture = async () => ({
      kind: 'needs_media',
      failureReason: 'media_unavailable',
      statusReason: 'We could not fetch the media. Save the link again.',
    });

    const worker = makeWorker(runner);
    worker.wake();
    await worker.drain();

    const row = store.row('a');
    expect(row.status).toBe('needs_media');
    expect(row.transcriptStatus).toBe('pending');
    expect(row.captureState).toEqual({ completedSteps: [], failureReason: 'media_unavailable' });
  });

  it('persists a failed terminal with the machine reason in capture state', async () => {
    store.seed(makeRow({ id: 'a' }));

    const runner: RunCapture = async () => ({
      kind: 'failed',
      failureReason: 'provider_timeout',
      statusReason: 'The provider timed out. Try sharing the link again.',
    });

    const worker = makeWorker(runner);
    worker.wake();
    await worker.drain();

    const row = store.row('a');
    expect(row.status).toBe('failed');
    expect(row.statusReason).toBe('The provider timed out. Try sharing the link again.');
    expect(row.captureState).toEqual({
      completedSteps: [],
      failureReason: 'provider_timeout',
    });
  });
});

describe('invalid done completion', () => {
  it('rejects done when the caption step is missing', async () => {
    store.seed(
      makeRow({
        id: 'a',
        status: 'processing',
        transcriptStatus: 'processed',
        captureState: {
          completedSteps: ['transcript', 'ocr'],
          failureReason: null,
          igTransientVideo: true,
        },
      }),
    );

    const worker = makeWorker(async () => ({ kind: 'done', mode: 'media_with_audio' }));
    worker.wake();
    await worker.drain();

    const row = store.row('a');
    expect(row.status).toBe('failed');
    expect(row.statusReason).toBe(SAFE_FAILED);
    expect(row.captureState).toEqual({
      completedSteps: ['transcript', 'ocr'],
      failureReason: 'capture_failed',
    });
  });

  it('rejects done when the transcript status does not match the mode', async () => {
    store.seed(makeRow({ id: 'a' }));

    const worker = makeWorker(doneRunner('caption_only_image', ['caption'], 'skipped'));
    worker.wake();
    await worker.drain();

    const row = store.row('a');
    expect(row.status).toBe('failed');
    expect(row.statusReason).toBe(SAFE_FAILED);
    expect(row.captureState).toEqual({
      completedSteps: ['caption'],
      failureReason: 'capture_failed',
    });
  });

  it('rejects an unknown completion mode as invalid done', async () => {
    store.seed(makeRow({ id: 'a' }));

    const runner: RunCapture = async (_item, checkpoint) => {
      await checkpoint({ completedSteps: ['caption'], transcriptStatus: 'not_applicable' });
      return { kind: 'done', mode: 'not_a_mode' as CaptureCompletionMode };
    };

    const worker = makeWorker(runner);
    worker.wake();
    await worker.drain();

    const row = store.row('a');
    expect(row.status).toBe('failed');
    expect(row.statusReason).toBe(SAFE_FAILED);
    expect(row.captureState).toEqual({
      completedSteps: ['caption'],
      failureReason: 'capture_failed',
    });
  });
});

describe('thrown runner', () => {
  it('becomes failed with safe copy and never leaks the raw error text', async () => {
    store.seed(makeRow({ id: 'a' }));

    const runner: RunCapture = async () => {
      throw new Error('SECRET raw provider detail');
    };

    const worker = makeWorker(runner);
    worker.wake();
    await worker.drain();

    const row = store.row('a');
    expect(row.status).toBe('failed');
    expect(row.statusReason).toBe(SAFE_FAILED);
    expect(row.captureState).toEqual({ completedSteps: [], failureReason: 'capture_failed' });
    expect(JSON.stringify(row)).not.toContain('SECRET');
  });
});

describe('blank terminal reasons', () => {
  it.each([
    [
      'blank failure reason',
      { kind: 'failed', failureReason: '   ', statusReason: 'Something went wrong.' },
    ],
    [
      'blank status reason',
      { kind: 'failed', failureReason: 'machine_reason', statusReason: '   ' },
    ],
    ['blank needs_media reason', { kind: 'needs_media', failureReason: '', statusReason: '' }],
  ] as Array<[string, CaptureOutcome]>)(
    'falls back to capture_failed for a %s',
    async (_label, outcome) => {
      store.seed(makeRow({ id: 'a' }));

      const worker = makeWorker(async () => outcome);
      worker.wake();
      await worker.drain();

      const row = store.row('a');
      expect(row.status).toBe('failed');
      expect(row.statusReason).toBe(SAFE_FAILED);
      expect(row.captureState).toEqual({ completedSteps: [], failureReason: 'capture_failed' });
    },
  );
});

describe('reservations', () => {
  it('skips a reserved job until it is released', async () => {
    store.seed(makeRow({ id: 'a' }));

    let runs = 0;
    const runner: RunCapture = async () => {
      runs += 1;
      return {
        kind: 'failed',
        failureReason: 'provider_error',
        statusReason: 'Capture processing failed. Try sharing the link again.',
      };
    };

    const worker = makeWorker(runner);
    worker.reserve('a');
    worker.wake();
    await worker.drain();

    expect(runs).toBe(0);
    expect(store.claimCalls).toBe(0);
    expect(store.row('a').status).toBe('queued');

    worker.release('a');
    await worker.drain();

    expect(runs).toBe(1);
    expect(store.row('a').status).toBe('failed');
  });
});

describe('serial drain under concurrent wakes', () => {
  it('runs one job at a time and never re-enters an in-flight job', async () => {
    store.seed(makeRow({ id: 'a' }));
    store.seed(makeRow({ id: 'b' }));

    const gateA = deferred();
    const started = deferred();
    let concurrent = 0;
    let maxConcurrent = 0;
    let runs = 0;

    const runner: RunCapture = async (item) => {
      runs += 1;
      concurrent += 1;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      started.resolve();
      if (item.id === 'a') await gateA.promise;
      concurrent -= 1;
      return {
        kind: 'failed',
        failureReason: 'provider_error',
        statusReason: 'Capture processing failed. Try sharing the link again.',
      };
    };

    const worker = makeWorker(runner);
    worker.wake();
    await started.promise;

    worker.wake();
    worker.wake();
    worker.wake();

    gateA.resolve();
    await worker.drain();

    expect(runs).toBe(2);
    expect(maxConcurrent).toBe(1);
    expect(store.claimCalls).toBe(2);
    expect(store.row('a').status).toBe('failed');
    expect(store.row('b').status).toBe('failed');
  });
});

describe('claim and checkpoint transport failures', () => {
  it('ends the drain on a claim failure and re-reads DB truth on the next sweep', async () => {
    store.seed(makeRow({ id: 'a' }));
    store.failClaimTimes = 1;

    let runs = 0;
    const runner: RunCapture = async () => {
      runs += 1;
      return {
        kind: 'failed',
        failureReason: 'provider_error',
        statusReason: 'Capture processing failed. Try sharing the link again.',
      };
    };

    const worker = makeWorker(runner);
    worker.wake();
    await worker.drain();

    expect(runs).toBe(0);
    expect(store.finishCalls).toHaveLength(0);
    expect(store.row('a').status).toBe('queued');

    await worker.drain();

    expect(runs).toBe(1);
    expect(store.row('a').status).toBe('failed');
  });

  it('ends the drain on a checkpoint failure without terminalizing the row', async () => {
    store.seed(makeRow({ id: 'a' }));
    store.failCheckpointTimes = 1;

    let runs = 0;
    const runner: RunCapture = async (_item, checkpoint) => {
      runs += 1;
      await checkpoint({ completedSteps: ['caption'], transcriptStatus: 'not_applicable' });
      return { kind: 'done', mode: 'caption_only_image' };
    };

    const worker = makeWorker(runner);
    worker.wake();
    await worker.drain();

    expect(runs).toBe(1);
    expect(store.finishCalls).toHaveLength(0);
    expect(store.row('a').status).toBe('processing');
  });
});

describe('terminal persistence failure', () => {
  it('retries the same terminal write without re-running the provider', async () => {
    store.seed(makeRow({ id: 'a' }));
    store.failFinishTimes = 1;

    let runs = 0;
    const runner: RunCapture = async () => {
      runs += 1;
      return {
        kind: 'failed',
        failureReason: 'provider_error',
        statusReason: 'Capture processing failed. Try sharing the link again.',
      };
    };

    const worker = makeWorker(runner);

    worker.wake();
    await worker.drain();

    expect(runs).toBe(1);
    expect(store.finishCalls).toHaveLength(1);
    expect(store.row('a').status).toBe('processing');

    await worker.drain();

    expect(runs).toBe(1);
    expect(store.finishCalls).toHaveLength(2);
    expect(store.row('a').status).toBe('failed');
  });

  it('drops a retained terminal write when the row is gone', async () => {
    store.seed(makeRow({ id: 'a' }));
    store.failFinishTimes = 1;

    let runs = 0;
    const runner: RunCapture = async () => {
      runs += 1;
      return {
        kind: 'failed',
        failureReason: 'provider_error',
        statusReason: 'Capture processing failed. Try sharing the link again.',
      };
    };

    const worker = makeWorker(runner);
    worker.wake();
    await worker.drain();

    store.rows.delete('a');
    await worker.drain();

    expect(runs).toBe(1);
    expect(store.rows.has('a')).toBe(false);
  });

  it('ends the sweep after a failed retry and never re-runs the provider or starts new rows', async () => {
    store.seed(makeRow({ id: 'a' }));
    store.seed(makeRow({ id: 'b' }));
    store.failFinishTimes = 2;

    const runs: string[] = [];
    const runner: RunCapture = async (item) => {
      runs.push(item.id);
      return {
        kind: 'failed',
        failureReason: 'provider_error',
        statusReason: 'Capture processing failed. Try sharing the link again.',
      };
    };

    const worker = makeWorker(runner);

    worker.wake();
    await worker.drain();

    expect(runs).toEqual(['a']);
    expect(store.finishCalls).toHaveLength(1);
    expect(store.row('a').status).toBe('processing');
    expect(store.row('b').status).toBe('queued');

    await worker.drain();

    expect(runs).toEqual(['a']);
    expect(store.finishCalls).toHaveLength(2);
    expect(store.row('a').status).toBe('processing');
    expect(store.row('b').status).toBe('queued');

    await worker.drain();

    expect(runs).toEqual(['a', 'b']);
    expect(store.row('a').status).toBe('failed');
    expect(store.row('b').status).toBe('failed');
  });
});

describe('deletion wins', () => {
  it('does not call the runner when the queued claim is lost', async () => {
    store.seed(makeRow({ id: 'a' }));
    store.beforeClaim = (row) => {
      store.rows.delete(row.id);
    };

    let runs = 0;
    const runner: RunCapture = async () => {
      runs += 1;
      return {
        kind: 'failed',
        failureReason: 'provider_error',
        statusReason: 'Capture processing failed. Try sharing the link again.',
      };
    };

    const worker = makeWorker(runner);
    worker.wake();
    await worker.drain();

    expect(runs).toBe(0);
    expect(store.claimCalls).toBe(1);
    expect(store.finishCalls).toHaveLength(0);
    expect(store.rows.has('a')).toBe(false);
  });

  it('does not call the runner when the processing refresh is lost', async () => {
    store.seed(makeRow({ id: 'a', status: 'processing' }));
    store.beforeRefresh = (row) => {
      store.rows.delete(row.id);
    };

    let runs = 0;
    const runner: RunCapture = async () => {
      runs += 1;
      return {
        kind: 'failed',
        failureReason: 'provider_error',
        statusReason: 'Capture processing failed. Try sharing the link again.',
      };
    };

    const worker = makeWorker(runner);
    worker.wake();
    await worker.drain();

    expect(runs).toBe(0);
    expect(store.refreshCalls).toBe(1);
    expect(store.finishCalls).toHaveLength(0);
    expect(store.rows.has('a')).toBe(false);
  });

  it('does not resurrect a row deleted before the terminal write', async () => {
    store.seed(makeRow({ id: 'a' }));
    store.beforeFinish = (target) => {
      store.rows.delete(target.id);
    };

    let runs = 0;
    const runner: RunCapture = async () => {
      runs += 1;
      return {
        kind: 'failed',
        failureReason: 'provider_error',
        statusReason: 'Capture processing failed. Try sharing the link again.',
      };
    };

    const worker = makeWorker(runner);
    worker.wake();
    await worker.drain();

    expect(runs).toBe(1);
    expect(store.finishCalls).toHaveLength(1);
    expect(store.rows.has('a')).toBe(false);
  });
});

describe('legacy processing state', () => {
  it('normalizes a null capture state instead of wiping or guessing', async () => {
    store.seed(makeRow({ id: 'a', status: 'processing', captureState: null }));

    let seenState: unknown = 'unset';
    const runner: RunCapture = async (item) => {
      seenState = item.captureState;
      return {
        kind: 'failed',
        failureReason: 'provider_error',
        statusReason: 'Capture processing failed. Try sharing the link again.',
      };
    };

    const worker = makeWorker(runner);
    worker.wake();
    await worker.drain();

    expect(seenState).toEqual({ completedSteps: [], failureReason: null });
    expect(store.refreshCalls).toBe(1);
    expect(store.row('a').status).toBe('failed');
  });

  it('terminalizes an unparseable non-null processing state without calling the runner', async () => {
    store.seed(
      makeRow({
        id: 'a',
        status: 'processing',
        captureState: { completedSteps: ['representation'], failureReason: null },
      }),
    );

    let runs = 0;
    const runner: RunCapture = async () => {
      runs += 1;
      return {
        kind: 'failed',
        failureReason: 'provider_error',
        statusReason: 'Capture processing failed. Try sharing the link again.',
      };
    };

    const worker = makeWorker(runner);
    worker.wake();
    await worker.drain();

    expect(runs).toBe(0);
    expect(store.finishCalls).toHaveLength(0);
    expect(store.finishInvalidCalls).toHaveLength(1);
    const terminal = store.finishInvalidCalls[0] as unknown as TerminalWrite;
    expect(terminal.status).toBe('failed');
    expect(terminal.statusReason).toBe(SAFE_FAILED);
    expect(terminal.captureState.failureReason).toBe('capture_failed');
    expect(terminal.captureState.completedSteps).toEqual([]);
    expect(store.row('a').status).toBe('failed');
  });
});

describe('stop', () => {
  it('prevents new work after stop', async () => {
    let runs = 0;
    const runner: RunCapture = async () => {
      runs += 1;
      return {
        kind: 'failed',
        failureReason: 'provider_error',
        statusReason: 'Capture processing failed. Try sharing the link again.',
      };
    };

    const worker = makeWorker(runner);
    worker.stop();

    store.seed(makeRow({ id: 'a' }));
    worker.reserve('a');
    worker.release('a');
    worker.wake();
    await worker.drain();

    expect(runs).toBe(0);
    expect(store.claimCalls).toBe(0);
    expect(store.row('a').status).toBe('queued');
  });

  it('stops the periodic sweep when stopped', async () => {
    vi.useFakeTimers();
    try {
      let runs = 0;
      const runner: RunCapture = async () => {
        runs += 1;
        return {
          kind: 'failed',
          failureReason: 'provider_error',
          statusReason: 'Capture processing failed. Try sharing the link again.',
        };
      };

      const worker = makeWorker(runner, 10);
      worker.start();
      await vi.advanceTimersByTimeAsync(0);
      const afterStart = runs;

      worker.stop();
      store.seed(makeRow({ id: 'b' }));
      await vi.advanceTimersByTimeAsync(1_000);

      expect(runs).toBe(afterStart);
      expect(store.row('b').status).toBe('queued');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('cleanup obligations', () => {
  const ITEM_ID = '77777777-7777-4777-8777-777777777777';

  async function isMissing(target: string): Promise<boolean> {
    try {
      await lstat(target);
      return false;
    } catch {
      return true;
    }
  }

  async function makeAttemptDirectory(): Promise<{ root: string; directory: string }> {
    const root = await mkdtemp(path.join(os.tmpdir(), 'magpie-worker-cleanup-'));
    const directory = path.join(root, ITEM_ID);
    await mkdir(directory, { mode: 0o700 });
    await writeFile(path.join(directory, 'source.video'), 'transient');
    return { root, directory };
  }

  it('retries a one-shot removal failure and writes done only after the attempt is gone', async () => {
    const { root, directory } = await makeAttemptDirectory();
    let attempts = 0;
    let runs = 0;

    const cleanup = async (target: string): Promise<void> => {
      attempts += 1;
      expect(target).toBe(directory);
      if (attempts === 1) throw new Error('rm busy');
      await rm(target, { recursive: true, force: true });
    };

    const runCapture: RunCapture = async (_item, checkpoint) => {
      runs += 1;
      await checkpoint({
        completedSteps: ['caption'],
        transcriptStatus: 'not_applicable',
        caption: 'cleanup fixture',
      });
      throw new CaptureCleanupPending(directory, { kind: 'done', mode: 'caption_only_image' });
    };

    store.seed(makeRow({ id: ITEM_ID }));
    const worker = createCaptureWorker({ store, runCapture, cleanup, intervalMs: 1_000_000 });

    try {
      worker.wake();
      await worker.drain();

      expect(runs).toBe(1);
      expect(attempts).toBe(1);
      expect(store.row(ITEM_ID).status).toBe('processing');
      expect(store.finishCalls).toHaveLength(0);
      expect(await isMissing(directory)).toBe(false);

      await worker.drain();

      expect(runs).toBe(1);
      expect(attempts).toBe(2);
      expect(store.row(ITEM_ID).status).toBe('done');
      expect(store.finishCalls).toHaveLength(1);
      expect(store.finishCalls[0]?.status).toBe('done');
      expect(await isMissing(directory)).toBe(true);
    } finally {
      worker.stop();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('keeps retrying cleanup after a readable non-done terminal', async () => {
    const { root, directory } = await makeAttemptDirectory();
    let attempts = 0;
    let runs = 0;

    const cleanup = async (target: string): Promise<void> => {
      attempts += 1;
      if (attempts === 1) throw new Error('rm busy');
      await rm(target, { recursive: true, force: true });
    };

    const runCapture: RunCapture = async () => {
      runs += 1;
      throw new CaptureCleanupPending(directory, {
        kind: 'needs_media',
        failureReason: 'media_unavailable',
        statusReason: 'The reel video was unavailable.',
      });
    };

    store.seed(makeRow({ id: ITEM_ID }));
    const worker = createCaptureWorker({ store, runCapture, cleanup, intervalMs: 1_000_000 });

    try {
      worker.wake();
      await worker.drain();

      expect(store.row(ITEM_ID).status).toBe('needs_media');
      expect(store.row(ITEM_ID).statusReason).toBe('The reel video was unavailable.');
      expect(attempts).toBe(1);
      expect(await isMissing(directory)).toBe(false);

      await worker.drain();

      expect(runs).toBe(1);
      expect(attempts).toBe(2);
      expect(store.row(ITEM_ID).status).toBe('needs_media');
      expect(await isMissing(directory)).toBe(true);
    } finally {
      worker.stop();
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('Part 4 Instagram media policy handoff', () => {
  const VIDEO_URL = 'https://scontent.cdninstagram.com/v/reel.mp4?efg=signed';

  function videoParser(
    videoUrl: string | null,
    mediaType: 'GraphVideo' | 'GraphImage' = 'GraphVideo',
  ) {
    return () => ({
      mediaType,
      caption: mediaType === 'GraphVideo' ? 'A reel caption' : 'An image caption',
      ownerUsername: null,
      videoUrl,
    });
  }

  const ocrRows = [
    {
      assetType: 'thumbnail' as const,
      storagePath: 'user-1/a/thumbnail.jpg',
      timestampSeconds: null,
      ocrText: null,
    },
  ];

  const completeMedia: InstagramMediaRunner = async ({ checkpoint }) => {
    await checkpoint({
      completedSteps: ['caption', 'transcript'],
      transcriptStatus: 'processed',
      stage: { stage: 'transcript', rows: [] },
    });
    await checkpoint({
      completedSteps: ['caption', 'transcript', 'ocr'],
      transcriptStatus: 'processed',
      stage: { stage: 'ocr', rows: ocrRows },
    });
    return { kind: 'done', mode: 'media_with_audio' };
  };

  function runnerWithMedia(options: {
    videoUrl?: string | null;
    mediaType?: 'GraphVideo' | 'GraphImage';
    policy?: 'video_first' | 'never';
    runMedia?: InstagramMediaRunner;
    reconcilePartial?: (item: SavedItem) => Promise<void>;
  }): RunCapture {
    return createInstagramRunCapture({
      mediaPolicy: options.policy ?? 'video_first',
      parse: videoParser(
        options.videoUrl === undefined ? VIDEO_URL : options.videoUrl,
        options.mediaType,
      ),
      resolveAddresses: async () => [{ address: '93.184.216.34', family: 4 }],
      transport: async () => embedResponse(200, embedHtml('GraphVideo', 'A reel caption')),
      sleep: async () => undefined,
      ...(options.runMedia === undefined ? {} : { runMedia: options.runMedia }),
      ...(options.reconcilePartial === undefined
        ? {}
        : { reconcilePartial: options.reconcilePartial }),
    });
  }

  it('hands the validated URL to the media runner only after the caption checkpoint', async () => {
    store.seed(makeRow({ id: 'a' }));
    const seen: Array<{ url: string; caption: string | null; steps: string[]; marker: boolean }> =
      [];
    const events: string[] = [];

    const runMedia: InstagramMediaRunner = async ({ item, videoUrl, checkpoint }) => {
      events.push('media-run');
      seen.push({
        url: videoUrl,
        caption: item.caption,
        steps: item.captureState?.completedSteps ?? [],
        marker: item.captureState?.igTransientVideo === true,
      });
      return completeMedia({ item, videoUrl, checkpoint });
    };

    const worker = makeWorker(runnerWithMedia({ runMedia }));
    store.beforeCheckpoint = () => events.push('checkpoint');
    worker.wake();
    await worker.drain();

    expect(seen).toEqual([
      {
        url: VIDEO_URL,
        caption: 'A reel caption',
        steps: ['caption'],
        marker: true,
      },
    ]);
    expect(events.indexOf('checkpoint')).toBeLessThan(events.indexOf('media-run'));

    const row = store.row('a');
    expect(row.status).toBe('done');
    expect(row.transcriptStatus).toBe('processed');
    expect(row.captureState).toEqual({
      completedSteps: ['caption', 'transcript', 'ocr'],
      failureReason: null,
      embedRequestsUsed: 1,
    });
  });

  it('keeps the caption and reports media_url_missing when the reel has no URL', async () => {
    store.seed(makeRow({ id: 'a' }));
    let mediaRuns = 0;
    const worker = makeWorker(
      runnerWithMedia({
        videoUrl: null,
        runMedia: async () => {
          mediaRuns += 1;
          return { kind: 'done', mode: 'media_with_audio' };
        },
      }),
    );

    worker.wake();
    await worker.drain();

    const row = store.row('a');
    expect(mediaRuns).toBe(0);
    expect(row.status).toBe('needs_media');
    expect(row.statusReason).toContain('did not expose a downloadable video');
    expect(row.caption).toBe('A reel caption');
    expect(row.transcriptStatus).toBe('pending');
    expect(row.captureState).toEqual({
      completedSteps: ['caption'],
      failureReason: 'media_url_missing',
      embedRequestsUsed: 1,
    });
  });

  it('never performs any media I/O under the never policy', async () => {
    store.seed(makeRow({ id: 'a' }));
    let mediaRuns = 0;
    let reconciles = 0;
    const worker = makeWorker(
      runnerWithMedia({
        policy: 'never',
        runMedia: async () => {
          mediaRuns += 1;
          return { kind: 'done', mode: 'media_with_audio' };
        },
        reconcilePartial: async () => {
          reconciles += 1;
        },
      }),
    );

    worker.wake();
    await worker.drain();

    const row = store.row('a');
    expect(mediaRuns).toBe(0);
    expect(reconciles).toBe(0);
    expect(row.status).toBe('done');
    expect(row.transcriptStatus).toBe('skipped');
    expect(row.captureState).toEqual({
      completedSteps: ['caption'],
      failureReason: null,
      embedRequestsUsed: 1,
    });
  });

  it('keeps GraphImage caption-only under video_first', async () => {
    store.seed(makeRow({ id: 'a' }));
    let mediaRuns = 0;
    const worker = makeWorker(
      runnerWithMedia({
        mediaType: 'GraphImage',
        runMedia: async () => {
          mediaRuns += 1;
          return { kind: 'done', mode: 'media_with_audio' };
        },
      }),
    );

    worker.wake();
    await worker.drain();

    const row = store.row('a');
    expect(mediaRuns).toBe(0);
    expect(row.status).toBe('done');
    expect(row.transcriptStatus).toBe('not_applicable');
    expect(row.captureState).toEqual({
      completedSteps: ['caption'],
      failureReason: null,
      embedRequestsUsed: 1,
    });
  });

  it.each([
    {
      status: 'processed' as const,
      steps: ['caption', 'transcript', 'ocr'] as CaptureStep[],
      mode: 'media_with_audio' as const,
    },
    {
      status: 'not_applicable' as const,
      steps: ['caption', 'ocr'] as CaptureStep[],
      mode: 'media_without_audio' as const,
    },
  ])('returns $mode from a completed media checkpoint with zero fetches', async (testCase) => {
    const item = savedItem({
      caption: 'Saved caption',
      transcriptStatus: testCase.status,
      captureState: { completedSteps: testCase.steps, failureReason: null },
    });
    let sends = 0;
    let mediaRuns = 0;
    const runner = createInstagramRunCapture({
      mediaPolicy: 'video_first',
      resolveAddresses: async () => {
        sends += 1;
        return [{ address: '93.184.216.34', family: 4 }];
      },
      transport: async () => {
        sends += 1;
        return embedResponse(200, embedHtml('GraphVideo', 'never'));
      },
      runMedia: async () => {
        mediaRuns += 1;
        return { kind: 'done', mode: testCase.mode };
      },
    });

    const outcome = await runner(item, async () => {
      throw new Error('completed media must not checkpoint');
    });

    expect(outcome).toEqual({ kind: 'done', mode: testCase.mode });
    expect(sends).toBe(0);
    expect(mediaRuns).toBe(0);
  });

  it('reconciles and reports media_interrupted for a media-marked partial checkpoint', async () => {
    const item = savedItem({
      caption: 'Saved caption',
      transcriptStatus: 'pending',
      captureState: {
        completedSteps: ['caption'],
        failureReason: null,
        igTransientVideo: true,
      },
    });
    let sends = 0;
    const reconciled: string[] = [];
    const runner = createInstagramRunCapture({
      mediaPolicy: 'video_first',
      resolveAddresses: async () => {
        sends += 1;
        return [{ address: '93.184.216.34', family: 4 }];
      },
      transport: async () => {
        sends += 1;
        return embedResponse(200, embedHtml('GraphVideo', 'never'));
      },
      reconcilePartial: async (partial) => {
        reconciled.push(partial.id);
      },
    });

    const outcome = await runner(item, async () => {
      throw new Error('interrupted media must not checkpoint');
    });

    expect(outcome.kind).toBe('needs_media');
    if (outcome.kind === 'needs_media') expect(outcome.failureReason).toBe('media_interrupted');
    expect(reconciled).toEqual([item.id]);
    expect(sends).toBe(0);
  });

  it('preserves a legacy caption-only video checkpoint under video_first', async () => {
    const item = savedItem({
      caption: 'Legacy caption',
      transcriptStatus: 'skipped',
      captureState: { completedSteps: ['caption'], failureReason: null },
    });
    let sends = 0;
    const runner = createInstagramRunCapture({
      mediaPolicy: 'video_first',
      resolveAddresses: async () => {
        sends += 1;
        return [{ address: '93.184.216.34', family: 4 }];
      },
      transport: async () => {
        sends += 1;
        return embedResponse(200, embedHtml('GraphVideo', 'never'));
      },
    });

    const outcome = await runner(item, async () => {
      throw new Error('legacy caption must not checkpoint');
    });

    expect(outcome).toEqual({ kind: 'done', mode: 'caption_only_video' });
    expect(sends).toBe(0);
  });

  it('retains a committed transcript when the media stage fails later', async () => {
    store.seed(makeRow({ id: 'a' }));
    const runMedia: InstagramMediaRunner = async ({ checkpoint }) => {
      await checkpoint({
        completedSteps: ['caption', 'transcript'],
        transcriptStatus: 'processed',
        stage: { stage: 'transcript', rows: [] },
      });
      return {
        kind: 'needs_media',
        failureReason: 'ocr_failed',
        statusReason: 'Magpie saved the caption and transcript but could not read on-screen text.',
      };
    };
    const worker = makeWorker(runnerWithMedia({ runMedia }));

    worker.wake();
    await worker.drain();

    const row = store.row('a');
    expect(row.status).toBe('needs_media');
    expect(row.transcriptStatus).toBe('processed');
    expect(row.captureState).toEqual({
      completedSteps: ['caption', 'transcript'],
      failureReason: 'ocr_failed',
      embedRequestsUsed: 1,
    });
  });
});
