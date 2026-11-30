import type { SavedItem, TranscriptStatus } from '@magpie/shared';

import { readInstagramMediaPolicy, type InstagramMediaPolicy } from '../ai/providers/config.js';
import {
  createInstagramEmbedFetcher,
  MAX_EMBED_REQUESTS,
  type InstagramEmbedBudget,
  type InstagramEmbedDeps,
  type InstagramEmbedFailureReason,
} from './instagram-embed.js';
import {
  createInstagramMediaRunner,
  instagramMediaFailure,
  reconcileInterruptedInstagramMedia,
  type InstagramMediaDeps,
  type InstagramMediaRunner,
} from './instagram-media.js';
import { parseInstagramEmbed, type ParsedInstagramEmbed } from './instagram-parser.js';
import { normalizeInstagramUrl } from './source.js';
import {
  defaultRunCapture,
  type CaptureCompletionMode,
  type CaptureOutcome,
  type RunCapture,
} from './worker.js';

type InstagramRunFailure =
  | 'unsupported_url'
  | 'caption_checkpoint_invalid'
  | 'embed_interrupted'
  | InstagramEmbedFailureReason;

const STATUS_REASONS: Record<InstagramRunFailure, string> = {
  unsupported_url: 'Share a direct Instagram reel or post link and try again.',
  embed_unavailable:
    'Instagram did not make this post available. Check that the link opens publicly and share it again.',
  embed_timeout: 'Instagram could not be reached right now. Try sharing the link again later.',
  embed_request_failed:
    'Instagram could not be reached right now. Try sharing the link again later.',
  embed_blocked:
    'This Instagram link could not be opened safely. Share a direct public post or reel link.',
  embed_budget_exhausted:
    'Instagram capture could not finish. Check that the link is public and share it again.',
  embed_interrupted:
    'Instagram capture could not finish. Check that the link is public and share it again.',
  caption_missing:
    'Magpie could not read a caption from this Instagram post. Try sharing another public post or reel.',
  embed_media_type_unsupported:
    'Magpie could not read a caption from this Instagram post. Try sharing another public post or reel.',
  unsupported_media_type:
    'This Instagram post type is not supported yet. Share a single image or reel instead.',
  caption_checkpoint_invalid:
    'The saved caption could not be recovered. Try sharing the link again.',
};

export interface InstagramRunDeps extends InstagramEmbedDeps {
  parse?: (html: string) => ParsedInstagramEmbed;
  mediaPolicy?: InstagramMediaPolicy;
  media?: InstagramMediaDeps;
  runMedia?: InstagramMediaRunner;
  reconcilePartial?: (item: SavedItem) => Promise<void>;
}

function failed(reason: InstagramRunFailure): CaptureOutcome {
  return { kind: 'failed', failureReason: reason, statusReason: STATUS_REASONS[reason] };
}

function hasCompletedCaption(item: SavedItem): boolean {
  return item.captureState?.completedSteps.includes('caption') === true;
}

type CaptionRecovery =
  | { kind: 'done'; mode: CaptureCompletionMode }
  | { kind: 'failed'; reason: InstagramRunFailure }
  | { kind: 'interrupted' }
  | null;

function completedCaptionOutcome(item: SavedItem): CaptionRecovery {
  if (!hasCompletedCaption(item)) return null;

  const caption = item.caption;
  if (caption === null || caption.trim().length === 0) {
    return { kind: 'failed', reason: 'caption_checkpoint_invalid' };
  }

  const state = item.captureState;
  const completed = state?.completedSteps ?? [];

  if (completed.includes('ocr')) {
    if (item.transcriptStatus === 'processed' && completed.includes('transcript')) {
      return { kind: 'done', mode: 'media_with_audio' };
    }
    if (item.transcriptStatus === 'not_applicable') {
      return { kind: 'done', mode: 'media_without_audio' };
    }
    return { kind: 'failed', reason: 'caption_checkpoint_invalid' };
  }

  if (state?.igTransientVideo === true) {
    if (item.transcriptStatus === 'skipped') {
      return { kind: 'failed', reason: 'caption_checkpoint_invalid' };
    }
    return { kind: 'interrupted' };
  }

  if (completed.includes('transcript')) {
    return { kind: 'failed', reason: 'caption_checkpoint_invalid' };
  }
  if (item.transcriptStatus === 'not_applicable') {
    return { kind: 'done', mode: 'caption_only_image' };
  }
  if (item.transcriptStatus === 'skipped') {
    return { kind: 'done', mode: 'caption_only_video' };
  }
  return { kind: 'failed', reason: 'caption_checkpoint_invalid' };
}

