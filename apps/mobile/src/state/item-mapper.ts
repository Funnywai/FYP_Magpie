import type { SavedItem } from '@magpie/shared';

import { strings } from '../i18n/strings';
import type { Item } from '../mocks/items';

type Failure = NonNullable<Item['failure']>;

/**
 * Terminal non-done statuses must never look successful: surface the stored
 * reason and always offer a localized next step. The stored reason is already
 * user-facing, so it is shown verbatim in both languages rather than guessed at.
 */
export function failureFor(saved: SavedItem): Failure | undefined {
  if (saved.status !== 'failed' && saved.status !== 'needs_media') return undefined;

  const fallback: Failure =
    saved.status === 'failed'
      ? {
          reason: { zh: strings.zh.failedReasonFallback, en: strings.en.failedReasonFallback },
          next: { zh: strings.zh.failedNextFallback, en: strings.en.failedNextFallback },
        }
      : {
          reason: { zh: strings.zh.needsMediaReasonFallback, en: strings.en.needsMediaReasonFallback },
          next: { zh: strings.zh.needsMediaNextFallback, en: strings.en.needsMediaNextFallback },
        };

  // SPEC §5: render a nonblank reason exactly as stored, whitespace included.
  const reason = saved.statusReason;
  return reason && reason.trim() ? { reason: { zh: reason, en: reason }, next: fallback.next } : fallback;
}

/**
 * Adapter between the API model (`SavedItem`) and the rich UI model (`Item`).
 * The list endpoint does not return per-field values or transcript segments,
 * so those stay empty until the detail endpoint fills them in later.
 */
export function toUiItem(saved: SavedItem): Item {
  const highlights = saved.highlights.filter((value): value is string => typeof value === 'string');
  const failure = failureFor(saved);

  return {
    id: saved.id,
    title: saved.title ?? saved.sourceUrl,
    platform: saved.sourcePlatform,
    contentType: saved.contentType,
    status: saved.status,
    transcriptStatus: saved.transcriptStatus,
    meta: {
      zh: strings.zh.contentLabel[saved.contentType],
      en: strings.en.contentLabel[saved.contentType],
    },
    url: saved.sourceUrl,
    updatedAt: saved.updatedAt,
    art: 'link',
    gradient: 0,
    relevance: 0,
    highlights,
    fields: [],
    transcript: [],
    ...(failure ? { failure } : {}),
    saved: true,
  };
}

/**
 * Server-derived fields come from `toUiItem`; everything the UI owns (reaction,
 * saved toggle, loaded detail, thumbnail presentation) survives a refresh.
 */
function withLocalState(next: Item, existing: Item): Item {
  return {
    ...next,
    saved: existing.saved,
    art: existing.art,
    gradient: existing.gradient,
    relevance: existing.relevance,
    fields: existing.fields,
    transcript: existing.transcript,
    ...(existing.reaction ? { reaction: existing.reaction } : {}),
    ...(existing.setting ? { setting: existing.setting } : {}),
    ...(existing.pin ? { pin: existing.pin } : {}),
  };
}

/** Replace a row in place, keeping its local-only UI state, or insert a newly discovered item at the front. */
export function upsertUiItem(items: readonly Item[], saved: SavedItem): Item[] {
  const next = toUiItem(saved);
  const existing = items.find((item) => item.id === saved.id);
  if (!existing) return [next, ...items];
  if (isNewer(existing.updatedAt, saved.updatedAt)) return [...items];
  return items.map((item) => (item.id === saved.id ? withLocalState(next, item) : item));
}

function toMillis(value: string | undefined): number | null {
  if (!value) return null;
  const millis = Date.parse(value);
  return Number.isNaN(millis) ? null : millis;
}

/** True only when both timestamps parse and `candidate` is strictly newer. */
function isNewer(candidate: string | undefined, baseline: string | undefined): boolean {
  const candidateMillis = toMillis(candidate);
  const baselineMillis = toMillis(baseline);
  return candidateMillis !== null && baselineMillis !== null && candidateMillis > baselineMillis;
}

/**
 * A list response can be older than a tracker row that already landed. Keep the
 * newer local row, merge the server-derived one otherwise, and drop rows the
 * response no longer contains.
 */
export function reconcileListItems(current: readonly Item[], savedItems: readonly SavedItem[]): Item[] {
  const byId = new Map(current.map((item): [string, Item] => [item.id, item]));
  return savedItems.map((saved) => {
    const next = toUiItem(saved);
    const existing = byId.get(saved.id);
    if (!existing) return next;
    if (isNewer(existing.updatedAt, saved.updatedAt)) return existing;
    return withLocalState(next, existing);
  });
}
