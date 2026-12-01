import {
  captureStateSchema,
  itemDetailResponseSchema,
  type CaptureState,
  type ContentType,
  type ExtractedField,
  type ItemDetailResponse,
  type ItemStatus,
  type Language,
  type SavedItem,
  type SourcePlatform,
  type TranscriptSegment,
  type TranscriptStatus,
} from '@magpie/shared';

import { withItemMediaLock } from '../capture/item-media-lock.js';
import {
  CaptureStorageError,
  createCaptureMediaStorage,
  finishCaptureItemDelete,
  markCaptureMediaDeleting,
  readCaptureMediaManifest,
} from './capture-media.js';
import { createServiceClient, createUserClient } from './client.js';

export const ITEM_COLUMNS = [
  'id',
  'user_id',
  'source_url',
  'source_platform',
  'content_type',
  'title',
  'caption',
  'highlights',
  'labels',
  'status',
  'transcript_status',
  'created_at',
  'updated_at',
  'status_reason',
  'capture_state',
].join(',');

const EXTRACTED_FIELD_COLUMNS = [
  'id',
  'item_id',
  'field_name',
  'field_value',
  'confidence',
  'evidence_source',
  'evidence_ref',
  'verified',
  'user_corrected',
  'created_at',
  'updated_at',
].join(',');

const TRANSCRIPT_SEGMENT_COLUMNS = [
  'id',
  'item_id',
  'start_seconds',
  'end_seconds',
  'text',
  'language',
  'created_at',
  'updated_at',
].join(',');

/** Keep child reads under the local PostgREST 1,000-row response cap. */
const CHILD_PAGE_SIZE = 500;

export interface SavedItemRow {
  id: string;
  user_id: string;
  source_url: string;
  source_platform: SourcePlatform;
  content_type: ContentType;
  title: string | null;
  caption: string | null;
  highlights: unknown;
  labels: string[];
  status: ItemStatus;
  transcript_status: TranscriptStatus;
  created_at: string;
  updated_at: string;
  status_reason: string | null;
  capture_state: unknown;
}

interface ExtractedFieldRow {
  id: string;
  item_id: string;
  field_name: string;
  field_value: string | null;
  confidence: number;
  evidence_source: ExtractedField['evidenceSource'];
  evidence_ref: string;
  verified: boolean;
  user_corrected: boolean;
  created_at: string;
  updated_at: string;
}

interface TranscriptSegmentRow {
  id: string;
  item_id: string;
  start_seconds: number;
  end_seconds: number;
  text: string;
  language: Language;
  created_at: string;
  updated_at: string;
}

export function toSavedItem(row: SavedItemRow): SavedItem {
  const captureState: CaptureState | null = captureStateSchema.nullable().parse(row.capture_state);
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
    captureState,
  };
}

