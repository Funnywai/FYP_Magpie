/**
 * Deepgram Nova-3 ASR adapter (SPEC §4.1 step 5).
 *
 * One primary multi-language listen (zh-HK + en hints) plus at most one
 * monolingual zh-HK fallback. The adapter never throws provider failures and
 * never puts response bodies into messages; only the injected HTTP wrapper is
 * used for transport.
 */

import {
  deepgramResponseSchema,
  transcriptSegmentOutputSchema,
  type DeepgramChannel,
  type DeepgramWord,
  type TranscriptSegmentOutput,
} from '@magpie/shared';

import { createHttpClient } from '../../http.js';
import type {
  DeepgramFailureDetail,
  DeepgramTranscriber,
  DeepgramTranscriberConfig,
  DeepgramTranscriberDeps,
} from './types.js';

export const DEEPGRAM_PRIMARY_URL =
  'https://api.deepgram.com/v1/listen?model=nova-3&language=multi&language_hint=zh-HK&language_hint=en&punctuate=true';
export const DEEPGRAM_FALLBACK_URL =
  'https://api.deepgram.com/v1/listen?model=nova-3&language=zh-HK&punctuate=true';

export const DEEPGRAM_REQUEST_TIMEOUT_MS = 40_000;
export const DEEPGRAM_MAX_REQUEST_TIMEOUT_MS = 45_000;
export const DEEPGRAM_TOTAL_BUDGET_MS = 75_000;
export const DEEPGRAM_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

const SEGMENT_GAP_SECONDS = 0.8;
const SEGMENT_MAX_SECONDS = 15;

type Language = 'yue' | 'zh' | 'en';
type ListenMode = 'multi' | 'monolingual';

type Attempt =
  | { kind: 'success'; segments: TranscriptSegmentOutput[] }
  | { kind: 'empty' }
  | { kind: 'invalid_language' }
  | { kind: 'failure'; detail: DeepgramFailureDetail };

interface MappedWord {
  start: number;
  end: number;
  text: string;
  language: Language;
}

interface OpenSegment {
  start: number;
  end: number;
  language: Language;
  tokens: string[];
}

const HAN_PATTERN = /\p{Script=Han}/u;
const LATIN_PATTERN = /\p{Script=Latin}/u;
const CJK_PUNCTUATION = /[，。！？；：、…—（）【】《》〈〉「」『』]/u;

class ResponseTooLargeError extends Error {
  constructor() {
    super('Deepgram response exceeded the byte cap');
    this.name = 'ResponseTooLargeError';
  }
}

class BudgetTimeoutError extends Error {
  constructor() {
    super('Deepgram request budget elapsed');
    this.name = 'BudgetTimeoutError';
  }
}

function failure(detail: DeepgramFailureDetail): Attempt {
  return { kind: 'failure', detail };
}

function isTimeoutError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    error.name === 'TimeoutError' || error.name === 'AbortError' || /timeout/i.test(error.message)
  );
}

async function discardBody(response: Response): Promise<void> {
  if (response.body === null) return;
  await response.body.cancel().catch(() => undefined);
}

