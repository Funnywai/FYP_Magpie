import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { SavedItem } from '@magpie/shared';

const { createUserClientMock, captureMediaMock } = vi.hoisted(() => ({
  createUserClientMock: vi.fn(),
  captureMediaMock: {
    readCaptureMediaManifest: vi.fn(),
    markCaptureMediaDeleting: vi.fn(),
    finishCaptureItemDelete: vi.fn(),
    createCaptureMediaStorage: vi.fn(),
  },
}));

vi.mock('../src/db/client.js', () => ({
  createUserClient: createUserClientMock,
  createServiceClient: vi.fn(),
}));

vi.mock('../src/db/capture-media.js', async () => {
  const { CaptureStorageError } = await import('../src/capture/worker.js');
  return { ...captureMediaMock, CaptureStorageError };
});

const { deleteItemForUser, deleteItemForUserWithMedia, getItemDetailForUser, listItemsForUser } =
  await import('../src/db/items.js');

const { withItemMediaLock } = await import('../src/capture/item-media-lock.js');
const { CaptureStorageError } = await import('../src/capture/worker.js');

const TOKEN = 'token-1';
const ITEM_ID = '550e8400-e29b-41d4-a716-446655440000';
const OTHER_ITEM_ID = '550e8400-e29b-41d4-a716-446655440001';
const USER_ID = '123e4567-e89b-42d3-a456-426614174000';
const TS = '2026-11-22T10:00:00.000+00:00';

interface ManifestFixture {
  itemId: string;
  userId: string;
  managedKeys: string[];
  state: 'reserved' | 'committed' | 'deleting';
  createdAt: string;
  updatedAt: string;
}

const MANIFEST: ManifestFixture = {
  itemId: ITEM_ID,
  userId: USER_ID,
  managedKeys: [`${USER_ID}/${ITEM_ID}/thumbnail.jpg`, `${USER_ID}/${ITEM_ID}/frame-00.jpg`],
  state: 'committed',
  createdAt: TS,
  updatedAt: TS,
};

const ITEM_COLUMNS =
  'id,user_id,source_url,source_platform,content_type,title,caption,highlights,labels,status,transcript_status,created_at,updated_at,status_reason,capture_state';
const FIELD_COLUMNS =
  'id,item_id,field_name,field_value,confidence,evidence_source,evidence_ref,verified,user_corrected,created_at,updated_at';
const TRANSCRIPT_COLUMNS =
  'id,item_id,start_seconds,end_seconds,text,language,created_at,updated_at';

function guid(value: number): string {
  return `00000000-0000-4000-8000-${String(value).padStart(12, '0')}`;
}

interface ItemRow {
  id: string;
  user_id: string;
  source_url: string;
  source_platform: string;
  content_type: string;
  title: string | null;
  caption: string | null;
  highlights: unknown;
  labels: string[];
  status: string;
  transcript_status: string;
  created_at: string;
  updated_at: string;
  status_reason: string | null;
  capture_state: unknown;
}

interface FieldRow {
  id: string;
  item_id: string;
  field_name: string;
  field_value: string | null;
  confidence: number;
  evidence_source: string;
  evidence_ref: string;
  verified: boolean;
  user_corrected: boolean;
  created_at: string;
  updated_at: string;
}

interface TranscriptRow {
  id: string;
  item_id: string;
  start_seconds: number;
  end_seconds: number;
  text: string;
  language: string;
  created_at: string;
  updated_at: string;
}

function itemRow(overrides: Partial<ItemRow> = {}): ItemRow {
  return {
    id: ITEM_ID,
    user_id: USER_ID,
    source_url: 'https://example.com/reel/1',
    source_platform: 'instagram',
    content_type: 'media',
    title: null,
    caption: null,
    highlights: [],
    labels: [],
    status: 'done',
    transcript_status: 'processed',
    created_at: TS,
    updated_at: TS,
    status_reason: null,
    capture_state: null,
    ...overrides,
  };
}

