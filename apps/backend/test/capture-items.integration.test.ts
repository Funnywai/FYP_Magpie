/**
 * Opt-in end-to-end suite against the real local Supabase stack.
 *
 * Enabled only with `MAGPIE_DB_TEST=1`. Missing credentials, a non-loopback
 * host, or an unreachable stack is a failure, never a silent skip.
 *
 * Only `MAGPIE_DB_TEST` and `MAGPIE_IG_E2E` are read at module import. Every
 * Supabase credential and every client/server is created inside `beforeAll`, so
 * the default test run (where this suite is skipped) touches no env values or
 * network.
 */
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { lstat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

import { serve, type ServerType } from '@hono/node-server';
import type { CaptureState, CaptureStep, SavedItem, TranscriptStatus } from '@magpie/shared';
import { createClient } from '@supabase/supabase-js';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { createApp } from '../src/app.js';
import { createRequireAuth } from '../src/auth/require-auth.js';
import { InvalidTokenError } from '../src/auth/verify.js';
import { createInstagramRunCapture } from '../src/capture/instagram.js';
import type { InstagramMediaRunner } from '../src/capture/instagram-media.js';
import type { PinnedTransport, PinnedTransportResponse } from '../src/capture/instagram-embed.js';
import {
  createCaptureWorker,
  type CaptureCompletionMode,
  type CaptureScanRow,
  type CaptureStore,
  type CaptureWorker,
  type RunCapture,
} from '../src/capture/worker.js';
import { createSupabaseCaptureStore } from '../src/db/capture.js';
import { createServiceClient, createUserClient } from '../src/db/client.js';
import {
  deleteItemForUser,
  deleteItemForUserWithMedia,
  getItemDetailForUser,
  insertCaptureForUser,
  listItemsForUser,
} from '../src/db/items.js';
import { httpFetch } from '../src/http.js';
import type { CaptureDeps, CaptureQueue } from '../src/routes/capture.js';

const dbTestEnabled = process.env.MAGPIE_DB_TEST === '1';
const liveTestEnabled = process.env.MAGPIE_IG_E2E === '1';
const LIVE_TEST_TIMEOUT_MS = 30_000;

const FIXTURE_SOURCE_URL = 'https://www.instagram.com/reel/integration-fixture';
const FIXTURE_CAPTURE_STATE: CaptureState = {
  completedSteps: ['caption', 'transcript', 'ocr'],
  failureReason: null,
};

type ServiceClient = ReturnType<typeof createServiceClient>;

interface Account {
  id: string;
  email: string;
  token: string;
}

interface ItemRow {
  id: string;
  user_id: string;
  caption: string | null;
  status: string;
  status_reason: string | null;
  transcript_status: TranscriptStatus;
  capture_state: CaptureState | null;
}

interface DetailBody {
  item: {
    id: string;
    userId: string;
    sourceUrl: string;
    status: string;
    transcriptStatus: string;
    title: string | null;
    caption: string | null;
    statusReason: string | null;
    captureState: CaptureState | null;
  };
  fields: Array<{ fieldName: string; fieldValue: string | null; evidenceSource: string }>;
  transcript: Array<{ startSeconds: number; endSeconds: number; text: string; language: string }>;
}

const SCAN_PAGE = 100;

/**
 * The local database contains old queued rows owned by other accounts. The
 * worker scans globally, so the suite scopes only its own scan to the two
 * fixture users while delegating every claim and terminal write to the real
 * service-role store. Unrelated rows are never read for processing or touched.
 */
function scopeStore(base: CaptureStore, userIds: ReadonlySet<string>): CaptureStore {
  return {
    async scanBatch(afterId, limit) {
      const matches: CaptureScanRow[] = [];
      let cursor = afterId;
      for (;;) {
        const page = await base.scanBatch(cursor, SCAN_PAGE);
        if (page.length === 0) break;
        for (const row of page) {
          if (userIds.has(row.userId)) matches.push(row);
          cursor = row.id;
        }
        if (matches.length >= limit) break;
        if (page.length < SCAN_PAGE) break;
      }
      return matches.slice(0, limit);
    },
    claimQueued: (row) => base.claimQueued(row),
    refreshProcessing: (row) => base.refreshProcessing(row),
    checkpoint: (item, progress) => base.checkpoint(item, progress),
    finish: (target, terminal) => base.finish(target, terminal),
    finishInvalid: (target, terminal) => base.finishInvalid(target, terminal),
  };
}

const doneCases: ReadonlyArray<{
  mode: CaptureCompletionMode;
  steps: CaptureStep[];
  transcriptStatus: TranscriptStatus;
}> = [
  { mode: 'caption_only_video', steps: ['caption'], transcriptStatus: 'skipped' },
  { mode: 'caption_only_image', steps: ['caption'], transcriptStatus: 'not_applicable' },
  {
    mode: 'media_with_audio',
    steps: ['caption', 'transcript', 'ocr'],
    transcriptStatus: 'processed',
  },
  {
    mode: 'media_without_audio',
    steps: ['caption', 'ocr'],
    transcriptStatus: 'not_applicable',
  },
];

let service: ServiceClient;
let anonClient: ReturnType<typeof createClient>;
let store: ReturnType<typeof createSupabaseCaptureStore>;
let owner: Account;
let second: Account;

let server: ServerType | undefined;
let baseUrl = '';

let fixtureId = '';
let controlId = '';

// The app is built once; these mutable hooks let one test drive the capture
// route through a specific worker and a deliberately held insert.
let insertImpl: CaptureDeps['insertCapture'] = insertCaptureForUser;
let queueTarget: CaptureWorker | null = null;
const liveWorkers = new Set<CaptureWorker>();

// Items created inside a test and removed in afterEach, pass or fail.
let testItemIds: string[] = [];

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required when MAGPIE_DB_TEST=1`);
  return value;
}

function requiredLiveEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required when MAGPIE_IG_E2E=1`);
  return value;
}

/** Refuse to create fixtures anywhere but the local loopback stack. */
function parseLoopbackUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('SUPABASE_URL is not a valid URL');
  }
  const host = url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname;
  if (host !== 'localhost' && host !== '127.0.0.1' && host !== '::1') {
    throw new Error(`Refusing DB fixtures against non-loopback host: ${url.hostname}`);
  }
  return url;
}

