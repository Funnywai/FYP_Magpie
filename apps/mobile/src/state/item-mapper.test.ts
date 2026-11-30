import type { SavedItem } from '@magpie/shared';
import { describe, expect, it } from 'vitest';

import { strings } from '../i18n/strings';
import type { Item } from '../mocks/items';
import { reconcileListItems, toUiItem, upsertUiItem } from './item-mapper';

const NEWER = '2026-11-11T00:00:00.000Z';
const OLDER = '2026-11-09T00:00:00.000Z';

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

  it('falls back to the source URL when the title is missing', () => {
    expect(toUiItem({ ...saved, title: null }).title).toBe(saved.sourceUrl);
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

    const next = upsertUiItem(input, { ...saved, status: 'processing', title: 'Updated' });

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

    const next = upsertUiItem([local], { ...saved, status: 'processing', title: 'Updated' });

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
