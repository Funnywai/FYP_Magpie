import type { SavedItem } from '@magpie/shared';
import { describe, expect, it } from 'vitest';

import { strings } from '../i18n/strings';
import type { Item } from '../mocks/items';
import { mergeTrackedItem, reconcileListItems, toUiItem, upsertUiItem } from './item-mapper';

const NEWER = '2026-11-11T00:00:00.000Z';
const OLDER = '2026-11-09T00:00:00.000Z';
const TIE = '2026-12-01T12:00:00.123100+00:00';
const SAME_MILLISECOND_LATER = '2026-12-01T12:00:00.123900+00:00';
const CLEARLY_LATER = '2026-12-01T12:00:01.000000+00:00';

const saved: SavedItem = {
  id: 'item-1',
  userId: 'user-1',
  sourceUrl: 'https://www.instagram.com/reel/abc/',
  sourcePlatform: 'instagram',
  contentType: 'place',
  title: 'TST Omakase',
  caption: 'caption',
  highlights: ['尖沙咀', 42],
  labels: ['food'],
  status: 'done',
  transcriptStatus: 'processed',
  createdAt: '2026-11-10T00:00:00.000Z',
  updatedAt: '2026-11-10T00:00:00.000Z',
  statusReason: null,
  captureState: null,
};

describe('toUiItem', () => {
  it('maps the API model to the Home list model', () => {
    expect(toUiItem(saved)).toMatchObject({
      id: 'item-1',
      title: 'TST Omakase',
      platform: 'instagram',
      contentType: 'place',
      status: 'done',
      transcriptStatus: 'processed',
      url: saved.sourceUrl,
      updatedAt: saved.updatedAt,
      meta: { zh: '地點', en: 'Place' },
      highlights: ['尖沙咀'],
      fields: [],
      transcript: [],
      saved: true,
    });
  });

  it('uses the first caption line when the title is missing', () => {
    expect(toUiItem({ ...saved, title: null, caption: 'Omakase in TST\nBook early' }).title).toBe('Omakase in TST');
  });

  it('falls back to the source URL when title and caption are missing', () => {
    expect(toUiItem({ ...saved, title: null, caption: null }).title).toBe(saved.sourceUrl);
  });

  it('surfaces a failed item status reason with a localized next step', () => {
    const mapped = toUiItem({ ...saved, status: 'failed', statusReason: 'The link is dead.' });

    expect(mapped.failure).toEqual({
      reason: { zh: 'The link is dead.', en: 'The link is dead.' },
      next: {
        zh: strings.zh.failedNextFallback,
        en: strings.en.failedNextFallback,
      },
    });
  });

  it('keeps a nonblank status reason exactly as stored', () => {
    const stored = '  Link moved.\nRetry later.  ';
    const mapped = toUiItem({ ...saved, status: 'failed', statusReason: stored });

    expect(mapped.failure?.reason).toEqual({ zh: stored, en: stored });
  });

  it('uses the localized fallback when a status reason is only whitespace', () => {
    const mapped = toUiItem({ ...saved, status: 'needs_media', statusReason: ' \n\t ' });

    expect(mapped.failure).toEqual({
      reason: {
        zh: strings.zh.needsMediaReasonFallback,
        en: strings.en.needsMediaReasonFallback,
      },
      next: {
        zh: strings.zh.needsMediaNextFallback,
        en: strings.en.needsMediaNextFallback,
      },
    });
  });

  it('uses localized fallbacks when a needs_media item has no status reason', () => {
    const mapped = toUiItem({ ...saved, status: 'needs_media', statusReason: null });

    expect(mapped.failure).toEqual({
      reason: {
        zh: strings.zh.needsMediaReasonFallback,
        en: strings.en.needsMediaReasonFallback,
      },
      next: {
        zh: strings.zh.needsMediaNextFallback,
        en: strings.en.needsMediaNextFallback,
      },
    });
  });

  it('does not show a failure for a finished item that carries a status reason', () => {
    const mapped = toUiItem({ ...saved, status: 'done', statusReason: 'internal note' });

    expect(mapped.failure).toBeUndefined();
  });

  it('keeps the failed next step neutral across supported platforms', () => {
    const mapped = toUiItem({ ...saved, status: 'failed', statusReason: null });

    expect(mapped.failure?.next.en).not.toMatch(/instagram/i);
    expect(mapped.failure?.next.zh).not.toMatch(/instagram/i);
  });
});