function toExtractedField(row: ExtractedFieldRow): ExtractedField {
  return {
    id: row.id,
    itemId: row.item_id,
    fieldName: row.field_name,
    fieldValue: row.field_value,
    confidence: row.confidence,
    evidenceSource: row.evidence_source,
    evidenceRef: row.evidence_ref,
    verified: row.verified,
    userCorrected: row.user_corrected,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toTranscriptSegment(row: TranscriptSegmentRow): TranscriptSegment {
  return {
    id: row.id,
    itemId: row.item_id,
    startSeconds: row.start_seconds,
    endSeconds: row.end_seconds,
    text: row.text,
    language: row.language,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function throwQueryError(error: { code?: string; message?: string }): never {
  throw Object.assign(new Error(error.message), { code: error.code });
}

const PAGE_SIZE = 20;
/** Fetch one past the page so `hasMore` needs no second query or COUNT. */
const PROBE_LIMIT = PAGE_SIZE + 1;

export interface ItemsPage {
  items: SavedItem[];
  hasMore: boolean;
}

/** First page of the user's items, newest first. Cursor pagination arrives with search (Step 6). */
export async function listItemsForUser(accessToken: string): Promise<ItemsPage> {
  const db = createUserClient(accessToken);

  const { data, error } = await db
    .from('saved_items')
    .select(ITEM_COLUMNS)
    .order('created_at', { ascending: false })
    .limit(PROBE_LIMIT)
    .returns<SavedItemRow[]>();

  if (error) throwQueryError(error);

  const rows = data ?? [];

  return {
    items: rows.slice(0, PAGE_SIZE).map(toSavedItem),
    hasMore: rows.length > PAGE_SIZE,
  };
}

async function listExtractedFields(
  db: ReturnType<typeof createUserClient>,
  itemId: string,
): Promise<ExtractedFieldRow[]> {
  const rows: ExtractedFieldRow[] = [];

  for (let from = 0; ; from += CHILD_PAGE_SIZE) {
    const { data, error } = await db
      .from('extracted_fields')
      .select(EXTRACTED_FIELD_COLUMNS)
      .eq('item_id', itemId)
      .order('created_at', { ascending: true })
      .order('id', { ascending: true })
      .range(from, from + CHILD_PAGE_SIZE - 1)
      .returns<ExtractedFieldRow[]>();

    if (error) throwQueryError(error);

    const page = data ?? [];
    rows.push(...page);
    if (page.length < CHILD_PAGE_SIZE) return rows;
  }
}

async function listTranscriptSegments(
  db: ReturnType<typeof createUserClient>,
  itemId: string,
): Promise<TranscriptSegmentRow[]> {
  const rows: TranscriptSegmentRow[] = [];

  for (let from = 0; ; from += CHILD_PAGE_SIZE) {
    const { data, error } = await db
      .from('transcript_segments')
      .select(TRANSCRIPT_SEGMENT_COLUMNS)
      .eq('item_id', itemId)
      .order('start_seconds', { ascending: true })
      .order('id', { ascending: true })
      .range(from, from + CHILD_PAGE_SIZE - 1)
      .returns<TranscriptSegmentRow[]>();

    if (error) throwQueryError(error);

    const page = data ?? [];
    rows.push(...page);
    if (page.length < CHILD_PAGE_SIZE) return rows;
  }
}

/** Owner-scoped detail. RLS plus the explicit owner filter hide foreign rows. */
export async function getItemDetailForUser(
  accessToken: string,
  userId: string,
  itemId: string,
): Promise<ItemDetailResponse | null> {
  const db = createUserClient(accessToken);

  const { data: parent, error: parentError } = await db
    .from('saved_items')
    .select(ITEM_COLUMNS)
    .eq('id', itemId)
    .eq('user_id', userId)
    .maybeSingle<SavedItemRow>();

  if (parentError) throwQueryError(parentError);
  if (!parent) return null;

  // Parse the parent before child reads: a malformed state must fail fast.
  const item = toSavedItem(parent);

  const fieldRows = await listExtractedFields(db, itemId);
  const transcriptRows = await listTranscriptSegments(db, itemId);

  return itemDetailResponseSchema.parse({
    item,
    fields: fieldRows.map(toExtractedField),
    transcript: transcriptRows.map(toTranscriptSegment),
  });
}

/** Fields the capture route supplies; the insert owns the fixed queued state. */
export interface NewCapture {
  id: string;
  sourceUrl: string;
  sourcePlatform: SourcePlatform;
  /** Client-persisted logical submission identity; the same value is a replay. */
  submissionId: string;
}

export interface CaptureInsertResult {
  itemId: string;
  /** False when the owner already has this submissionId; no new job was created. */
  created: boolean;
}

/**
 * Trusted server intake. The route passes the user id it verified from the JWT;
 * the service-role RPC owns the fixed queued state and resolves a same-owner
 * replay atomically. The service key never reaches the route or the mobile app.
 */
export async function insertCaptureForUser(
  userId: string,
  input: NewCapture,
): Promise<CaptureInsertResult> {
  const db = createServiceClient();

  const { data, error } = await db
    .rpc('create_capture_item', {
      p_id: input.id,
      p_user_id: userId,
      p_source_url: input.sourceUrl,
      p_source_platform: input.sourcePlatform,
      p_submission_id: input.submissionId,
    })
    .overrideTypes<Array<{ item_id: string; created: boolean }>, { merge: false }>();

  if (error) throwQueryError(error);

  const row = Array.isArray(data) ? data[0] : undefined;
  if (!row) throw new Error('Capture insert returned no row');

  return { itemId: row.item_id, created: row.created };
}

/** Delete without a pre-read: a returned id is the only proof of ownership. */
export async function deleteItemForUser(
  accessToken: string,
  userId: string,
  itemId: string,
): Promise<boolean> {
  const db = createUserClient(accessToken);

  const { data, error } = await db
    .from('saved_items')
    .delete()
    .eq('id', itemId)
    .eq('user_id', userId)
    .select('id')
    .maybeSingle<{ id: string }>();

  if (error) throwQueryError(error);

  return data !== null;
}

/**
 * Delete an item that may own private capture media. Ownership is proven with
 * the user-scoped client first, so missing and foreign ids keep the ordinary
 * 404 semantics. A guarded item is serialized per item, marked non-signable,
 * stripped of its exact managed keys, confirmed absent, then deleted atomically
 * with its manifest. Storage or DB failures throw and leave the guard in place
 * for a retry.
 */
export async function deleteItemForUserWithMedia(
  accessToken: string,
  userId: string,
  itemId: string,
): Promise<boolean> {
  const db = createUserClient(accessToken);

  const { data: owned, error } = await db
    .from('saved_items')
    .select('id')
    .eq('id', itemId)
    .eq('user_id', userId)
    .maybeSingle<{ id: string }>();

  if (error) throwQueryError(error);
  if (!owned) return false;

  return withItemMediaLock(itemId, async () => {
    const target = { id: itemId, userId };
    const manifest = await readCaptureMediaManifest(target);

    if (!manifest) {
      return deleteItemForUser(accessToken, userId, itemId);
    }

    const marked = await markCaptureMediaDeleting(target);
    if (!marked) {
      return deleteItemForUser(accessToken, userId, itemId);
    }

    const storage = createCaptureMediaStorage();
    const removal = await storage.removeKeys(marked.managedKeys);
    if (removal.kind === 'failed') throw removal.error;

    const listed = await storage.listItemKeys(target);
    if (listed.kind === 'failed') throw listed.error;

    const remaining = listed.keys.filter((key) => marked.managedKeys.includes(key));
    if (remaining.length > 0) {
      throw new CaptureStorageError('Capture media removal could not be confirmed');
    }

    return finishCaptureItemDelete(target);
  });
}
