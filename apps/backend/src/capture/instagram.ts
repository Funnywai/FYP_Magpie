import type { SavedItem, TranscriptStatus } from '@magpie/shared';

import {
  createInstagramEmbedFetcher,
  MAX_EMBED_REQUESTS,
  type InstagramEmbedBudget,
  type InstagramEmbedDeps,
  type InstagramEmbedFailureReason,
  type InstagramMediaType,
} from './instagram-embed.js';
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
}

function failed(reason: InstagramRunFailure): CaptureOutcome {
  return { kind: 'failed', failureReason: reason, statusReason: STATUS_REASONS[reason] };
}

function captionDoneMode(status: TranscriptStatus): CaptureCompletionMode | null {
  if (status === 'not_applicable') return 'caption_only_image';
  if (status === 'skipped') return 'caption_only_video';
  return null;
}

function hasCompletedCaption(item: SavedItem): boolean {
  return item.captureState?.completedSteps.includes('caption') === true;
}

function completedCaptionOutcome(item: SavedItem): CaptureOutcome | null {
  if (!hasCompletedCaption(item)) return null;
  const mode = captionDoneMode(item.transcriptStatus);
  const caption = item.caption;
  if (mode === null || caption === null || caption.trim().length === 0) {
    return failed('caption_checkpoint_invalid');
  }
  return { kind: 'done', mode };
}

/**
 * Part 3 is caption-only under both `MAGPIE_IG_MEDIA_POLICY=never` and the
 * documented default `video_first`; the transient media path does not exist
 * yet, so the runner reads no policy variable and needs no configuration.
 */
export function createInstagramRunCapture(deps: InstagramRunDeps = {}): RunCapture {
  const fetchEmbed = createInstagramEmbedFetcher(deps);
  const parse = deps.parse ?? parseInstagramEmbed;

  return async (item, checkpoint) => {
    if (item.sourcePlatform !== 'instagram') return defaultRunCapture(item, checkpoint);

    const destination = normalizeInstagramUrl(item.sourceUrl);
    if (!destination) return failed('unsupported_url');

    const recovered = completedCaptionOutcome(item);
    if (recovered !== null) return recovered;

    const state = item.captureState;
    if (state?.embedAttemptUnresolved === true) return failed('embed_interrupted');

    let used = state?.embedRequestsUsed ?? 0;
    if (used >= MAX_EMBED_REQUESTS) return failed('embed_budget_exhausted');

    const steps = state?.completedSteps ?? [];
    const transcriptStatus = item.transcriptStatus;
    let committedMediaType: InstagramMediaType | null = null;

    const budget: InstagramEmbedBudget = {
      get used() {
        return used;
      },
      async reserve() {
        await checkpoint({
          completedSteps: [...steps],
          transcriptStatus,
          embedRequestsUsed: used + 1,
          embedAttemptUnresolved: true,
        });
        used += 1;
      },
      async resolve() {
        await checkpoint({
          completedSteps: [...steps],
          transcriptStatus,
          embedAttemptUnresolved: false,
        });
      },
      async commit(caption, mediaType) {
        committedMediaType = mediaType;
        await checkpoint({
          completedSteps: ['caption'],
          transcriptStatus: mediaType === 'GraphImage' ? 'not_applicable' : 'skipped',
          caption,
          embedAttemptUnresolved: false,
        });
      },
    } satisfies InstagramEmbedBudget;

    const result = await fetchEmbed({
      embedUrl: destination.embedUrl,
      postUrl: destination.postUrl,
      shortcode: destination.shortcode,
      budget,
      parse,
    });
    if (result.kind === 'failed') return failed(result.reason);

    if (committedMediaType === 'GraphImage') return { kind: 'done', mode: 'caption_only_image' };
    if (committedMediaType === 'GraphVideo') return { kind: 'done', mode: 'caption_only_video' };
    return failed('caption_checkpoint_invalid');
  };
}
