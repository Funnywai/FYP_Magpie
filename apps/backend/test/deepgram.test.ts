import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  DEEPGRAM_FALLBACK_URL,
  DEEPGRAM_PRIMARY_URL,
  createDeepgramTranscriber,
} from '../src/ai/providers/deepgram.js';
import type { DeepgramTranscriberConfig } from '../src/ai/providers/types.js';

interface WordFixture {
  word: string;
  punctuated_word?: string;
  start: number;
  end: number;
  language?: string;
}

interface ChannelFixture {
  languages?: string[];
  languages_hinted?: string[];
}

interface FetchCall {
  url: string;
  init: RequestInit;
}

function recordingFetch(handler: (url: string, init: RequestInit) => Promise<Response>) {
  const calls: FetchCall[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const requestInit = init ?? {};
    calls.push({ url, init: requestInit });
    return handler(url, requestInit);
  };
  return { fetchImpl, calls };
}

function deepgramBody(
  transcript: string,
  words: WordFixture[],
  channel: ChannelFixture = {},
): unknown {
  return {
    results: {
      channels: [
        {
          alternatives: [{ transcript, words }],
          ...channel,
        },
      ],
    },
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function streamingBody(chunks: number, chunkSize: number): Response {
  const encoder = new TextEncoder();
  let sent = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent >= chunks) {
        controller.close();
        return;
      }
      sent += 1;
      controller.enqueue(encoder.encode('a'.repeat(chunkSize)));
    },
  });
  return new Response(body, { status: 200 });
}

function config(fetchImpl: typeof fetch, overrides: Partial<DeepgramTranscriberConfig> = {}) {
  return { apiKey: 'deepgram-key', fetchImpl, ...overrides };
}

function hangingFetch() {
  return recordingFetch(
    (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init.signal;
        if (!signal) {
          reject(new Error('missing signal'));
          return;
        }
        if (signal.aborted) {
          reject(signal.reason);
          return;
        }
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      }),
  );
}