function listRow(index: number): ItemRow {
  const seconds = 59 - index;
  const timestamp = `2026-11-22T10:00:${String(seconds).padStart(2, '0')}.000+00:00`;
  return itemRow({
    id: guid(index),
    source_url: `https://example.com/${index}`,
    created_at: timestamp,
    updated_at: timestamp,
  });
}

function servedRows(count: number): ItemRow[] {
  return Array.from({ length: count }, (_, index) => listRow(index));
}

function fieldRow(index: number, itemId = ITEM_ID): FieldRow {
  return {
    id: guid(1000 + index),
    item_id: itemId,
    field_name: 'ingredient',
    field_value: 'noodles',
    confidence: 0.9,
    evidence_source: 'asr',
    evidence_ref: '12.4s',
    verified: false,
    user_corrected: false,
    created_at: TS,
    updated_at: TS,
  };
}

function transcriptRow(index: number, itemId = ITEM_ID): TranscriptRow {
  return {
    id: guid(2000 + index),
    item_id: itemId,
    start_seconds: 1.5 + index,
    end_seconds: 3.5 + index,
    text: '先煲水',
    language: 'yue',
    created_at: TS,
    updated_at: TS,
  };
}

function expectNewestFirst(items: SavedItem[]) {
  expect(items.map((item) => item.id)).toEqual(items.map((_, index) => guid(index)));
}

interface DataApiError {
  code?: string;
  message?: string;
}

interface QueryResult {
  data: unknown;
  error: DataApiError | null;
}

interface QueryOp {
  method: string;
  args: unknown[];
}

interface QueryRecord {
  table: string;
  ops: QueryOp[];
}

class FakeQuery implements PromiseLike<QueryResult> {
  readonly ops: QueryOp[] = [];

  constructor(
    private readonly table: string,
    private readonly plan: Record<string, QueryResult[]>,
  ) {}

  select(...args: unknown[]): this {
    return this.record('select', args);
  }

  order(...args: unknown[]): this {
    return this.record('order', args);
  }

  limit(...args: unknown[]): this {
    return this.record('limit', args);
  }

  eq(...args: unknown[]): this {
    return this.record('eq', args);
  }

  range(...args: unknown[]): this {
    return this.record('range', args);
  }

  delete(...args: unknown[]): this {
    return this.record('delete', args);
  }

  maybeSingle(...args: unknown[]): this {
    return this.record('maybeSingle', args);
  }

  returns(...args: unknown[]): this {
    return this.record('returns', args);
  }