async function readCappedText(
  response: Response,
  signal: AbortSignal,
  capAbort: AbortController,
): Promise<string> {
  if (response.body === null) return '';

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  const aborted = new Promise<never>((_, reject) => {
    const fail = () => reject(new Error('Request aborted'));
    if (signal.aborted) fail();
    else signal.addEventListener('abort', fail, { once: true });
  });
  aborted.catch(() => undefined);

  try {
    for (;;) {
      const read = reader.read();
      read.catch(() => undefined);
      const result = await Promise.race([read, aborted]);
      if (result.done) break;
      total += result.value.byteLength;
      if (total > DEEPGRAM_MAX_RESPONSE_BYTES) {
        capAbort.abort(new ResponseTooLargeError());
        throw new ResponseTooLargeError();
      }
      chunks.push(result.value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(chunks).toString('utf8');
}

function readFailure(error: unknown, budget: AbortController, capAbort: AbortController): Attempt {
  if (budget.signal.aborted || isTimeoutError(error)) return failure('timeout');
  if (capAbort.signal.aborted || error instanceof ResponseTooLargeError)
    return failure('malformed');
  return failure('network');
}

function mapLanguageTag(tag: string): Language | null {
  const normalized = tag.trim().toLowerCase().replace(/_/g, '-');
  if (normalized === '') return null;
  if (
    normalized.startsWith('yue') ||
    normalized === 'zh-hk' ||
    normalized === 'zh-hant-hk' ||
    normalized.startsWith('zh-yue') ||
    normalized.includes('cantonese')
  ) {
    return 'yue';
  }
  if (normalized.startsWith('zh')) return 'zh';
  if (normalized.startsWith('en')) return 'en';
  return null;
}

function channelLanguage(channel: DeepgramChannel, mode: ListenMode): Language | null {
  if (mode === 'monolingual') return null;
  if (channel.languages === undefined) return null;

  const supported = new Set<Language>();
  for (const tag of channel.languages) {
    const mapped = mapLanguageTag(tag);
    if (mapped !== null) supported.add(mapped);
  }
  if (supported.size !== 1) return null;
  return supported.values().next().value ?? null;
}

type ScriptClass = 'han' | 'latin' | 'other';

function scriptClass(text: string): ScriptClass {
  const hasHan = HAN_PATTERN.test(text);
  const hasLatin = LATIN_PATTERN.test(text);
  if (hasHan && !hasLatin) return 'han';
  if (hasLatin && !hasHan) return 'latin';
  return 'other';
}

function resolveWordLanguage(
  word: DeepgramWord,
  text: string,
  mode: ListenMode,
  explicitChannelLanguage: Language | null,
  previous: Language | undefined,
): Language | null {
  if (word.language !== undefined && word.language.trim() !== '') {
    return mapLanguageTag(word.language);
  }

  const script = scriptClass(text);

  if (mode === 'monolingual') {
    if (script === 'latin') return 'en';
    if (script === 'han') return 'yue';
    return previous ?? 'yue';
  }

  if (explicitChannelLanguage !== null) {
    if (explicitChannelLanguage === 'en') return 'en';
    if (script === 'latin') return 'en';
    if (script === 'han') return explicitChannelLanguage;
    return previous ?? 'en';
  }

  // Tags absent or ambiguous: never label untagged Han text Cantonese.
  if (script === 'latin') return 'en';
  if (script === 'han') return 'zh';
  return previous ?? 'en';
}

function wordText(word: DeepgramWord): string {
  const punctuated = word.punctuated_word;
  if (punctuated !== undefined && punctuated.trim() !== '') return punctuated.trim();
  return word.word.trim();
}

function needsSpace(previous: string, next: string): boolean {
  const last = previous.slice(-1);
  const first = next.slice(0, 1);

  if (HAN_PATTERN.test(last) && HAN_PATTERN.test(first)) return false;
  if (CJK_PUNCTUATION.test(last) || CJK_PUNCTUATION.test(first)) return false;
  if (/[.,!?;:%…—)\]}"]/.test(first)) return false;
  if (/[([{"]/.test(last)) return false;
  return true;
}

function joinTokens(tokens: readonly string[]): string {
  let text = '';
  for (const token of tokens) {
    if (text === '') {
      text = token;
    } else if (needsSpace(text, token)) {
      text += ` ${token}`;
    } else {
      text += token;
    }
  }
  return text;
}

function buildSegments(
  words: readonly DeepgramWord[],
  mode: ListenMode,
  explicitChannelLanguage: Language | null,
): { ok: true; segments: TranscriptSegmentOutput[] } | { ok: false } {
  const mapped: MappedWord[] = [];
  let previousStart = Number.NEGATIVE_INFINITY;
  let previousLanguage: Language | undefined;

  for (const word of words) {
    if (word.start < previousStart) return { ok: false };
    previousStart = word.start;

    const text = wordText(word);
    const language = resolveWordLanguage(
      word,
      text,
      mode,
      explicitChannelLanguage,
      previousLanguage,
    );
    if (language === null) return { ok: false };

    previousLanguage = language;
    mapped.push({ start: word.start, end: word.end, text, language });
  }

  const segments: TranscriptSegmentOutput[] = [];
  let current: OpenSegment | null = null;

  const flush = (): boolean => {
    if (current === null) return true;
    const segment = {
      language: current.language,
      start: current.start,
      end: current.end,
      text: joinTokens(current.tokens),
    };
    const parsed = transcriptSegmentOutputSchema.safeParse(segment);
    if (!parsed.success) return false;
    segments.push(parsed.data);
    return true;
  };

  for (const word of mapped) {
    if (current === null) {
      current = {
        start: word.start,
        end: word.end,
        language: word.language,
        tokens: [word.text],
      };
      continue;
    }

    const gap = word.start - current.end;
    const exceeds = word.end - current.start > SEGMENT_MAX_SECONDS;

    if (word.language !== current.language || gap >= SEGMENT_GAP_SECONDS || exceeds) {
      if (!flush()) return { ok: false };
      current = {
        start: word.start,
        end: word.end,
        language: word.language,
        tokens: [word.text],
      };
      continue;
    }

    current.end = word.end;
    current.tokens.push(word.text);
  }

  if (!flush()) return { ok: false };
  return { ok: true, segments };
}

function parseAttempt(text: string, mode: ListenMode): Attempt {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return failure('malformed');
  }

  const validated = deepgramResponseSchema.safeParse(parsed);
  if (!validated.success) return failure('malformed');

  const channel = validated.data.results.channels[0];
  const alternative = channel?.alternatives[0];
  if (channel === undefined || alternative === undefined) return failure('malformed');

  if (alternative.words.length === 0) {
    if (alternative.transcript.trim() === '') return { kind: 'empty' };
    return failure('malformed');
  }

  const built = buildSegments(alternative.words, mode, channelLanguage(channel, mode));
  if (!built.ok) return failure('malformed');
  return { kind: 'success', segments: built.segments };
}

function classifyErrorBody(body: string): DeepgramFailureDetail {
  const lowered = body.toLowerCase();
  if (
    /(language|lang|hint)/.test(lowered) &&
    /(invalid|unsupported|not[_ -]?supported)/.test(lowered)
  ) {
    return 'empty_invalid_language';
  }
  if (/(session|auth|token|api[_ -]?key|credential|unauthor)/.test(lowered)) return 'auth';
  return 'malformed';
}

/**
 * Factory: one transcriber whose transport, clock, and budget are injectable
 * for tests. Production callers pass only `apiKey` (and optionally a fetch
 * implementation or shorter timeout).
 */
export function createDeepgramTranscriber(
  config: DeepgramTranscriberConfig,
  deps: DeepgramTranscriberDeps = {},
): DeepgramTranscriber {
  const requestTimeoutMs = Math.min(
    Math.max(config.timeoutMs ?? DEEPGRAM_REQUEST_TIMEOUT_MS, 1),
    DEEPGRAM_MAX_REQUEST_TIMEOUT_MS,
  );
  const budgetMs = Math.min(deps.budgetMs ?? DEEPGRAM_TOTAL_BUDGET_MS, DEEPGRAM_TOTAL_BUDGET_MS);
  const now = deps.now ?? Date.now;

  const client = createHttpClient({
    ...(config.fetchImpl === undefined ? {} : { fetchImpl: config.fetchImpl }),
    timeoutMs: requestTimeoutMs,
    retries: 0,
  });

  async function postOnce(
    url: string,
    mode: ListenMode,
    wav: Uint8Array,
    budget: AbortController,
  ): Promise<Attempt> {
    const capAbort = new AbortController();
    const signal = AbortSignal.any([budget.signal, capAbort.signal]);

    let response: Response;
    try {
      response = await client(url, {
        method: 'POST',
        headers: {
          Authorization: `Token ${config.apiKey}`,
          'Content-Type': 'audio/wav',
        },
        body: wav,
        signal,
      });
    } catch (error) {
      return readFailure(error, budget, capAbort);
    }

    const status = response.status;

    if (status === 200) {
      let body: string;
      try {
        body = await readCappedText(response, signal, capAbort);
      } catch (error) {
        return readFailure(error, budget, capAbort);
      }
      return parseAttempt(body, mode);
    }

    if (status === 401 || status === 403) {
      await discardBody(response);
      return failure('auth');
    }
    if (status === 402 || status === 429) {
      await discardBody(response);
      return failure('quota');
    }
    if (status === 408) {
      await discardBody(response);
      return failure('timeout');
    }
    if (status >= 500) {
      await discardBody(response);
      return failure('network');
    }

    if (status === 400) {
      let body: string;
      try {
        body = await readCappedText(response, signal, capAbort);
      } catch (error) {
        return readFailure(error, budget, capAbort);
      }
      const detail = classifyErrorBody(body);
      if (detail === 'empty_invalid_language') return { kind: 'invalid_language' };
      return failure(detail);
    }

    await discardBody(response);
    return failure('malformed');
  }

  return async (wav) => {
    const startedAt = now();
    const budget = new AbortController();
    const timer = setTimeout(() => budget.abort(new BudgetTimeoutError()), budgetMs);
    timer.unref?.();

    try {
      const primary = await postOnce(DEEPGRAM_PRIMARY_URL, 'multi', wav, budget);
      if (primary.kind === 'success') return { ok: true, segments: primary.segments };

      if (primary.kind === 'empty' || primary.kind === 'invalid_language') {
        if (now() - startedAt >= budgetMs) {
          return { ok: false, reason: 'asr_failed', detail: 'timeout' };
        }

        const fallback = await postOnce(DEEPGRAM_FALLBACK_URL, 'monolingual', wav, budget);
        if (fallback.kind === 'success') return { ok: true, segments: fallback.segments };
        // A valid empty result after the fallback decision is processed speech
        // with zero segments, not not_applicable.
        if (fallback.kind === 'empty') return { ok: true, segments: [] };
        if (fallback.kind === 'invalid_language') {
          return { ok: false, reason: 'asr_failed', detail: 'empty_invalid_language' };
        }
        return { ok: false, reason: 'asr_failed', detail: fallback.detail };
      }

      return { ok: false, reason: 'asr_failed', detail: primary.detail };
    } finally {
      clearTimeout(timer);
    }
  };
}
