import {
  captureStateSchema,
  type CaptureState,
  type Language,
  type SavedItem,
  type TranscriptStatus,
} from '@magpie/shared';

import { CaptureStorageError } from '../capture/worker.js';
import { narrowDataApiError } from '../errors.js';
import { createServiceClient } from './client.js';

export { CaptureStorageError };

export const CAPTURE_MEDIA_BUCKET = 'capture-media';
export const CAPTURE_MEDIA_FRAME_BASENAMES = [
  'frame-00.jpg',
  'frame-01.jpg',
  'frame-02.jpg',
  'frame-03.jpg',
  'frame-04.jpg',
] as const;
export const CAPTURE_MEDIA_THUMBNAIL_BASENAME = 'thumbnail.jpg';

export type CaptureMediaFrameBasename = (typeof CAPTURE_MEDIA_FRAME_BASENAMES)[number];
export type CaptureMediaBasename =
  CaptureMediaFrameBasename | typeof CAPTURE_MEDIA_THUMBNAIL_BASENAME;

const CANONICAL_BASENAME = /^(frame-0[0-4]|thumbnail)\.jpg$/;
const MAX_MEDIA_KEYS = 6;
const MANIFEST_COLUMNS = 'item_id,user_id,managed_keys,state,created_at,updated_at';

export interface CaptureMediaItem {
  id: string;
  userId: string;
}

export interface CaptureMediaClaim extends CaptureMediaItem {
  /** The `saved_items.updated_at` the job holds its claim against. */
  updatedAt: string;
}

export interface CaptureTranscriptRow {
  startSeconds: number;
  endSeconds: number;
  text: string;
  language: Language;
}

export interface CaptureFrameRow {
  assetType: 'frame';
  storagePath: string;
  timestampSeconds: number;
  /** An empty string means OCR ran and found no text. */
  ocrText: string;
}

export interface CaptureThumbnailRow {
  assetType: 'thumbnail';
  storagePath: string;
  timestampSeconds: null;
  ocrText: null;
}

export type CaptureOcrRow = CaptureFrameRow | CaptureThumbnailRow;

export type CaptureMediaManifestState = 'reserved' | 'committed' | 'deleting';

export interface CaptureMediaManifest {
  itemId: string;
  userId: string;
  managedKeys: string[];
  state: CaptureMediaManifestState;
  createdAt: string;
  updatedAt: string;
}

export type CaptureMediaFailure = { kind: 'failed'; error: CaptureStorageError };

export type CaptureMediaReservation =
  { kind: 'ok'; manifest: CaptureMediaManifest } | { kind: 'lost' } | CaptureMediaFailure;

export type CaptureMediaCheckpoint =
  { kind: 'ok'; item: SavedItem } | { kind: 'lost' } | CaptureMediaFailure;

export type CaptureMediaStorageResult =
  { kind: 'ok' } | { kind: 'failed'; error: CaptureStorageError };

export type CaptureMediaStorageList =
  { kind: 'ok'; keys: string[] } | { kind: 'failed'; error: CaptureStorageError };

export interface CaptureMediaStorage {
  uploadJpeg(key: string, data: Uint8Array): Promise<CaptureMediaStorageResult>;
  removeKeys(keys: string[]): Promise<CaptureMediaStorageResult>;
  listItemKeys(item: CaptureMediaItem): Promise<CaptureMediaStorageList>;
}

export type CaptureMediaReconcileAction = 'none' | 'retain' | 'cleaned';

export interface CaptureMediaReconciliation {
  state: 'absent' | CaptureMediaManifestState;
  managedKeys: string[];
  action: CaptureMediaReconcileAction;
  /** True only when the reserved keys were proven gone. */
  cleanupConfirmed: boolean;
}

export class CaptureMediaValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CaptureMediaValidationError';
  }
}

interface ManifestRow {
  item_id: string;
  user_id: string;
  managed_keys: string[];
  state: CaptureMediaManifestState;
  created_at: string;
  updated_at: string;
}

interface SavedItemRow {
  id: string;
  user_id: string;
  source_url: string;
  source_platform: SavedItem['sourcePlatform'];
  content_type: SavedItem['contentType'];
  title: string | null;
  caption: string | null;
  highlights: unknown;
  labels: string[];
  status: SavedItem['status'];
  transcript_status: TranscriptStatus;
  created_at: string;
  updated_at: string;
  status_reason: string | null;
  capture_state: unknown;
}

type ServiceClient = ReturnType<typeof createServiceClient>;

function storageFailure(scope: string, error: unknown): CaptureStorageError {
  const narrowed = narrowDataApiError(error);
  return new CaptureStorageError(`Capture media ${scope} failed`, {
    cause: { code: narrowed.code, message: narrowed.message },
  });
}

