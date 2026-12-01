import { describe, expect, expectTypeOf, it } from 'vitest';
import { z } from 'zod';

import type { CaptureRequest, CaptureResponse, ItemDetailResponse } from './api.js';
import type {
  CaptureState,
  CaptureStep,
  ExtractedField,
  SavedItem,
  TranscriptSegment,
} from './domain.js';
import {
  captureRequestSchema,
  captureResponseSchema,
  captureStateSchema,
  captureStepSchema,
  extractionResultSchema,
  itemDetailResponseSchema,
  savedExtractedFieldSchema,
  savedItemSchema,
  transcriptSegmentSchema,
  uuidSchema,
} from './schemas.js';

const ITEM_ID = '550e8400-e29b-41d4-a716-446655440000';
const USER_ID = '123e4567-e89b-42d3-a456-426614174000';
const FIELD_ID = '3fa85f64-5717-4562-b3fc-2c963f66afa6';
const SEGMENT_ID = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const NON_RFC_UUID = '11111111-1111-1111-1111-111111111111';

const savedItemFixture = {
  id: ITEM_ID,
  userId: USER_ID,
  sourceUrl: 'https://www.instagram.com/reel/abc123/',
  sourcePlatform: 'instagram',
  contentType: 'recipe',
  title: 'Cantonese noodle soup',
  caption: 'A quick bowl of noodles.',
  highlights: ['boil water', 42, { text: 'add noodles', confidence: 0.8 }],
  labels: ['food', 'cantonese'],
  status: 'done',
  transcriptStatus: 'processed',
  createdAt: '2026-11-10T00:00:00.123456+00:00',
  updatedAt: '2026-11-10T00:05:00Z',
  statusReason: null,
  captureState: {
    completedSteps: ['caption', 'transcript', 'ocr'],
    failureReason: null,
  },
} satisfies SavedItem;

const extractedFieldFixture = {
  id: FIELD_ID,
  itemId: ITEM_ID,
  fieldName: 'ingredient',
  fieldValue: null,
  confidence: 0.75,
  evidenceSource: 'visual',
  evidenceRef: 'frame-2',
  verified: false,
  userCorrected: false,
  createdAt: '2026-11-10T00:00:00.123+00:00',
  updatedAt: '2026-11-10T00:00:00Z',
} satisfies ExtractedField;

const transcriptSegmentFixture = {
  id: SEGMENT_ID,
  itemId: ITEM_ID,
  startSeconds: 1.25,
  endSeconds: 4.75,
  text: '先煲水',
  language: 'yue',
  createdAt: '2026-11-10T00:00:01.250000+00:00',
  updatedAt: '2026-11-10T00:00:02Z',
} satisfies TranscriptSegment;

const detailResponseFixture = {
  item: savedItemFixture,
  fields: [extractedFieldFixture],
  transcript: [transcriptSegmentFixture],
} satisfies ItemDetailResponse;

describe('uuidSchema', () => {
  it('accepts the non-RFC UUID shape returned by Postgres', () => {
    expect(uuidSchema.parse(NON_RFC_UUID)).toBe(NON_RFC_UUID);
  });

  it('rejects malformed UUIDs', () => {
    expect(uuidSchema.safeParse('not-a-uuid').success).toBe(false);
    expect(uuidSchema.safeParse('11111111-1111-1111-1111-11111111111').success).toBe(false);
  });
});

describe('savedItemSchema', () => {
  it('rejects a malformed sourceUrl', () => {
    expect(savedItemSchema.safeParse({ ...savedItemFixture, sourceUrl: 'not a url' }).success).toBe(
      false,
    );
  });

  it('rejects a malformed id', () => {
    expect(savedItemSchema.safeParse({ ...savedItemFixture, id: 'not-a-uuid' }).success).toBe(
      false,
    );
  });
});

