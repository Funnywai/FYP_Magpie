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
/** Stored title, else the caption's first line, else the URL as a last resort. */
export function displayTitle(saved: Pick<SavedItem, 'title' | 'caption' | 'sourceUrl'>): string {
  const line = saved.caption?.trim().split('\n')[0]?.trim();
  return saved.title?.trim() || (line ? line.slice(0, 80) : '') || saved.sourceUrl;
}

export function toUiItem(saved: SavedItem): Item {
  const highlights = saved.highlights.filter((value): value is string => typeof value === 'string');
  const failure = failureFor(saved);

  return {
    id: saved.id,
    title: displayTitle(saved),
    ...(saved.caption ? { caption: saved.caption } : {}),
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

/** Pipeline order used only to break an exact timestamp tie; terminal states outrank in-flight ones. */
function statusRank(status: SavedItem['status']): number {
  if (isTerminal(status)) return 2;
  return status === 'processing' ? 1 : 0;
}

/**
 * The incoming row wins when it is strictly newer. On an exact tie, keep the
 * more advanced status so a stale list read cannot turn processing back into
 * queued or clear a terminal reason.
 */
function shouldKeepExisting(existing: Item, saved: SavedItem): boolean {
  const order = compareTimestamps(saved.updatedAt, existing.updatedAt);
  if (order === null) return false;
  if (order !== 0) return order < 0;
  return statusRank(existing.status) > statusRank(saved.status);
}

/**
 * The list response decides which ids are on the page; this picks the version
 * to show for one of those ids. A tracker snapshot can already be newer than a
 * row that is only now entering the page.
 */
function freshestSaved(listRow: SavedItem, known: SavedItem | undefined): SavedItem {
  if (!known) return listRow;
  const order = compareTimestamps(known.updatedAt, listRow.updatedAt);
  if (order !== null && order !== 0) return order > 0 ? known : listRow;
  return statusRank(known.status) >= statusRank(listRow.status) ? known : listRow;
}

/**
 * A list response can be older than a tracker row that already landed. Keep the
 * newer version for each id the response contains, merge local-only state, and
 * drop rows the response no longer contains. Page membership, order, and
 * hasMore always come from the list response.
 */
export function reconcileListItems(
  current: readonly Item[],
  savedItems: readonly SavedItem[],
  knownSnapshots: ReadonlyMap<string, SavedItem> = new Map(),
): Item[] {
  const byId = new Map(current.map((item): [string, Item] => [item.id, item]));
  return savedItems.map((saved) => {
    const chosen = freshestSaved(saved, knownSnapshots.get(saved.id));
    const existing = byId.get(saved.id);
    if (!existing) return toUiItem(chosen);
    if (shouldKeepExisting(existing, chosen)) return existing;
    return withLocalState(toUiItem(chosen), existing);
  });
}
