import { readFile } from 'node:fs/promises';

import type { SavedItem } from '@magpie/shared';

import { readAsrProviderConfig, readOcrProviderConfig } from '../ai/providers/config.js';
import { createDeepgramTranscriber } from '../ai/providers/deepgram.js';
import { createOpenCodeGoOcrClient } from '../ai/providers/opencode-go.js';
import type { DeepgramTranscriber, OpenCodeGoOcrClient } from '../ai/providers/types.js';
import {
  captureMediaKey,
  createCaptureMediaStorage,
  reconcileCaptureMedia,
  reserveCaptureMedia,
  type CaptureMediaBasename,
  type CaptureMediaReconciliation,
  type CaptureMediaStorage,
  type CaptureOcrRow,
  type CaptureTranscriptRow,
} from '../db/capture-media.js';
import {
  cleanupInstagramAttempt,
  downloadInstagramVideo,
  type InstagramDownloadFailureReason,
  type InstagramDownloadResult,
} from './instagram-download.js';
import { withItemMediaLock } from './item-media-lock.js';
import {
  extractAudio,
  extractFrames,
  probeMedia,
  type MediaToolsFailureReason,
} from './media-tools.js';
import {
  CaptureCleanupPending,
  ClaimLostError,
  CaptureStorageError,
  type CaptureCheckpoint,
  type CaptureCompletionMode,
  type CaptureOutcome,
} from './worker.js';

export type InstagramMediaFailureReason =
  | 'media_url_missing'
  | 'media_unavailable'
  | 'media_blocked'
  | 'media_timeout'
  | 'media_too_large'
  | 'media_invalid'
  | 'media_no_frames'
  | 'asr_failed'
  | 'ocr_failed'
  | 'media_storage_failed'
  | 'media_cleanup_failed'
  | 'media_interrupted';

export const INSTAGRAM_MEDIA_STATUS_REASONS: Record<InstagramMediaFailureReason, string> = {
  media_url_missing:
    'Magpie saved the caption but this reel did not expose a downloadable video. Share the public link again to retry.',
  media_unavailable:
    'Magpie saved the caption but the reel video was unavailable. Share the public link again to retry.',
  media_blocked:
    'Magpie saved the caption but could not safely reach the reel video. Share the public link again to retry.',
  media_timeout:
    'Magpie saved the caption but the reel video took too long to download. Share the public link again to retry.',
  media_too_large:
    'Magpie saved the caption but the reel video was too large to process. Share the public link again to retry.',
  media_invalid:
    'Magpie saved the caption but could not process this reel video. Share the public link again to retry.',
  media_no_frames:
    'Magpie saved the caption and transcript but could not extract usable frames. Share the public link again to retry.',
  asr_failed:
    'Magpie saved the caption but could not transcribe this reel. Share the public link again to retry.',
  ocr_failed:
    'Magpie saved the caption and transcript but could not read on-screen text. Share the public link again to retry.',
  media_storage_failed:
    'Magpie processed this reel but could not save its extracted frames. Try again later.',
  media_cleanup_failed:
    'Magpie processed this reel but could not safely clean up temporary files. Try again later.',
  media_interrupted:
    'Magpie saved the caption but the reel media is no longer available. Share the public link again to retry.',
};

/** Copy that claims a saved transcript only when transcript rows exist. */
const CAPTION_ONLY_STATUS_REASONS: Partial<Record<InstagramMediaFailureReason, string>> = {
  media_no_frames:
    'Magpie saved the caption but could not extract usable frames. Share the public link again to retry.',
  ocr_failed:
    'Magpie saved the caption but could not read on-screen text. Share the public link again to retry.',
};

export interface InstagramMediaFailureContext {
  hasTranscript?: boolean;
}

export function instagramMediaFailure(
  reason: InstagramMediaFailureReason,
  context: InstagramMediaFailureContext = {},
): CaptureOutcome {
  const captionOnly =
    context.hasTranscript === false ? CAPTION_ONLY_STATUS_REASONS[reason] : undefined;
  return {
    kind: 'needs_media',
    failureReason: reason,
    statusReason: captionOnly ?? INSTAGRAM_MEDIA_STATUS_REASONS[reason],
  };
}