describe('extractionResultSchema', () => {
  it('accepts a well-formed extraction result', () => {
    const result = extractionResultSchema.parse({
      contentType: 'recipe',
      labels: ['food', 'cantonese'],
      highlights: ['boil water', 'add noodles'],
      fields: [
        {
          fieldName: 'ingredient',
          fieldValue: 'noodles',
          confidence: 0.9,
          evidenceSource: 'asr',
          evidenceRef: '12.4s',
        },
      ],
    });

    expect(result.contentType).toBe('recipe');
    expect(result.fields).toHaveLength(1);
  });

  it('rejects a confidence outside 0..1', () => {
    const invalid = {
      contentType: 'recipe',
      labels: [],
      highlights: [],
      fields: [
        {
          fieldName: 'ingredient',
          fieldValue: 'noodles',
          confidence: 1.5,
          evidenceSource: 'asr',
          evidenceRef: '12.4s',
        },
      ],
    };

    expect(() => extractionResultSchema.parse(invalid)).toThrow();
  });

  it('allows a null fieldValue (meaning "not found")', () => {
    const result = extractionResultSchema.parse({
      contentType: 'place',
      labels: [],
      highlights: [],
      fields: [
        {
          fieldName: 'address',
          fieldValue: null,
          confidence: 0,
          evidenceSource: 'visual',
          evidenceRef: 'frame-0',
        },
      ],
    });

    expect(result.fields[0]?.fieldValue).toBeNull();
  });
});

describe('captureResponseSchema', () => {
  it('accepts a valid UUID and the queued status', () => {
    const response = { itemId: ITEM_ID, status: 'queued' } satisfies CaptureResponse;

    expect(captureResponseSchema.parse(response)).toEqual({
      itemId: ITEM_ID,
      status: 'queued',
    });
  });

  for (const status of ['processing', 'done', 'needs_media', 'failed']) {
    it(`rejects status ${status}`, () => {
      expect(captureResponseSchema.safeParse({ itemId: ITEM_ID, status }).success).toBe(false);
    });
  }

  it('rejects an invalid UUID', () => {
    expect(
      captureResponseSchema.safeParse({ itemId: 'not-a-uuid', status: 'queued' }).success,
    ).toBe(false);
  });

  it('rejects a missing itemId or status', () => {
    expect(captureResponseSchema.safeParse({ status: 'queued' }).success).toBe(false);
    expect(captureResponseSchema.safeParse({ itemId: ITEM_ID }).success).toBe(false);
  });

  it('accepts the non-RFC UUID shape returned by Postgres', () => {
    const response = { itemId: NON_RFC_UUID, status: 'queued' } satisfies CaptureResponse;

    expect(captureResponseSchema.parse(response)).toEqual(response);
  });
});

describe('captureRequestSchema', () => {
  it('accepts absolute http and https URLs', () => {
    expect(captureRequestSchema.parse({ url: 'https://www.instagram.com/reel/abc123/' })).toEqual({
      url: 'https://www.instagram.com/reel/abc123/',
    });
    expect(captureRequestSchema.parse({ url: 'http://example.com/video' })).toEqual({
      url: 'http://example.com/video',
    });
  });

  it('trims outer whitespace without rewriting the URL', () => {
    const url = 'https://www.instagram.com/reel/abc123/?igsh=tracking';
    const request = { url: `  ${url}\n` } satisfies CaptureRequest;

    expect(captureRequestSchema.parse(request)).toEqual({ url });
  });

  it('rejects malformed URLs', () => {
    const malformed = [
      '',
      '   ',
      'not a url',
      'instagram.com/reel/abc123',
      '//example.com/reel/abc123',
      'ftp://example.com/video',
      'javascript:alert(1)',
      'http://',
      'https://exa mple.com/video',
    ];

    for (const url of malformed) {
      expect(captureRequestSchema.safeParse({ url }).success).toBe(false);
    }
  });

  it('rejects URLs with embedded credentials', () => {
    const credentialUrls = [
      'https://user@example.com/video',
      'https://user:secret@example.com/video',
      'https://:secret@example.com/video',
      'http://user:secret@example.com/video',
    ];

    for (const url of credentialUrls) {
      expect(captureRequestSchema.safeParse({ url }).success).toBe(false);
    }
  });
});