beforeEach(() => {
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('createDeepgramTranscriber', () => {
  it('posts the exact multi-language URL, auth scheme, and binary WAV body', async () => {
    const wav = Uint8Array.from([0x52, 0x49, 0x46, 0x46, 1, 2, 3]);
    const { fetchImpl, calls } = recordingFetch(async () =>
      jsonResponse(deepgramBody('Hello', [{ word: 'Hello', start: 0, end: 0.5, language: 'en' }])),
    );

    const result = await createDeepgramTranscriber(config(fetchImpl))(wav);

    expect(result.ok).toBe(true);
    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call?.url).toBe(DEEPGRAM_PRIMARY_URL);
    expect(call?.url.match(/language_hint=/g)).toHaveLength(2);
    expect(call?.init.method).toBe('POST');
    expect(call?.init.body).toEqual(wav);
    expect(call?.init.headers).toEqual({
      Authorization: 'Token deepgram-key',
      'Content-Type': 'audio/wav',
    });
  });

  it('maps a 400 MissingSessionID rejection to auth and does not fall back', async () => {
    const { fetchImpl, calls } = recordingFetch(async () =>
      jsonResponse({ err_code: 'MISSING_SESSION_ID', err_msg: 'no session' }, 400),
    );

    const result = await createDeepgramTranscriber(config(fetchImpl))(new Uint8Array([1]));

    expect(result).toMatchObject({ ok: false, reason: 'asr_failed', detail: 'auth' });
    expect(calls).toHaveLength(1);
  });

  it('maps quota rejections without falling back', async () => {
    const { fetchImpl, calls } = recordingFetch(async () =>
      jsonResponse({ error: 'quota exceeded' }, 429),
    );

    const result = await createDeepgramTranscriber(config(fetchImpl))(new Uint8Array([1]));

    expect(result).toMatchObject({ ok: false, reason: 'asr_failed', detail: 'quota' });
    expect(calls).toHaveLength(1);
  });

  it('maps auth rejections without falling back', async () => {
    const { fetchImpl, calls } = recordingFetch(async () => new Response(null, { status: 401 }));

    const result = await createDeepgramTranscriber(config(fetchImpl))(new Uint8Array([1]));

    expect(result).toMatchObject({ ok: false, reason: 'asr_failed', detail: 'auth' });
    expect(calls).toHaveLength(1);
  });

  it('treats a non-timeout transport failure as network and does not fall back', async () => {
    const { fetchImpl, calls } = recordingFetch(async () => {
      throw new TypeError('fetch failed');
    });

    const result = await createDeepgramTranscriber(config(fetchImpl))(new Uint8Array([1]));

    expect(result).toMatchObject({ ok: false, reason: 'asr_failed', detail: 'network' });
    expect(calls).toHaveLength(1);
  });

  it('returns a typed timeout failure when the request exceeds the per-request timeout', async () => {
    const { fetchImpl, calls } = hangingFetch();

    const result = await createDeepgramTranscriber(config(fetchImpl, { timeoutMs: 10 }))(
      new Uint8Array([1]),
    );

    expect(result).toMatchObject({ ok: false, reason: 'asr_failed', detail: 'timeout' });
    expect(calls).toHaveLength(1);
  }, 1000);

  it('aborts a response that exceeds the 2 MiB streaming cap', async () => {
    const { fetchImpl, calls } = recordingFetch(async () => streamingBody(3, 1024 * 1024));

    const result = await createDeepgramTranscriber(config(fetchImpl))(new Uint8Array([1]));

    expect(result).toMatchObject({ ok: false, reason: 'asr_failed', detail: 'malformed' });
    expect(calls).toHaveLength(1);
  });

  it('rejects malformed JSON without falling back', async () => {
    const { fetchImpl, calls } = recordingFetch(
      async () => new Response('not json', { status: 200 }),
    );

    const result = await createDeepgramTranscriber(config(fetchImpl))(new Uint8Array([1]));

    expect(result).toMatchObject({ ok: false, reason: 'asr_failed', detail: 'malformed' });
    expect(calls).toHaveLength(1);
  });

  it('rejects a nonblank transcript that has no timed words', async () => {
    const { fetchImpl } = recordingFetch(async () => jsonResponse(deepgramBody('hello', [])));

    const result = await createDeepgramTranscriber(config(fetchImpl))(new Uint8Array([1]));

    expect(result).toMatchObject({ ok: false, reason: 'asr_failed', detail: 'malformed' });
  });

  it('rejects incoherent word intervals', async () => {
    const { fetchImpl } = recordingFetch(async () =>
      jsonResponse(deepgramBody('bad', [{ word: 'bad', start: 2, end: 1, language: 'en' }])),
    );

    const result = await createDeepgramTranscriber(config(fetchImpl))(new Uint8Array([1]));

    expect(result).toMatchObject({ ok: false, reason: 'asr_failed', detail: 'malformed' });
  });

  it('accepts out-of-order provider word starts while preserving transcript order', async () => {
    const words: WordFixture[] = [
      { word: 'one', start: 0, end: 0.5, language: 'en' },
      { word: 'two', start: 0.4, end: 0.9, language: 'en' },
      { word: 'three', start: 0.2, end: 0.9, language: 'en' },
    ];
    const { fetchImpl } = recordingFetch(async () =>
      jsonResponse(deepgramBody('one two three', words)),
    );

    const result = await createDeepgramTranscriber(config(fetchImpl))(new Uint8Array([1]));

    expect(result).toEqual({
      ok: true,
      segments: [{ language: 'en', start: 0, end: 0.9, text: 'one two three' }],
    });
  });

  it('groups by language change and gap, prefers punctuated words, and joins Han without spaces', async () => {
    const words: WordFixture[] = [
      { word: 'hello', punctuated_word: 'Hello,', start: 0, end: 0.4, language: 'en-US' },
      { word: 'world', start: 0.4, end: 0.9, language: 'en-US' },
      { word: '你好', start: 0.9, end: 1.2, language: 'zh-HK' },
      { word: '世界', start: 1.2, end: 1.5, language: 'zh-HK' },
      { word: 'again', start: 3, end: 3.4, language: 'en-US' },
    ];
    const { fetchImpl } = recordingFetch(async () => jsonResponse(deepgramBody('...', words)));

    const result = await createDeepgramTranscriber(config(fetchImpl))(new Uint8Array([1]));

    expect(result).toEqual({
      ok: true,
      segments: [
        { language: 'en', start: 0, end: 0.9, text: 'Hello, world' },
        { language: 'yue', start: 0.9, end: 1.5, text: '你好世界' },
        { language: 'en', start: 3, end: 3.4, text: 'again' },
      ],
    });
  });

  it('splits before a segment exceeds 15 seconds even when gaps are small', async () => {
    const words: WordFixture[] = [
      { word: 'one', start: 0, end: 5, language: 'en' },
      { word: 'two', start: 5, end: 10, language: 'en' },
      { word: 'three', start: 10, end: 14.9, language: 'en' },
      { word: 'four', start: 14.9, end: 15.2, language: 'en' },
    ];
    const { fetchImpl } = recordingFetch(async () => jsonResponse(deepgramBody('...', words)));

    const result = await createDeepgramTranscriber(config(fetchImpl))(new Uint8Array([1]));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.segments).toHaveLength(2);
    expect(result.segments[0]).toMatchObject({ start: 0, end: 14.9, language: 'en' });
    expect(result.segments[1]).toMatchObject({ start: 14.9, end: 15.2, text: 'four' });
  });

  it('uses en for untagged Latin words and zh for untagged Han text', async () => {
    const words: WordFixture[] = [
      { word: 'hello', start: 0, end: 0.4 },
      { word: '世界', start: 0.4, end: 0.8 },
    ];
    const { fetchImpl } = recordingFetch(async () => jsonResponse(deepgramBody('...', words)));

    const result = await createDeepgramTranscriber(config(fetchImpl))(new Uint8Array([1]));

    expect(result).toEqual({
      ok: true,
      segments: [
        { language: 'en', start: 0, end: 0.4, text: 'hello' },
        { language: 'zh', start: 0.4, end: 0.8, text: '世界' },
      ],
    });
  });

  it('uses a single supported alternative-level language tag for untagged Han text', async () => {
    const words: WordFixture[] = [{ word: '你好', start: 0, end: 0.4 }];
    const { fetchImpl } = recordingFetch(async () =>
      jsonResponse(deepgramBody('...', words, { languages: ['zh-HK', 'en'] })),
    );

    const result = await createDeepgramTranscriber(config(fetchImpl))(new Uint8Array([1]));

    // Two supported tags are ambiguous, so the script heuristic applies.
    expect(result).toMatchObject({ ok: true, segments: [{ language: 'zh' }] });
  });

  it('uses a sole supported channel language tag when it is unambiguous', async () => {
    const words: WordFixture[] = [{ word: '你好', start: 0, end: 0.4 }];
    const { fetchImpl } = recordingFetch(async () =>
      jsonResponse(deepgramBody('...', words, { languages: ['zh-HK'] })),
    );

    const result = await createDeepgramTranscriber(config(fetchImpl))(new Uint8Array([1]));

    expect(result).toMatchObject({ ok: true, segments: [{ language: 'yue' }] });
  });

  it('returns processed silence after an empty primary falls back to an empty mono result', async () => {
    let call = 0;
    const { fetchImpl, calls } = recordingFetch(async () => {
      call += 1;
      return call === 1 ? jsonResponse(deepgramBody('', [])) : jsonResponse(deepgramBody('', []));
    });

    const result = await createDeepgramTranscriber(config(fetchImpl))(new Uint8Array([1, 2]));

    expect(result).toEqual({ ok: true, segments: [] });
    expect(calls).toHaveLength(2);
    expect(calls[1]?.url).toBe(DEEPGRAM_FALLBACK_URL);
    expect(calls[1]?.init.body).toEqual(Uint8Array.from([1, 2]));
  });

  it('falls back exactly once on an empty primary result', async () => {
    let call = 0;
    const { fetchImpl, calls } = recordingFetch(async () => {
      call += 1;
      if (call === 1) return jsonResponse(deepgramBody('', []));
      return jsonResponse(deepgramBody('你好', [{ word: '你好', start: 0, end: 0.5 }]));
    });

    const result = await createDeepgramTranscriber(config(fetchImpl))(new Uint8Array([1]));

    expect(result).toEqual({
      ok: true,
      segments: [{ language: 'yue', start: 0, end: 0.5, text: '你好' }],
    });
    expect(calls).toHaveLength(2);
    expect(calls[1]?.url).toBe(DEEPGRAM_FALLBACK_URL);
  });

  it('falls back exactly once on an explicit invalid-language rejection', async () => {
    let call = 0;
    const { fetchImpl, calls } = recordingFetch(async () => {
      call += 1;
      if (call === 1) {
        return jsonResponse(
          { err_code: 'INVALID_LANGUAGE', err_msg: 'language_hint is not supported' },
          400,
        );
      }
      return jsonResponse(deepgramBody('hi', [{ word: 'hi', start: 0, end: 0.4, language: 'en' }]));
    });

    const result = await createDeepgramTranscriber(config(fetchImpl))(new Uint8Array([1]));

    expect(result.ok).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[1]?.url).toBe(DEEPGRAM_FALLBACK_URL);
  });

  it('treats a valid empty result after the fallback decision as success with zero segments', async () => {
    let call = 0;
    const { fetchImpl } = recordingFetch(async () => {
      call += 1;
      if (call === 1) {
        return jsonResponse(
          { err_code: 'INVALID_LANGUAGE', err_msg: 'language_hint unsupported' },
          400,
        );
      }
      return jsonResponse(deepgramBody('', []));
    });

    const result = await createDeepgramTranscriber(config(fetchImpl))(new Uint8Array([1]));

    expect(result).toEqual({ ok: true, segments: [] });
  });

  it('enforces the combined 75 s budget before attempting the fallback', async () => {
    const { fetchImpl, calls } = recordingFetch(async () => jsonResponse(deepgramBody('', [])));
    const now = vi.fn().mockReturnValueOnce(0).mockReturnValueOnce(75_000);

    const result = await createDeepgramTranscriber(config(fetchImpl), { now })(new Uint8Array([1]));

    expect(result).toMatchObject({ ok: false, reason: 'asr_failed', detail: 'timeout' });
    expect(calls).toHaveLength(1);
  });

  it('does not fall back when the primary transcript is usable', async () => {
    const { fetchImpl, calls } = recordingFetch(async () =>
      jsonResponse(deepgramBody('hi', [{ word: 'hi', start: 0, end: 0.4, language: 'en' }])),
    );

    const result = await createDeepgramTranscriber(config(fetchImpl))(new Uint8Array([1]));

    expect(result.ok).toBe(true);
    expect(calls).toHaveLength(1);
  });
});