function trackItem(id: string): void {
  testItemIds.push(id);
}

function createTestWorker(runCapture: RunCapture): CaptureWorker {
  const worker = createCaptureWorker({ store, runCapture });
  liveWorkers.add(worker);
  return worker;
}

function stopTestWorker(worker: CaptureWorker): void {
  worker.stop();
  liveWorkers.delete(worker);
}

async function api(path: string, token: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${token}`);
  return fetch(`${baseUrl}${path}`, { ...init, headers });
}

async function createAccount(label: string): Promise<Account> {
  const email = `magpie-integration-${label}-${randomUUID()}@example.test`;
  const password = `Magpie-${randomUUID()}-Aa1!`;

  const created = await service.auth.admin.createUser({ email, password, email_confirm: true });
  if (created.error || !created.data.user) {
    throw new Error(`createUser(${label}) failed: ${created.error?.message ?? 'no user returned'}`);
  }

  const signedIn = await anonClient.auth.signInWithPassword({ email, password });
  if (signedIn.error || !signedIn.data.session) {
    throw new Error(`signIn(${label}) failed: ${signedIn.error?.message ?? 'no session returned'}`);
  }

  return { id: created.data.user.id, email, token: signedIn.data.session.access_token };
}

async function readItem(id: string): Promise<ItemRow> {
  const { data, error } = await service
    .from('saved_items')
    .select('id,user_id,caption,status,status_reason,transcript_status,capture_state')
    .eq('id', id)
    .maybeSingle<ItemRow>();

  if (error) throw new Error(`read item failed: ${error.message}`);
  if (!data) throw new Error(`item ${id} is missing`);
  return data;
}

async function countRows(table: string, column: string, value: string): Promise<number> {
  const { data, error } = await service
    .from(table)
    .select('id')
    .eq(column, value)
    .returns<{ id: string }[]>();

  if (error) throw new Error(`count ${table} failed: ${error.message}`);
  return data?.length ?? 0;
}

async function submissionItemIds(userId: string, submissionId: string): Promise<string[]> {
  const { data, error } = await service
    .from('saved_items')
    .select('id')
    .eq('user_id', userId)
    .eq('submission_id', submissionId)
    .returns<{ id: string }[]>();

  if (error) throw new Error(`submission scan failed: ${error.message}`);
  return (data ?? []).map((row) => row.id);
}

async function pendingFixtureItemIds(): Promise<string[]> {
  const { data, error } = await service
    .from('saved_items')
    .select('id')
    .in('user_id', [owner.id, second.id])
    .in('status', ['queued', 'processing'])
    .returns<{ id: string }[]>();

  if (error) throw new Error(`pending scan failed: ${error.message}`);
  return (data ?? []).map((row) => row.id);
}

async function seedQueuedItem(userId: string): Promise<string> {
  return seedQueuedItemWithUrl(userId, `https://www.instagram.com/reel/${randomUUID()}`);
}

async function seedQueuedItemWithUrl(userId: string, sourceUrl: string): Promise<string> {
  const id = randomUUID();
  const { error } = await service.from('saved_items').insert({
    id,
    user_id: userId,
    source_url: sourceUrl,
    source_platform: 'instagram',
    content_type: 'media',
    status: 'queued',
    transcript_status: 'pending',
    status_reason: null,
    capture_state: null,
  });
  if (error) throw new Error(`seed queued failed: ${error.message}`);
  trackItem(id);
  return id;
}

async function seedProcessingItem(userId: string, captureState: CaptureState): Promise<string> {
  const id = randomUUID();
  const { error } = await service.from('saved_items').insert({
    id,
    user_id: userId,
    source_url: `https://www.instagram.com/reel/${id}`,
    source_platform: 'instagram',
    content_type: 'media',
    status: 'processing',
    transcript_status: 'skipped',
    status_reason: null,
    capture_state: captureState,
  });
  if (error) throw new Error(`seed processing failed: ${error.message}`);
  trackItem(id);
  return id;
}

interface DoneItemSeed {
  sourceUrl: string;
  title: string | null;
  caption: string | null;
  labels?: string[];
  transcriptStatus: TranscriptStatus;
  captureState: CaptureState;
}

async function seedDoneItemWithChildren(
  userId: string,
  seed: DoneItemSeed,
  track = true,
  id = randomUUID(),
): Promise<string> {
  const item = await service.from('saved_items').insert({
    id,
    user_id: userId,
    source_url: seed.sourceUrl,
    source_platform: 'instagram',
    content_type: 'media',
    title: seed.title,
    caption: seed.caption,
    highlights: [],
    labels: seed.labels ?? [],
    status: 'done',
    transcript_status: seed.transcriptStatus,
    status_reason: null,
    capture_state: seed.captureState,
  });
  if (item.error) throw new Error(`item insert failed: ${item.error.message}`);
  if (track) trackItem(id);

  const fields = await service.from('extracted_fields').insert([
    {
      id: randomUUID(),
      item_id: id,
      field_name: 'place_name',
      field_value: 'Taipei 101',
      confidence: 0.9,
      evidence_source: 'caption',
      evidence_ref: 'caption:1',
      created_at: '2026-01-01T00:00:01.000Z',
    },
    {
      id: randomUUID(),
      item_id: id,
      field_name: 'dish_name',
      field_value: 'beef noodle soup',
      confidence: 0.8,
      evidence_source: 'ocr',
      evidence_ref: 'ocr:1',
      created_at: '2026-01-01T00:00:02.000Z',
    },
  ]);
  if (fields.error) throw new Error(`fields insert failed: ${fields.error.message}`);

  const segments = await service.from('transcript_segments').insert([
    {
      id: randomUUID(),
      item_id: id,
      start_seconds: 1.5,
      end_seconds: 2,
      text: 'first segment',
      language: 'yue',
    },
    {
      id: randomUUID(),
      item_id: id,
      start_seconds: 4.25,
      end_seconds: 5,
      text: 'second segment',
      language: 'zh',
    },
  ]);
  if (segments.error) throw new Error(`transcripts insert failed: ${segments.error.message}`);

  const chunk = await service.from('embedding_chunks').insert({
    id: randomUUID(),
    item_id: id,
    chunk_type: 'structured_card',
    chunk_text: 'fixture chunk',
    token_count: 5,
  });
  if (chunk.error) throw new Error(`chunk insert failed: ${chunk.error.message}`);

  const asset = await service.from('media_assets').insert({
    id: randomUUID(),
    item_id: id,
    asset_type: 'thumbnail',
    storage_path: `fixtures/${id}/thumb.jpg`,
    timestamp_seconds: 0,
  });
  if (asset.error) throw new Error(`asset insert failed: ${asset.error.message}`);

  return id;
}

