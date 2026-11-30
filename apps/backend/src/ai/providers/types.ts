/**
 * Provider result contracts shared by the capture worker and the concrete
 * deepgram.ts / opencode-go.ts adapters.
 *
 * Adapters never throw provider errors: every outcome is one of these
 * discriminated unions. `reason` is the worker-facing class; `detail` is the
 * narrower internal cause retained for retry/fallback decisions and tests.
 */

import type { OcrFrameResult, TranscriptSegmentOutput } from '@magpie/shared';

/* ----------------------------------- ASR ---------------------------------- */

export type DeepgramFailureDetail =
  'auth' | 'quota' | 'network' | 'timeout' | 'malformed' | 'empty_invalid_language';

export type DeepgramTranscriptionResult =
  | { ok: true; segments: TranscriptSegmentOutput[] }
  | { ok: false; reason: 'asr_failed'; detail: DeepgramFailureDetail };

export interface DeepgramTranscriberConfig {
  apiKey: string;
  fetchImpl?: typeof fetch;
  /** Per-request timeout. Clamped to at most 45 s. */
  timeoutMs?: number;
}

export interface DeepgramTranscriberDeps {
  /** Clock injection for the 75 s combined primary + fallback budget. */
  now?: () => number;
  /** Test seam; production uses 75 s. */
  budgetMs?: number;
}

export type DeepgramTranscriber = (wav: Uint8Array) => Promise<DeepgramTranscriptionResult>;

/* ----------------------------------- OCR ---------------------------------- */

export interface OcrFrameInput {
  index: number;
  jpeg: Uint8Array;
}

export interface OcrRecognizeInput {
  sessionId: string;
  frames: OcrFrameInput[];
}

export type OcrFailureDetail =
  | 'auth'
  | 'quota'
  | 'network'
  | 'timeout'
  | 'malformed'
  | 'refusal'
  | 'truncated'
  | 'invalid_frames';

export type OcrRecognitionResult =
  | { ok: true; frames: OcrFrameResult[] }
  | { ok: false; reason: 'ocr_failed'; detail: OcrFailureDetail };

export interface OpenCodeGoOcrConfig {
  apiKey: string;
  model: string;
  fetchImpl?: typeof fetch;
}

export interface OpenCodeGoOcrDeps {
  /** Test seam; production uses 60 s. */
  timeoutMs?: number;
}

export type OpenCodeGoOcrClient = (input: OcrRecognizeInput) => Promise<OcrRecognitionResult>;
