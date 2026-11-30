/**
 * Runtime schemas for the Part 4 capture providers (SPEC §2: every model
 * output is validated before use).
 *
 * These types are shared because the worker reasons about the same segment
 * and frame shapes the adapters produce. The adapters themselves stay in the
 * backend; this module holds no configuration, keys, or I/O.
 */

import { z } from 'zod';

import { languageSchema } from './schemas.js';

/* -------------------------------------------------------------------------- */
/* Deepgram Nova-3 ASR response                                                */
/* -------------------------------------------------------------------------- */

/**
 * Deepgram adds fields over time, so provider objects are loose (unknown keys
 * survive parsing) while every field the adapter consumes is validated.
 */
export const deepgramWordSchema = z
  .looseObject({
    word: z.string().refine((value) => value.trim().length > 0, 'word must be nonblank'),
    punctuated_word: z.string().optional(),
    start: z.number().nonnegative(),
    end: z.number(),
    language: z.string().optional(),
  })
  .refine((word) => word.end >= word.start, {
    message: 'word end must be greater than or equal to start',
    path: ['end'],
  });

export type DeepgramWord = z.infer<typeof deepgramWordSchema>;

export const deepgramAlternativeSchema = z.looseObject({
  transcript: z.string(),
  words: z.array(deepgramWordSchema),
});

export const deepgramChannelSchema = z.looseObject({
  alternatives: z.array(deepgramAlternativeSchema).min(1),
  languages: z.array(z.string()).optional(),
  languages_hinted: z.array(z.string()).optional(),
});

export const deepgramResponseSchema = z.looseObject({
  results: z.looseObject({
    channels: z.array(deepgramChannelSchema).min(1),
  }),
});

export type DeepgramResponse = z.infer<typeof deepgramResponseSchema>;
export type DeepgramAlternative = z.infer<typeof deepgramAlternativeSchema>;
export type DeepgramChannel = z.infer<typeof deepgramChannelSchema>;

/* -------------------------------------------------------------------------- */
/* Transcript segment output                                                   */
/* -------------------------------------------------------------------------- */

/** A provider-independent ASR segment the worker can persist. */
export const transcriptSegmentOutputSchema = z
  .strictObject({
    language: languageSchema,
    start: z.number().nonnegative(),
    end: z.number(),
    text: z.string().refine((value) => value.trim().length > 0, 'text must be nonblank'),
  })
  .refine((segment) => segment.end >= segment.start, {
    message: 'segment end must be greater than or equal to start',
    path: ['end'],
  });

export type TranscriptSegmentOutput = z.infer<typeof transcriptSegmentOutputSchema>;

/* -------------------------------------------------------------------------- */
/* OpenCode Go OCR response                                                   */
/* -------------------------------------------------------------------------- */

export const OCR_FRAME_TEXT_MAX = 2000;

/**
 * Strict Zod counterpart used after `JSON.parse`. It rejects unknown keys,
 * negative/non-integer frame indices, oversized text, and duplicate indices.
 * Per-input cardinality is checked separately so the adapter can report a
 * clear missing/extra index.
 */
export const ocrFrameSchema = z.strictObject({
  frameIndex: z.number().int().min(0),
  text: z.string().max(OCR_FRAME_TEXT_MAX),
});

export type OcrFrameResult = z.infer<typeof ocrFrameSchema>;

export const ocrResponseWireSchema = z
  .strictObject({
    frames: z.array(ocrFrameSchema),
  })
  .superRefine((value, ctx) => {
    const seen = new Set<number>();
    for (const frame of value.frames) {
      if (seen.has(frame.frameIndex)) {
        ctx.addIssue({
          code: 'custom',
          message: 'duplicate frameIndex',
          path: ['frames'],
        });
        return;
      }
      seen.add(frame.frameIndex);
    }
  });

export type OcrResponseWire = z.infer<typeof ocrResponseWireSchema>;

/**
 * The exact JSON Schema sent to the provider as `response_format`.
 * `additionalProperties: false` and complete `required` arrays make it valid
 * for OpenAI-style strict structured output.
 */
export const ocrFrameJsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['frameIndex', 'text'],
  properties: {
    frameIndex: { type: 'integer', minimum: 0 },
    text: { type: 'string', maxLength: OCR_FRAME_TEXT_MAX },
  },
} as const;

export const ocrResponseJsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['frames'],
  properties: {
    frames: {
      type: 'array',
      items: ocrFrameJsonSchema,
    },
  },
} as const;

export type FrameCoverageFailure = 'duplicate_index' | 'missing_index' | 'extra_index';

export type FrameCoverage =
  { ok: true; frames: OcrFrameResult[] } | { ok: false; reason: FrameCoverageFailure };

/**
 * Exactly one validated result per requested index. The returned frames are
 * sorted by `frameIndex` so callers never depend on provider ordering.
 */
export function verifyFrameCoverage(
  frames: readonly OcrFrameResult[],
  expectedIndices: readonly number[],
): FrameCoverage {
  const expected = new Set(expectedIndices);
  const seen = new Set<number>();

  for (const frame of frames) {
    if (!expected.has(frame.frameIndex)) return { ok: false, reason: 'extra_index' };
    if (seen.has(frame.frameIndex)) return { ok: false, reason: 'duplicate_index' };
    seen.add(frame.frameIndex);
  }

  for (const index of expected) {
    if (!seen.has(index)) return { ok: false, reason: 'missing_index' };
  }

  return {
    ok: true,
    frames: [...frames].sort((left, right) => left.frameIndex - right.frameIndex),
  };
}