export function createInstagramRunCapture(deps: InstagramRunDeps = {}): RunCapture {
  const fetchEmbed = createInstagramEmbedFetcher(deps);
  const parse = deps.parse ?? parseInstagramEmbed;
  const mediaPolicy = deps.mediaPolicy ?? readInstagramMediaPolicy();
  const runMedia = deps.runMedia ?? createInstagramMediaRunner(deps.media);
  const reconcilePartial =
    deps.reconcilePartial ??
    ((item: SavedItem) => reconcileInterruptedInstagramMedia(item, deps.media));

  return async (item, checkpoint) => {
    if (item.sourcePlatform !== 'instagram') return defaultRunCapture(item, checkpoint);

    const destination = normalizeInstagramUrl(item.sourceUrl);
    if (!destination) return failed('unsupported_url');

    const recovered = completedCaptionOutcome(item);
    if (recovered !== null) {
      if (recovered.kind === 'done') return { kind: 'done', mode: recovered.mode };
      if (recovered.kind === 'failed') return failed(recovered.reason);

      try {
        await reconcilePartial(item);
      } catch (error) {
        console.error(
          '[instagram] media reconciliation failed:',
          error instanceof Error ? error.name : 'unknown',
        );
      }
      return instagramMediaFailure('media_interrupted');
    }

    const state = item.captureState;
    if (state?.embedAttemptUnresolved === true) return failed('embed_interrupted');

    let used = state?.embedRequestsUsed ?? 0;
    if (used >= MAX_EMBED_REQUESTS) return failed('embed_budget_exhausted');

    const steps = state?.completedSteps ?? [];
    const transcriptStatus = item.transcriptStatus;
    let postPagePending = state?.embedPostPagePending === true;
    let currentItem = item;

    const advance = async (progress: Parameters<typeof checkpoint>[0]): Promise<void> => {
      currentItem = await checkpoint(progress);
    };

    const budget: InstagramEmbedBudget = {
      get used() {
        return used;
      },
      async reserve() {
        await advance({
          completedSteps: [...steps],
          transcriptStatus,
          embedRequestsUsed: used + 1,
          embedAttemptUnresolved: true,
        });
        used += 1;
      },
      async resolve(options) {
        const wasPending = postPagePending;
        postPagePending = options?.postPagePending === true;
        await advance({
          completedSteps: [...steps],
          transcriptStatus,
          embedAttemptUnresolved: false,
          ...(wasPending || postPagePending ? { embedPostPagePending: postPagePending } : {}),
        });
      },
      async commit(caption, mediaType) {
        const transient = mediaPolicy === 'video_first' && mediaType === 'GraphVideo';
        const wasPending = postPagePending;
        postPagePending = false;
        const nextStatus: TranscriptStatus =
          mediaType === 'GraphImage' ? 'not_applicable' : transient ? 'pending' : 'skipped';

        await advance({
          completedSteps: ['caption'],
          transcriptStatus: nextStatus,
          caption,
          embedAttemptUnresolved: false,
          ...(wasPending ? { embedPostPagePending: false } : {}),
          ...(transient ? { igTransientVideo: true } : {}),
        });
      },
    } satisfies InstagramEmbedBudget;

    const result = await fetchEmbed({
      embedUrl: destination.embedUrl,
      postUrl: destination.postUrl,
      shortcode: destination.shortcode,
      budget,
      parse,
      startMode: state?.embedPostPagePending === true ? 'post' : 'embed',
    });
    if (result.kind === 'failed') return failed(result.reason);

    if (result.mediaType === 'GraphImage') return { kind: 'done', mode: 'caption_only_image' };
    if (mediaPolicy === 'never') return { kind: 'done', mode: 'caption_only_video' };
    if (result.videoUrl === null) return instagramMediaFailure('media_url_missing');

    return runMedia({ item: currentItem, videoUrl: result.videoUrl, checkpoint });
  };
}