describe('upsertUiItem', () => {
  it('replaces an existing row without changing its position', () => {
    const first = toUiItem(saved);
    const second = toUiItem({
      ...saved,
      id: 'second',
      sourceUrl: 'https://example.com/second',
    });
    const input = [first, second];
    const before = structuredClone(input);

    const next = upsertUiItem(input, { ...saved, status: 'processing', title: 'Updated', updatedAt: NEWER });

    expect(next).toHaveLength(2);
    expect(next[0]?.id).toBe(first.id);
    expect(next[0]?.status).toBe('processing');
    expect(next[0]?.title).toBe('Updated');
    expect(next[1]?.id).toBe(second.id);
    expect(next).not.toBe(input);
    expect(input).toEqual(before);
  });

  it('preserves local-only UI state while updating server-derived fields', () => {
    const local: Item = {
      ...toUiItem(saved),
      reaction: 'like',
      saved: false,
      setting: 'outdoor',
      pin: { x: 12, y: 34 },
      art: 'sparkle',
      gradient: 4,
      relevance: 77,
      fields: [
        {
          id: 'name',
          label: { zh: '店名', en: 'Name' },
          value: 'Loaded',
          confidence: 90,
          evidence: 'OCR · 0:01',
        },
      ],
      transcript: [{ at: '0:03', lang: 'yue', text: '載入嘅字幕' }],
    };

    const next = upsertUiItem([local], { ...saved, status: 'processing', title: 'Updated', updatedAt: NEWER });

    expect(next[0]).toMatchObject({
      id: saved.id,
      status: 'processing',
      title: 'Updated',
      reaction: 'like',
      saved: false,
      setting: 'outdoor',
      pin: { x: 12, y: 34 },
      art: 'sparkle',
      gradient: 4,
      relevance: 77,
    });
    expect(next[0]?.fields).toBe(local.fields);
    expect(next[0]?.transcript).toBe(local.transcript);
  });

  it('inserts a new item at the front', () => {
    const first = toUiItem(saved);
    const nextSaved = { ...saved, id: 'new-id', sourceUrl: 'https://example.com/new' };

    const next = upsertUiItem([first], nextSaved);

    expect(next.map((item) => item.id)).toEqual(['new-id', first.id]);
  });

  it('keeps the existing terminal row when an upsert arrives with an older updatedAt', () => {
    const terminal = toUiItem({ ...saved, status: 'done', updatedAt: NEWER });

    const next = upsertUiItem([terminal], { ...saved, status: 'processing', updatedAt: OLDER });

    expect(next[0]?.status).toBe('done');
    expect(next[0]?.updatedAt).toBe(NEWER);
  });

  it('lets the incoming row win when timestamps cannot be compared', () => {
    const existing: Item = { ...toUiItem(saved), updatedAt: undefined };

    const next = upsertUiItem([existing], { ...saved, status: 'processing', updatedAt: OLDER });

    expect(next[0]?.status).toBe('processing');
  });
});

