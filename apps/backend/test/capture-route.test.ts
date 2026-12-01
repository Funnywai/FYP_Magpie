import { EventEmitter } from 'node:events';
import type { ServerResponse } from 'node:http';

import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createRequireAuth } from '../src/auth/require-auth.js';
import { InvalidTokenError } from '../src/auth/verify.js';
import {
  hasSupportedInstagramPath,
  normalizeInstagramUrl,
  resolveSourcePlatform,
} from '../src/capture/source.js';
import { insertCaptureForUser, type NewCapture } from '../src/db/items.js';
import {
  createCaptureRoutes,
  type CaptureBindings,
  type CaptureDeps,
  type CaptureQueue,
} from '../src/routes/capture.js';

const { createServiceClientMock, createUserClientMock, rpcMock } = vi.hoisted(() => ({
  createServiceClientMock: vi.fn(),
  createUserClientMock: vi.fn(),
  rpcMock: vi.fn(),
}));

vi.mock('../src/db/client.js', () => ({
  createServiceClient: createServiceClientMock,
  createUserClient: createUserClientMock,
}));

const TOKEN = 'eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJ1MSJ9.c2ln';
const USER_ID = 'user-1';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VALIDATION_BODY = {
  error: { code: 'VALIDATION_FAILED', message: 'A valid HTTP or HTTPS URL is required' },
};

const requireAuth = createRequireAuth(async () => ({ sub: USER_ID, sessionId: 'sess-1' }));

function tick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

interface QueueHarness {
  queue: CaptureQueue;
  releases: string[];
  isReserved: (itemId: string) => boolean;
}

function makeQueue(): QueueHarness {
  const reserved = new Set<string>();
  const releases: string[] = [];
  return {
    queue: {
      reserve(itemId) {
        reserved.add(itemId);
      },
      release(itemId) {
        reserved.delete(itemId);
        releases.push(itemId);
      },
    },
    releases,
    isReserved: (itemId) => reserved.has(itemId),
  };
}

interface Recorder {
  input: NewCapture | null;
  userId: string | null;
  reservedWhenCalled: boolean;
}

interface SetupOptions {
  insertCapture?: CaptureDeps['insertCapture'];
  queue?: CaptureQueue;
}

function setup(options: SetupOptions = {}) {
  const harness = makeQueue();
  const recorder: Recorder = { input: null, userId: null, reservedWhenCalled: false };

  const defaultInsert: CaptureDeps['insertCapture'] = async (userId, input) => {
    recorder.input = input;
    recorder.userId = userId;
    recorder.reservedWhenCalled = harness.isReserved(input.id);
    return { itemId: input.id, created: true };
  };

  const app = new Hono<{ Bindings: CaptureBindings }>();
  app.route(
    '/api/capture',
    createCaptureRoutes({
      requireAuth,
      insertCapture: options.insertCapture ?? defaultInsert,
      queue: options.queue ?? harness.queue,
    }),
  );

  return { app, ...harness, recorder };
}

interface PostOptions {
  body?: string;
  contentType?: string | null;
  env?: CaptureBindings;
}

function postCapture(app: Hono<{ Bindings: CaptureBindings }>, options: PostOptions = {}) {
  const headers: Record<string, string> = { Authorization: `Bearer ${TOKEN}` };
  if (options.contentType !== null) {
    headers['Content-Type'] = options.contentType ?? 'application/json';
  }
  const init: RequestInit = { method: 'POST', headers };
  if (options.body !== undefined) init.body = options.body;

  return app.request('/api/capture', init, options.env);
}

class FakeOutgoing extends EventEmitter {
  writableEnded = false;
  destroyed = false;
}