export type MediaCheckpoint = (progress: CaptureCheckpoint) => Promise<SavedItem>;

export interface InstagramMediaRunInput {
  item: SavedItem;
  videoUrl: string;
  checkpoint: MediaCheckpoint;
}

export type InstagramMediaRunner = (input: InstagramMediaRunInput) => Promise<CaptureOutcome>;

export interface InstagramMediaDeps {
  download?: typeof downloadInstagramVideo;
  probe?: typeof probeMedia;
  extractAudio?: typeof extractAudio;
  extractFrames?: typeof extractFrames;
  getTranscriber?: () => DeepgramTranscriber | null;
  getOcrClient?: () => OpenCodeGoOcrClient | null;
  getStorage?: () => CaptureMediaStorage | null;
  reserve?: typeof reserveCaptureMedia;
  reconcile?: typeof reconcileCaptureMedia;
  cleanup?: typeof cleanupInstagramAttempt;
  lock?: typeof withItemMediaLock;
  readFile?: (filePath: string) => Promise<Uint8Array>;
  tempRoot?: string;
}

function defaultTranscriberGetter(): () => DeepgramTranscriber | null {
  let cached: DeepgramTranscriber | null | undefined;
  return () => {
    if (cached !== undefined) return cached;
    const config = readAsrProviderConfig();
    cached = config.apiKey ? createDeepgramTranscriber({ apiKey: config.apiKey }) : null;
    return cached;
  };
}

function defaultOcrGetter(): () => OpenCodeGoOcrClient | null {
  let cached: OpenCodeGoOcrClient | null | undefined;
  return () => {
    if (cached !== undefined) return cached;
    const config = readOcrProviderConfig();
    cached = config.apiKey
      ? createOpenCodeGoOcrClient({ apiKey: config.apiKey, model: config.model })
      : null;
    return cached;
  };
}

function defaultStorageGetter(): () => CaptureMediaStorage | null {
  let cached: CaptureMediaStorage | null | undefined;
  return () => {
    if (cached !== undefined) return cached;
    cached = createCaptureMediaStorage();
    return cached;
  };
}

function mapDownloadFailure(reason: InstagramDownloadFailureReason): InstagramMediaFailureReason {
  switch (reason) {
    case 'media_blocked':
    case 'media_timeout':
    case 'media_too_large':
    case 'media_unavailable':
    case 'media_invalid':
      return reason;
  }
}

function mapToolsFailure(reason: MediaToolsFailureReason): InstagramMediaFailureReason {
  switch (reason) {
    case 'media_no_frames':
      return 'media_no_frames';
    case 'media_timeout':
      return 'media_timeout';
    case 'media_invalid':
    case 'media_process_failed':
      return 'media_invalid';
  }
}