describe('reconcileListItems', () => {
  it('keeps a newer current row while accepting a newer response row and its order', () => {
    const current = [
      toUiItem({ ...saved, id: 'keep', status: 'done', updatedAt: NEWER }),
      toUiItem({ ...saved, id: 'gone', updatedAt: OLDER }),
    ];
    const response: SavedItem[] = [
      { ...saved, id: 'keep', status: 'processing', updatedAt: OLDER },
      { ...saved, id: 'fresh', status: 'processing', updatedAt: NEWER },
    ];

    const next = reconcileListItems(current, response);

    expect(next.map((item) => item.id)).toEqual(['keep', 'fresh']);
    expect(next[0]?.status).toBe('done');
    expect(next[0]?.updatedAt).toBe(NEWER);
    expect(next[1]?.status).toBe('processing');
  });

  it('preserves local-only UI state when the response row is newer', () => {
    const local: Item = {
      ...toUiItem({ ...saved, status: 'processing', updatedAt: OLDER }),
      reaction: 'like',
      saved: false,
      setting: 'outdoor',
      pin: { x: 12, y: 34 },
      art: 'sparkle',
      gradient: 4,
      relevance: 77,
      fields: [
        {
          id: 'name',
          label: { zh: '店名', en: 'Name' },
          value: 'Loaded',
          confidence: 90,
          evidence: 'OCR · 0:01',
        },
      ],
      transcript: [{ at: '0:03', lang: 'yue', text: '載入嘅字幕' }],
    };

    const next = reconcileListItems([local], [
      { ...saved, status: 'done', title: 'Updated', updatedAt: NEWER },
    ]);

    expect(next[0]).toMatchObject({
      id: saved.id,
      status: 'done',
      title: 'Updated',
      reaction: 'like',
      saved: false,
      setting: 'outdoor',
      pin: { x: 12, y: 34 },
      art: 'sparkle',
      gradient: 4,
      relevance: 77,
    });
    expect(next[0]?.fields).toBe(local.fields);
    expect(next[0]?.transcript).toBe(local.transcript);
  });

  it('drops an old failure when a newer response row is done', () => {
    const failed = toUiItem({ ...saved, status: 'failed', statusReason: 'The link is dead.', updatedAt: OLDER });
    expect(failed.failure).toBeDefined();

    const next = reconcileListItems([failed], [{ ...saved, status: 'done', updatedAt: NEWER }]);

    expect(next[0]?.status).toBe('done');
    expect(next[0]?.failure).toBeUndefined();
  });
});

describe('timestamp reconciliation', () => {
  function terminal(reason: string, updatedAt: string) {
    return toUiItem({ ...saved, status: 'failed', statusReason: reason, updatedAt });
  }

  function processing(updatedAt: string): SavedItem {
    return { ...saved, status: 'processing', statusReason: null, updatedAt };
  }

  it('keeps a terminal snapshot and its reason when the list row has the exact same timestamp', () => {
    const next = reconcileListItems([terminal('The link is dead.', TIE)], [processing(TIE)]);

    expect(next[0]?.status).toBe('failed');
    expect(next[0]?.updatedAt).toBe(TIE);
    expect(next[0]?.failure?.reason.en).toBe('The link is dead.');
  });

  it('keeps a terminal snapshot when the list row is in the same millisecond but an earlier microsecond', () => {
    const next = reconcileListItems(
      [terminal('The link is dead.', SAME_MILLISECOND_LATER)],
      [processing(TIE)],
    );

    expect(next[0]?.status).toBe('failed');
    expect(next[0]?.updatedAt).toBe(SAME_MILLISECOND_LATER);
    expect(next[0]?.failure?.reason.en).toBe('The link is dead.');
  });

  it('lets a clearly newer list row win with its own terminal reason', () => {
    const next = reconcileListItems(
      [toUiItem(processing(TIE))],
      [{ ...saved, status: 'failed', statusReason: 'New reason.', updatedAt: CLEARLY_LATER }],
    );

    expect(next[0]?.status).toBe('failed');
    expect(next[0]?.updatedAt).toBe(CLEARLY_LATER);
    expect(next[0]?.failure?.reason.en).toBe('New reason.');
  });

  it('keeps a terminal upsert when the incoming row is only a stale processing copy', () => {
    const next = upsertUiItem(
      [terminal('The link is dead.', SAME_MILLISECOND_LATER)],
      processing(TIE),
    );

    expect(next[0]?.status).toBe('failed');
    expect(next[0]?.failure?.reason.en).toBe('The link is dead.');
  });

  it('lets a terminal upsert replace a processing row with the exact same timestamp', () => {
    const next = upsertUiItem([toUiItem(processing(TIE))], {
      ...saved,
      status: 'failed',
      statusReason: 'Now failed.',
      updatedAt: TIE,
    });

    expect(next[0]?.status).toBe('failed');
    expect(next[0]?.failure?.reason.en).toBe('Now failed.');
  });
});