function asServerResponse(outgoing: FakeOutgoing): ServerResponse {
  return outgoing as unknown as ServerResponse;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('resolveSourcePlatform', () => {
  it.each([
    ['https://instagram.com/reel/abc', 'instagram'],
    ['https://youtube.com/watch?v=abc', 'youtube'],
    ['https://youtu.be/abc', 'youtube'],
    ['https://threads.net/@user/post/abc', 'threads'],
    ['https://threads.com/@user/post/abc', 'threads'],
    ['https://example.com/anything', 'other'],
  ])('classifies exact domain %s as %s', (url, expected) => {
    expect(resolveSourcePlatform(url)).toBe(expected);
  });

  it.each([
    ['https://www.instagram.com/reel/abc', 'instagram'],
    ['https://m.youtube.com/watch?v=abc', 'youtube'],
    ['https://www.threads.net/@user/post/abc', 'threads'],
  ])('classifies dot-delimited subdomain %s as %s', (url, expected) => {
    expect(resolveSourcePlatform(url)).toBe(expected);
  });

  it.each([
    ['https://instagram.com./reel/abc', 'instagram'],
    ['https://www.youtube.com./watch?v=abc', 'youtube'],
  ])('ignores a single trailing DNS dot in %s', (url, expected) => {
    expect(resolveSourcePlatform(url)).toBe(expected);
  });

  it.each([
    ['https://WWW.INSTAGRAM.COM/reel/abc', 'instagram'],
    ['https://YouTube.COM/watch?v=abc', 'youtube'],
    ['https://WWW.THREADS.COM/@user/post/abc', 'threads'],
  ])('resolves host case-insensitively for %s', (url, expected) => {
    expect(resolveSourcePlatform(url)).toBe(expected);
  });

  it.each([
    'https://notinstagram.com/reel/abc',
    'https://instagram.com.evil.com/reel/abc',
    'https://evil.com/instagram.com',
    'https://youtube.com.evil.com/watch?v=abc',
    'https://notyoutu.be/abc',
    'not a url',
  ])('never classifies lookalike or malformed %s as a supported platform', (url) => {
    expect(resolveSourcePlatform(url)).toBe('other');
  });
});

describe('hasSupportedInstagramPath', () => {
  it.each([
    'https://www.instagram.com/reel/abc123',
    'https://www.instagram.com/reel/abc123/',
    'https://www.instagram.com/reels/abc123',
    'https://www.instagram.com/reels/abc123/',
    'https://www.instagram.com/p/abc123',
    'https://www.instagram.com/p/abc123/',
  ])('accepts supported path shape %s', (url) => {
    expect(hasSupportedInstagramPath(url)).toBe(true);
  });

  it.each([
    'https://www.instagram.com/reel/abc123/?igsh=tracking',
    'https://www.instagram.com/p/abc123?utm_source=share',
    'https://www.instagram.com/reel/abc123#comments',
  ])('ignores query strings and fragments for %s', (url) => {
    expect(hasSupportedInstagramPath(url)).toBe(true);
  });

  it.each([
    'https://www.instagram.com/',
    'https://www.instagram.com/reel',
    'https://www.instagram.com/reel/',
    'https://www.instagram.com/reels/',
    'https://www.instagram.com/p/',
    'https://www.instagram.com/reel/abc123/extra',
    'https://www.instagram.com/reel/abc123//',
    'https://www.instagram.com/explore/abc123',
    'https://www.instagram.com/stories/abc123',
    'https://evil.com/reel/abc123',
    'not a url',
  ])('rejects unsupported path shape %s', (url) => {
    expect(hasSupportedInstagramPath(url)).toBe(false);
  });
});

describe('normalizeInstagramUrl', () => {
  it.each([
    ['https://www.instagram.com/reel/AbC-123_x', 'https://www.instagram.com/reel/AbC-123_x/'],
    ['https://www.instagram.com/reel/AbC-123_x/', 'https://www.instagram.com/reel/AbC-123_x/'],
    ['https://www.instagram.com/reels/AbC-123_x', 'https://www.instagram.com/reel/AbC-123_x/'],
    ['https://www.instagram.com/reels/AbC-123_x/', 'https://www.instagram.com/reel/AbC-123_x/'],
    ['https://www.instagram.com/p/AbC-123_x', 'https://www.instagram.com/p/AbC-123_x/'],
    ['https://www.instagram.com/p/AbC-123_x/', 'https://www.instagram.com/p/AbC-123_x/'],
    ['http://m.instagram.com/p/AbC-123_x/', 'https://www.instagram.com/p/AbC-123_x/'],
    ['https://www.instagram.com./reel/AbC-123_x', 'https://www.instagram.com/reel/AbC-123_x/'],
    [
      'https://WWW.INSTAGRAM.COM/reel/AbC-123_x/?igsh=tracking#comments',
      'https://www.instagram.com/reel/AbC-123_x/',
    ],
    ['https://www.instagram.com:443/reel/AbC-123_x', 'https://www.instagram.com/reel/AbC-123_x/'],
    ['http://www.instagram.com:80/reel/AbC-123_x', 'https://www.instagram.com/reel/AbC-123_x/'],
  ])('builds the canonical embed and post URLs for %s', (url, postUrl) => {
    expect(normalizeInstagramUrl(url)).toEqual({
      shortcode: 'AbC-123_x',
      embedUrl: 'https://www.instagram.com/reel/AbC-123_x/embed/captioned/',
      postUrl,
    });
  });

  it('keeps the shortcode case and characters exactly as shared', () => {
    expect(normalizeInstagramUrl('https://www.instagram.com/p/XyZ_09-')?.shortcode).toBe('XyZ_09-');
  });

  it.each([
    'ftp://www.instagram.com/reel/abc123',
    'javascript:alert(1)',
    '//www.instagram.com/reel/abc123',
    'https://user@www.instagram.com/reel/abc123',
    'https://user:secret@www.instagram.com/reel/abc123',
    'https://www.instagram.com:8443/reel/abc123',
    'https://www.instagram.com:80/reel/abc123',
    'https://evil.com/reel/abc123',
    'https://notinstagram.com/reel/abc123',
    'https://instagram.com.evil.com/reel/abc123',
    'https://www.instagram.com/',
    'https://www.instagram.com/reel',
    'https://www.instagram.com/reel/',
    'https://www.instagram.com/reels/',
    'https://www.instagram.com/p/',
    'https://www.instagram.com/reel/abc123/extra',
    'https://www.instagram.com/reel/abc123//',
    'https://www.instagram.com/reel/abc%2F123',
    'https://www.instagram.com/reel/abc%2D123',
    'https://www.instagram.com/explore/abc123',
    'not a url',
  ])('rejects %s', (url) => {
    expect(normalizeInstagramUrl(url)).toBeNull();
  });
});

describe('insertCaptureForUser', () => {
  const id = '550e8400-e29b-41d4-a716-446655440000';
  const submissionId = '650e8400-e29b-41d4-a716-446655440001';
  const input: NewCapture = {
    id,
    sourceUrl: 'https://www.instagram.com/reel/abc123/?igsh=track',
    sourcePlatform: 'instagram',
    submissionId,
  };

  it('uses the service RPC with the verified owner and fixed queued state', async () => {
    rpcMock.mockReturnValue({
      overrideTypes: async () => ({ data: [{ item_id: id, created: true }], error: null }),
    });
    createServiceClientMock.mockReturnValue({ rpc: rpcMock });

    await expect(insertCaptureForUser(USER_ID, input)).resolves.toEqual({
      itemId: id,
      created: true,
    });
    expect(rpcMock).toHaveBeenCalledWith('create_capture_item', {
      p_id: id,
      p_user_id: USER_ID,
      p_source_url: input.sourceUrl,
      p_source_platform: 'instagram',
      p_submission_id: submissionId,
    });
  });

  it('returns the existing owner item on a replay without creating another', async () => {
    rpcMock.mockReturnValue({
      overrideTypes: async () => ({ data: [{ item_id: id, created: false }], error: null }),
    });
    createServiceClientMock.mockReturnValue({ rpc: rpcMock });

    await expect(insertCaptureForUser(USER_ID, input)).resolves.toEqual({
      itemId: id,
      created: false,
    });
  });

  it('propagates an insert failure', async () => {
    rpcMock.mockReturnValue({
      overrideTypes: async () => ({
        data: null,
        error: { code: '42501', message: 'denied' },
      }),
    });
    createServiceClientMock.mockReturnValue({ rpc: rpcMock });

    await expect(
      insertCaptureForUser(USER_ID, {
        id,
        sourceUrl: 'https://example.com',
        sourcePlatform: 'other',
        submissionId,
      }),
    ).rejects.toMatchObject({ code: '42501', message: 'denied' });
  });

  it('fails closed when the RPC returns no row', async () => {
    rpcMock.mockReturnValue({
      overrideTypes: async () => ({ data: [], error: null }),
    });
    createServiceClientMock.mockReturnValue({ rpc: rpcMock });

    await expect(insertCaptureForUser(USER_ID, input)).rejects.toThrow(
      'Capture insert returned no row',
    );
  });
});

describe('POST /api/capture auth', () => {
  it('returns 401 when the Authorization header is missing', async () => {
    const { app } = setup();
    const res = await app.request('/api/capture', { method: 'POST', body: '{}' });

    expect(res.status).toBe(401);
    await expect(res.json()).resolves.toEqual({
      error: { code: 'UNAUTHENTICATED', message: 'Missing or malformed Authorization header' },
    });
  });

  it('returns 401 when token verification reports an invalid token', async () => {
    const app = new Hono<{ Bindings: CaptureBindings }>();
    app.route(
      '/api/capture',
      createCaptureRoutes({
        requireAuth: createRequireAuth(async () => {
          throw new InvalidTokenError('bad signature');
        }),
        insertCapture: async (_token, input) => ({ itemId: input.id, created: true }),
        queue: makeQueue().queue,
      }),
    );

    const res = await postCapture(app, { body: '{}' });

    expect(res.status).toBe(401);
    await expect(res.json()).resolves.toEqual({
      error: { code: 'UNAUTHENTICATED', message: 'Invalid or expired token' },
    });
  });
});

describe('POST /api/capture validation', () => {
  it('rejects a missing content type', async () => {
    const { app, releases } = setup();
    const res = await postCapture(app, {
      contentType: null,
      body: JSON.stringify({ url: 'https://www.instagram.com/reel/abc' }),
    });

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual(VALIDATION_BODY);
    expect(releases).toEqual([]);
  });

  it('rejects a non-JSON content type', async () => {
    const { app, releases } = setup();
    const res = await postCapture(app, {
      contentType: 'text/plain',
      body: JSON.stringify({ url: 'https://www.instagram.com/reel/abc' }),
    });

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual(VALIDATION_BODY);
    expect(releases).toEqual([]);
  });

  it('rejects malformed JSON', async () => {
    const { app, releases } = setup();
    const res = await postCapture(app, { body: '{not json' });

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual(VALIDATION_BODY);
    expect(releases).toEqual([]);
  });

  it('rejects a missing URL', async () => {
    const { app } = setup();
    const res = await postCapture(app, { body: '{}' });

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual(VALIDATION_BODY);
  });

  it('rejects a non-http URL', async () => {
    const { app } = setup();
    const res = await postCapture(app, { body: JSON.stringify({ url: 'ftp://example.com/x' }) });

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual(VALIDATION_BODY);
  });

  it('accepts a JSON media type with parameters', async () => {
    const { app } = setup();
    const res = await postCapture(app, {
      contentType: 'application/json; charset=utf-8',
      body: JSON.stringify({ url: 'https://example.com/x' }),
    });

    expect(res.status).toBe(202);
  });

  it('accepts a structured +json media type', async () => {
    const { app } = setup();
    const res = await postCapture(app, {
      contentType: 'application/vnd.magpie+json',
      body: JSON.stringify({ url: 'https://example.com/x' }),
    });

    expect(res.status).toBe(202);
  });
});

describe('POST /api/capture success', () => {
  it('returns exactly { itemId, status: "queued" } with 202', async () => {
    const { app, recorder } = setup();
    const res = await postCapture(app, {
      body: JSON.stringify({ url: 'https://www.instagram.com/reel/abc123' }),
    });

    expect(res.status).toBe(202);
    const body: unknown = await res.json();
    expect(body).toEqual({ itemId: recorder.input?.id, status: 'queued' });
    expect(recorder.input?.id).toMatch(UUID_RE);
  });

  it('queues a valid Instagram link with no shortcode so the worker can reject it later', async () => {
    const { app, recorder } = setup();
    const res = await postCapture(app, {
      body: JSON.stringify({ url: 'https://www.instagram.com/explore/x' }),
    });

    expect(res.status).toBe(202);
    expect(recorder.input?.sourcePlatform).toBe('instagram');
    expect(recorder.input?.sourceUrl).toBe('https://www.instagram.com/explore/x');
  });

  it('reserves the generated id synchronously before awaiting the insert', async () => {
    const { app, recorder, isReserved } = setup();
    const res = await postCapture(app, {
      body: JSON.stringify({ url: 'https://www.youtube.com/watch?v=abc' }),
    });

    expect(res.status).toBe(202);
    expect(recorder.reservedWhenCalled).toBe(true);
    expect(recorder.input?.id).toBeDefined();
    expect(isReserved(recorder.input?.id ?? '')).toBe(true);
  });

  it('passes the verified owner, generated id, trimmed URL, and platform; ignores body overrides', async () => {
    const { app, recorder } = setup();
    const res = await postCapture(app, {
      body: JSON.stringify({
        url: '  https://www.threads.net/@user/post/abc?utm_source=share  ',
        userId: 'attacker',
        id: 'attacker-id',
        status: 'done',
        transcript_status: 'processed',
        capture_state: { completedSteps: [], failureReason: null },
      }),
    });

    expect(res.status).toBe(202);
    expect(recorder.userId).toBe(USER_ID);
    expect(recorder.input).not.toBeNull();
    const input = recorder.input as unknown as NewCapture;
    expect(input).toEqual({
      id: expect.stringMatching(UUID_RE),
      sourceUrl: 'https://www.threads.net/@user/post/abc?utm_source=share',
      sourcePlatform: 'threads',
      submissionId: expect.stringMatching(UUID_RE),
    });
    const keys = Object.keys(input).sort();
    expect(keys).toEqual(['id', 'sourcePlatform', 'sourceUrl', 'submissionId']);
  });

  it('persists the client submission id across the request', async () => {
    const submissionId = '650e8400-e29b-41d4-a716-446655440001';
    const { app, recorder } = setup();
    const res = await postCapture(app, {
      body: JSON.stringify({
        url: 'https://www.instagram.com/reel/abc123',
        submissionId,
      }),
    });

    expect(res.status).toBe(202);
    expect(recorder.input?.submissionId).toBe(submissionId);
  });

  it('returns the existing item and creates no second job when the same submission replays', async () => {
    const existingId = '750e8400-e29b-41d4-a716-446655440002';
    const insert = vi.fn<CaptureDeps['insertCapture']>(async () => ({
      itemId: existingId,
      created: false,
    }));
    const { app, releases } = setup({ insertCapture: insert });
    const res = await postCapture(app, {
      body: JSON.stringify({
        url: 'https://www.instagram.com/reel/abc123',
        submissionId: '650e8400-e29b-41d4-a716-446655440001',
      }),
    });

    expect(res.status).toBe(202);
    await expect(res.json()).resolves.toEqual({ itemId: existingId, status: 'queued' });
    expect(insert).toHaveBeenCalledTimes(1);

    await tick();
    expect(releases).toHaveLength(1);
    expect(releases).not.toContain(existingId);
  });

  it.each(['finish', 'close'] as const)(
    'keeps a replay item reserved until the original response ends with %s',
    async (terminalEvent) => {
      const proposedIds: string[] = [];
      const created: boolean[] = [];
      const insert = vi.fn<CaptureDeps['insertCapture']>(async (_userId, input) => {
        proposedIds.push(input.id);
        const isNew = proposedIds.length === 1;
        created.push(isNew);
        return { itemId: proposedIds[0] ?? input.id, created: isNew };
      });
      const originalOutgoing = new FakeOutgoing();
      const replayOutgoing = new FakeOutgoing();
      const { app, releases, isReserved } = setup({ insertCapture: insert });
      const body = JSON.stringify({
        url: 'https://www.instagram.com/reel/abc123',
        submissionId: '650e8400-e29b-41d4-a716-446655440001',
      });

      const original = await postCapture(app, {
        body,
        env: { outgoing: asServerResponse(originalOutgoing) },
      });
      expect(original.status).toBe(202);
      const originalBody = (await original.json()) as { itemId: string; status: string };
      expect(originalBody).toEqual({ itemId: proposedIds[0], status: 'queued' });
      const existingId = originalBody.itemId;

      const replay = await postCapture(app, {
        body,
        env: { outgoing: asServerResponse(replayOutgoing) },
      });
      expect(replay.status).toBe(202);
      await expect(replay.json()).resolves.toEqual({ itemId: existingId, status: 'queued' });
      replayOutgoing.emit('finish');

      expect(insert).toHaveBeenCalledTimes(2);
      expect(created).toEqual([true, false]);
      expect(proposedIds).toHaveLength(2);
      expect(proposedIds[1]).not.toBe(existingId);
      expect(isReserved(existingId)).toBe(true);
      expect(releases).toEqual([proposedIds[1]]);

      originalOutgoing.emit(terminalEvent);
      expect(isReserved(existingId)).toBe(false);
      expect(releases).toEqual([proposedIds[1], existingId]);

      originalOutgoing.emit('finish');
      originalOutgoing.emit('close');
      expect(releases).toEqual([proposedIds[1], existingId]);
    },
  );
});

describe('POST /api/capture insert failure', () => {
  it('releases the reservation immediately and maps a permission error', async () => {
    const { app, releases } = setup({
      insertCapture: async () => {
        throw Object.assign(new Error('permission denied for table saved_items'), {
          code: '42501',
        });
      },
    });

    const res = await postCapture(app, {
      body: JSON.stringify({ url: 'https://example.com/x' }),
    });

    expect(res.status).toBe(403);
    await expect(res.json()).resolves.toEqual({
      error: { code: 'FORBIDDEN', message: 'Not allowed' },
    });
    expect(releases).toHaveLength(1);
  });

  it('maps an unknown insert failure to 500 without leaking details and releases', async () => {
    const { app, releases } = setup({
      insertCapture: async () => {
        throw new Error('boom: internal insert');
      },
    });

    const res = await postCapture(app, {
      body: JSON.stringify({ url: 'https://example.com/x' }),
    });

    expect(res.status).toBe(500);
    await expect(res.json()).resolves.toEqual({
      error: { code: 'INTERNAL', message: 'Something went wrong' },
    });
    expect(releases).toHaveLength(1);
  });
});

describe('POST /api/capture reservation release', () => {
  it('defers a successful release to setImmediate, not inline or a microtask', async () => {
    const { app, releases } = setup();
    const res = await postCapture(app, {
      body: JSON.stringify({ url: 'https://example.com/x' }),
    });

    expect(res.status).toBe(202);
    expect(releases).toEqual([]);

    await Promise.resolve();
    expect(releases).toEqual([]);

    await tick();
    expect(releases).toHaveLength(1);

    await tick();
    expect(releases).toHaveLength(1);
  });

  it('releases once on outgoing finish and not again on close', async () => {
    const outgoing = new FakeOutgoing();
    const { app, releases } = setup();
    const res = await postCapture(app, {
      body: JSON.stringify({ url: 'https://example.com/x' }),
      env: { outgoing: asServerResponse(outgoing) },
    });

    expect(res.status).toBe(202);
    expect(releases).toEqual([]);

    outgoing.emit('finish');
    expect(releases).toHaveLength(1);

    outgoing.emit('close');
    expect(releases).toHaveLength(1);
  });

  it('releases once on outgoing close and not again on finish', async () => {
    const outgoing = new FakeOutgoing();
    const { app, releases } = setup();
    const res = await postCapture(app, {
      body: JSON.stringify({ url: 'https://example.com/x' }),
      env: { outgoing: asServerResponse(outgoing) },
    });

    expect(res.status).toBe(202);

    outgoing.emit('close');
    expect(releases).toHaveLength(1);

    outgoing.emit('finish');
    expect(releases).toHaveLength(1);
  });

  it('releases an already-ended response without double release', async () => {
    const outgoing = new FakeOutgoing();
    outgoing.writableEnded = true;
    const { app, releases } = setup();
    const res = await postCapture(app, {
      body: JSON.stringify({ url: 'https://example.com/x' }),
      env: { outgoing: asServerResponse(outgoing) },
    });

    expect(res.status).toBe(202);
    expect(releases).toEqual([]);

    await tick();
    expect(releases).toHaveLength(1);

    outgoing.emit('finish');
    outgoing.emit('close');
    expect(releases).toHaveLength(1);
  });

  it('releases an already-destroyed response without double release', async () => {
    const outgoing = new FakeOutgoing();
    outgoing.destroyed = true;
    const { app, releases } = setup();
    const res = await postCapture(app, {
      body: JSON.stringify({ url: 'https://example.com/x' }),
      env: { outgoing: asServerResponse(outgoing) },
    });

    expect(res.status).toBe(202);

    await tick();
    expect(releases).toHaveLength(1);

    outgoing.emit('finish');
    outgoing.emit('close');
    expect(releases).toHaveLength(1);
  });

  it('releases when the response schema rejects the inserted id after the insert', async () => {
    const { app, releases } = setup({
      insertCapture: async () => ({ itemId: 'not-a-uuid', created: true }),
    });

    const res = await postCapture(app, {
      body: JSON.stringify({ url: 'https://example.com/x' }),
    });

    expect(res.status).toBe(500);
    expect(releases).toHaveLength(1);
  });
});
