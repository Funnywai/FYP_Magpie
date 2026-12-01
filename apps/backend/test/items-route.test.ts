import type { ItemDetailResponse } from '@magpie/shared';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import { createRequireAuth } from '../src/auth/require-auth.js';
import { createItemsRoutes, type ItemsDeps } from '../src/routes/items.js';

const TOKEN = 'eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJ1MSJ9.c2ln';
const USER_ID = 'user-1';
const ITEM_ID = '550e8400-e29b-41d4-a716-446655440000';
const FIELD_ID = '3fa85f64-5717-4562-b3fc-2c963f66afa6';
const SEGMENT_ID = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const TS = '2026-11-22T10:00:00.000+00:00';
const requireAuth = createRequireAuth(async () => ({ sub: USER_ID, sessionId: 'sess-1' }));

const DETAIL: ItemDetailResponse = {
  item: {
    id: ITEM_ID,
    userId: USER_ID,
    sourceUrl: 'https://example.com/reel/1',
    sourcePlatform: 'instagram',
    contentType: 'media',
    title: 'Noodles',
    caption: 'A quick bowl.',
    highlights: ['boil water'],
    labels: ['food'],
    status: 'done',
    transcriptStatus: 'processed',
    createdAt: TS,
    updatedAt: TS,
    statusReason: null,
    captureState: { completedSteps: ['caption', 'transcript'], failureReason: null },
  },
  fields: [
    {
      id: FIELD_ID,
      itemId: ITEM_ID,
      fieldName: 'ingredient',
      fieldValue: 'noodles',
      confidence: 0.9,
      evidenceSource: 'asr',
      evidenceRef: '12.4s',
      verified: false,
      userCorrected: false,
      createdAt: TS,
      updatedAt: TS,
    },
  ],
  transcript: [
    {
      id: SEGMENT_ID,
      itemId: ITEM_ID,
      startSeconds: 1.5,
      endSeconds: 3.5,
      text: '先煲水',
      language: 'yue',
      createdAt: TS,
      updatedAt: TS,
    },
  ],
};

const EMPTY_DETAIL: ItemDetailResponse = {
  item: {
    ...DETAIL.item,
    status: 'queued',
    transcriptStatus: 'pending',
    title: null,
    caption: null,
    highlights: [],
    labels: [],
    captureState: null,
  },
  fields: [],
  transcript: [],
};

function appWithDeps(overrides: Partial<Omit<ItemsDeps, 'requireAuth'>> = {}) {
  const app = new Hono();
  app.route(
    '/api/items',
    createItemsRoutes({
      requireAuth,
      listItems: async () => ({ items: [], hasMore: false }),
      getItemDetail: async () => null,
      deleteItem: async () => false,
      ...overrides,
    }),
  );
  return app;
}

function appWith(listItems: ItemsDeps['listItems']) {
  return appWithDeps({ listItems });
}

describe('GET /api/items', () => {
  it('returns the items for the authenticated user and forwards their token', async () => {
    let receivedToken: string | null = null;
    const res = await appWith(async (accessToken) => {
      receivedToken = accessToken;
      return { items: [], hasMore: false };
    }).request('/api/items', {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ items: [], hasMore: false, nextCursor: null });
    expect(receivedToken).toBe(TOKEN);
  });

  it('requires authentication', async () => {
    const res = await appWith(async () => ({ items: [], hasMore: false })).request('/api/items');
    expect(res.status).toBe(401);
  });

  it('maps an upstream 401 to our envelope', async () => {
    const res = await appWith(async () => {
      throw Object.assign(new Error('JWT expired'), { code: 'PGRST301' });
    }).request('/api/items', { headers: { Authorization: `Bearer ${TOKEN}` } });

    expect(res.status).toBe(401);
    await expect(res.json()).resolves.toEqual({
      error: { code: 'UNAUTHENTICATED', message: 'Invalid or expired session' },
    });
  });

  it('maps an unknown failure to 500 without leaking details', async () => {
    const res = await appWith(async () => {
      throw Object.assign(new Error('relation "saved_items" does not exist'), { code: '42P01' });
    }).request('/api/items', { headers: { Authorization: `Bearer ${TOKEN}` } });

    expect(res.status).toBe(500);
    await expect(res.json()).resolves.toEqual({
      error: { code: 'INTERNAL', message: 'Something went wrong' },
    });
  });
});

