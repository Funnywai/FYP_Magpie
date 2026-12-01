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
  if (shouldKeepExisting(existing, saved)) return [...items];
  return items.map((item) => (item.id === saved.id ? withLocalState(next, item) : item));
}

/**
 * A tracker snapshot may only refresh a row the server page already contains.
 * Inserting one here would push an item that fell off page one back to the top
 * and break the server's 20-row order and hasMore.
 */
export function mergeTrackedItem(items: readonly Item[], saved: SavedItem): Item[] {
  const existing = items.find((item) => item.id === saved.id);
  if (!existing || shouldKeepExisting(existing, saved)) return [...items];
  const next = toUiItem(saved);
  return items.map((item) => (item.id === saved.id ? withLocalState(next, item) : item));
}

type Timestamp = { readonly millis: number; readonly fraction: string };

const TIMESTAMP_PARTS = /^(.*?)(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2})$/;

/**
 * PostgREST emits microsecond timestamps while `Date.parse` truncates the
 * fraction to milliseconds. Keep the fraction so a stale row in the same
 * millisecond cannot look equal to the tracker's later snapshot.
 */
function toTimestamp(value: string | undefined): Timestamp | null {
  if (!value) return null;
  const match = TIMESTAMP_PARTS.exec(value);
  if (!match) return null;
  const millis = Date.parse(`${match[1]}${match[3]}`);
  if (Number.isNaN(millis)) return null;
  return { millis, fraction: (match[2] ?? '').padEnd(6, '0').slice(0, 6) };
}

/** Positive when `candidate` is newer, negative when older, 0 when equal; null when incomparable. */
function compareTimestamps(candidate: string | undefined, baseline: string | undefined): number | null {
  const left = toTimestamp(candidate);
  const right = toTimestamp(baseline);
  if (!left || !right) return null;
  if (left.millis !== right.millis) return left.millis > right.millis ? 1 : -1;
  if (left.fraction === right.fraction) return 0;
  return left.fraction > right.fraction ? 1 : -1;
}

function isTerminal(status: SavedItem['status']): boolean {
  return status === 'done' || status === 'failed' || status === 'needs_media';
}

/**
 * The incoming row wins only when it is strictly newer, or when timestamps tie
 * and it carries the terminal state. Otherwise a stale list read can replace a
 * terminal tracker snapshot and clear its status_reason.
 */
function shouldKeepExisting(existing: Item, saved: SavedItem): boolean {
  const order = compareTimestamps(saved.updatedAt, existing.updatedAt);
  if (order === null) return false;
  if (order !== 0) return order < 0;
  return isTerminal(existing.status) && !isTerminal(saved.status);
}

/**
 * A list response can be older than a tracker row that already landed. Keep the
 * newer local row, merge the server-derived one otherwise, and drop rows the
 * response no longer contains.
 */
export function reconcileListItems(current: readonly Item[], savedItems: readonly SavedItem[]): Item[] {
  const byId = new Map(current.map((item): [string, Item] => [item.id, item]));
  return savedItems.map((saved) => {
    const existing = byId.get(saved.id);
    if (!existing) return toUiItem(saved);
    if (shouldKeepExisting(existing, saved)) return existing;
    return withLocalState(toUiItem(saved), existing);
  });
}