function toManifest(row: ManifestRow): CaptureMediaManifest {
  return {
    itemId: row.item_id,
    userId: row.user_id,
    managedKeys: row.managed_keys,
    state: row.state,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Mirrors items.ts `toSavedItem` without importing it, keeping the DB modules acyclic. */
function toSavedItemRow(row: SavedItemRow): SavedItem {
  return {
    id: row.id,
    userId: row.user_id,
    sourceUrl: row.source_url,
    sourcePlatform: row.source_platform,
    contentType: row.content_type,
    title: row.title,
    caption: row.caption,
    highlights: Array.isArray(row.highlights) ? row.highlights : [],
    labels: row.labels ?? [],
    status: row.status,
    transcriptStatus: row.transcript_status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    statusReason: row.status_reason,
    captureState: captureStateSchema.nullable().parse(row.capture_state),
  };
}

export function captureMediaKey(
  userId: string,
  itemId: string,
  basename: CaptureMediaBasename,
): string {
  return `${userId}/${itemId}/${basename}`;
}

export function isCanonicalCaptureMediaKey(userId: string, itemId: string, key: string): boolean {
  if (!key.startsWith(`${userId}/${itemId}/`)) return false;
  const basename = key.slice(`${userId}/${itemId}/`.length);
  return CANONICAL_BASENAME.test(basename);
}

function validateKeys(claim: CaptureMediaClaim, keys: readonly string[]): void {
  if (keys.length === 0 || keys.length > MAX_MEDIA_KEYS) {
    throw new CaptureMediaValidationError('capture media keys must contain 1 to 6 entries');
  }

  const seen = new Set<string>();
  for (const key of keys) {
    if (!isCanonicalCaptureMediaKey(claim.userId, claim.id, key)) {
      throw new CaptureMediaValidationError(`invalid capture media key: ${key}`);
    }
    if (seen.has(key)) {
      throw new CaptureMediaValidationError(`duplicate capture media key: ${key}`);
    }
    seen.add(key);
  }
}

function validateCaptureState(captureState: CaptureState): void {
  const parsed = captureStateSchema.safeParse(captureState);
  if (!parsed.success) {
    throw new CaptureMediaValidationError('invalid capture state');
  }
}

function validateTranscriptStatus(transcriptStatus: TranscriptStatus): void {
  if (!['pending', 'processed', 'not_applicable', 'skipped'].includes(transcriptStatus)) {
    throw new CaptureMediaValidationError('invalid transcript status');
  }
}

function isFiniteNumber(value: number): boolean {
  return typeof value === 'number' && Number.isFinite(value);
}

function validateTranscriptRows(
  claim: CaptureMediaClaim,
  rows: readonly CaptureTranscriptRow[],
): void {
  for (const row of rows) {
    if (
      !isFiniteNumber(row.startSeconds) ||
      !isFiniteNumber(row.endSeconds) ||
      row.startSeconds < 0 ||
      row.endSeconds < row.startSeconds ||
      typeof row.text !== 'string' ||
      !['yue', 'zh', 'en'].includes(row.language)
    ) {
      throw new CaptureMediaValidationError(`invalid transcript row for item ${claim.id}`);
    }
  }
}

function validateOcrRows(claim: CaptureMediaClaim, rows: readonly CaptureOcrRow[]): void {
  const seen = new Set<string>();
  let thumbnails = 0;

  for (const row of rows) {
    if (!isCanonicalCaptureMediaKey(claim.userId, claim.id, row.storagePath)) {
      throw new CaptureMediaValidationError(`invalid OCR media key: ${row.storagePath}`);
    }
    if (seen.has(row.storagePath)) {
      throw new CaptureMediaValidationError(`duplicate OCR media key: ${row.storagePath}`);
    }
    seen.add(row.storagePath);

    if (row.assetType === 'frame') {
      if (!isFiniteNumber(row.timestampSeconds) || row.timestampSeconds < 0) {
        throw new CaptureMediaValidationError('frame rows need a non-negative timestamp');
      }
      if (typeof row.ocrText !== 'string') {
        throw new CaptureMediaValidationError('frame rows need an ocrText string');
      }
      continue;
    }

    if (row.assetType !== 'thumbnail') {
      throw new CaptureMediaValidationError('invalid OCR asset type');
    }
    if (row.timestampSeconds !== null || row.ocrText !== null) {
      throw new CaptureMediaValidationError('thumbnail rows need null timestamp and ocrText');
    }
    thumbnails += 1;
  }

  if (rows.length === 0 || rows.length > MAX_MEDIA_KEYS) {
    throw new CaptureMediaValidationError('OCR rows must contain 1 to 6 entries');
  }
  if (thumbnails !== 1) {
    throw new CaptureMediaValidationError('OCR rows need exactly one thumbnail');
  }
}

function isAbsentStorageError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const candidate = error as Record<string, unknown>;
  const status = typeof candidate.status === 'number' ? candidate.status : undefined;
  const code = typeof candidate.code === 'string' ? candidate.code : undefined;
  const message = typeof candidate.message === 'string' ? candidate.message : '';
  return (
    status === 404 ||
    code === 'NoSuchKey' ||
    code === 'NotFound' ||
    /not found|does not exist/i.test(message)
  );
}

/**
 * Service-role storage adapter. Keys are always relative and canonical; the
 * caller must never pass a signed URL or an absolute path.
 */
export function createCaptureMediaStorage(
  client: ServiceClient = createServiceClient(),
): CaptureMediaStorage {
  const bucket = client.storage.from(CAPTURE_MEDIA_BUCKET);

  return {
    async uploadJpeg(key, data) {
      const { error } = await bucket.upload(key, data, {
        contentType: 'image/jpeg',
        upsert: false,
      });

      if (!error) return { kind: 'ok' };
      return { kind: 'failed', error: storageFailure('upload', error) };
    },

    async removeKeys(keys) {
      if (keys.length === 0) return { kind: 'ok' };

      const { error } = await bucket.remove([...keys]);
      if (!error || isAbsentStorageError(error)) return { kind: 'ok' };
      return { kind: 'failed', error: storageFailure('removal', error) };
    },

    async listItemKeys(item) {
      const prefix = `${item.userId}/${item.id}`;
      const { data, error } = await bucket.list(prefix, { limit: 100 });

      if (error) return { kind: 'failed', error: storageFailure('listing', error) };

      return {
        kind: 'ok',
        keys: (data ?? []).map((object) => `${prefix}/${object.name}`),
      };
    },
  };
}

/** Call before any upload; the reserved guard is committed immediately. */
export async function reserveCaptureMedia(
  claim: CaptureMediaClaim,
  keys: readonly string[],
  client: ServiceClient = createServiceClient(),
): Promise<CaptureMediaReservation> {
  const validatedKeys = [...keys];
  validateKeys(claim, validatedKeys);

  const { data, error } = await client
    .rpc('reserve_capture_media', {
      p_item_id: claim.id,
      p_user_id: claim.userId,
      p_expected_updated_at: claim.updatedAt,
      p_keys: validatedKeys,
    })
    .overrideTypes<ManifestRow[], { merge: false }>();

  if (error) throw storageFailure('reservation', error);

  const rpcRows = Array.isArray(data) ? data : [];
  const manifest = rpcRows[0];
  if (!manifest) return { kind: 'lost' };

  return { kind: 'ok', manifest: toManifest(manifest) };
}

async function checkpointCaptureMedia(
  claim: CaptureMediaClaim,
  captureState: CaptureState,
  transcriptStatus: TranscriptStatus,
  stage: 'transcript' | 'ocr',
  rows: readonly CaptureTranscriptRow[] | readonly CaptureOcrRow[],
  client: ServiceClient,
): Promise<CaptureMediaCheckpoint> {
  validateCaptureState(captureState);
  validateTranscriptStatus(transcriptStatus);

  const { data, error } = await client
    .rpc('checkpoint_capture_media', {
      p_item_id: claim.id,
      p_user_id: claim.userId,
      p_expected_updated_at: claim.updatedAt,
      p_capture_state: captureState,
      p_transcript_status: transcriptStatus,
      p_stage: stage,
      p_rows: rows,
    })
    .overrideTypes<SavedItemRow[], { merge: false }>();

  if (error) throw storageFailure(`${stage} checkpoint`, error);

  const rpcRows = Array.isArray(data) ? data : [];
  const savedRow = rpcRows[0];
  if (!savedRow) return { kind: 'lost' };

  try {
    return { kind: 'ok', item: toSavedItemRow(savedRow) };
  } catch (parseError) {
    return {
      kind: 'failed',
      error: new CaptureStorageError('Capture media checkpoint returned an invalid row', {
        cause: parseError,
      }),
    };
  }
}

export async function checkpointCaptureTranscript(
  claim: CaptureMediaClaim,
  rows: readonly CaptureTranscriptRow[],
  captureState: CaptureState,
  transcriptStatus: TranscriptStatus,
  client: ServiceClient = createServiceClient(),
): Promise<CaptureMediaCheckpoint> {
  validateTranscriptRows(claim, rows);
  return checkpointCaptureMedia(claim, captureState, transcriptStatus, 'transcript', rows, client);
}

/** Call only after every reserved JPEG has uploaded successfully. */
export async function checkpointCaptureOcr(
  claim: CaptureMediaClaim,
  rows: readonly CaptureOcrRow[],
  captureState: CaptureState,
  transcriptStatus: TranscriptStatus,
  client: ServiceClient = createServiceClient(),
): Promise<CaptureMediaCheckpoint> {
  validateOcrRows(claim, rows);
  return checkpointCaptureMedia(claim, captureState, transcriptStatus, 'ocr', rows, client);
}

export async function readCaptureMediaManifest(
  item: CaptureMediaItem,
  client: ServiceClient = createServiceClient(),
): Promise<CaptureMediaManifest | null> {
  const { data, error } = await client
    .from('capture_media_manifest')
    .select(MANIFEST_COLUMNS)
    .eq('item_id', item.id)
    .eq('user_id', item.userId)
    .maybeSingle<ManifestRow>();

  if (error) throw storageFailure('manifest read', error);
  return data ? toManifest(data) : null;
}

/**
 * Mark the guard non-signable before any object is removed. The row stays in
 * `deleting` when a later step fails, so a retry can resume the deletion.
 */
export async function markCaptureMediaDeleting(
  item: CaptureMediaItem,
  client: ServiceClient = createServiceClient(),
): Promise<CaptureMediaManifest | null> {
  const { data, error } = await client
    .from('capture_media_manifest')
    .update({ state: 'deleting' })
    .eq('item_id', item.id)
    .eq('user_id', item.userId)
    .select(MANIFEST_COLUMNS)
    .maybeSingle<ManifestRow>();

  if (error) throw storageFailure('manifest deletion marker', error);
  return data ? toManifest(data) : null;
}

export async function finishCaptureItemDelete(
  item: CaptureMediaItem,
  client: ServiceClient = createServiceClient(),
): Promise<boolean> {
  const { data, error } = await client
    .rpc('finish_capture_item_delete', {
      p_item_id: item.id,
      p_user_id: item.userId,
    })
    .overrideTypes<boolean, { merge: false }>();

  if (error) throw storageFailure('finish deletion', error);
  return data === true;
}

async function releaseReservedCaptureMediaGuard(
  item: CaptureMediaItem,
  client: ServiceClient,
): Promise<boolean> {
  const { data, error } = await client
    .from('capture_media_manifest')
    .delete()
    .eq('item_id', item.id)
    .eq('user_id', item.userId)
    .eq('state', 'reserved')
    .select('item_id')
    .maybeSingle<{ item_id: string }>();

  if (error) throw storageFailure('guard release', error);
  return data !== null;
}

/**
 * Resume decision for a job whose acknowledgement may have been lost.
 * A committed guard is always retained. A reserved guard loses only its exact
 * reserved keys, and is released only after a list proves those keys are gone;
 * if that cannot be confirmed, the guard stays so a later pass can retry.
 * Callers must hold withItemMediaLock(item.id) across publication/compensation.
 */
export async function reconcileCaptureMedia(
  item: CaptureMediaItem,
  storage: CaptureMediaStorage = createCaptureMediaStorage(),
  client: ServiceClient = createServiceClient(),
): Promise<CaptureMediaReconciliation> {
  const manifest = await readCaptureMediaManifest(item, client);

  if (!manifest) {
    return { state: 'absent', managedKeys: [], action: 'none', cleanupConfirmed: false };
  }

  if (manifest.state === 'committed') {
    return {
      state: 'committed',
      managedKeys: manifest.managedKeys,
      action: 'retain',
      cleanupConfirmed: false,
    };
  }

  if (manifest.state === 'deleting') {
    return {
      state: 'deleting',
      managedKeys: manifest.managedKeys,
      action: 'none',
      cleanupConfirmed: false,
    };
  }

  const removal = await storage.removeKeys(manifest.managedKeys);
  if (removal.kind === 'failed') {
    return {
      state: 'reserved',
      managedKeys: manifest.managedKeys,
      action: 'retain',
      cleanupConfirmed: false,
    };
  }

  const listed = await storage.listItemKeys(item);
  if (listed.kind === 'failed') {
    return {
      state: 'reserved',
      managedKeys: manifest.managedKeys,
      action: 'retain',
      cleanupConfirmed: false,
    };
  }

  const remaining = listed.keys.filter((key) => manifest.managedKeys.includes(key));
  if (remaining.length > 0) {
    return {
      state: 'reserved',
      managedKeys: manifest.managedKeys,
      action: 'retain',
      cleanupConfirmed: false,
    };
  }

  const released = await releaseReservedCaptureMediaGuard(item, client);
  if (!released) {
    const reread = await readCaptureMediaManifest(item, client);
    if (!reread) {
      return { state: 'absent', managedKeys: [], action: 'cleaned', cleanupConfirmed: true };
    }
    if (reread.state === 'committed') {
      return {
        state: 'committed',
        managedKeys: reread.managedKeys,
        action: 'retain',
        cleanupConfirmed: true,
      };
    }
    return {
      state: reread.state,
      managedKeys: reread.managedKeys,
      action: 'retain',
      cleanupConfirmed: true,
    };
  }

  return { state: 'absent', managedKeys: [], action: 'cleaned', cleanupConfirmed: true };
}