describe('GET /api/items/:id', () => {
  it('returns the exact detail body and forwards token, owner, and id', async () => {
    let received: [string, string, string] | null = null;
    const res = await appWithDeps({
      getItemDetail: async (accessToken, userId, itemId) => {
        received = [accessToken, userId, itemId];
        return DETAIL;
      },
    }).request(`/api/items/${ITEM_ID}`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual(DETAIL);
    expect(received).toEqual([TOKEN, USER_ID, ITEM_ID]);
  });

  it('returns empty arrays when the item has no fields or transcript', async () => {
    const res = await appWithDeps({
      getItemDetail: async () => EMPTY_DETAIL,
    }).request(`/api/items/${ITEM_ID}`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual(EMPTY_DETAIL);
  });

  it('rejects a malformed id with the validation envelope and never queries', async () => {
    let called = false;
    const res = await appWithDeps({
      getItemDetail: async () => {
        called = true;
        return DETAIL;
      },
    }).request('/api/items/not-a-uuid', {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual({
      error: { code: 'VALIDATION_FAILED', message: 'Invalid item ID' },
    });
    expect(called).toBe(false);
  });

  it('returns 404 when the item is missing, foreign, or already deleted', async () => {
    const res = await appWithDeps({ getItemDetail: async () => null }).request(
      `/api/items/${ITEM_ID}`,
      { headers: { Authorization: `Bearer ${TOKEN}` } },
    );

    expect(res.status).toBe(404);
    await expect(res.json()).resolves.toEqual({
      error: { code: 'NOT_FOUND', message: 'Item not found' },
    });
  });

  it('maps a database permission failure without leaking upstream details', async () => {
    const res = await appWithDeps({
      getItemDetail: async () => {
        throw Object.assign(new Error('permission denied for table saved_items'), {
          code: '42501',
        });
      },
    }).request(`/api/items/${ITEM_ID}`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });

    expect(res.status).toBe(403);
    await expect(res.json()).resolves.toEqual({
      error: { code: 'FORBIDDEN', message: 'Not allowed' },
    });
  });

  it('maps an unknown detail failure to 500 without leaking details', async () => {
    const res = await appWithDeps({
      getItemDetail: async () => {
        throw new Error('boom: internal detail');
      },
    }).request(`/api/items/${ITEM_ID}`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });

    expect(res.status).toBe(500);
    await expect(res.json()).resolves.toEqual({
      error: { code: 'INTERNAL', message: 'Something went wrong' },
    });
  });
});

describe('DELETE /api/items/:id', () => {
  it('deletes the item and forwards token, owner, and id', async () => {
    let received: [string, string, string] | null = null;
    const res = await appWithDeps({
      deleteItem: async (accessToken, userId, itemId) => {
        received = [accessToken, userId, itemId];
        return true;
      },
    }).request(`/api/items/${ITEM_ID}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${TOKEN}` },
    });

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ ok: true });
    expect(received).toEqual([TOKEN, USER_ID, ITEM_ID]);
  });

  it('returns 404 on the second delete of the same id', async () => {
    let deleted = false;
    const app = appWithDeps({
      deleteItem: async () => {
        if (deleted) return false;
        deleted = true;
        return true;
      },
    });

    const first = await app.request(`/api/items/${ITEM_ID}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    const second = await app.request(`/api/items/${ITEM_ID}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${TOKEN}` },
    });

    expect(first.status).toBe(200);
    await expect(first.json()).resolves.toEqual({ ok: true });
    expect(second.status).toBe(404);
    await expect(second.json()).resolves.toEqual({
      error: { code: 'NOT_FOUND', message: 'Item not found' },
    });
  });

  it('returns 404 when the item is missing or foreign', async () => {
    const res = await appWithDeps({ deleteItem: async () => false }).request(
      `/api/items/${ITEM_ID}`,
      { method: 'DELETE', headers: { Authorization: `Bearer ${TOKEN}` } },
    );

    expect(res.status).toBe(404);
    await expect(res.json()).resolves.toEqual({
      error: { code: 'NOT_FOUND', message: 'Item not found' },
    });
  });

  it('rejects a malformed id with the validation envelope and never deletes', async () => {
    let called = false;
    const res = await appWithDeps({
      deleteItem: async () => {
        called = true;
        return true;
      },
    }).request('/api/items/not-a-uuid', {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${TOKEN}` },
    });

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual({
      error: { code: 'VALIDATION_FAILED', message: 'Invalid item ID' },
    });
    expect(called).toBe(false);
  });

  it('maps a database failure without leaking upstream details', async () => {
    const res = await appWithDeps({
      deleteItem: async () => {
        throw Object.assign(new Error('JWT expired'), { code: 'PGRST301' });
      },
    }).request(`/api/items/${ITEM_ID}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${TOKEN}` },
    });

    expect(res.status).toBe(401);
    await expect(res.json()).resolves.toEqual({
      error: { code: 'UNAUTHENTICATED', message: 'Invalid or expired session' },
    });
  });
});