async function seedControlItem(userId: string, track = true, id = randomUUID()): Promise<string> {
  const control = await service.from('saved_items').insert({
    id,
    user_id: userId,
    source_url: 'https://www.instagram.com/reel/integration-control',
    source_platform: 'instagram',
    content_type: 'media',
    status: 'done',
    transcript_status: 'not_applicable',
    status_reason: null,
    capture_state: { completedSteps: ['caption'], failureReason: null },
  });
  if (control.error) throw new Error(`control item insert failed: ${control.error.message}`);
  if (track) trackItem(id);

  const controlField = await service.from('extracted_fields').insert({
    id: randomUUID(),
    item_id: id,
    field_name: 'control_field',
    field_value: 'control',
    confidence: 0.5,
    evidence_source: 'caption',
    evidence_ref: 'caption:control',
  });
  if (controlField.error) {
    throw new Error(`control field insert failed: ${controlField.error.message}`);
  }

  return id;
}

async function seedFixtures(): Promise<void> {
  fixtureId = randomUUID();
  await seedDoneItemWithChildren(
    owner.id,
    {
      sourceUrl: FIXTURE_SOURCE_URL,
      title: 'Integration fixture',
      caption: 'owner caption',
      labels: ['fixture'],
      transcriptStatus: 'processed',
      captureState: FIXTURE_CAPTURE_STATE,
    },
    false,
    fixtureId,
  );
  controlId = randomUUID();
  await seedControlItem(second.id, false, controlId);
}

const describeDb = describe.runIf(dbTestEnabled);

if (liveTestEnabled && !dbTestEnabled) {
  describe('MAGPIE_IG_E2E preconditions', () => {
    it('requires MAGPIE_DB_TEST=1', () => {
      throw new Error('MAGPIE_IG_E2E=1 requires MAGPIE_DB_TEST=1');
    });
  });
}

function embedHtml(mediaType: 'GraphImage' | 'GraphVideo', caption: string): string {
  return `<html><head><div data-media-type="${mediaType}"></div></head><body><script>{"edge_media_to_caption":{"edges":[{"node":{"text":${JSON.stringify(caption)}}}]}}</script></body></html>`;
}

function embedResponse(status: number, html = ''): PinnedTransportResponse {
  return { status, headers: {}, body: Readable.from([Buffer.from(html)]) };
}

function fakeEmbedRunner(transport: PinnedTransport): RunCapture {
  return createInstagramRunCapture({
    resolveAddresses: async () => [{ address: '93.184.216.34', family: 4 }],
    transport,
    sleep: async () => undefined,
    mediaPolicy: 'never',
  });
}

async function pollDetail(itemId: string, token: string): Promise<DetailBody> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const response = await api(`/api/items/${itemId}`, token);
    if (response.status !== 200) {
      throw new Error(`detail ${itemId} returned ${response.status}`);
    }
    const body = (await response.json()) as DetailBody;
    if (body.item.status !== 'queued' && body.item.status !== 'processing') return body;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`item ${itemId} did not settle`);
}

async function expectNoChildRows(itemId: string): Promise<void> {
  for (const table of [
    'transcript_segments',
    'extracted_fields',
    'embedding_chunks',
    'media_assets',
  ]) {
    expect(await countRows(table, 'item_id', itemId)).toBe(0);
  }
}