describe('captureStateSchema', () => {
  it('accepts an empty completedSteps array', () => {
    const state = { completedSteps: [], failureReason: null } satisfies CaptureState;

    expect(captureStateSchema.parse(state)).toEqual({
      completedSteps: [],
      failureReason: null,
    });
  });

  it('accepts a partial subset and keeps a string failureReason', () => {
    const state = {
      completedSteps: ['caption', 'ocr'],
      failureReason: 'ASR unavailable',
    } satisfies CaptureState;

    expect(captureStateSchema.parse(state)).toEqual({
      completedSteps: ['caption', 'ocr'],
      failureReason: 'ASR unavailable',
    });
  });

  it('accepts all three steps', () => {
    const state = {
      completedSteps: ['caption', 'transcript', 'ocr'],
      failureReason: null,
    } satisfies CaptureState;

    expect(captureStateSchema.parse(state)).toEqual({
      completedSteps: ['caption', 'transcript', 'ocr'],
      failureReason: null,
    });
  });

  it('rejects null because only SavedItem.captureState is nullable', () => {
    expect(captureStateSchema.safeParse(null).success).toBe(false);
  });

  it('rejects an unknown step', () => {
    expect(
      captureStateSchema.safeParse({
        completedSteps: ['representation'],
        failureReason: null,
      }).success,
    ).toBe(false);
  });

  it('rejects a step with the wrong case', () => {
    expect(
      captureStateSchema.safeParse({
        completedSteps: ['Caption'],
        failureReason: null,
      }).success,
    ).toBe(false);
  });

  it('rejects a non-array completedSteps', () => {
    expect(
      captureStateSchema.safeParse({
        completedSteps: 'caption',
        failureReason: null,
      }).success,
    ).toBe(false);
  });

  it('rejects a missing failureReason', () => {
    expect(captureStateSchema.safeParse({ completedSteps: [] }).success).toBe(false);
  });

  it('keeps legacy states without embed budget fields free of new keys', () => {
    const parsed = captureStateSchema.parse({ completedSteps: [], failureReason: null });

    expect(Object.hasOwn(parsed, 'embedRequestsUsed')).toBe(false);
    expect(Object.hasOwn(parsed, 'embedAttemptUnresolved')).toBe(false);
  });

  it.each([0, 1, 2, 3])('accepts a durable slot count of %i', (embedRequestsUsed) => {
    const parsed = captureStateSchema.parse({
      completedSteps: ['caption'],
      failureReason: null,
      embedRequestsUsed,
      embedAttemptUnresolved: true,
    });

    expect(parsed.embedRequestsUsed).toBe(embedRequestsUsed);
    expect(parsed.embedAttemptUnresolved).toBe(true);
  });

  it.each([-1, 4, 1.5, '2', null])('rejects an invalid durable slot count %o', (value) => {
    expect(
      captureStateSchema.safeParse({
        completedSteps: [],
        failureReason: null,
        embedRequestsUsed: value,
      }).success,
    ).toBe(false);
  });

  it('rejects a non-boolean unresolved marker', () => {
    expect(
      captureStateSchema.safeParse({
        completedSteps: [],
        failureReason: null,
        embedAttemptUnresolved: 'true',
      }).success,
    ).toBe(false);
  });
});

