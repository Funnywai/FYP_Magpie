import type { SavedItem } from '@magpie/shared';
import { describe, expect, it, vi } from 'vitest';

import {
  createInstagramMediaRunner,
  type InstagramMediaDeps,
  type MediaCheckpoint,
} from '../src/capture/instagram-media.js';
import type { CaptureMediaManifest, CaptureMediaStorage } from '../src/db/capture-media.js';
import {
  CaptureCleanupPending,
  CaptureStorageError,
  ClaimLostError,
  type CaptureCheckpoint,
} from '../src/capture/worker.js';

const ITEM_ID = '11111111-1111-4111-8111-111111111111';
const USER_ID = '22222222-2222-4222-8222-222222222222';
const VIDEO_URL = 'https://scontent.cdninstagram.com/v/reel.mp4?efg=signed';
const ATTEMPT = '/tmp/magpie-test/11111111-1111-4111-8111-111111111111';
const WAV = new Uint8Array([1, 2, 3, 4]);
const JPEG_A = new Uint8Array([0xff, 0xd8, 0x01]);
const JPEG_B = new Uint8Array([0xff, 0xd8, 0x02]);

function baseItem(overrides: Partial<SavedItem> = {}): SavedItem {
  return {
    id: ITEM_ID,
    userId: USER_ID,
    sourceUrl: 'https://www.instagram.com/reel/abc123',
    sourcePlatform: 'instagram',
    contentType: 'media',
    title: null,
    caption: 'A reel caption',
    highlights: [],
    labels: [],
    status: 'processing',
    transcriptStatus: 'pending',
    createdAt: '2026-11-30T10:00:00.000Z',
    updatedAt: '2026-11-30T10:00:01.000Z',
    statusReason: null,
    captureState: {
      completedSteps: ['caption'],
      failureReason: null,
      igTransientVideo: true,
    },
    ...overrides,
  };
}

function manifest(
  keys: string[],
  state: CaptureMediaManifest['state'] = 'reserved',
): CaptureMediaManifest {
  return {
    itemId: ITEM_ID,
    userId: USER_ID,
    managedKeys: keys,
    state,
    createdAt: '2026-11-30T10:00:00.000Z',
    updatedAt: '2026-11-30T10:00:00.000Z',
  };
}

interface CheckpointHarness {
  checkpoint: MediaCheckpoint;
  updates: CaptureCheckpoint[];
}

function makeCheckpoint(events: string[]): CheckpointHarness {
  const updates: CaptureCheckpoint[] = [];
  let version = 2;
  let current = baseItem();

  const checkpoint: MediaCheckpoint = async (progress) => {
    updates.push(progress);
    events.push(`checkpoint:${progress.stage?.stage ?? progress.completedSteps.join('+')}`);
    version += 1;
    current = {
      ...current,
      updatedAt: `2026-11-30T10:00:0${version}.000Z`,
      transcriptStatus: progress.transcriptStatus,
      captureState: {
        completedSteps: [...progress.completedSteps],
        failureReason: null,
        ...((progress.igTransientVideo ?? current.captureState?.igTransientVideo)
          ? { igTransientVideo: true }
          : {}),
      },
    };
    return current;
  };

  return { checkpoint, updates };
}

interface DepsHarness {
  deps: InstagramMediaDeps;
  events: string[];
}