describeDb('capture items against real Supabase', () => {
  beforeAll(async () => {
    const rawUrl = requiredEnv('SUPABASE_URL');
    const anonKey = requiredEnv('SUPABASE_ANON_KEY');
    requiredEnv('SUPABASE_SERVICE_ROLE_KEY');
    const url = parseLoopbackUrl(rawUrl);

    service = createServiceClient();
    anonClient = createClient(url.toString(), anonKey, {
      global: { fetch: httpFetch },
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });

    owner = await createAccount('owner');
    second = await createAccount('second');
    if (owner.id === second.id) throw new Error('fixture users must be distinct');
    if (owner.token === second.token) throw new Error('fixture sessions must be distinct');

    const profiles = await service
      .from('users')
      .select('id')
      .in('id', [owner.id, second.id])
      .returns<{ id: string }[]>();
    if (profiles.error) throw new Error(`profile read failed: ${profiles.error.message}`);
    if ((profiles.data ?? []).length !== 2) {
      throw new Error('new auth users did not get public.users profile rows');
    }

    // Test-only verifier: validates the bearer with local Supabase Auth and
    // returns the real subject. Production keeps the asymmetric JWKS verifier.
    const testRequireAuth = createRequireAuth(async (token) => {
      const { data, error } = await service.auth.getUser(token);
      if (error || !data.user) throw new InvalidTokenError(error?.message ?? 'unknown user');
      return { sub: data.user.id, sessionId: undefined };
    });

    store = scopeStore(createSupabaseCaptureStore(service), new Set([owner.id, second.id]));

    const queue: CaptureQueue = {
      reserve(id) {
        queueTarget?.reserve(id);
      },
      release(id) {
        queueTarget?.release(id);
      },
    };

    const app = createApp({
      items: {
        requireAuth: testRequireAuth,
        listItems: listItemsForUser,
        getItemDetail: getItemDetailForUser,
        deleteItem: deleteItemForUser,
      },
      capture: {
        requireAuth: testRequireAuth,
        insertCapture: (userId, input) => insertImpl(userId, input),
        queue,
      },
    });

    server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' });
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('test server did not bind a TCP port');
    }
    baseUrl = `http://127.0.0.1:${address.port}`;

    await seedFixtures();
  });

  afterAll(async () => {
    for (const worker of liveWorkers) worker.stop();
    liveWorkers.clear();
    queueTarget = null;
    if (server) {
      const closing = server;
      await new Promise<void>((resolve) => closing.close(() => resolve()));
      server = undefined;
    }
    if (!service) return;

    const failures: string[] = [];
    try {
      await deleteItemForUserWithMedia(owner.token, owner.id, fixtureId);
    } catch (error) {
      failures.push(`fixture item cleanup: ${error instanceof Error ? error.message : 'unknown'}`);
    }
    try {
      await deleteItemForUserWithMedia(second.token, second.id, controlId);
    } catch (error) {
      failures.push(`control item cleanup: ${error instanceof Error ? error.message : 'unknown'}`);
    }
    for (const account of [owner, second]) {
      if (!account) continue;
      const { error } = await service.auth.admin.deleteUser(account.id);
      if (error) failures.push(`account ${account.email} cleanup: ${error.message}`);
    }
    if (failures.length > 0) throw new Error(failures.join('\n'));
  });

  beforeEach(async () => {
    testItemIds = [];
    const pending = await pendingFixtureItemIds();
    if (pending.length > 0) {
      throw new Error(`Leaked queued/processing fixture rows before a test: ${pending.join(', ')}`);
    }
  });

  afterEach(async () => {
    const failures: string[] = [];

    for (const id of testItemIds) {
      try {
        await deleteItemForUserWithMedia(owner.token, owner.id, id);
        await deleteItemForUserWithMedia(second.token, second.id, id);

        const { data, error } = await service
          .from('saved_items')
          .select('id')
          .eq('id', id)
          .maybeSingle<{ id: string }>();
        if (error) throw new Error(error.message);
        if (data) throw new Error(`saved_items row ${id} remained`);

        const manifest = await service
          .from('capture_media_manifest')
          .select('item_id')
          .eq('item_id', id)
          .maybeSingle<{ item_id: string }>();
        if (manifest.error) throw new Error(manifest.error.message);
        if (manifest.data) throw new Error(`capture_media_manifest row ${id} remained`);

        for (const userId of [owner.id, second.id]) {
          const { data: objects, error: listError } = await service.storage
            .from('capture-media')
            .list(`${userId}/${id}`);
          if (listError) throw new Error(listError.message);
          if ((objects ?? []).length > 0) {
            throw new Error(
              `capture-media objects remained for ${userId}/${id}: ${(objects ?? [])
                .map((object) => object.name)
                .join(',')}`,
            );
          }
        }

        try {
          await lstat(path.join(os.tmpdir(), 'magpie', id));
          throw new Error(`temp attempt ${id} remained`);
        } catch (error) {
          if ((error as { code?: string }).code !== 'ENOENT') throw error;
        }
      } catch (error) {
        failures.push(`cleanup ${id}: ${error instanceof Error ? error.message : 'unknown'}`);
      }
    }

    testItemIds = [];
    if (failures.length > 0) throw new Error(failures.join('\n'));
  });

  describe('durable queue handoff', () => {
    it('keeps the row queued/pending until the insert acknowledges, then processes while the runner is blocked', async () => {
      const gate = deferred<void>();
      const enteredSignal = deferred<string>();
      const committed = deferred<string>();
      const acknowledged = deferred<void>();
      let entered: string | null = null;

      const runCapture: RunCapture = async (item) => {
        entered = item.id;
        enteredSignal.resolve(item.id);
        await gate.promise;
        return {
          kind: 'failed',
          failureReason: 'integration_blocked_runner',
          statusReason: 'Integration runner released after the response was read.',
        };
      };

      const worker = createTestWorker(runCapture);
      queueTarget = worker;
      insertImpl = async (userId, input) => {
        const result = await insertCaptureForUser(userId, input);
        trackItem(result.itemId);
        committed.resolve(result.itemId);
        await acknowledged.promise;
        return result;
      };

      try {
        const responsePromise = api('/api/capture', owner.token, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: 'https://www.instagram.com/reel/integration-block' }),
        });

        const itemId = await committed.promise;

        // The row is committed but the route still holds the reservation.
        await worker.drain();
        expect(entered).toBeNull();

        const queued = await readItem(itemId);
        expect(queued.status).toBe('queued');
        expect(queued.transcript_status).toBe('pending');
        expect(queued.status_reason).toBeNull();
        expect(queued.capture_state).toBeNull();

        acknowledged.resolve();

        const response = await responsePromise;
        expect(response.status).toBe(202);
        const body: unknown = await response.json();
        expect(body).toEqual({ itemId, status: 'queued' });

        // Release happened on response finish; the runner is now blocked.
        await enteredSignal.promise;

        const processing = await readItem(itemId);
        expect(processing.status).toBe('processing');
        expect(processing.status_reason).toBeNull();
        const state = processing.capture_state as CaptureState;
        expect(Object.keys(state).sort()).toEqual(['completedSteps', 'failureReason']);
        expect(state.completedSteps).toEqual([]);
        expect(state.failureReason).toBeNull();

        gate.resolve();
        await worker.drain();

        const finished = await readItem(itemId);
        expect(finished.status).toBe('failed');
        expect(finished.status_reason).toBe(
          'Integration runner released after the response was read.',
        );
        expect(finished.capture_state).toEqual({
          completedSteps: [],
          failureReason: 'integration_blocked_runner',
        });
      } finally {
        acknowledged.resolve();
        gate.resolve();
        await worker.drain().catch(() => undefined);
        stopTestWorker(worker);
        queueTarget = null;
        insertImpl = insertCaptureForUser;
      }
    });
  });

  describe('Part 4 media handoff', () => {
    it('returns 202 and persists caption plus marker before the media runner starts', async () => {
      let mediaRuns = 0;
      let observed: ItemRow | null = null;

      const runMedia: InstagramMediaRunner = async ({ item }) => {
        mediaRuns += 1;
        observed = await readItem(item.id);
        return {
          kind: 'needs_media',
          failureReason: 'media_unavailable',
          statusReason: 'The reel video was unavailable.',
        };
      };

      const worker = createTestWorker(
        createInstagramRunCapture({
          mediaPolicy: 'video_first',
          parse: () => ({
            mediaType: 'GraphVideo',
            caption: 'Part 4 integration caption',
            ownerUsername: null,
            videoUrl: 'https://scontent.cdninstagram.com/v/reel.mp4?efg=signed',
          }),
          resolveAddresses: async () => [{ address: '93.184.216.34', family: 4 }],
          transport: async () => embedResponse(200, '<html>ok</html>'),
          sleep: async () => undefined,
          runMedia,
        }),
      );
      queueTarget = worker;

      try {
        const response = await api('/api/capture', owner.token, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            url: `https://www.instagram.com/reel/part4-${randomUUID()}`,
          }),
        });
        expect(response.status).toBe(202);
        const body = (await response.json()) as { itemId: string; status: string };
        expect(body.status).toBe('queued');
        trackItem(body.itemId);

        await worker.drain();

        expect(mediaRuns).toBe(1);
        expect(observed).not.toBeNull();
        expect(observed).toMatchObject({
          status: 'processing',
          caption: 'Part 4 integration caption',
          transcript_status: 'pending',
          capture_state: {
            completedSteps: ['caption'],
            failureReason: null,
            embedRequestsUsed: 1,
            igTransientVideo: true,
          },
        });

        const row = await readItem(body.itemId);
        expect(row.status).toBe('needs_media');
        expect(row.caption).toBe('Part 4 integration caption');
        expect(row.transcript_status).toBe('pending');
        expect(row.capture_state).toEqual({
          completedSteps: ['caption'],
          failureReason: 'media_unavailable',
          embedRequestsUsed: 1,
        });
      } finally {
        stopTestWorker(worker);
        queueTarget = null;
      }
    });
  });

  describe('Instagram caption capture end to end', () => {
    it('returns 202 first, persists the reservation before the GET, and serves the caption via owner detail', async () => {
      const gate = deferred<void>();
      const entered = deferred<void>();
      const worker = createTestWorker(
        fakeEmbedRunner(async () => {
          entered.resolve();
          await gate.promise;
          return embedResponse(200, embedHtml('GraphImage', 'Integration caption'));
        }),
      );
      queueTarget = worker;
      insertImpl = async (userId, input) => {
        const result = await insertCaptureForUser(userId, input);
        trackItem(result.itemId);
        return result;
      };

      try {
        const sourceUrl =
          'https://www.instagram.com/reel/integration-real-caption/?rpxt=tracking#comments';
        const response = await api('/api/capture', owner.token, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: sourceUrl }),
        });

        expect(response.status).toBe(202);
        const body = (await response.json()) as { itemId: string; status: string };
        expect(body.status).toBe('queued');

        await entered.promise;
        const reserved = await readItem(body.itemId);
        expect(reserved.status).toBe('processing');
        expect(reserved.capture_state).toEqual({
          completedSteps: [],
          failureReason: null,
          embedRequestsUsed: 1,
          embedAttemptUnresolved: true,
        });

        gate.resolve();
        await worker.drain();

        const detail = await pollDetail(body.itemId, owner.token);
        expect(detail.item.status).toBe('done');
        expect(detail.item.statusReason).toBeNull();
        expect(detail.item.transcriptStatus).toBe('not_applicable');
        expect(detail.item.caption).toBe('Integration caption');
        expect(detail.item.sourceUrl).toBe(sourceUrl);
        expect(detail.item.captureState).toEqual({
          completedSteps: ['caption'],
          failureReason: null,
          embedRequestsUsed: 1,
        });
        expect(detail.fields).toEqual([]);
        expect(detail.transcript).toEqual([]);
        await expectNoChildRows(body.itemId);
      } finally {
        gate.resolve();
        await worker.drain().catch(() => undefined);
        stopTestWorker(worker);
        queueTarget = null;
        insertImpl = insertCaptureForUser;
      }
    });

    it('persists a readable failure with the budget and no fabricated child progress', async () => {
      const itemId = await seedQueuedItemWithUrl(
        owner.id,
        'https://www.instagram.com/reel/integration-unavailable',
      );
      const worker = createTestWorker(fakeEmbedRunner(async () => embedResponse(404)));

      try {
        await worker.drain();
      } finally {
        stopTestWorker(worker);
      }

      const detail = await pollDetail(itemId, owner.token);
      expect(detail.item.status).toBe('failed');
      expect(detail.item.statusReason).toBe(
        'Instagram did not make this post available. Check that the link opens publicly and share it again.',
      );
      expect(detail.item.captureState).toEqual({
        completedSteps: [],
        failureReason: 'embed_unavailable',
        embedRequestsUsed: 1,
      });
      expect(detail.fields).toEqual([]);
      expect(detail.transcript).toEqual([]);
      await expectNoChildRows(itemId);
    });

    it('fails closed on an unresolved reservation after a restart with zero GETs', async () => {
      const itemId = await seedProcessingItem(owner.id, {
        completedSteps: [],
        failureReason: null,
        embedRequestsUsed: 1,
        embedAttemptUnresolved: true,
      });

      let sends = 0;
      const worker = createTestWorker(
        fakeEmbedRunner(async () => {
          sends += 1;
          return embedResponse(200, embedHtml('GraphImage', 'must not be fetched'));
        }),
      );

      try {
        await worker.drain();
      } finally {
        stopTestWorker(worker);
      }

      expect(sends).toBe(0);
      const row = await readItem(itemId);
      expect(row.status).toBe('failed');
      expect(row.status_reason).toBe(
        'Instagram capture could not finish. Check that the link is public and share it again.',
      );
      expect(row.capture_state).toEqual({
        completedSteps: [],
        failureReason: 'embed_interrupted',
        embedRequestsUsed: 1,
      });
    });

    it('finishes a durable caption checkpoint after a restart with zero GETs', async () => {
      const itemId = await seedProcessingItem(owner.id, {
        completedSteps: ['caption'],
        failureReason: null,
        embedRequestsUsed: 2,
      });
      const updated = await service
        .from('saved_items')
        .update({ caption: 'Saved integration caption', transcript_status: 'skipped' })
        .eq('id', itemId);
      if (updated.error) throw new Error(`caption seed failed: ${updated.error.message}`);

      let sends = 0;
      const worker = createTestWorker(
        fakeEmbedRunner(async () => {
          sends += 1;
          return embedResponse(200, embedHtml('GraphVideo', 'must not be fetched'));
        }),
      );

      try {
        await worker.drain();
      } finally {
        stopTestWorker(worker);
      }

      expect(sends).toBe(0);
      const detail = await pollDetail(itemId, owner.token);
      expect(detail.item.status).toBe('done');
      expect(detail.item.transcriptStatus).toBe('skipped');
      expect(detail.item.caption).toBe('Saved integration caption');
      expect(detail.item.captureState).toEqual({
        completedSteps: ['caption'],
        failureReason: null,
        embedRequestsUsed: 2,
      });
      await expectNoChildRows(itemId);
    });

    it('resumes a resolved partial budget through the real JSONB store at the canonical URL', async () => {
      const itemId = await seedProcessingItem(owner.id, {
        completedSteps: [],
        failureReason: null,
        embedRequestsUsed: 2,
        embedAttemptUnresolved: false,
      });

      const paths: string[] = [];
      const worker = createTestWorker(
        createInstagramRunCapture({
          mediaPolicy: 'never',
          resolveAddresses: async () => [{ address: '93.184.216.34', family: 4 }],
          transport: async (request) => {
            paths.push(request.path);
            return embedResponse(200, embedHtml('GraphVideo', 'Resumed integration caption'));
          },
          sleep: async () => undefined,
        }),
      );

      try {
        await worker.drain();
      } finally {
        stopTestWorker(worker);
      }

      expect(paths).toEqual([`/reel/${itemId}/embed/captioned/`]);
      const detail = await pollDetail(itemId, owner.token);
      expect(detail.item.status).toBe('done');
      expect(detail.item.transcriptStatus).toBe('skipped');
      expect(detail.item.caption).toBe('Resumed integration caption');
      expect(detail.item.captureState).toEqual({
        completedSteps: ['caption'],
        failureReason: null,
        embedRequestsUsed: 3,
      });
      await expectNoChildRows(itemId);
    });
  });

  describe.runIf(liveTestEnabled)('live Instagram fixtures', () => {
    beforeAll(() => {
      requiredLiveEnv('MAGPIE_IG_IMAGE_URL');
      requiredLiveEnv('MAGPIE_IG_VIDEO_URL');
      requiredLiveEnv('MAGPIE_IG_FAILURE_URL');
      requiredLiveEnv('MAGPIE_IG_FALLBACK_REEL_URL');
      requiredLiveEnv('MAGPIE_IG_CAROUSEL_URL');
    });

    it(
      'captures a public image as done/not_applicable with a caption-only budget',
      { timeout: LIVE_TEST_TIMEOUT_MS },
      async () => {
        const itemId = await seedQueuedItemWithUrl(
          owner.id,
          requiredLiveEnv('MAGPIE_IG_IMAGE_URL'),
        );
        const worker = createTestWorker(createInstagramRunCapture({ mediaPolicy: 'never' }));

        try {
          await worker.drain();
        } finally {
          stopTestWorker(worker);
        }

        const detail = await pollDetail(itemId, owner.token);
        expect(detail.item.status).toBe('done');
        expect(detail.item.transcriptStatus).toBe('not_applicable');
        expect(detail.item.caption?.trim().length ?? 0).toBeGreaterThan(0);
        expect(detail.item.captureState?.completedSteps).toEqual(['caption']);
        const used = detail.item.captureState?.embedRequestsUsed ?? 0;
        expect(used).toBeGreaterThanOrEqual(1);
        expect(used).toBeLessThanOrEqual(3);
        await expectNoChildRows(itemId);
      },
    );

    it(
      'captures a public reel as done/skipped with a caption-only budget',
      { timeout: LIVE_TEST_TIMEOUT_MS },
      async () => {
        const itemId = await seedQueuedItemWithUrl(
          owner.id,
          requiredLiveEnv('MAGPIE_IG_VIDEO_URL'),
        );
        const worker = createTestWorker(createInstagramRunCapture({ mediaPolicy: 'never' }));

        try {
          await worker.drain();
        } finally {
          stopTestWorker(worker);
        }

        const detail = await pollDetail(itemId, owner.token);
        expect(detail.item.status).toBe('done');
        expect(detail.item.transcriptStatus).toBe('skipped');
        expect(detail.item.caption?.trim().length ?? 0).toBeGreaterThan(0);
        expect(detail.item.captureState?.completedSteps).toEqual(['caption']);
        const used = detail.item.captureState?.embedRequestsUsed ?? 0;
        expect(used).toBeGreaterThanOrEqual(1);
        expect(used).toBeLessThanOrEqual(3);
        await expectNoChildRows(itemId);
      },
    );

    it(
      'falls back to the post page for a public reel shell as done/skipped',
      { timeout: LIVE_TEST_TIMEOUT_MS },
      async () => {
        const itemId = await seedQueuedItemWithUrl(
          owner.id,
          requiredLiveEnv('MAGPIE_IG_FALLBACK_REEL_URL'),
        );
        const worker = createTestWorker(createInstagramRunCapture({ mediaPolicy: 'never' }));

        try {
          await worker.drain();
        } finally {
          stopTestWorker(worker);
        }

        const detail = await pollDetail(itemId, owner.token);
        expect(detail.item.status).toBe('done');
        expect(detail.item.transcriptStatus).toBe('skipped');
        expect(detail.item.caption?.trim().length ?? 0).toBeGreaterThan(0);
        expect(detail.item.captureState?.completedSteps).toEqual(['caption']);
        const used = detail.item.captureState?.embedRequestsUsed ?? 0;
        expect(used).toBeGreaterThanOrEqual(2);
        expect(used).toBeLessThanOrEqual(3);
        await expectNoChildRows(itemId);
      },
    );

    it(
      'rejects a public carousel post page as unsupported_media_type',
      { timeout: LIVE_TEST_TIMEOUT_MS },
      async () => {
        const itemId = await seedQueuedItemWithUrl(
          owner.id,
          requiredLiveEnv('MAGPIE_IG_CAROUSEL_URL'),
        );
        const worker = createTestWorker(createInstagramRunCapture({ mediaPolicy: 'never' }));

        try {
          await worker.drain();
        } finally {
          stopTestWorker(worker);
        }

        const row = await readItem(itemId);
        expect(row.status).toBe('failed');
        expect((row.status_reason ?? '').trim().length).toBeGreaterThan(0);
        expect(row.capture_state?.failureReason).toBe('unsupported_media_type');
        const used = row.capture_state?.embedRequestsUsed ?? 0;
        expect(used).toBeGreaterThanOrEqual(2);
        expect(used).toBeLessThanOrEqual(3);
      },
    );

    it(
      'fails a syntactically valid but unavailable post with readable copy',
      { timeout: LIVE_TEST_TIMEOUT_MS },
      async () => {
        const itemId = await seedQueuedItemWithUrl(
          owner.id,
          requiredLiveEnv('MAGPIE_IG_FAILURE_URL'),
        );
        const worker = createTestWorker(createInstagramRunCapture({ mediaPolicy: 'never' }));

        try {
          await worker.drain();
        } finally {
          stopTestWorker(worker);
        }

        const row = await readItem(itemId);
        expect(row.status).toBe('failed');
        expect((row.status_reason ?? '').trim().length).toBeGreaterThan(0);
        expect([
          'embed_unavailable',
          'embed_timeout',
          'embed_request_failed',
          'embed_blocked',
          'embed_budget_exhausted',
          'embed_interrupted',
          'caption_missing',
          'embed_media_type_unsupported',
          'unsupported_media_type',
        ]).toContain(row.capture_state?.failureReason);
        const used = row.capture_state?.embedRequestsUsed ?? 0;
        expect(used).toBeGreaterThanOrEqual(1);
        expect(used).toBeLessThanOrEqual(3);
      },
    );
  });

  describe('terminal persistence', () => {
    const captionDoneCases = doneCases.filter(({ mode }) => mode.startsWith('caption_only_'));

    it.each(captionDoneCases)(
      'persists done for $mode',
      async ({ mode, steps, transcriptStatus }) => {
        const itemId = await seedQueuedItem(owner.id);
        const worker = createTestWorker(async (_item, checkpoint) => {
          await checkpoint({ completedSteps: steps, transcriptStatus });
          return { kind: 'done', mode };
        });

        try {
          await worker.drain();
        } finally {
          stopTestWorker(worker);
        }

        const row = await readItem(itemId);
        expect(row.status).toBe('done');
        expect(row.status_reason).toBeNull();
        expect(row.transcript_status).toBe(transcriptStatus);
        expect(row.capture_state).toEqual({ completedSteps: steps, failureReason: null });
      },
    );

    it('persists needs_media with both capture_state keys', async () => {
      const itemId = await seedQueuedItem(owner.id);
      const failureReason = 'media_not_provided';
      const statusReason = 'Add the media file and try again.';
      const worker = createTestWorker(async () => ({
        kind: 'needs_media',
        failureReason,
        statusReason,
      }));

      try {
        await worker.drain();
      } finally {
        stopTestWorker(worker);
      }

      const row = await readItem(itemId);
      expect(row.status).toBe('needs_media');
      expect(row.status_reason).toBe(statusReason);
      expect(row.transcript_status).toBe('pending');
      expect(row.capture_state).toEqual({ completedSteps: [], failureReason });
    });

    it('persists failed with both capture_state keys', async () => {
      const itemId = await seedQueuedItem(owner.id);
      const failureReason = 'integration_failure';
      const statusReason = 'Integration failure reason.';
      const worker = createTestWorker(async () => ({
        kind: 'failed',
        failureReason,
        statusReason,
      }));

      try {
        await worker.drain();
      } finally {
        stopTestWorker(worker);
      }

      const row = await readItem(itemId);
      expect(row.status).toBe('failed');
      expect(row.status_reason).toBe(statusReason);
      expect(row.transcript_status).toBe('pending');
      expect(row.capture_state).toEqual({ completedSteps: [], failureReason });
    });
  });

  describe('recovery without request credentials', () => {
    it('recovers queued and interrupted processing rows and keeps partial state', async () => {
      const queuedId = await seedQueuedItem(owner.id);
      const processingId = await seedProcessingItem(owner.id, {
        completedSteps: ['caption'],
        failureReason: null,
      });

      const seen: SavedItem[] = [];
      const worker = createTestWorker(async (item) => {
        seen.push(item);
        return {
          kind: 'failed',
          failureReason: 'integration_recovery',
          statusReason: 'Recovery runner observed the row.',
        };
      });

      try {
        await worker.drain();
      } finally {
        stopTestWorker(worker);
      }

      const seenIds = seen.map((item) => item.id);
      expect(seenIds).toContain(queuedId);
      expect(seenIds).toContain(processingId);

      const interrupted = seen.find((item) => item.id === processingId);
      expect(interrupted?.captureState?.completedSteps).toEqual(['caption']);

      const queuedRow = await readItem(queuedId);
      const processingRow = await readItem(processingId);
      expect(queuedRow.status).toBe('failed');
      expect(processingRow.status).toBe('failed');
      expect(queuedRow.capture_state).toEqual({
        completedSteps: [],
        failureReason: 'integration_recovery',
      });
      expect(processingRow.capture_state).toEqual({
        completedSteps: ['caption'],
        failureReason: 'integration_recovery',
      });
    });
  });

  describe('capture submission replay', () => {
    function postCapture(token: string, body: unknown): Promise<Response> {
      return api('/api/capture', token, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    }

    it('resolves one owner submission to one row and keeps other owners isolated', async () => {
      const submissionId = randomUUID();
      const sourceUrl = `https://www.instagram.com/reel/${randomUUID()}`;

      const first = await postCapture(owner.token, { url: sourceUrl, submissionId });
      expect(first.status).toBe(202);
      const firstBody = (await first.json()) as { itemId: string; status: string };
      trackItem(firstBody.itemId);
      expect(firstBody.status).toBe('queued');

      const replay = await postCapture(owner.token, { url: sourceUrl, submissionId });
      expect(replay.status).toBe(202);
      const replayBody = (await replay.json()) as { itemId: string; status: string };
      expect(replayBody).toEqual({ itemId: firstBody.itemId, status: 'queued' });
      expect(await submissionItemIds(owner.id, submissionId)).toEqual([firstBody.itemId]);
      expect(await countRows('saved_items', 'id', firstBody.itemId)).toBe(1);

      const otherSubmissionId = randomUUID();
      const distinct = await postCapture(owner.token, {
        url: sourceUrl,
        submissionId: otherSubmissionId,
      });
      const distinctBody = (await distinct.json()) as { itemId: string };
      trackItem(distinctBody.itemId);
      expect(distinctBody.itemId).not.toBe(firstBody.itemId);
      expect(await submissionItemIds(owner.id, otherSubmissionId)).toEqual([
        distinctBody.itemId,
      ]);

      const foreignReplay = await postCapture(second.token, { url: sourceUrl, submissionId });
      const foreignBody = (await foreignReplay.json()) as { itemId: string };
      trackItem(foreignBody.itemId);
      expect(foreignBody.itemId).not.toBe(firstBody.itemId);
      expect(await submissionItemIds(second.id, submissionId)).toEqual([foreignBody.itemId]);
      expect(await submissionItemIds(owner.id, submissionId)).toEqual([firstBody.itemId]);
    });
  });

  describe('items detail, RLS, and delete', () => {
    it('returns the expected item and precisely ordered child arrays for the owner', async () => {
      const response = await api(`/api/items/${fixtureId}`, owner.token);
      expect(response.status).toBe(200);

      const body = (await response.json()) as DetailBody;
      expect(body.item.id).toBe(fixtureId);
      expect(body.item.userId).toBe(owner.id);
      expect(body.item.sourceUrl).toBe(FIXTURE_SOURCE_URL);
      expect(body.item.status).toBe('done');
      expect(body.item.transcriptStatus).toBe('processed');
      expect(body.item.title).toBe('Integration fixture');
      expect(body.item.captureState).toEqual(FIXTURE_CAPTURE_STATE);

      expect(body.fields.map((field) => field.fieldName)).toEqual(['place_name', 'dish_name']);
      expect(body.fields.map((field) => field.fieldValue)).toEqual([
        'Taipei 101',
        'beef noodle soup',
      ]);
      expect(body.transcript.map((segment) => segment.startSeconds)).toEqual([1.5, 4.25]);
      expect(body.transcript.map((segment) => segment.text)).toEqual([
        'first segment',
        'second segment',
      ]);
    });

    it('returns the same 404 envelope for foreign and absent ids on detail and delete', async () => {
      const absentId = randomUUID();
      const responses = await Promise.all([
        api(`/api/items/${fixtureId}`, second.token),
        api(`/api/items/${fixtureId}`, second.token, { method: 'DELETE' }),
        api(`/api/items/${absentId}`, owner.token),
        api(`/api/items/${absentId}`, owner.token, { method: 'DELETE' }),
      ]);

      const expected = { error: { code: 'NOT_FOUND', message: 'Item not found' } };
      for (const response of responses) {
        expect(response.status).toBe(404);
        await expect(response.json()).resolves.toEqual(expected);
      }

      // The failed foreign delete must not have removed the owner's row.
      expect(await countRows('saved_items', 'id', fixtureId)).toBe(1);
    });

    it('denies owner inserts and worker-state updates while keeping owner reads', async () => {
      const ownerClient = createUserClient(owner.token);

      const inserted = await ownerClient
        .from('saved_items')
        .insert({
          user_id: owner.id,
          source_url: 'https://www.instagram.com/reel/direct-write',
          source_platform: 'instagram',
        })
        .select('id');
      expect(inserted.error?.code).toBe('42501');

      const updated = await ownerClient
        .from('saved_items')
        .update({ status: 'done', capture_state: FIXTURE_CAPTURE_STATE })
        .eq('id', fixtureId)
        .select('id');
      expect(updated.error?.code).toBe('42501');

      const read = await ownerClient
        .from('saved_items')
        .select('id')
        .eq('id', fixtureId)
        .maybeSingle<{ id: string }>();
      expect(read.error).toBeNull();
      expect(read.data?.id).toBe(fixtureId);
    });

    it('filters direct non-owner reads and deletes by RLS', async () => {
      const foreign = createUserClient(second.token);
      const parentAndChildren: Array<{ table: string; column: string }> = [
        { table: 'saved_items', column: 'id' },
        { table: 'transcript_segments', column: 'item_id' },
        { table: 'extracted_fields', column: 'item_id' },
        { table: 'embedding_chunks', column: 'item_id' },
        { table: 'media_assets', column: 'item_id' },
      ];

      for (const { table, column } of parentAndChildren) {
        const read = await foreign
          .from(table)
          .select('id')
          .eq(column, fixtureId)
          .returns<{ id: string }[]>();
        expect(read.error).toBeNull();
        expect(read.data ?? []).toEqual([]);
      }

      const deletedParent = await foreign
        .from('saved_items')
        .delete()
        .eq('id', fixtureId)
        .select('id')
        .returns<{ id: string }[]>();
      expect(deletedParent.error).toBeNull();
      expect(deletedParent.data ?? []).toEqual([]);

      for (const table of [
        'transcript_segments',
        'extracted_fields',
        'embedding_chunks',
        'media_assets',
      ]) {
        const deletedChild = await foreign
          .from(table)
          .delete()
          .eq('item_id', fixtureId)
          .select('id')
          .returns<{ id: string }[]>();
        expect(deletedChild.error).toBeNull();
        expect(deletedChild.data ?? []).toEqual([]);
      }

      expect(await countRows('saved_items', 'id', fixtureId)).toBe(1);
      expect(await countRows('transcript_segments', 'item_id', fixtureId)).toBe(2);
      expect(await countRows('extracted_fields', 'item_id', fixtureId)).toBe(2);
      expect(await countRows('embedding_chunks', 'item_id', fixtureId)).toBe(1);
      expect(await countRows('media_assets', 'item_id', fixtureId)).toBe(1);
    });

    it('cascades derived rows on owner delete and leaves the other user control item intact', async () => {
      const deleteFixtureId = await seedDoneItemWithChildren(owner.id, {
        sourceUrl: 'https://www.instagram.com/reel/integration-delete',
        title: 'Delete fixture',
        caption: 'delete caption',
        transcriptStatus: 'processed',
        captureState: FIXTURE_CAPTURE_STATE,
      });
      const deleteControlId = await seedControlItem(second.id);

      const response = await api(`/api/items/${deleteFixtureId}`, owner.token, {
        method: 'DELETE',
      });
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ ok: true });

      expect(await countRows('saved_items', 'id', deleteFixtureId)).toBe(0);
      expect(await countRows('transcript_segments', 'item_id', deleteFixtureId)).toBe(0);
      expect(await countRows('extracted_fields', 'item_id', deleteFixtureId)).toBe(0);
      expect(await countRows('embedding_chunks', 'item_id', deleteFixtureId)).toBe(0);
      expect(await countRows('media_assets', 'item_id', deleteFixtureId)).toBe(0);

      expect(await countRows('saved_items', 'id', deleteControlId)).toBe(1);
      expect(await countRows('extracted_fields', 'item_id', deleteControlId)).toBe(1);

      expect(await countRows('saved_items', 'id', fixtureId)).toBe(1);
    });
  });
});
