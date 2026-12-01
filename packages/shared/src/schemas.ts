/**
 * Zod runtime schemas (SPEC §2: "All model output is validated against a
 * schema before use").
 *
 * TypeScript types vanish at runtime. When the AI provider returns JSON, the
 * only thing standing between plausible-looking data and a poisoned database
 * is a runtime check. These schemas are that check.
 *
 * Step 1 defines them so later steps can import them; no model is called yet.
 */

import { z } from 'zod';

import { CAPTURE_STEPS } from './domain.js';

/**
 * Postgres returns canonical hyphenated UUIDs but does not enforce RFC version
 * or variant bits, so ids and route parameters use the permissive GUID shape.
 */
export const uuidSchema = z.guid();

export const sourcePlatformSchema = z.enum(['instagram', 'youtube', 'threads', 'other']);
export const contentTypeSchema = z.enum(['recipe', 'place', 'media', 'generic']);
export const itemStatusSchema = z.enum(['queued', 'processing', 'done', 'needs_media', 'failed']);
export const transcriptStatusSchema = z.enum(['pending', 'processed', 'not_applicable', 'skipped']);
export const languageSchema = z.enum(['yue', 'zh', 'en']);
export const evidenceSourceSchema = z.enum(['asr', 'ocr', 'caption', 'visual']);
export const chunkTypeSchema = z.enum(['structured_card', 'transcript', 'ocr']);
export const interactionTypeSchema = z.enum(['like', 'dislike', 'view', 'save']);
export const indoorOutdoorSchema = z.enum(['indoor', 'outdoor', 'mixed']);

/**
 * A single extracted field. `fieldValue` is nullable by design: null means
 * "not found" — the model must never guess (SPEC §3.6, §4.6).
 */
export const extractedFieldSchema = z.object({
  fieldName: z.string().min(1),
  fieldValue: z.string().nullable(),
  confidence: z.number().min(0).max(1),
  evidenceSource: evidenceSourceSchema,
  evidenceRef: z.string().min(1),
});

/**
 * The structured output expected from the representation/extraction stage
 * (SPEC §4.2–4.3). Every non-null field carries evidence.
 */
export const extractionResultSchema = z.object({
  contentType: contentTypeSchema,
  labels: z.array(z.string()),
  highlights: z.array(z.string()),
  fields: z.array(extractedFieldSchema),
});

export type ExtractionResult = z.infer<typeof extractionResultSchema>;
export type ExtractedFieldOutput = z.infer<typeof extractedFieldSchema>;

/**
 * Minimal capture-request validation for the API boundary. Only absolute
 * HTTP(S) URLs without embedded credentials are accepted; the parsed value is
 * the trimmed original URL, not a normalized rewrite.
 */
export const captureRequestSchema = z.object({
  /** Optional for URL-only callers; the mobile client always persists one. */
  submissionId: uuidSchema.optional(),
  url: z
    .string()
    .trim()
    .refine((value) => {
      let parsed: URL;
      try {
        parsed = new URL(value);
      } catch {
        return false;
      }
      return (
        (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
        parsed.hostname.length > 0 &&
        parsed.username === '' &&
        parsed.password === ''
      );
    }, 'Must be an absolute http:// or https:// URL without embedded credentials'),
});

export type CaptureRequestInput = z.infer<typeof captureRequestSchema>;

/**
 * SPEC §4.1 — the fixed set of capture steps. Pipeline order is behaviour, not
 * shape, so arrays may be empty, partial, or unordered.
 */
export const captureStepSchema = z.enum(CAPTURE_STEPS);

/** Only `SavedItem.captureState` may be null; a present state is fully shaped. */
export const captureStateSchema = z.object({
  completedSteps: z.array(captureStepSchema),
  failureReason: z.string().nullable(),
  // No coercion and no default: absence means zero to the runner, and legacy
  // states without the field must keep parsing unchanged.
  embedRequestsUsed: z.number().int().min(0).max(3).optional(),
  embedAttemptUnresolved: z.boolean().optional(),
  embedPostPagePending: z.boolean().optional(),
  igTransientVideo: z.boolean().optional(),
});

/** Supabase returns ISO 8601 timestamps with a `+00:00` offset and microseconds. */
const isoTimestampSchema = z.iso.datetime({ offset: true });

/** SPEC §3.3 */
export const savedItemSchema = z.object({
  id: uuidSchema,
  userId: uuidSchema,
  sourceUrl: z.url(),
  sourcePlatform: sourcePlatformSchema,
  contentType: contentTypeSchema,
  title: z.string().nullable(),
  caption: z.string().nullable(),
  highlights: z.array(z.unknown()),
  labels: z.array(z.string()),
  status: itemStatusSchema,
  transcriptStatus: transcriptStatusSchema,
  createdAt: isoTimestampSchema,
  updatedAt: isoTimestampSchema,
  statusReason: z.string().nullable(),
  captureState: captureStateSchema.nullable(),
});

/**
 * SPEC §3.6 — a persisted field. `extractedFieldSchema` stays the model-output
 * shape; storage adds identity, verification, and timestamps.
 */
export const savedExtractedFieldSchema = extractedFieldSchema.extend({
  id: uuidSchema,
  itemId: uuidSchema,
  verified: z.boolean(),
  userCorrected: z.boolean(),
  createdAt: isoTimestampSchema,
  updatedAt: isoTimestampSchema,
});

/** SPEC §3.5 */
export const transcriptSegmentSchema = z.object({
  id: uuidSchema,
  itemId: uuidSchema,
  startSeconds: z.number(),
  endSeconds: z.number(),
  text: z.string(),
  language: languageSchema,
  createdAt: isoTimestampSchema,
  updatedAt: isoTimestampSchema,
});

/** POST /api/capture — always returns `queued`; later states come from polling. */
export const captureResponseSchema = z.object({
  itemId: uuidSchema,
  status: z.literal('queued'),
});

/** GET /api/items/:id — all three keys are always present. */
export const itemDetailResponseSchema = z.object({
  item: savedItemSchema,
  fields: z.array(savedExtractedFieldSchema),
  transcript: z.array(transcriptSegmentSchema),
});