describe('itemDetailResponseSchema', () => {
  it('accepts a full response and preserves every field', () => {
    const parsed = itemDetailResponseSchema.parse(detailResponseFixture);

    expect(parsed).toEqual({
      item: savedItemFixture,
      fields: [extractedFieldFixture],
      transcript: [transcriptSegmentFixture],
    });
    expect(parsed.item.highlights).toEqual([
      'boil water',
      42,
      { text: 'add noodles', confidence: 0.8 },
    ]);
    expect(parsed.fields[0]?.fieldValue).toBeNull();
    expect(parsed.transcript[0]?.startSeconds).toBe(1.25);
    expect(parsed.transcript[0]?.language).toBe('yue');
    expect(parsed.item.createdAt).toBe('2026-11-10T00:00:00.123456+00:00');
    expect(parsed.item.updatedAt).toBe('2026-11-10T00:05:00Z');
  });

  it('accepts a queued item with null capture state and empty arrays', () => {
    const detail = {
      item: {
        ...savedItemFixture,
        status: 'queued',
        transcriptStatus: 'pending',
        title: null,
        caption: null,
        highlights: [],
        labels: [],
        statusReason: null,
        captureState: null,
      },
      fields: [],
      transcript: [],
    } satisfies ItemDetailResponse;

    expect(itemDetailResponseSchema.parse(detail)).toEqual(detail);
  });

  it('accepts a processed item with zero transcript segments', () => {
    const detail = {
      item: savedItemFixture,
      fields: [],
      transcript: [],
    } satisfies ItemDetailResponse;

    const parsed = itemDetailResponseSchema.parse(detail);

    expect(parsed).toEqual(detail);
    expect(parsed.transcript).toEqual([]);
  });

  it('accepts null and blank statusReason values', () => {
    const nullReason = {
      item: { ...savedItemFixture, statusReason: null },
      fields: [],
      transcript: [],
    } satisfies ItemDetailResponse;
    const blankReason = {
      item: { ...savedItemFixture, statusReason: '   \n\t ' },
      fields: [],
      transcript: [],
    } satisfies ItemDetailResponse;

    expect(itemDetailResponseSchema.parse(nullReason)).toEqual(nullReason);
    expect(itemDetailResponseSchema.parse(blankReason)).toEqual(blankReason);
  });

  it('preserves a non-blank statusReason verbatim', () => {
    const reason = '  Link moved.\nRetry later.  ';
    const detail = {
      item: { ...savedItemFixture, status: 'failed', statusReason: reason },
      fields: [],
      transcript: [],
    } satisfies ItemDetailResponse;

    const parsed = itemDetailResponseSchema.parse(detail);

    expect(parsed).toEqual(detail);
    expect(parsed.item.statusReason).toBe(reason);
  });

  it('rejects missing or null fields and transcript', () => {
    expect(
      itemDetailResponseSchema.safeParse({ item: savedItemFixture, transcript: [] }).success,
    ).toBe(false);
    expect(
      itemDetailResponseSchema.safeParse({
        item: savedItemFixture,
        fields: null,
        transcript: [],
      }).success,
    ).toBe(false);
    expect(itemDetailResponseSchema.safeParse({ item: savedItemFixture, fields: [] }).success).toBe(
      false,
    );
    expect(
      itemDetailResponseSchema.safeParse({
        item: savedItemFixture,
        fields: [],
        transcript: null,
      }).success,
    ).toBe(false);
  });

  it('rejects an invalid nested capture state', () => {
    const detail = {
      item: {
        ...savedItemFixture,
        captureState: {
          completedSteps: ['caption', 'representation'],
          failureReason: null,
        },
      },
      fields: [],
      transcript: [],
    };

    expect(itemDetailResponseSchema.safeParse(detail).success).toBe(false);
  });

  it('rejects an invalid item status', () => {
    expect(
      itemDetailResponseSchema.safeParse({
        item: { ...savedItemFixture, status: 'archived' },
        fields: [],
        transcript: [],
      }).success,
    ).toBe(false);
  });

  it('rejects an unknown transcript language', () => {
    expect(
      itemDetailResponseSchema.safeParse({
        item: savedItemFixture,
        fields: [],
        transcript: [{ ...transcriptSegmentFixture, language: 'fr' }],
      }).success,
    ).toBe(false);
  });

  it('rejects string seconds', () => {
    expect(
      itemDetailResponseSchema.safeParse({
        item: savedItemFixture,
        fields: [],
        transcript: [{ ...transcriptSegmentFixture, startSeconds: '1.25' }],
      }).success,
    ).toBe(false);
  });

  it('rejects a confidence above 1', () => {
    expect(
      itemDetailResponseSchema.safeParse({
        item: savedItemFixture,
        fields: [{ ...extractedFieldFixture, confidence: 1.5 }],
        transcript: [],
      }).success,
    ).toBe(false);
  });

  it('rejects a field missing verified', () => {
    const fieldWithoutVerified = {
      id: extractedFieldFixture.id,
      itemId: extractedFieldFixture.itemId,
      fieldName: extractedFieldFixture.fieldName,
      fieldValue: extractedFieldFixture.fieldValue,
      confidence: extractedFieldFixture.confidence,
      evidenceSource: extractedFieldFixture.evidenceSource,
      evidenceRef: extractedFieldFixture.evidenceRef,
      userCorrected: extractedFieldFixture.userCorrected,
      createdAt: extractedFieldFixture.createdAt,
      updatedAt: extractedFieldFixture.updatedAt,
    };

    expect(
      itemDetailResponseSchema.safeParse({
        item: savedItemFixture,
        fields: [fieldWithoutVerified],
        transcript: [],
      }).success,
    ).toBe(false);
  });

  it('accepts a caption-only video detail with a skipped transcript', () => {
    const detail = {
      item: {
        ...savedItemFixture,
        status: 'done',
        transcriptStatus: 'skipped',
        captureState: { completedSteps: ['caption'], failureReason: null },
      },
      fields: [],
      transcript: [],
    } satisfies ItemDetailResponse;

    expect(itemDetailResponseSchema.parse(detail)).toEqual(detail);
  });

  it('accepts a caption-only image detail with a not_applicable transcript', () => {
    const detail = {
      item: {
        ...savedItemFixture,
        status: 'done',
        transcriptStatus: 'not_applicable',
        captureState: { completedSteps: ['caption'], failureReason: null },
      },
      fields: [],
      transcript: [],
    } satisfies ItemDetailResponse;

    expect(itemDetailResponseSchema.parse(detail)).toEqual(detail);
  });

  it('accepts a needs_media detail with partial steps, a reason, and no transcript', () => {
    const detail = {
      item: {
        ...savedItemFixture,
        status: 'needs_media',
        transcriptStatus: 'pending',
        statusReason: 'Share a video file or screen recording to continue.',
        captureState: {
          completedSteps: ['caption'],
          failureReason: 'media_unavailable',
        },
      },
      fields: [],
      transcript: [],
    } satisfies ItemDetailResponse;

    expect(itemDetailResponseSchema.parse(detail)).toEqual(detail);
  });

  it('accepts non-RFC Postgres UUIDs for the item and nested children', () => {
    const detail = {
      item: { ...savedItemFixture, id: NON_RFC_UUID, userId: NON_RFC_UUID },
      fields: [{ ...extractedFieldFixture, id: NON_RFC_UUID, itemId: NON_RFC_UUID }],
      transcript: [{ ...transcriptSegmentFixture, id: NON_RFC_UUID, itemId: NON_RFC_UUID }],
    } satisfies ItemDetailResponse;

    expect(itemDetailResponseSchema.parse(detail)).toEqual(detail);
  });

  it('rejects a timestamp missing an offset', () => {
    expect(
      itemDetailResponseSchema.safeParse({
        ...detailResponseFixture,
        item: { ...savedItemFixture, createdAt: '2026-11-10T00:00:00.123456' },
      }).success,
    ).toBe(false);
  });

  it('rejects a timestamp with an invalid date', () => {
    expect(
      itemDetailResponseSchema.safeParse({
        ...detailResponseFixture,
        item: { ...savedItemFixture, updatedAt: '2026-13-40T00:00:00Z' },
      }).success,
    ).toBe(false);
  });

  it('rejects an empty fieldName', () => {
    expect(
      itemDetailResponseSchema.safeParse({
        ...detailResponseFixture,
        fields: [{ ...extractedFieldFixture, fieldName: '' }],
      }).success,
    ).toBe(false);
  });

  it('rejects an empty evidenceRef', () => {
    expect(
      itemDetailResponseSchema.safeParse({
        ...detailResponseFixture,
        fields: [{ ...extractedFieldFixture, evidenceRef: '' }],
      }).success,
    ).toBe(false);
  });
});

describe('schema output types', () => {
  it('is mutually assignable with the shared contract types', () => {
    expectTypeOf<z.output<typeof captureResponseSchema>>().toEqualTypeOf<CaptureResponse>();
    expectTypeOf<z.output<typeof captureRequestSchema>>().toEqualTypeOf<CaptureRequest>();
    expectTypeOf<z.output<typeof captureStateSchema>>().toEqualTypeOf<CaptureState>();
    expectTypeOf<z.output<typeof itemDetailResponseSchema>>().toEqualTypeOf<ItemDetailResponse>();
    expectTypeOf<z.output<typeof captureStepSchema>>().toEqualTypeOf<CaptureStep>();
    expectTypeOf<z.output<typeof savedItemSchema>>().toEqualTypeOf<SavedItem>();
    expectTypeOf<z.output<typeof savedExtractedFieldSchema>>().toEqualTypeOf<ExtractedField>();
    expectTypeOf<z.output<typeof transcriptSegmentSchema>>().toEqualTypeOf<TranscriptSegment>();
  });
});