export function createInstagramMediaRunner(deps: InstagramMediaDeps = {}): InstagramMediaRunner {
  const download = deps.download ?? downloadInstagramVideo;
  const probe = deps.probe ?? probeMedia;
  const extractAudioTrack = deps.extractAudio ?? extractAudio;
  const extractSelectedFrames = deps.extractFrames ?? extractFrames;
  const getTranscriber = deps.getTranscriber ?? defaultTranscriberGetter();
  const getOcrClient = deps.getOcrClient ?? defaultOcrGetter();
  const getStorage = deps.getStorage ?? defaultStorageGetter();
  const reserve = deps.reserve ?? reserveCaptureMedia;
  const reconcile = deps.reconcile ?? reconcileCaptureMedia;
  const cleanup = deps.cleanup ?? cleanupInstagramAttempt;
  const lock = deps.lock ?? withItemMediaLock;
  const read = deps.readFile ?? ((filePath: string) => readFile(filePath));

  return async ({ item, videoUrl, checkpoint }) => {
    let pendingDownloadCleanup: string | null = null;
    let downloaded: InstagramDownloadResult;
    try {
      downloaded = await download(
        {
          url: videoUrl,
          itemId: item.id,
          ...(deps.tempRoot === undefined ? {} : { tempRoot: deps.tempRoot }),
        },
        {
          onCleanupPending: (directory) => {
            pendingDownloadCleanup = directory;
          },
        },
      );
    } catch (error) {
      if (pendingDownloadCleanup !== null) {
        throw new CaptureCleanupPending(pendingDownloadCleanup, null, { cause: error });
      }
      throw error;
    }

    if (downloaded.kind === 'failed') {
      const failure = instagramMediaFailure(mapDownloadFailure(downloaded.reason));
      if (pendingDownloadCleanup !== null) {
        throw new CaptureCleanupPending(pendingDownloadCleanup, failure);
      }
      return failure;
    }

    let outcome: CaptureOutcome | null = null;
    let thrown: unknown = null;

    try {
      outcome = await (async (): Promise<CaptureOutcome> => {
        const probed = await probe({ directory: downloaded.directory });
        if (probed.kind === 'failed') {
          return instagramMediaFailure(mapToolsFailure(probed.reason));
        }

        let current = item;
        const hasAudio = probed.hasAudio;
        let transcriptRowCount = 0;

        if (hasAudio) {
          const audio = await extractAudioTrack({ directory: downloaded.directory });
          if (audio.kind === 'failed') {
            return instagramMediaFailure(mapToolsFailure(audio.reason));
          }

          const wav = await read(audio.path);
          const transcriber = getTranscriber();
          if (transcriber === null) return instagramMediaFailure('asr_failed');

          const transcription = await transcriber(wav);
          if (!transcription.ok) return instagramMediaFailure('asr_failed');

          const rows: CaptureTranscriptRow[] = transcription.segments.map((segment) => ({
            startSeconds: segment.start,
            endSeconds: segment.end,
            text: segment.text,
            language: segment.language,
          }));
          transcriptRowCount = rows.length;

          current = await checkpoint({
            completedSteps: ['caption', 'transcript'],
            transcriptStatus: 'processed',
            stage: { stage: 'transcript', rows },
          });
        } else {
          current = await checkpoint({
            completedSteps: ['caption'],
            transcriptStatus: 'not_applicable',
          });
        }

        const hasTranscript = transcriptRowCount > 0;

        const framesResult = await extractSelectedFrames({
          directory: downloaded.directory,
          videoIndex: probed.videoIndex,
        });
        if (framesResult.kind === 'failed') {
          return instagramMediaFailure(mapToolsFailure(framesResult.reason), { hasTranscript });
        }

        const frames = [...framesResult.frames].sort((left, right) => left.index - right.index);
        if (frames.length === 0) {
          return instagramMediaFailure('media_no_frames', { hasTranscript });
        }
        for (let index = 0; index < frames.length; index += 1) {
          if (frames[index]?.index !== index) return instagramMediaFailure('media_invalid');
        }

        const ocrClient = getOcrClient();
        if (ocrClient === null) return instagramMediaFailure('ocr_failed', { hasTranscript });

        const frameInputs = await Promise.all(
          frames.map(async (frame) => ({
            index: frame.index,
            jpeg: await read(frame.path),
          })),
        );
        const recognised = await ocrClient({ sessionId: item.id, frames: frameInputs });
        if (!recognised.ok) return instagramMediaFailure('ocr_failed', { hasTranscript });

        const textByIndex = new Map(
          recognised.frames.map((frame) => [frame.frameIndex, frame.text] as const),
        );
        for (const frame of frames) {
          if (!textByIndex.has(frame.index)) {
            return instagramMediaFailure('ocr_failed', { hasTranscript });
          }
        }

        const storage = getStorage();
        if (storage === null) return instagramMediaFailure('media_storage_failed');

        const frameUploads = frames.map((frame, position) => ({
          key: captureMediaKey(
            item.userId,
            item.id,
            `frame-0${frame.index}.jpg` as CaptureMediaBasename,
          ),
          jpeg: frameInputs[position]?.jpeg ?? new Uint8Array(),
          timestampSeconds: frame.timestampSeconds,
          ocrText: textByIndex.get(frame.index) ?? '',
        }));
        const thumbnailKey = captureMediaKey(item.userId, item.id, 'thumbnail.jpg');
        const thumbnailJpeg = frameUploads[0]?.jpeg;
        if (thumbnailJpeg === undefined) {
          return instagramMediaFailure('media_no_frames', { hasTranscript });
        }

        const keys = [...frameUploads.map((frame) => frame.key), thumbnailKey];
        const rows: CaptureOcrRow[] = [
          ...frameUploads.map((frame): CaptureOcrRow => ({
            assetType: 'frame',
            storagePath: frame.key,
            timestampSeconds: frame.timestampSeconds,
            ocrText: frame.ocrText,
          })),
          {
            assetType: 'thumbnail',
            storagePath: thumbnailKey,
            timestampSeconds: null,
            ocrText: null,
          },
        ];

        const transcriptStatus = hasAudio ? 'processed' : 'not_applicable';
        const completedSteps = hasAudio
          ? (['caption', 'transcript', 'ocr'] as const)
          : (['caption', 'ocr'] as const);
        const mode: CaptureCompletionMode = hasAudio ? 'media_with_audio' : 'media_without_audio';
        const target = { id: item.id, userId: item.userId };

        const attemptReconcile = async (): Promise<CaptureMediaReconciliation | null> => {
          try {
            return await reconcile(target);
          } catch (error) {
            console.error(
              '[instagram-media] reconciliation failed:',
              error instanceof Error ? error.name : 'unknown',
            );
            return null;
          }
        };

        return lock(item.id, async (): Promise<CaptureOutcome> => {
          const claim = { ...target, updatedAt: current.updatedAt };
          let reservation: Awaited<ReturnType<typeof reserve>>;
          try {
            reservation = await reserve(claim, keys);
          } catch (error) {
            console.error(
              '[instagram-media] reservation failed:',
              error instanceof Error ? error.name : 'unknown',
            );
            await attemptReconcile();
            return instagramMediaFailure('media_storage_failed');
          }

          if (reservation.kind === 'lost') {
            await attemptReconcile();
            throw new ClaimLostError();
          }
          if (reservation.kind === 'failed') return instagramMediaFailure('media_storage_failed');

          if (reservation.manifest.state === 'reserved') {
            const uploads = [
              ...frameUploads.map((frame) => ({ key: frame.key, jpeg: frame.jpeg })),
              { key: thumbnailKey, jpeg: thumbnailJpeg },
            ];

            for (const upload of uploads) {
              const uploaded = await storage.uploadJpeg(upload.key, upload.jpeg);
              if (uploaded.kind === 'failed') {
                await attemptReconcile();
                return instagramMediaFailure('media_storage_failed');
              }
            }
          }

          try {
            await checkpoint({
              completedSteps: [...completedSteps],
              transcriptStatus,
              stage: { stage: 'ocr', rows },
            });
          } catch (error) {
            if (error instanceof ClaimLostError) {
              await attemptReconcile();
              throw error;
            }
            if (error instanceof CaptureStorageError) {
              const reconciliation = await attemptReconcile();
              if (reconciliation === null || reconciliation.state === 'committed') throw error;
              return instagramMediaFailure('media_storage_failed');
            }
            throw error;
          }

          return { kind: 'done', mode };
        });
      })();
    } catch (error) {
      thrown = error;
    }

    let cleanupFailed = false;
    try {
      await cleanup(downloaded.directory);
    } catch (error) {
      cleanupFailed = true;
      console.error(
        '[instagram-media] temp cleanup failed:',
        error instanceof Error ? error.name : 'unknown',
      );
    }

    if (cleanupFailed) {
      throw new CaptureCleanupPending(
        downloaded.directory,
        thrown === null ? outcome : null,
        thrown === null ? undefined : { cause: thrown },
      );
    }

    if (thrown !== null) throw thrown;
    return outcome ?? instagramMediaFailure('media_interrupted');
  };
}

/** Run the interrupted-job reconciliation under the same lock used for deletion. */
export async function reconcileInterruptedInstagramMedia(
  item: SavedItem,
  deps: Pick<InstagramMediaDeps, 'lock' | 'reconcile'> = {},
): Promise<void> {
  const lock = deps.lock ?? withItemMediaLock;
  const reconcile = deps.reconcile ?? reconcileCaptureMedia;
  await lock(item.id, async () => {
    await reconcile({ id: item.id, userId: item.userId });
  });
}