function makeDeps(overrides: Partial<InstagramMediaDeps> = {}): DepsHarness {
  const events: string[] = [];
  const frames = [
    { index: 0, timestampSeconds: 0.25, path: `${ATTEMPT}/frame-00.jpg` },
    { index: 1, timestampSeconds: 1.5, path: `${ATTEMPT}/frame-01.jpg` },
  ];

  const storage: CaptureMediaStorage = {
    async uploadJpeg(key) {
      events.push(`upload:${key}`);
      return { kind: 'ok' };
    },
    async removeKeys(keys) {
      events.push(`remove:${keys.length}`);
      return { kind: 'ok' };
    },
    async listItemKeys() {
      return { kind: 'ok', keys: [] };
    },
  };

  const deps: InstagramMediaDeps = {
    download: async () => {
      events.push('download');
      return {
        kind: 'downloaded',
        directory: ATTEMPT,
        sourcePath: `${ATTEMPT}/source.video`,
        bytes: 4,
      };
    },
    probe: async () => {
      events.push('probe');
      return { kind: 'ok', hasAudio: true, durationSeconds: 2, videoIndex: 0 };
    },
    extractAudio: async () => {
      events.push('extract-audio');
      return { kind: 'ok', path: `${ATTEMPT}/audio.wav` };
    },
    extractFrames: async () => {
      events.push('extract-frames');
      return { kind: 'ok', frames };
    },
    getTranscriber: () => async (wav) => {
      events.push(`asr:${wav.byteLength}`);
      return {
        ok: true,
        segments: [
          { start: 0.25, end: 1.25, text: 'hello 你好', language: 'en' },
          { start: 1.25, end: 2, text: '世界', language: 'yue' },
        ],
      };
    },
    getOcrClient:
      () =>
      async ({ frames: inputs }) => {
        events.push(`ocr:${inputs.map((frame) => frame.index).join(',')}`);
        return {
          ok: true,
          frames: inputs.map((frame) => ({ frameIndex: frame.index, text: `text-${frame.index}` })),
        };
      },
    getStorage: () => storage,
    reserve: async (_claim, keys) => {
      events.push('reserve');
      return { kind: 'ok', manifest: manifest([...keys]) };
    },
    reconcile: async () => {
      events.push('reconcile');
      return { state: 'absent', managedKeys: [], action: 'cleaned', cleanupConfirmed: true };
    },
    cleanup: async (directory) => {
      events.push(`cleanup:${directory}`);
    },
    lock: async <T>(_itemId: string, fn: () => Promise<T>) => fn(),
    readFile: async (filePath) => {
      events.push(`read:${filePath.split('/').at(-1) ?? filePath}`);
      if (filePath.endsWith('audio.wav')) return WAV;
      if (filePath.endsWith('frame-00.jpg')) return JPEG_A;
      return JPEG_B;
    },
    ...overrides,
  };

  return { deps, events };
}

async function run(
  deps: InstagramMediaDeps,
  checkpoint: MediaCheckpoint,
  item: SavedItem = baseItem(),
) {
  return createInstagramMediaRunner(deps)({ item, videoUrl: VIDEO_URL, checkpoint });
}

