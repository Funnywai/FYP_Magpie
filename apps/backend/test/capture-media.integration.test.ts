/**
 * Opt-in Part 4 integration suite against the real local Supabase stack and
 * private Storage bucket. Enabled only with `MAGPIE_DB_TEST=1`; missing
 * credentials, a non-loopback host, or an unreachable stack is a failure.
 *
 * The HTTP and media boundaries are deterministic fakes. The database, Storage
 * upload, manifest, checkpoint RPCs, signing policy, temp cleanup, and route
 * deletion are all real.
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmod, lstat, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { serve, type ServerType } from '@hono/node-server';
import type { SavedItem } from '@magpie/shared';
import { createClient } from '@supabase/supabase-js';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { DEEPGRAM_FALLBACK_URL, DEEPGRAM_PRIMARY_URL } from '../src/ai/providers/deepgram.js';
import {
  OPENCODE_GO_COMPLETIONS_URL,
  createOpenCodeGoOcrClient,
} from '../src/ai/providers/opencode-go.js';
import { createApp } from '../src/app.js';
import { createRequireAuth } from '../src/auth/require-auth.js';
import { InvalidTokenError } from '../src/auth/verify.js';
import { createInstagramRunCapture } from '../src/capture/instagram.js';
import { createInstagramMediaRunner } from '../src/capture/instagram-media.js';
import {
  ClaimLostError,
  createCaptureWorker,
  type CaptureCheckpoint,
  type CaptureQueue,
  type CaptureScanRow,
  type CaptureStore,
  type CaptureWorker,
} from '../src/capture/worker.js';
import { createSupabaseCaptureStore } from '../src/db/capture.js';
import {
  createCaptureMediaStorage,
  readCaptureMediaManifest,
  reconcileCaptureMedia,
  reserveCaptureMedia,
} from '../src/db/capture-media.js';
import { createServiceClient, createUserClient } from '../src/db/client.js';
import {
  deleteItemForUserWithMedia,
  getItemDetailForUser,
  insertCaptureForUser,
  ITEM_COLUMNS,
  toSavedItem,
  type SavedItemRow,
} from '../src/db/items.js';
import { httpFetch } from '../src/http.js';

const dbTestEnabled = process.env.MAGPIE_DB_TEST === '1';
const part4LiveEnabled = process.env.MAGPIE_IG_PART4_E2E === '1';

type ServiceClient = ReturnType<typeof createServiceClient>;

interface Account {
  id: string;
  email: string;
  token: string;
}

interface Attempt {
  itemId: string;
  directory: string;
  frameCount: number;
}

let service: ServiceClient;
let anonClient: ReturnType<typeof createClient>;
let owner: Account;
let intruder: Account;
let server: ServerType | undefined;
let baseUrl = '';
let store: ReturnType<typeof createSupabaseCaptureStore>;
let trackedItems: string[] = [];
let trackedAttempts: Attempt[] = [];
let queueTarget: CaptureWorker | null = null;

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required when MAGPIE_DB_TEST=1`);
  return value;
}

function parseLoopbackUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('SUPABASE_URL is not a valid URL');
  }
  const host = url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname;
  if (host !== 'localhost' && host !== '127.0.0.1' && host !== '::1') {
    throw new Error(`Refusing media fixtures against non-loopback host: ${url.hostname}`);
  }
  return url;
}

async function createAccount(label: string): Promise<Account> {
  const email = `magpie-media-${label}-${randomUUID()}@example.test`;
  const password = `Magpie-${randomUUID()}-Aa1!`;
  const created = await service.auth.admin.createUser({ email, password, email_confirm: true });
  if (created.error || !created.data.user) {
    throw new Error(`createUser(${label}) failed: ${created.error?.message ?? 'no user'}`);
  }
  const signedIn = await anonClient.auth.signInWithPassword({ email, password });
  if (signedIn.error || !signedIn.data.session) {
    throw new Error(`signIn(${label}) failed: ${signedIn.error?.message ?? 'no session'}`);
  }
  return { id: created.data.user.id, email, token: signedIn.data.session.access_token };
}

async function seedProcessingItem(userId: string): Promise<string> {
  const id = randomUUID();
  const { error } = await service.from('saved_items').insert({
    id,
    user_id: userId,
    source_url: `https://www.instagram.com/reel/${id}`,
    source_platform: 'instagram',
    content_type: 'media',
    title: null,
    caption: 'Synthetic Part 4 reel',
    status: 'processing',
    transcript_status: 'pending',
    status_reason: null,
    capture_state: {
      completedSteps: ['caption'],
      failureReason: null,
      igTransientVideo: true,
    },
  });
  if (error) throw new Error(`seed media item failed: ${error.message}`);
  trackedItems.push(id);
  return id;
}

async function loadItem(id: string): Promise<SavedItem> {
  const { data, error } = await service
    .from('saved_items')
    .select(ITEM_COLUMNS)
    .eq('id', id)
    .maybeSingle<SavedItemRow>();
  if (error) throw new Error(`load item failed: ${error.message}`);
  if (!data) throw new Error(`item ${id} is missing`);
  return toSavedItem(data);
}

async function createAttempt(itemId: string, frameCount: number): Promise<Attempt> {
  const directory = path.join(os.tmpdir(), 'magpie', itemId);
  await rm(directory, { recursive: true, force: true });
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
  await writeFile(path.join(directory, 'source.video'), Buffer.from('synthetic video'));
  await writeFile(path.join(directory, 'audio.wav'), Buffer.from('RIFF synthetic wav'));
  for (let index = 0; index < frameCount; index += 1) {
    await writeFile(
      path.join(directory, `frame-0${index}.jpg`),
      Buffer.from([0xff, 0xd8, 0xff, 0xe0, index, 0xff, 0xd9]),
    );
  }
  const attempt = { itemId, directory, frameCount };
  trackedAttempts.push(attempt);
  return attempt;
}

function checkpointWriter(initial: SavedItem): {
  checkpoint: (progress: CaptureCheckpoint) => Promise<SavedItem>;
  current: () => SavedItem;
} {
  let current = initial;
  return {
    current: () => current,
    checkpoint: async (progress) => {
      const updated = await store.checkpoint(current, progress);
      if (updated === null) throw new ClaimLostError();
      current = updated;
      return updated;
    },
  };
}

function mediaDeps(input: {
  attempt: Attempt;
  hasAudio: boolean;
  onAsr?: (wav: Uint8Array) => void;
  onOcr?: (frameCount: number) => void;
  ocrFails?: boolean;
}) {
  return {
    download: async () => ({
      kind: 'downloaded' as const,
      directory: input.attempt.directory,
      sourcePath: path.join(input.attempt.directory, 'source.video'),
      bytes: 15,
    }),
    probe: async () => ({
      kind: 'ok' as const,
      hasAudio: input.hasAudio,
      durationSeconds: 2,
      videoIndex: 0,
    }),
    extractAudio: async () => ({
      kind: 'ok' as const,
      path: path.join(input.attempt.directory, 'audio.wav'),
    }),
    extractFrames: async () => ({
      kind: 'ok' as const,
      frames: Array.from({ length: input.attempt.frameCount }, (_, index) => ({
        index,
        timestampSeconds: index * 0.5,
        path: path.join(input.attempt.directory, `frame-0${index}.jpg`),
      })),
    }),
    getTranscriber: () =>
      input.hasAudio
        ? async (wav: Uint8Array) => {
            input.onAsr?.(wav);
            return {
              ok: true as const,
              segments: [
                { start: 0, end: 1.2, text: '廣東話 integration', language: 'yue' as const },
                { start: 1.2, end: 2, text: 'second line', language: 'en' as const },
              ],
            };
          }
        : () => {
            throw new Error('ASR must not run for a silent video');
          },
    getOcrClient:
      () =>
      async ({ frames }: { frames: Array<{ index: number }> }) => {
        input.onOcr?.(frames.length);
        if (input.ocrFails) {
          return { ok: false as const, reason: 'ocr_failed' as const, detail: 'network' as const };
        }
        return {
          ok: true as const,
          frames: frames.map((frame) => ({
            frameIndex: frame.index,
            text: `frame text ${frame.index}`,
          })),
        };
      },
  };
}

async function objectNames(userId: string, itemId: string): Promise<string[]> {
  const { data, error } = await service.storage.from('capture-media').list(`${userId}/${itemId}`);
  if (error) throw new Error(`storage list failed: ${error.message}`);
  return (data ?? []).map((object) => object.name).sort();
}

async function deleteThroughRoute(
  token: string,
  itemId: string,
): Promise<{ status: number; body: unknown }> {
  const response = await fetch(`${baseUrl}/api/items/${itemId}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token}` },
  });
  return { status: response.status, body: await response.json() };
}

async function cleanupTrackedItems(): Promise<void> {
  const failures: string[] = [];

  for (const id of trackedItems) {
    try {
      const response = await deleteThroughRoute(owner.token, id);
      if (response.status !== 200 && response.status !== 404) {
        failures.push(`delete ${id} returned ${response.status}`);
        continue;
      }
      const { data, error } = await service
        .from('saved_items')
        .select('id')
        .eq('id', id)
        .maybeSingle<{ id: string }>();
      if (error) throw new Error(error.message);
      if (data) failures.push(`saved_items row ${id} remained`);
      const manifest = await readCaptureMediaManifest({ id, userId: owner.id });
      if (manifest) failures.push(`capture_media_manifest row ${id} remained`);
      const names = await objectNames(owner.id, id);
      if (names.length > 0) failures.push(`storage objects remained for ${id}: ${names.join(',')}`);
    } catch (error) {
      failures.push(`cleanup ${id}: ${error instanceof Error ? error.message : 'unknown'}`);
    }
  }

  for (const attempt of trackedAttempts) {
    try {
      await lstat(attempt.directory);
      failures.push(`temp attempt remained: ${attempt.directory}`);
    } catch (error) {
      if ((error as { code?: string }).code !== 'ENOENT') {
        failures.push(`temp check failed: ${attempt.directory}`);
      }
    }
  }

  trackedItems = [];
  trackedAttempts = [];

  if (failures.length > 0) throw new Error(failures.join('\n'));
}

function scopeStore(base: CaptureStore, userIds: ReadonlySet<string>): CaptureStore {
  return {
    async scanBatch(afterId, limit) {
      const rows: CaptureScanRow[] = [];
      let cursor = afterId;
      for (;;) {
        const page = await base.scanBatch(cursor, 100);
        if (page.length === 0) break;
        for (const row of page) {
          if (userIds.has(row.userId)) rows.push(row);
          cursor = row.id;
        }
        if (rows.length >= limit || page.length < 100) break;
      }
      return rows.slice(0, limit);
    },
    claimQueued: (row) => base.claimQueued(row),
    refreshProcessing: (row) => base.refreshProcessing(row),
    checkpoint: (item, progress) => base.checkpoint(item, progress),
    finish: (target, terminal) => base.finish(target, terminal),
    finishInvalid: (target, terminal) => base.finishInvalid(target, terminal),
  };
}

interface LiveDetail {
  item: {
    id: string;
    status: string;
    statusReason: string | null;
    transcriptStatus: string;
    captureState: {
      completedSteps: string[];
      failureReason: string | null;
      embedRequestsUsed?: number;
      igTransientVideo?: boolean;
    } | null;
  };
  transcript: Array<{ startSeconds: number; endSeconds: number; text: string; language: string }>;
}

async function pollLiveDetail(itemId: string, token: string): Promise<LiveDetail> {
  for (let attempt = 0; attempt < 900; attempt += 1) {
    const response = await fetch(`${baseUrl}/api/items/${itemId}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (response.status !== 200) throw new Error(`detail ${itemId} returned ${response.status}`);
    const body = (await response.json()) as LiveDetail;
    if (body.item.status !== 'queued' && body.item.status !== 'processing') return body;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`live item ${itemId} did not settle`);
}

const describeDb = describe.runIf(dbTestEnabled);

if (part4LiveEnabled && !dbTestEnabled) {
  describe('Part 4 live preconditions', () => {
    it('requires MAGPIE_DB_TEST=1', () => {
      throw new Error('MAGPIE_IG_PART4_E2E=1 requires MAGPIE_DB_TEST=1');
    });
  });
}

describeDb('Part 4 capture media against real Supabase Storage', () => {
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
    intruder = await createAccount('intruder');
    store = createSupabaseCaptureStore(service);

    const testRequireAuth = createRequireAuth(async (token) => {
      const { data, error } = await service.auth.getUser(token);
      if (error || !data.user) throw new InvalidTokenError(error?.message ?? 'unknown user');
      return { sub: data.user.id, sessionId: undefined };
    });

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
        listItems: async () => ({ items: [], hasMore: false }),
        getItemDetail: getItemDetailForUser,
        deleteItem: deleteItemForUserWithMedia,
      },
      capture: {
        requireAuth: testRequireAuth,
        insertCapture: insertCaptureForUser,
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
  });

  afterEach(async () => {
    await cleanupTrackedItems();
  });

  afterAll(async () => {
    queueTarget = null;
    if (server) {
      const closing = server;
      await new Promise<void>((resolve) => closing.close(() => resolve()));
      server = undefined;
    }
    if (service) {
      for (const account of [owner, intruder]) {
        if (account) await service.auth.admin.deleteUser(account.id);
      }
    }
  });

  it('persists transcript and OCR, serves owner-signed reads, and deletes rows plus objects', async () => {
    const itemId = await seedProcessingItem(owner.id);
    const attempt = await createAttempt(itemId, 2);
    const item = await loadItem(itemId);
    const writer = checkpointWriter(item);

    let asrCalls = 0;
    let ocrCalls = 0;
    const runner = createInstagramMediaRunner(
      mediaDeps({
        attempt,
        hasAudio: true,
        onAsr: () => {
          asrCalls += 1;
        },
        onOcr: () => {
          ocrCalls += 1;
        },
      }),
    );

    const outcome = await runner({
      item,
      videoUrl: 'https://scontent.cdninstagram.com/v/reel.mp4?efg=signed',
      checkpoint: writer.checkpoint,
    });

    expect(outcome).toEqual({ kind: 'done', mode: 'media_with_audio' });
    expect(asrCalls).toBe(1);
    expect(ocrCalls).toBe(1);
    await expect(lstat(attempt.directory)).rejects.toMatchObject({ code: 'ENOENT' });

    const detail = await getItemDetailForUser(owner.token, owner.id, itemId);
    expect(detail).not.toBeNull();
    expect(detail?.item.captureState?.completedSteps).toEqual(['caption', 'transcript', 'ocr']);
    expect(detail?.item.transcriptStatus).toBe('processed');
    expect(detail?.transcript.map((segment) => segment.text)).toEqual([
      '廣東話 integration',
      'second line',
    ]);
    expect(detail?.transcript.map((segment) => segment.language)).toEqual(['yue', 'en']);

    const { data: assets, error: assetError } = await service
      .from('media_assets')
      .select('asset_type,storage_path,timestamp_seconds,ocr_text')
      .eq('item_id', itemId)
      .order('storage_path', { ascending: true });
    if (assetError || !assets) throw new Error(`media asset read failed: ${assetError?.message}`);
    expect(assets).toHaveLength(3);
    expect(assets.filter((asset) => asset.asset_type === 'frame')).toHaveLength(2);
    expect(assets.find((asset) => asset.asset_type === 'thumbnail')).toMatchObject({
      timestamp_seconds: null,
      ocr_text: null,
    });
    expect(await objectNames(owner.id, itemId)).toEqual([
      'frame-00.jpg',
      'frame-01.jpg',
      'thumbnail.jpg',
    ]);

    const ownerClient = createUserClient(owner.token);
    const ownerSigned = await ownerClient.storage
      .from('capture-media')
      .createSignedUrl(`${owner.id}/${itemId}/frame-00.jpg`, 60);
    expect(ownerSigned.error).toBeNull();
    expect(ownerSigned.data?.signedUrl).toBeTruthy();

    const intruderSigned = await createUserClient(intruder.token)
      .storage.from('capture-media')
      .createSignedUrl(`${owner.id}/${itemId}/frame-00.jpg`, 60);
    expect(intruderSigned.data).toBeNull();
    expect(intruderSigned.error).not.toBeNull();

    const anonSigned = await anonClient.storage
      .from('capture-media')
      .createSignedUrl(`${owner.id}/${itemId}/frame-00.jpg`, 60);
    expect(anonSigned.data).toBeNull();
    expect(anonSigned.error).not.toBeNull();

    const publicUrl = ownerClient.storage
      .from('capture-media')
      .getPublicUrl(`${owner.id}/${itemId}/frame-00.jpg`).data.publicUrl;
    const publicResponse = await fetch(publicUrl);
    expect(publicResponse.status).not.toBe(200);

    const foreignDelete = await deleteThroughRoute(intruder.token, itemId);
    expect(foreignDelete.status).toBe(404);
    expect(await objectNames(owner.id, itemId)).toHaveLength(3);

    const deleted = await deleteThroughRoute(owner.token, itemId);
    expect(deleted).toMatchObject({ status: 200, body: { ok: true } });
    expect(await readCaptureMediaManifest({ id: itemId, userId: owner.id })).toBeNull();
    expect(await objectNames(owner.id, itemId)).toEqual([]);
    const { data: gone, error: goneError } = await service
      .from('saved_items')
      .select('id')
      .eq('id', itemId)
      .maybeSingle<{ id: string }>();
    if (goneError) throw new Error(goneError.message);
    expect(gone).toBeNull();
  });

  it('runs OCR on a silent video without ASR and keeps zero transcript rows', async () => {
    const itemId = await seedProcessingItem(owner.id);
    const attempt = await createAttempt(itemId, 1);
    const item = await loadItem(itemId);
    const writer = checkpointWriter(item);

    let ocrCalls = 0;
    const outcome = await createInstagramMediaRunner(
      mediaDeps({
        attempt,
        hasAudio: false,
        onOcr: () => {
          ocrCalls += 1;
        },
      }),
    )({
      item,
      videoUrl: 'https://scontent.cdninstagram.com/v/reel.mp4?efg=signed',
      checkpoint: writer.checkpoint,
    });

    expect(outcome).toEqual({ kind: 'done', mode: 'media_without_audio' });
    expect(ocrCalls).toBe(1);
    await expect(lstat(attempt.directory)).rejects.toMatchObject({ code: 'ENOENT' });

    const detail = await getItemDetailForUser(owner.token, owner.id, itemId);
    expect(detail?.item.transcriptStatus).toBe('not_applicable');
    expect(detail?.item.captureState?.completedSteps).toEqual(['caption', 'ocr']);
    expect(detail?.transcript).toEqual([]);
    expect(await objectNames(owner.id, itemId)).toEqual(['frame-00.jpg', 'thumbnail.jpg']);
  });

  it('preserves committed transcript rows when OCR fails and publishes no media rows', async () => {
    const itemId = await seedProcessingItem(owner.id);
    const attempt = await createAttempt(itemId, 1);
    const item = await loadItem(itemId);
    const writer = checkpointWriter(item);

    const outcome = await createInstagramMediaRunner(
      mediaDeps({ attempt, hasAudio: true, ocrFails: true }),
    )({
      item,
      videoUrl: 'https://scontent.cdninstagram.com/v/reel.mp4?efg=signed',
      checkpoint: writer.checkpoint,
    });

    expect(outcome.kind).toBe('needs_media');
    if (outcome.kind === 'needs_media') expect(outcome.failureReason).toBe('ocr_failed');

    const detail = await getItemDetailForUser(owner.token, owner.id, itemId);
    expect(detail?.item.captureState?.completedSteps).toEqual(['caption', 'transcript']);
    expect(detail?.transcript).toHaveLength(2);
    const { count, error } = await service
      .from('media_assets')
      .select('id', { count: 'exact', head: true })
      .eq('item_id', itemId);
    if (error) throw new Error(error.message);
    expect(count).toBe(0);
    expect(await objectNames(owner.id, itemId)).toEqual([]);
    await expect(lstat(attempt.directory)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('denies owner signing before the OCR checkpoint commits the manifest', async () => {
    const itemId = await seedProcessingItem(owner.id);
    const item = await loadItem(itemId);
    const key = `${owner.id}/${itemId}/thumbnail.jpg`;
    const storage = createCaptureMediaStorage(service);

    const reservation = await reserveCaptureMedia(
      { id: itemId, userId: owner.id, updatedAt: item.updatedAt },
      [key],
      service,
    );
    expect(reservation.kind).toBe('ok');
    const uploaded = await storage.uploadJpeg(key, new Uint8Array([0xff, 0xd8, 0xff, 0xd9]));
    expect(uploaded.kind).toBe('ok');

    const before = await createUserClient(owner.token)
      .storage.from('capture-media')
      .createSignedUrl(key, 60);
    expect(before.data).toBeNull();
    expect(before.error).not.toBeNull();

    const reconciled = await reconcileCaptureMedia(
      { id: itemId, userId: owner.id },
      storage,
      service,
    );
    expect(reconciled.state).toBe('absent');
    expect(reconciled.cleanupConfirmed).toBe(true);
    expect(await objectNames(owner.id, itemId)).toEqual([]);
    expect(await readCaptureMediaManifest({ id: itemId, userId: owner.id })).toBeNull();
  });

  describe.runIf(part4LiveEnabled)('live Instagram Part 4', () => {
    const syntheticDirectory = path.join(os.tmpdir(), `magpie-part4-live-${randomUUID()}`);

    function liveEnv(name: string): string {
      const value = process.env[name]?.trim();
      if (!value) throw new Error(`${name} is required when MAGPIE_IG_PART4_E2E=1`);
      return value;
    }

    beforeAll(() => {
      liveEnv('MAGPIE_IG_NASA_REEL_URL');
      liveEnv('MAGPIE_IG_CANTONESE_REEL_URL');
      liveEnv('MAGPIE_IG_NASA_EXPECTED_OCR');
      liveEnv('MAGPIE_IG_CANTONESE_EXPECTED_ASR');
      liveEnv('DEEPGRAM_API_KEY');
      liveEnv('OPENCODE_GO_API_KEY');
      if ((process.env.MAGPIE_IG_MEDIA_POLICY ?? 'video_first') !== 'video_first') {
        throw new Error('MAGPIE_IG_MEDIA_POLICY must be video_first for the Part 4 live gate');
      }
      try {
        execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
        execFileSync('ffprobe', ['-version'], { stdio: 'ignore' });
        execFileSync('python3', ['-c', 'import PIL'], { stdio: 'ignore' });
      } catch (error) {
        throw new Error(
          `Part 4 live prerequisites are unavailable: ${
            error instanceof Error ? error.message : 'unknown'
          }`,
        );
      }
    });

    afterAll(async () => {
      await rm(syntheticDirectory, { recursive: true, force: true });
    });

    async function syntheticFrames(): Promise<Array<{ index: number; jpeg: Uint8Array }>> {
      await rm(syntheticDirectory, { recursive: true, force: true });
      await mkdir(syntheticDirectory, { recursive: true, mode: 0o700 });
      const script = [
        'from PIL import Image, ImageDraw, ImageFont',
        'import os, sys',
        'directory = sys.argv[1]',
        "markers = ['MAGPIE-ALPHA', 'MAGPIE-BRAVO', 'MAGPIE-CHARLIE', 'MAGPIE-DELTA', 'MAGPIE-ECHO']",
        'try:',
        "    font = ImageFont.truetype('/System/Library/Fonts/Supplemental/Arial.ttf', 56)",
        'except Exception:',
        '    font = ImageFont.load_default(size=56)',
        'for index, marker in enumerate(markers):',
        "    image = Image.new('RGB', (480, 270), 'white')",
        '    draw = ImageDraw.Draw(image)',
        "    draw.text((24, 100), marker, fill='black', font=font)",
        "    image.save(os.path.join(directory, f'frame-0{index}.jpg'), 'JPEG', quality=90)",
      ].join('\n');
      execFileSync('python3', ['-c', script, syntheticDirectory], { stdio: 'ignore' });

      const frames: Array<{ index: number; jpeg: Uint8Array }> = [];
      for (let index = 0; index < 5; index += 1) {
        frames.push({
          index,
          jpeg: new Uint8Array(
            await readFile(path.join(syntheticDirectory, `frame-0${index}.jpg`)),
          ),
        });
      }
      return frames;
    }

    async function liveAssets(itemId: string): Promise<
      Array<{
        asset_type: string;
        storage_path: string;
        timestamp_seconds: number | null;
        ocr_text: string | null;
      }>
    > {
      const { data, error } = await service
        .from('media_assets')
        .select('asset_type,storage_path,timestamp_seconds,ocr_text')
        .eq('item_id', itemId)
        .order('storage_path', { ascending: true });
      if (error || !data) throw new Error(`live media read failed: ${error?.message}`);
      return data;
    }

    function normalizeMatch(value: string): string {
      return value.replace(/\s+/g, ' ').trim().toLowerCase();
    }

    async function captureLiveReel(url: string): Promise<{
      itemId: string;
      detail: LiveDetail;
      ocrCalls: number;
      asrCalls: number;
    }> {
      const worker = createCaptureWorker({
        store: scopeStore(createSupabaseCaptureStore(service), new Set([owner.id])),
        runCapture: createInstagramRunCapture({ mediaPolicy: 'video_first' }),
      });
      queueTarget = worker;
      const originalFetch = globalThis.fetch;
      const counts = { ocr: 0, asr: 0 };

      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const raw =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (raw.startsWith(OPENCODE_GO_COMPLETIONS_URL)) counts.ocr += 1;
        if (raw.startsWith(DEEPGRAM_PRIMARY_URL) || raw.startsWith(DEEPGRAM_FALLBACK_URL)) {
          counts.asr += 1;
        }
        return originalFetch(input, init);
      }) as typeof fetch;

      try {
        const response = await fetch(`${baseUrl}/api/capture`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${owner.token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ url }),
        });
        expect(response.status).toBe(202);
        const body = (await response.json()) as { itemId: string; status: string };
        expect(body.status).toBe('queued');
        trackedItems.push(body.itemId);

        const detail = await pollLiveDetail(body.itemId, owner.token);
        return { itemId: body.itemId, detail, ocrCalls: counts.ocr, asrCalls: counts.asr };
      } finally {
        globalThis.fetch = originalFetch;
        worker.stop();
        queueTarget = null;
      }
    }

    async function verifyLiveMedia(itemId: string, detail: LiveDetail): Promise<void> {
      if (detail.item.status !== 'done') {
        throw new Error(
          `live reel ${itemId} ended ${detail.item.status}: ${
            detail.item.captureState?.failureReason ?? 'unknown'
          } — ${detail.item.statusReason ?? 'no reason'}`,
        );
      }

      const used = detail.item.captureState?.embedRequestsUsed ?? 0;
      expect(used).toBeGreaterThanOrEqual(1);
      expect(used).toBeLessThanOrEqual(3);

      const assets = await liveAssets(itemId);
      const frames = assets.filter((asset) => asset.asset_type === 'frame');
      const thumbnails = assets.filter((asset) => asset.asset_type === 'thumbnail');
      expect(frames.length).toBeGreaterThanOrEqual(1);
      expect(frames.length).toBeLessThanOrEqual(5);
      expect(thumbnails).toHaveLength(1);

      const names = await objectNames(owner.id, itemId);
      expect(names.sort()).toEqual(
        [...frames.map((frame) => path.basename(frame.storage_path)), 'thumbnail.jpg'].sort(),
      );
      expect(names).not.toContain('source.video');

      const ownerSigned = await createUserClient(owner.token)
        .storage.from('capture-media')
        .createSignedUrl(frames[0]?.storage_path ?? '', 60);
      expect(ownerSigned.data?.signedUrl).toBeTruthy();
      expect(ownerSigned.error).toBeNull();

      const anonSigned = await anonClient.storage
        .from('capture-media')
        .createSignedUrl(frames[0]?.storage_path ?? '', 60);
      expect(anonSigned.data).toBeNull();
      expect(anonSigned.error).not.toBeNull();

      const intruderSigned = await createUserClient(intruder.token)
        .storage.from('capture-media')
        .createSignedUrl(frames[0]?.storage_path ?? '', 60);
      expect(intruderSigned.data).toBeNull();
      expect(intruderSigned.error).not.toBeNull();

      await expect(lstat(path.join(os.tmpdir(), 'magpie', itemId))).rejects.toMatchObject({
        code: 'ENOENT',
      });
    }

    it(
      'proves the exact five-frame OCR contract on synthetic JPEGs',
      { timeout: 120_000 },
      async () => {
        const frames = await syntheticFrames();
        const ocr = createOpenCodeGoOcrClient({
          apiKey: liveEnv('OPENCODE_GO_API_KEY'),
          model: process.env.OCR_MODEL?.trim() || 'deepseek-v4.1-flash',
        });

        const result = await ocr({ sessionId: `magpie-live-synthetic-${randomUUID()}`, frames });
        if (!result.ok) {
          throw new Error(`synthetic OCR contract failed: ${result.reason}/${result.detail}`);
        }

        expect(result.frames).toHaveLength(5);
        const byIndex = new Map(result.frames.map((frame) => [frame.frameIndex, frame.text]));
        const markers = [
          'MAGPIE-ALPHA',
          'MAGPIE-BRAVO',
          'MAGPIE-CHARLIE',
          'MAGPIE-DELTA',
          'MAGPIE-ECHO',
        ];
        markers.forEach((marker, index) => {
          expect(normalizeMatch(byIndex.get(index) ?? '')).toContain(marker.toLowerCase());
        });
      },
    );

    it(
      'captures the NASA reel through POST /api/capture with OCR evidence',
      { timeout: 300_000 },
      async () => {
        const { itemId, detail, ocrCalls } = await captureLiveReel(
          liveEnv('MAGPIE_IG_NASA_REEL_URL'),
        );

        await verifyLiveMedia(itemId, detail);
        expect(ocrCalls).toBe(1);
        if (detail.transcript.length > 0) {
          expect(detail.item.transcriptStatus).toBe('processed');
          for (let index = 1; index < detail.transcript.length; index += 1) {
            expect(detail.transcript[index - 1]?.endSeconds).toBeLessThanOrEqual(
              detail.transcript[index]?.startSeconds ?? Number.POSITIVE_INFINITY,
            );
          }
        } else {
          expect(detail.item.transcriptStatus).toBe('not_applicable');
        }

        const assets = await liveAssets(itemId);
        const ocrText = assets
          .filter((asset) => asset.asset_type === 'frame')
          .map((asset) => asset.ocr_text ?? '')
          .join('\n');
        expect(normalizeMatch(ocrText)).toContain(
          normalizeMatch(liveEnv('MAGPIE_IG_NASA_EXPECTED_OCR')),
        );

        const deleted = await deleteThroughRoute(owner.token, itemId);
        expect(deleted.status).toBe(200);
        expect(await objectNames(owner.id, itemId)).toEqual([]);
      },
    );

    it(
      'captures the Cantonese reel with ordered ASR and Cantonese evidence',
      { timeout: 300_000 },
      async () => {
        const { itemId, detail, ocrCalls, asrCalls } = await captureLiveReel(
          liveEnv('MAGPIE_IG_CANTONESE_REEL_URL'),
        );

        await verifyLiveMedia(itemId, detail);
        expect(ocrCalls).toBe(1);
        expect(asrCalls).toBeGreaterThanOrEqual(1);
        expect(detail.item.transcriptStatus).toBe('processed');
        expect(detail.transcript.length).toBeGreaterThan(0);
        expect(detail.transcript.some((segment) => segment.language === 'yue')).toBe(true);

        for (let index = 1; index < detail.transcript.length; index += 1) {
          expect(detail.transcript[index - 1]?.endSeconds).toBeLessThanOrEqual(
            detail.transcript[index]?.startSeconds ?? Number.POSITIVE_INFINITY,
          );
        }

        const transcriptText = detail.transcript.map((segment) => segment.text).join(' ');
        expect(normalizeMatch(transcriptText)).toContain(
          normalizeMatch(liveEnv('MAGPIE_IG_CANTONESE_EXPECTED_ASR')),
        );

        const deleted = await deleteThroughRoute(owner.token, itemId);
        expect(deleted.status).toBe(200);
        expect(await objectNames(owner.id, itemId)).toEqual([]);
      },
    );
  });
});