  then<TResult1 = QueryResult, TResult2 = never>(
    onfulfilled?: ((value: QueryResult) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    const queue = this.plan[this.table];
    const result = queue?.shift() ?? { data: null, error: null };
    return Promise.resolve(result).then(onfulfilled, onrejected);
  }

  private record(method: string, args: unknown[]): this {
    this.ops.push({ method, args });
    return this;
  }
}

interface FakeClient {
  from: (table: string) => FakeQuery;
  calls: QueryRecord[];
}

function fakeClient(plan: Record<string, QueryResult[]>): FakeClient {
  const calls: QueryRecord[] = [];
  const from = (table: string): FakeQuery => {
    const query = new FakeQuery(table, plan);
    calls.push({ table, ops: query.ops });
    return query;
  };
  return { from, calls };
}

let fake: FakeClient;

function useFake(plan: Record<string, QueryResult[]>) {
  fake = fakeClient(plan);
  createUserClientMock.mockReturnValue({ from: fake.from });
}

function opsFor(table: string): QueryOp[][] {
  return fake.calls.filter((call) => call.table === table).map((call) => call.ops);
}

function firstOps(table: string): QueryOp[] {
  return opsFor(table)[0] ?? [];
}

type StorageMock = {
  uploadJpeg: ReturnType<typeof vi.fn>;
  removeKeys: ReturnType<typeof vi.fn>;
  listItemKeys: ReturnType<typeof vi.fn>;
};

let mediaStorage: StorageMock;

function useMediaStorage(overrides: Partial<StorageMock> = {}) {
  mediaStorage = {
    uploadJpeg: vi.fn(),
    removeKeys: vi.fn().mockResolvedValue({ kind: 'ok' }),
    listItemKeys: vi.fn().mockResolvedValue({ kind: 'ok', keys: [] }),
    ...overrides,
  };
  captureMediaMock.createCaptureMediaStorage.mockReturnValue(mediaStorage);
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

beforeEach(() => {
  vi.clearAllMocks();
  useFake({});
  captureMediaMock.readCaptureMediaManifest.mockResolvedValue(null);
  captureMediaMock.markCaptureMediaDeleting.mockResolvedValue(null);
  captureMediaMock.finishCaptureItemDelete.mockResolvedValue(false);
  useMediaStorage();
});

describe('listItemsForUser', () => {
  it('returns the 20 newest items and hasMore false when the page is not full', async () => {
    useFake({ saved_items: [{ data: servedRows(20), error: null }] });

    const page = await listItemsForUser(TOKEN);

    expect(page.items).toHaveLength(20);
    expect(page.hasMore).toBe(false);
    expectNewestFirst(page.items);
    expect(firstOps('saved_items')).toContainEqual({
      method: 'select',
      args: [ITEM_COLUMNS],
    });
    expect(firstOps('saved_items')).toContainEqual({
      method: 'order',
      args: ['created_at', { ascending: false }],
    });
  });

  it('probes 21 rows and reports hasMore true while returning only 20', async () => {
    useFake({ saved_items: [{ data: servedRows(21), error: null }] });

    const page = await listItemsForUser(TOKEN);

    expect(firstOps('saved_items')).toContainEqual({ method: 'limit', args: [21] });
    expect(page.items).toHaveLength(20);
    expect(page.items.at(-1)?.id).toBe(guid(19));
    expect(page.hasMore).toBe(true);
  });

  it('returns an empty page when the query returns no rows', async () => {
    useFake({ saved_items: [{ data: null, error: null }] });

    const page = await listItemsForUser(TOKEN);

    expect(page.items).toEqual([]);
    expect(page.hasMore).toBe(false);
  });

  it('propagates the upstream error code', async () => {
    useFake({
      saved_items: [{ data: null, error: { code: 'PGRST301', message: 'JWT expired' } }],
    });

    await expect(listItemsForUser(TOKEN)).rejects.toMatchObject({
      code: 'PGRST301',
      message: 'JWT expired',
    });
  });
});

describe('getItemDetailForUser', () => {
  it('returns the exact detail shape and scopes the parent by id and owner', async () => {
    useFake({
      saved_items: [
        {
          data: itemRow({
            highlights: ['boil water', 42],
            capture_state: {
              completedSteps: ['caption', 'transcript', 'ocr'],
              failureReason: null,
            },
          }),
          error: null,
        },
      ],
      extracted_fields: [{ data: [fieldRow(1)], error: null }],
      transcript_segments: [{ data: [transcriptRow(1)], error: null }],
    });

    const detail = await getItemDetailForUser(TOKEN, USER_ID, ITEM_ID);

    expect(detail).toEqual({
      item: {
        id: ITEM_ID,
        userId: USER_ID,
        sourceUrl: 'https://example.com/reel/1',
        sourcePlatform: 'instagram',
        contentType: 'media',
        title: null,
        caption: null,
        highlights: ['boil water', 42],
        labels: [],
        status: 'done',
        transcriptStatus: 'processed',
        createdAt: TS,
        updatedAt: TS,
        statusReason: null,
        captureState: {
          completedSteps: ['caption', 'transcript', 'ocr'],
          failureReason: null,
        },
      },
      fields: [
        {
          id: guid(1001),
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
          id: guid(2001),
          itemId: ITEM_ID,
          startSeconds: 2.5,
          endSeconds: 4.5,
          text: '先煲水',
          language: 'yue',
          createdAt: TS,
          updatedAt: TS,
        },
      ],
    });

    expect(firstOps('saved_items')).toContainEqual({
      method: 'select',
      args: [ITEM_COLUMNS],
    });
    expect(firstOps('saved_items')).toContainEqual({ method: 'eq', args: ['id', ITEM_ID] });
    expect(firstOps('saved_items')).toContainEqual({
      method: 'eq',
      args: ['user_id', USER_ID],
    });
    expect(firstOps('saved_items')).toContainEqual({ method: 'maybeSingle', args: [] });
    expect(firstOps('extracted_fields')).toContainEqual({
      method: 'select',
      args: [FIELD_COLUMNS],
    });
    expect(firstOps('extracted_fields')).toContainEqual({
      method: 'eq',
      args: ['item_id', ITEM_ID],
    });
    expect(firstOps('extracted_fields')).toContainEqual({
      method: 'order',
      args: ['created_at', { ascending: true }],
    });
    expect(firstOps('extracted_fields')).toContainEqual({
      method: 'order',
      args: ['id', { ascending: true }],
    });
    expect(firstOps('extracted_fields')).toContainEqual({ method: 'range', args: [0, 499] });
    expect(firstOps('transcript_segments')).toContainEqual({
      method: 'select',
      args: [TRANSCRIPT_COLUMNS],
    });
    expect(firstOps('transcript_segments')).toContainEqual({
      method: 'eq',
      args: ['item_id', ITEM_ID],
    });
    expect(firstOps('transcript_segments')).toContainEqual({
      method: 'order',
      args: ['start_seconds', { ascending: true }],
    });
    expect(firstOps('transcript_segments')).toContainEqual({
      method: 'order',
      args: ['id', { ascending: true }],
    });
    expect(firstOps('transcript_segments')).toContainEqual({
      method: 'range',
      args: [0, 499],
    });
  });

  it('returns empty child arrays and tolerates a null highlights array', async () => {
    useFake({
      saved_items: [{ data: itemRow({ highlights: null }), error: null }],
      extracted_fields: [{ data: null, error: null }],
      transcript_segments: [{ data: [], error: null }],
    });

    const detail = await getItemDetailForUser(TOKEN, USER_ID, ITEM_ID);

    expect(detail?.fields).toEqual([]);
    expect(detail?.transcript).toEqual([]);
    expect(detail?.item.highlights).toEqual([]);
    expect(detail?.item.captureState).toBeNull();
  });

  it('returns null and does not read children when the parent is not visible', async () => {
    useFake({ saved_items: [{ data: null, error: null }] });

    const detail = await getItemDetailForUser(TOKEN, USER_ID, ITEM_ID);

    expect(detail).toBeNull();
    expect(fake.calls.map((call) => call.table)).toEqual(['saved_items']);
  });

  it('pages extracted fields past the 500-row range until a short page', async () => {
    const firstPage = Array.from({ length: 500 }, (_, index) => fieldRow(index));
    const secondPage = [fieldRow(500)];

    useFake({
      saved_items: [{ data: itemRow(), error: null }],
      extracted_fields: [
        { data: firstPage, error: null },
        { data: secondPage, error: null },
      ],
      transcript_segments: [{ data: [], error: null }],
    });

    const detail = await getItemDetailForUser(TOKEN, USER_ID, ITEM_ID);

    expect(detail?.fields).toHaveLength(501);
    const ranges = opsFor('extracted_fields').map(
      (ops) => ops.find((op) => op.method === 'range')?.args,
    );
    expect(ranges).toEqual([
      [0, 499],
      [500, 999],
    ]);
  });

  it('pages transcript segments past the 500-row range until a short page', async () => {
    const firstPage = Array.from({ length: 500 }, (_, index) => transcriptRow(index));
    const secondPage = [transcriptRow(500)];

    useFake({
      saved_items: [{ data: itemRow(), error: null }],
      extracted_fields: [{ data: [], error: null }],
      transcript_segments: [
        { data: firstPage, error: null },
        { data: secondPage, error: null },
      ],
    });

    const detail = await getItemDetailForUser(TOKEN, USER_ID, ITEM_ID);

    expect(detail?.transcript).toHaveLength(501);
    const ranges = opsFor('transcript_segments').map(
      (ops) => ops.find((op) => op.method === 'range')?.args,
    );
    expect(ranges).toEqual([
      [0, 499],
      [500, 999],
    ]);
  });

  it('throws when a child query fails instead of returning an empty array', async () => {
    useFake({
      saved_items: [{ data: itemRow(), error: null }],
      extracted_fields: [{ data: null, error: { code: 'XX000', message: 'child failed' } }],
    });

    await expect(getItemDetailForUser(TOKEN, USER_ID, ITEM_ID)).rejects.toMatchObject({
      code: 'XX000',
      message: 'child failed',
    });
    expect(fake.calls.map((call) => call.table)).toEqual(['saved_items', 'extracted_fields']);
  });

  it('throws when a non-null capture state is malformed', async () => {
    useFake({
      saved_items: [
        {
          data: itemRow({
            capture_state: { completedSteps: ['representation'], failureReason: null },
          }),
          error: null,
        },
      ],
    });

    await expect(getItemDetailForUser(TOKEN, USER_ID, ITEM_ID)).rejects.toThrow();
    expect(fake.calls.map((call) => call.table)).toEqual(['saved_items']);
  });
});

describe('deleteItemForUser', () => {
  it('deletes by id and owner and reports success when a row is returned', async () => {
    useFake({ saved_items: [{ data: { id: ITEM_ID }, error: null }] });

    const deleted = await deleteItemForUser(TOKEN, USER_ID, ITEM_ID);

    expect(deleted).toBe(true);
    expect(firstOps('saved_items')).toContainEqual({ method: 'delete', args: [] });
    expect(firstOps('saved_items')).toContainEqual({ method: 'eq', args: ['id', ITEM_ID] });
    expect(firstOps('saved_items')).toContainEqual({
      method: 'eq',
      args: ['user_id', USER_ID],
    });
    expect(firstOps('saved_items')).toContainEqual({ method: 'select', args: ['id'] });
    expect(firstOps('saved_items')).toContainEqual({ method: 'maybeSingle', args: [] });
  });

  it('reports false when no visible row was deleted', async () => {
    useFake({ saved_items: [{ data: null, error: null }] });

    await expect(deleteItemForUser(TOKEN, USER_ID, ITEM_ID)).resolves.toBe(false);
  });

  it('propagates a delete query failure', async () => {
    useFake({
      saved_items: [{ data: null, error: { code: '42501', message: 'permission denied' } }],
    });

    await expect(deleteItemForUser(TOKEN, USER_ID, ITEM_ID)).rejects.toMatchObject({
      code: '42501',
      message: 'permission denied',
    });
  });
});

describe('deleteItemForUserWithMedia', () => {
  it('returns false without touching media when the owner pre-read finds nothing', async () => {
    useFake({ saved_items: [{ data: null, error: null }] });

    await expect(deleteItemForUserWithMedia(TOKEN, USER_ID, ITEM_ID)).resolves.toBe(false);

    expect(captureMediaMock.readCaptureMediaManifest).not.toHaveBeenCalled();
    expect(mediaStorage.removeKeys).not.toHaveBeenCalled();
  });

  it('uses the ordinary owner delete when the item has no media guard', async () => {
    useFake({
      saved_items: [
        { data: { id: ITEM_ID }, error: null },
        { data: { id: ITEM_ID }, error: null },
      ],
    });

    await expect(deleteItemForUserWithMedia(TOKEN, USER_ID, ITEM_ID)).resolves.toBe(true);

    expect(captureMediaMock.readCaptureMediaManifest).toHaveBeenCalledWith({
      id: ITEM_ID,
      userId: USER_ID,
    });
    expect(opsFor('saved_items')[1]).toContainEqual({ method: 'delete', args: [] });
    expect(captureMediaMock.finishCaptureItemDelete).not.toHaveBeenCalled();
  });

  it('marks non-signable, removes exact keys, confirms absence, then finishes', async () => {
    useFake({ saved_items: [{ data: { id: ITEM_ID }, error: null }] });
    captureMediaMock.readCaptureMediaManifest.mockResolvedValueOnce(MANIFEST);
    captureMediaMock.markCaptureMediaDeleting.mockResolvedValueOnce(MANIFEST);
    captureMediaMock.finishCaptureItemDelete.mockResolvedValueOnce(true);

    await expect(deleteItemForUserWithMedia(TOKEN, USER_ID, ITEM_ID)).resolves.toBe(true);

    expect(captureMediaMock.markCaptureMediaDeleting).toHaveBeenCalledWith({
      id: ITEM_ID,
      userId: USER_ID,
    });
    expect(mediaStorage.removeKeys).toHaveBeenCalledWith(MANIFEST.managedKeys);
    expect(mediaStorage.listItemKeys).toHaveBeenCalledWith({ id: ITEM_ID, userId: USER_ID });
    expect(captureMediaMock.finishCaptureItemDelete).toHaveBeenCalledWith({
      id: ITEM_ID,
      userId: USER_ID,
    });

    const order = [
      captureMediaMock.readCaptureMediaManifest.mock.invocationCallOrder[0],
      captureMediaMock.markCaptureMediaDeleting.mock.invocationCallOrder[0],
      mediaStorage.removeKeys.mock.invocationCallOrder[0],
      mediaStorage.listItemKeys.mock.invocationCallOrder[0],
      captureMediaMock.finishCaptureItemDelete.mock.invocationCallOrder[0],
    ];
    expect(order).toEqual([...order].sort((left, right) => left - right));
  });

  it('tolerates keys that were already absent', async () => {
    useFake({ saved_items: [{ data: { id: ITEM_ID }, error: null }] });
    captureMediaMock.readCaptureMediaManifest.mockResolvedValueOnce(MANIFEST);
    captureMediaMock.markCaptureMediaDeleting.mockResolvedValueOnce(MANIFEST);
    captureMediaMock.finishCaptureItemDelete.mockResolvedValueOnce(true);
    useMediaStorage({
      listItemKeys: vi.fn().mockResolvedValue({ kind: 'ok', keys: [] }),
    });

    await expect(deleteItemForUserWithMedia(TOKEN, USER_ID, ITEM_ID)).resolves.toBe(true);

    expect(captureMediaMock.finishCaptureItemDelete).toHaveBeenCalled();
  });

  it('throws and keeps the guard when Storage removal fails', async () => {
    useFake({ saved_items: [{ data: { id: ITEM_ID }, error: null }] });
    captureMediaMock.readCaptureMediaManifest.mockResolvedValueOnce(MANIFEST);
    captureMediaMock.markCaptureMediaDeleting.mockResolvedValueOnce(MANIFEST);
    useMediaStorage({
      removeKeys: vi
        .fn()
        .mockResolvedValue({ kind: 'failed', error: new CaptureStorageError('remove failed') }),
    });

    await expect(deleteItemForUserWithMedia(TOKEN, USER_ID, ITEM_ID)).rejects.toBeInstanceOf(
      CaptureStorageError,
    );

    expect(mediaStorage.listItemKeys).not.toHaveBeenCalled();
    expect(captureMediaMock.finishCaptureItemDelete).not.toHaveBeenCalled();
  });

  it('throws when a managed key remains after removal', async () => {
    useFake({ saved_items: [{ data: { id: ITEM_ID }, error: null }] });
    captureMediaMock.readCaptureMediaManifest.mockResolvedValueOnce(MANIFEST);
    captureMediaMock.markCaptureMediaDeleting.mockResolvedValueOnce(MANIFEST);
    useMediaStorage({
      listItemKeys: vi
        .fn()
        .mockResolvedValue({ kind: 'ok', keys: [MANIFEST.managedKeys[0] as string] }),
    });

    await expect(deleteItemForUserWithMedia(TOKEN, USER_ID, ITEM_ID)).rejects.toThrow(
      'could not be confirmed',
    );

    expect(captureMediaMock.finishCaptureItemDelete).not.toHaveBeenCalled();
  });

  it('propagates a manifest read failure', async () => {
    useFake({ saved_items: [{ data: { id: ITEM_ID }, error: null }] });
    captureMediaMock.readCaptureMediaManifest.mockRejectedValueOnce(
      new CaptureStorageError('manifest failed'),
    );

    await expect(deleteItemForUserWithMedia(TOKEN, USER_ID, ITEM_ID)).rejects.toBeInstanceOf(
      CaptureStorageError,
    );

    expect(captureMediaMock.markCaptureMediaDeleting).not.toHaveBeenCalled();
  });

  it('propagates a finish failure and leaves the guard for a retry', async () => {
    useFake({ saved_items: [{ data: { id: ITEM_ID }, error: null }] });
    captureMediaMock.readCaptureMediaManifest.mockResolvedValueOnce(MANIFEST);
    captureMediaMock.markCaptureMediaDeleting.mockResolvedValueOnce(MANIFEST);
    captureMediaMock.finishCaptureItemDelete.mockRejectedValueOnce(
      new CaptureStorageError('finish failed'),
    );

    await expect(deleteItemForUserWithMedia(TOKEN, USER_ID, ITEM_ID)).rejects.toBeInstanceOf(
      CaptureStorageError,
    );
  });

  it('returns false when the atomic finish reports the parent already gone', async () => {
    useFake({ saved_items: [{ data: { id: ITEM_ID }, error: null }] });
    captureMediaMock.readCaptureMediaManifest.mockResolvedValueOnce(MANIFEST);
    captureMediaMock.markCaptureMediaDeleting.mockResolvedValueOnce(MANIFEST);
    captureMediaMock.finishCaptureItemDelete.mockResolvedValueOnce(false);

    await expect(deleteItemForUserWithMedia(TOKEN, USER_ID, ITEM_ID)).resolves.toBe(false);
  });
});

describe('withItemMediaLock', () => {
  it('serializes work for the same item', async () => {
    const gate = deferred();
    const started = deferred();
    let active = 0;
    let peak = 0;

    const first = withItemMediaLock(ITEM_ID, async () => {
      active += 1;
      peak = Math.max(peak, active);
      started.resolve();
      await gate.promise;
      active -= 1;
    });
    await started.promise;

    const second = withItemMediaLock(ITEM_ID, async () => {
      active += 1;
      peak = Math.max(peak, active);
      active -= 1;
    });

    expect(active).toBe(1);
    gate.resolve();
    await Promise.all([first, second]);
    expect(peak).toBe(1);
  });

  it('keeps later work running after an earlier task rejects', async () => {
    await expect(
      withItemMediaLock(ITEM_ID, async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');

    await expect(withItemMediaLock(ITEM_ID, async () => 'ok')).resolves.toBe('ok');
  });

  it('does not serialize unrelated items', async () => {
    const gate = deferred();
    const started = deferred();

    const first = withItemMediaLock(ITEM_ID, async () => {
      started.resolve();
      await gate.promise;
      return 'first';
    });
    await started.promise;

    await expect(withItemMediaLock(OTHER_ITEM_ID, async () => 'other')).resolves.toBe('other');

    gate.resolve();
    await expect(first).resolves.toBe('first');
  });
});