describe('Instagram transient media pipeline', () => {
  it('persists transcript then OCR, uploads only derivative JPEGs, and cleans up last', async () => {
    const { deps, events } = makeDeps();
    const { checkpoint, updates } = makeCheckpoint(events);

    const outcome = await run(deps, checkpoint);

    expect(outcome).toEqual({ kind: 'done', mode: 'media_with_audio' });
    expect(updates).toHaveLength(2);

    const transcript = updates[0];
    expect(transcript).toMatchObject({
      completedSteps: ['caption', 'transcript'],
      transcriptStatus: 'processed',
      stage: {
        stage: 'transcript',
        rows: [
          { startSeconds: 0.25, endSeconds: 1.25, text: 'hello 你好', language: 'en' },
          { startSeconds: 1.25, endSeconds: 2, text: '世界', language: 'yue' },
        ],
      },
    });

    const ocr = updates[1];
    expect(ocr?.completedSteps).toEqual(['caption', 'transcript', 'ocr']);
    expect(ocr?.transcriptStatus).toBe('processed');
    expect(ocr?.stage).toEqual({
      stage: 'ocr',
      rows: [
        {
          assetType: 'frame',
          storagePath: `${USER_ID}/${ITEM_ID}/frame-00.jpg`,
          timestampSeconds: 0.25,
          ocrText: 'text-0',
        },
        {
          assetType: 'frame',
          storagePath: `${USER_ID}/${ITEM_ID}/frame-01.jpg`,
          timestampSeconds: 1.5,
          ocrText: 'text-1',
        },
        {
          assetType: 'thumbnail',
          storagePath: `${USER_ID}/${ITEM_ID}/thumbnail.jpg`,
          timestampSeconds: null,
          ocrText: null,
        },
      ],
    });

    expect(events.slice(0, 8)).toEqual([
      'download',
      'probe',
      'extract-audio',
      'read:audio.wav',
      'asr:4',
      'checkpoint:transcript',
      'extract-frames',
      'read:frame-00.jpg',
    ]);
    expect(events.indexOf('reserve')).toBeLessThan(
      events.indexOf('upload:' + `${USER_ID}/${ITEM_ID}/frame-00.jpg`),
    );
    expect(events.indexOf('upload:' + `${USER_ID}/${ITEM_ID}/thumbnail.jpg`)).toBeLessThan(
      events.indexOf('checkpoint:ocr'),
    );
    expect(events.at(-1)).toBe(`cleanup:${ATTEMPT}`);
  });

  it('skips ASR entirely when the probe finds no audio track', async () => {
    const { deps, events } = makeDeps({
      probe: async () => {
        events.push('probe');
        return { kind: 'ok', hasAudio: false, durationSeconds: 1, videoIndex: 0 };
      },
      extractAudio: async () => {
        throw new Error('ASR audio must not be extracted');
      },
      getTranscriber: () => {
        throw new Error('ASR must not be requested');
      },
    });
    const { checkpoint, updates } = makeCheckpoint(events);

    const outcome = await run(deps, checkpoint);

    expect(outcome).toEqual({ kind: 'done', mode: 'media_without_audio' });
    expect(updates).toHaveLength(2);
    expect(updates[0]).toMatchObject({
      completedSteps: ['caption'],
      transcriptStatus: 'not_applicable',
    });
    const ocr = updates.find((update) => update.stage?.stage === 'ocr');
    expect(ocr).toMatchObject({
      completedSteps: ['caption', 'ocr'],
      transcriptStatus: 'not_applicable',
    });
    expect(events.some((event) => event.startsWith('asr'))).toBe(false);
  });

  it('keeps the transcript when OCR fails and never uploads frames', async () => {
    const { deps, events } = makeDeps({
      getOcrClient: () => async () => {
        events.push('ocr');
        return { ok: false, reason: 'ocr_failed', detail: 'network' };
      },
    });
    const { checkpoint, updates } = makeCheckpoint(events);

    const outcome = await run(deps, checkpoint);

    expect(outcome).toEqual({
      kind: 'needs_media',
      failureReason: 'ocr_failed',
      statusReason: expect.stringContaining('on-screen text'),
    });
    if (outcome.kind === 'needs_media') {
      expect(outcome.statusReason).toContain('caption and transcript');
    }
    expect(updates.map((update) => update.stage?.stage)).toEqual(['transcript']);
    expect(events.some((event) => event.startsWith('upload:'))).toBe(false);
    expect(events.at(-1)).toBe(`cleanup:${ATTEMPT}`);
  });

  it('does not claim a saved transcript when OCR fails after ASR returns no segments', async () => {
    const { deps, events } = makeDeps({
      getTranscriber: () => async (wav) => {
        events.push(`asr:${wav.byteLength}`);
        return { ok: true, segments: [] };
      },
      getOcrClient: () => async () => {
        events.push('ocr');
        return { ok: false, reason: 'ocr_failed', detail: 'network' };
      },
    });
    const { checkpoint, updates } = makeCheckpoint(events);

    const outcome = await run(deps, checkpoint);

    expect(outcome).toMatchObject({ kind: 'needs_media', failureReason: 'ocr_failed' });
    if (outcome.kind === 'needs_media') {
      expect(outcome.statusReason).toContain('on-screen text');
      expect(outcome.statusReason).not.toContain('transcript');
    }
    expect(updates.find((update) => update.stage?.stage === 'transcript')).toMatchObject({
      stage: { stage: 'transcript', rows: [] },
    });
  });

  it('does not claim a saved transcript when a no-audio reel has no usable frames', async () => {
    const { deps, events } = makeDeps({
      probe: async () => {
        events.push('probe');
        return { kind: 'ok', hasAudio: false, durationSeconds: 1, videoIndex: 0 };
      },
      extractFrames: async () => {
        events.push('extract-frames');
        return { kind: 'ok', frames: [] };
      },
    });
    const { checkpoint } = makeCheckpoint(events);

    const outcome = await run(deps, checkpoint);

    expect(outcome).toMatchObject({ kind: 'needs_media', failureReason: 'media_no_frames' });
    if (outcome.kind === 'needs_media') {
      expect(outcome.statusReason).toContain('usable frames');
      expect(outcome.statusReason).not.toContain('transcript');
    }
  });

  it('does not extract frames or providers when ASR fails', async () => {
    const { deps, events } = makeDeps({
      getTranscriber: () => async () => {
        events.push('asr');
        return { ok: false, reason: 'asr_failed', detail: 'timeout' };
      },
      extractFrames: async () => {
        throw new Error('frames must not be extracted after ASR failure');
      },
    });
    const { checkpoint } = makeCheckpoint(events);

    const outcome = await run(deps, checkpoint);

    expect(outcome.kind).toBe('needs_media');
    if (outcome.kind === 'needs_media') expect(outcome.failureReason).toBe('asr_failed');
    expect(events).not.toContain('extract-frames');
    expect(events.at(-1)).toBe(`cleanup:${ATTEMPT}`);
  });

  it('maps a failed download without attempting cleanup of an absent attempt', async () => {
    const { deps, events } = makeDeps({
      download: async () => {
        events.push('download');
        return { kind: 'failed', reason: 'media_too_large' };
      },
    });
    const { checkpoint } = makeCheckpoint(events);

    const outcome = await run(deps, checkpoint);

    expect(outcome.kind).toBe('needs_media');
    if (outcome.kind === 'needs_media') expect(outcome.failureReason).toBe('media_too_large');
    expect(events).toEqual(['download']);
  });

  it('treats an expired CDN URL as media_unavailable with a single download attempt', async () => {
    let downloads = 0;
    const { deps, events } = makeDeps({
      download: async () => {
        downloads += 1;
        events.push('download');
        return { kind: 'failed', reason: 'media_unavailable' };
      },
    });
    const { checkpoint } = makeCheckpoint(events);

    const outcome = await run(deps, checkpoint);

    expect(downloads).toBe(1);
    expect(outcome.kind).toBe('needs_media');
    if (outcome.kind === 'needs_media') expect(outcome.failureReason).toBe('media_unavailable');
    expect(events).toEqual(['download']);
  });

  it('compensates reserved keys when an upload fails', async () => {
    const { deps, events } = makeDeps({
      getStorage: () => ({
        async uploadJpeg() {
          events.push('upload-failed');
          return { kind: 'failed', error: new CaptureStorageError('upload failed') };
        },
        async removeKeys() {
          return { kind: 'ok' };
        },
        async listItemKeys() {
          return { kind: 'ok', keys: [] };
        },
      }),
    });
    const { checkpoint, updates } = makeCheckpoint(events);

    const outcome = await run(deps, checkpoint);

    expect(outcome.kind).toBe('needs_media');
    if (outcome.kind === 'needs_media') expect(outcome.failureReason).toBe('media_storage_failed');
    expect(events).toContain('reconcile');
    expect(updates.some((update) => update.stage?.stage === 'ocr')).toBe(false);
    expect(events.at(-1)).toBe(`cleanup:${ATTEMPT}`);
  });

  it('maps OCR results by frame index rather than provider order', async () => {
    const { deps, events } = makeDeps({
      getOcrClient:
        () =>
        async ({ frames }) => {
          events.push('ocr');
          return {
            ok: true,
            frames: [...frames]
              .reverse()
              .map((frame) => ({ frameIndex: frame.index, text: `text-${frame.index}` })),
          };
        },
    });
    const { checkpoint, updates } = makeCheckpoint(events);

    await run(deps, checkpoint);

    const ocr = updates.find((update) => update.stage?.stage === 'ocr');
    if (ocr?.stage?.stage !== 'ocr') throw new Error('missing OCR checkpoint');
    expect(ocr.stage.rows[0]).toMatchObject({
      storagePath: `${USER_ID}/${ITEM_ID}/frame-00.jpg`,
      ocrText: 'text-0',
    });
    expect(ocr.stage.rows[1]).toMatchObject({
      storagePath: `${USER_ID}/${ITEM_ID}/frame-01.jpg`,
      ocrText: 'text-1',
    });
  });

  it('uses the first selected frame as the thumbnail without another HTTP request', async () => {
    const { deps, events } = makeDeps();
    const { checkpoint, updates } = makeCheckpoint(events);

    await run(deps, checkpoint);

    const uploads = events.filter((event) => event.startsWith('upload:'));
    expect(uploads).toEqual([
      `upload:${USER_ID}/${ITEM_ID}/frame-00.jpg`,
      `upload:${USER_ID}/${ITEM_ID}/frame-01.jpg`,
      `upload:${USER_ID}/${ITEM_ID}/thumbnail.jpg`,
    ]);
    const ocr = updates.find((update) => update.stage?.stage === 'ocr');
    if (ocr?.stage?.stage !== 'ocr') throw new Error('missing OCR checkpoint');
    expect(ocr.stage.rows.at(-1)).toMatchObject({ assetType: 'thumbnail' });
  });

  it('fails closed when the OCR checkpoint loses the claim after upload', async () => {
    const { deps, events } = makeDeps();
    const { checkpoint } = makeCheckpoint(events);
    let stages = 0;

    const outcome = run(deps, async (progress) => {
      if (progress.stage?.stage === 'ocr') {
        stages += 1;
        throw new ClaimLostError();
      }
      return checkpoint(progress);
    });

    await expect(outcome).rejects.toBeInstanceOf(ClaimLostError);
    expect(stages).toBe(1);
    expect(events).toContain('reconcile');
    expect(events.at(-1)).toBe(`cleanup:${ATTEMPT}`);
  });

  it('retains a committed set when the OCR acknowledgement is lost', async () => {
    const { deps, events } = makeDeps({
      reconcile: async () => {
        events.push('reconcile');
        return {
          state: 'committed',
          managedKeys: [],
          action: 'retain',
          cleanupConfirmed: false,
        };
      },
    });
    const { checkpoint } = makeCheckpoint(events);

    await expect(
      run(deps, async (progress) => {
        if (progress.stage?.stage === 'ocr') {
          throw new CaptureStorageError('ack lost');
        }
        return checkpoint(progress);
      }),
    ).rejects.toBeInstanceOf(CaptureStorageError);
    expect(events).toContain('reconcile');
    expect(events.at(-1)).toBe(`cleanup:${ATTEMPT}`);
  });

  it('reports media_storage_failed and compensates when the OCR write never committed', async () => {
    const { deps, events } = makeDeps({
      reconcile: async () => {
        events.push('reconcile');
        return {
          state: 'reserved',
          managedKeys: [],
          action: 'retain',
          cleanupConfirmed: false,
        };
      },
    });
    const { checkpoint } = makeCheckpoint(events);

    const outcome = await run(deps, async (progress) => {
      if (progress.stage?.stage === 'ocr') throw new CaptureStorageError('ack lost');
      return checkpoint(progress);
    });

    expect(outcome.kind).toBe('needs_media');
    if (outcome.kind === 'needs_media') expect(outcome.failureReason).toBe('media_storage_failed');
    expect(events).toContain('reconcile');
  });

  it('defers done when temp cleanup fails', async () => {
    const { deps, events } = makeDeps({
      cleanup: async () => {
        events.push('cleanup-failed');
        throw new Error('rm denied');
      },
    });
    const { checkpoint } = makeCheckpoint(events);

    await expect(run(deps, checkpoint)).rejects.toMatchObject({
      name: 'CaptureCleanupPending',
      directory: ATTEMPT,
      outcome: { kind: 'done', mode: 'media_with_audio' },
    });
    expect(events.at(-1)).toBe('cleanup-failed');
  });

  it('keeps a failed download cleanup obligation visible to the worker', async () => {
    const { deps, events } = makeDeps({
      download: async (_input, downloadDeps) => {
        events.push('download');
        downloadDeps?.onCleanupPending?.(ATTEMPT);
        return { kind: 'failed', reason: 'media_unavailable' };
      },
    });
    const { checkpoint } = makeCheckpoint(events);

    await expect(run(deps, checkpoint)).rejects.toMatchObject({
      name: 'CaptureCleanupPending',
      directory: ATTEMPT,
      outcome: { kind: 'needs_media', failureReason: 'media_unavailable' },
    });
  });

  it('keeps a non-done outcome pending when cleanup fails', async () => {
    const { deps, events } = makeDeps({
      probe: async () => {
        events.push('probe');
        return { kind: 'failed', reason: 'media_invalid' };
      },
      cleanup: async () => {
        events.push('cleanup-failed');
        throw new Error('rm denied');
      },
    });
    const { checkpoint } = makeCheckpoint(events);

    await expect(run(deps, checkpoint)).rejects.toBeInstanceOf(CaptureCleanupPending);
  });

  it('reports missing providers as sanitized needs_media without leaking config', async () => {
    const { deps, events } = makeDeps({
      probe: async () => {
        events.push('probe');
        return { kind: 'ok', hasAudio: true, durationSeconds: 1, videoIndex: 0 };
      },
      getTranscriber: () => null,
    });
    const { checkpoint } = makeCheckpoint(events);

    const outcome = await run(deps, checkpoint);

    expect(outcome).toMatchObject({ kind: 'needs_media', failureReason: 'asr_failed' });
    expect(JSON.stringify(outcome)).not.toMatch(/api[_-]?key|token|secret/i);
  });

  it('returns media_no_frames when extraction yields no usable frame', async () => {
    const { deps, events } = makeDeps({
      extractFrames: async () => {
        events.push('extract-frames');
        return { kind: 'failed', reason: 'media_no_frames' };
      },
    });
    const { checkpoint } = makeCheckpoint(events);

    const outcome = await run(deps, checkpoint);

    expect(outcome.kind).toBe('needs_media');
    if (outcome.kind === 'needs_media') expect(outcome.failureReason).toBe('media_no_frames');
    expect(events.at(-1)).toBe(`cleanup:${ATTEMPT}`);
  });

  it('does not call providers when there is no selected frame', async () => {
    const ocr = vi.fn();
    const { deps, events } = makeDeps({
      extractFrames: async () => {
        events.push('extract-frames');
        return { kind: 'ok', frames: [] };
      },
      getOcrClient: () => async () => {
        ocr();
        return { ok: false, reason: 'ocr_failed', detail: 'network' };
      },
    });
    const { checkpoint } = makeCheckpoint(events);

    const outcome = await run(deps, checkpoint);

    expect(outcome.kind).toBe('needs_media');
    if (outcome.kind === 'needs_media') expect(outcome.failureReason).toBe('media_no_frames');
    expect(ocr).not.toHaveBeenCalled();
  });
});
