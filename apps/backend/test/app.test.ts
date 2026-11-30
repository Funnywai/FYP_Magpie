import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import { app, registerErrorHandlers } from '../src/app.js';

describe('GET /api/health', () => {
  it('returns 200 with { status: "ok" }', async () => {
    const res = await app.request('/api/health');

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ status: 'ok' });
  });
});

describe('GET /api/items', () => {
  it('returns 401 without a Bearer token (auth is enforced)', async () => {
    const res = await app.request('/api/items');

    expect(res.status).toBe(401);
    await expect(res.json()).resolves.toEqual({
      error: {
        code: 'UNAUTHENTICATED',
        message: 'Missing or malformed Authorization header',
      },
    });
  });
});

describe('POST /api/capture', () => {
  it('returns 401 without a Bearer token (capture is mounted behind auth)', async () => {
    const res = await app.request('/api/capture', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com/x' }),
    });

    expect(res.status).toBe(401);
    await expect(res.json()).resolves.toEqual({
      error: {
        code: 'UNAUTHENTICATED',
        message: 'Missing or malformed Authorization header',
      },
    });
  });
});

describe('unknown routes', () => {
  it('returns the error envelope instead of plain text', async () => {
    const res = await app.request('/api/nope');

    expect(res.status).toBe(404);
    await expect(res.json()).resolves.toEqual({
      error: { code: 'NOT_FOUND', message: 'Route not found' },
    });
  });
});

describe('unhandled errors', () => {
  it('returns the error envelope instead of Hono default text', async () => {
    const testApp = registerErrorHandlers(new Hono());
    testApp.get('/boom', () => {
      throw new Error('boom');
    });

    const res = await testApp.request('/boom');

    expect(res.status).toBe(500);
    await expect(res.json()).resolves.toEqual({
      error: { code: 'INTERNAL', message: 'Something went wrong' },
    });
  });
});