describe('first page entry with a known tracker snapshot', () => {
  function queued(updatedAt: string): SavedItem {
    return { ...saved, id: 'new-id', sourceUrl: 'https://example.com/new', status: 'queued', statusReason: null, updatedAt };
  }

  it('uses a newer tracker snapshot for an id that enters the page for the first time', () => {
    const known = new Map<string, SavedItem>([
      [
        'new-id',
        { ...saved, id: 'new-id', sourceUrl: 'https://example.com/new', status: 'failed', statusReason: 'The link is dead.', updatedAt: SAME_MILLISECOND_LATER },
      ],
    ]);

    const next = reconcileListItems([], [queued(TIE)], known);

    expect(next).toHaveLength(1);
    expect(next[0]).toMatchObject({
      id: 'new-id',
      status: 'failed',
      updatedAt: SAME_MILLISECOND_LATER,
      failure: { reason: { en: 'The link is dead.' } },
    });
  });

  it('uses the tracker snapshot on an exact timestamp tie', () => {
    const known = new Map<string, SavedItem>([
      ['new-id', { ...saved, id: 'new-id', sourceUrl: 'https://example.com/new', status: 'failed', statusReason: 'The link is dead.', updatedAt: TIE }],
    ]);

    const next = reconcileListItems([], [queued(TIE)], known);

    expect(next[0]?.status).toBe('failed');
    expect(next[0]?.failure?.reason.en).toBe('The link is dead.');
  });

  it('keeps a clearly newer list row over the known snapshot', () => {
    const known = new Map<string, SavedItem>([
      ['new-id', { ...saved, id: 'new-id', sourceUrl: 'https://example.com/new', status: 'failed', statusReason: 'Old reason.', updatedAt: TIE }],
    ]);

    const next = reconcileListItems([], [{ ...saved, id: 'new-id', sourceUrl: 'https://example.com/new', status: 'done', updatedAt: CLEARLY_LATER }], known);

    expect(next[0]?.status).toBe('done');
    expect(next[0]?.failure).toBeUndefined();
  });

  it('never inserts a known snapshot that is not on the page', () => {
    const offPage: SavedItem = {
      ...saved,
      id: 'off-page',
      status: 'failed',
      statusReason: 'The link is dead.',
      updatedAt: TIE,
    };
    const known = new Map<string, SavedItem>([['off-page', offPage]]);

    expect(reconcileListItems([], [], known)).toEqual([]);
  });

  it('does not turn processing back into queued on an exact timestamp tie', () => {
    const next = reconcileListItems(
      [toUiItem({ ...saved, status: 'processing', updatedAt: TIE })],
      [{ ...saved, status: 'queued', statusReason: null, updatedAt: TIE }],
    );

    expect(next[0]?.status).toBe('processing');
  });

  it('uses a processing snapshot over a first-page queued row on an exact tie', () => {
    const known = new Map<string, SavedItem>([
      ['new-id', { ...saved, id: 'new-id', sourceUrl: 'https://example.com/new', status: 'processing', updatedAt: TIE }],
    ]);

    const next = reconcileListItems([], [queued(TIE)], known);

    expect(next[0]?.status).toBe('processing');
  });
});

describe('mergeTrackedItem', () => {
  it('updates a row already on the server page without moving it', () => {
    const first = toUiItem(saved);
    const second = toUiItem({ ...saved, id: 'second', sourceUrl: 'https://example.com/second' });

    const next = mergeTrackedItem(
      [first, second],
      { ...saved, status: 'processing', title: 'Tracked', updatedAt: NEWER },
    );

    expect(next.map((item) => item.id)).toEqual([saved.id, 'second']);
    expect(next[0]).toMatchObject({ id: saved.id, status: 'processing', title: 'Tracked' });
    expect(next[1]).toBe(second);
  });

  it('does not turn an existing processing row back into queued on an exact tie', () => {
    const existing = toUiItem({ ...saved, status: 'processing', updatedAt: TIE });

    const next = mergeTrackedItem([existing], { ...saved, status: 'queued', statusReason: null, updatedAt: TIE });

    expect(next[0]?.status).toBe('processing');
  });

  it('never inserts a tracked item that is no longer on the server page', () => {
    const page = Array.from({ length: 20 }, (_, index) =>
      toUiItem({ ...saved, id: `page-${index}`, sourceUrl: `https://example.com/${index}` }),
    );

    const next = mergeTrackedItem(page, { ...saved, id: 'old-pending', status: 'processing' });

    expect(next).toHaveLength(20);
    expect(next.map((item) => item.id)).toEqual(page.map((item) => item.id));
    expect(next[0]).toBe(page[0]);
  });
});
