import { describe, expect, expectTypeOf, it } from 'vitest';
import { z } from 'zod';

import type { CaptureResponse, ItemDetailResponse } from './api.js';
import type {
  CaptureState,
  CaptureStep,
  ExtractedField,
  SavedItem,
  TranscriptSegment,
} from './domain.js';
import {
  captureResponseSchema,
  captureStateSchema,
  captureStepSchema,
  extractionResultSchema,
  itemDetailResponseSchema,
  savedExtractedFieldSchema,
  savedItemSchema,
  transcriptSegmentSchema,
} from './schemas.js';

const ITEM_ID = '550e8400-e29b-41d4-a716-446655440000';
const USER_ID = '123e4567-e89b-42d3-a456-426614174000';
const FIELD_ID = '3fa85f64-5717-4562-b3fc-2c963f66afa6';
const SEGMENT_ID = '7c9e6679-7425-40de-944b-e07fc1f90ae7';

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
});

describe('schema output types', () => {
  it('is mutually assignable with the shared contract types', () => {
    expectTypeOf<z.output<typeof captureResponseSchema>>().toEqualTypeOf<CaptureResponse>();
    expectTypeOf<z.output<typeof captureStateSchema>>().toEqualTypeOf<CaptureState>();
    expectTypeOf<z.output<typeof itemDetailResponseSchema>>().toEqualTypeOf<ItemDetailResponse>();
    expectTypeOf<z.output<typeof captureStepSchema>>().toEqualTypeOf<CaptureStep>();
    expectTypeOf<z.output<typeof savedItemSchema>>().toEqualTypeOf<SavedItem>();
    expectTypeOf<z.output<typeof savedExtractedFieldSchema>>().toEqualTypeOf<ExtractedField>();
    expectTypeOf<z.output<typeof transcriptSegmentSchema>>().toEqualTypeOf<TranscriptSegment>();
  });
});
