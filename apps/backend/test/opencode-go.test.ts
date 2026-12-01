import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  OCR_INSTRUCTION,
  OPENCODE_GO_COMPLETIONS_URL,
  createOpenCodeGoOcrClient,
} from '../src/ai/providers/opencode-go.js';

interface FetchCall {
  url: string;
  init: RequestInit;
}

interface OcrRequestBody {
  model: string;
  stream: boolean;
  stream_options: {
    include_usage: boolean;
  };
  messages: Array<{
    role: string;
    content: string | Array<Record<string, unknown>>;
  }>;
  response_format: {
    type: string;
    json_schema: {
      name: string;
      strict: boolean;
      schema: {
        additionalProperties?: boolean;
        required?: string[];
        properties: {
          frames: {
            items: {
              additionalProperties?: boolean;
              required?: string[];
              properties: Record<string, unknown>;
            };
          };
        };
      };
    };
  };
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

function sseResponse(events: string[], init?: ResponseInit): Response {
  const body = events.map((event) => `data: ${event}\n\n`).join('');
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
    ...init,
  });
}

function completion(content: string, finishReason = 'stop'): Response {
  return sseResponse([
    JSON.stringify({ choices: [{ delta: { content } }] }),
    JSON.stringify({ choices: [{ delta: {}, finish_reason: finishReason }] }),
    '[DONE]',
  ]);
}

function byteChunkedSse(text: string, chunkSize: number): Response {
  const bytes = new TextEncoder().encode(text);
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let offset = 0; offset < bytes.length; offset += chunkSize) {
        controller.enqueue(bytes.slice(offset, offset + chunkSize));
      }
      controller.close();
    },
  });
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

function rawSseResponse(text: string): Response {
  return new Response(text, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

function streamingSseText(
  text: string,
  chunkSize: number,
): { response: Response; wasCancelled: () => boolean } {
  const bytes = new TextEncoder().encode(text);
  let offset = 0;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.length) {
        controller.close();
        return;
      }
      controller.enqueue(bytes.slice(offset, offset + chunkSize));
      offset += chunkSize;
    },
    cancel() {
      cancelled = true;
    },
  });
  return {
    response: new Response(body, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    }),
    wasCancelled: () => cancelled,
  };
}

function ocrContent(frames: Array<{ frameIndex: number; text: string }>): string {
  return JSON.stringify({ frames });
}

const FIVE_FRAME_RESULTS = Array.from({ length: 5 }, (_, index) => ({
  frameIndex: index,
  text: `frame ${index}`,
}));

function fiveFrameDonePrefix(): string {
  return (
    `data: ${JSON.stringify({ choices: [{ delta: { content: ocrContent(FIVE_FRAME_RESULTS) } }] })}\n\n` +
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n` +
    'data: [DONE]\n\n'
  );
}

function fiveFrameInput() {
  return {
    sessionId: 's',
    frames: FIVE_FRAME_RESULTS.map((frame) => ({
      index: frame.frameIndex,
      jpeg: Uint8Array.from([frame.frameIndex]),
    })),
  };
}

function chunkedSseResponse(chunks: string[]): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(new TextEncoder().encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

function disconnectAfterSse(text: string): Response {
  const encoder = new TextEncoder();
  let sent = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!sent) {
        sent = true;
        controller.enqueue(encoder.encode(text));
        return;
      }
      controller.error(new Error('socket closed'));
    },
  });
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

function stallingSseFetch(text: string): typeof fetch {
  const encoder = new TextEncoder();
  return async (_input, init) => {
    const signal = init?.signal;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(text));
        const fail = () => {
          const error = new Error('aborted');
          error.name = 'AbortError';
          controller.error(error);
        };
        if (signal?.aborted) fail();
        else signal?.addEventListener('abort', fail, { once: true });
      },
    });
    return new Response(body, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });
  };
}

function parsedBody(call: FetchCall | undefined): OcrRequestBody {
  if (call === undefined) throw new Error('missing call');
  return JSON.parse(String(call.init.body)) as OcrRequestBody;
}

function config(fetchImpl: typeof fetch) {
  return { apiKey: 'go-key', model: 'test-model', fetchImpl };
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

function streamingBody(
  chunks: number,
  chunkSize: number,
): { response: Response; wasCancelled: () => boolean } {
  const encoder = new TextEncoder();
  let sent = 0;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent >= chunks) {
        controller.close();
        return;
      }
      sent += 1;
      controller.enqueue(encoder.encode('a'.repeat(chunkSize)));
    },
    cancel() {
      cancelled = true;
    },
  });
  return { response: new Response(body, { status: 200 }), wasCancelled: () => cancelled };
}

beforeEach(() => {
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('createOpenCodeGoOcrClient', () => {
  it('posts to the exact URL with the required headers and session id', async () => {
    const { fetchImpl, calls } = recordingFetch(async () =>
      completion(ocrContent([{ frameIndex: 0, text: 'hello' }])),
    );

    const result = await createOpenCodeGoOcrClient(config(fetchImpl))({
      sessionId: 'session-123',
      frames: [{ index: 0, jpeg: Uint8Array.from([1, 2, 3]) }],
    });

    expect(result).toEqual({
      ok: true,
      frames: [{ frameIndex: 0, text: 'hello' }],
    });
    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call?.url).toBe(OPENCODE_GO_COMPLETIONS_URL);
    expect(call?.init.method).toBe('POST');
    expect(call?.init.headers).toEqual({
      Authorization: 'Bearer go-key',
      'x-opencode-session': 'session-123',
      'User-Agent': 'magpie-backend/1.0',
      'Content-Type': 'application/json',
    });
  });

  it('assembles SSE deltas across byte boundaries and ignores comments and usage chunks', async () => {
    const content = ocrContent([{ frameIndex: 0, text: '你好' }]);
    const splitAt = Math.floor(content.length / 2);
    const text = [
      ': keepalive\r\n\r\n',
      `data: ${JSON.stringify({ choices: [{ delta: { role: 'assistant' } }] })}\r\n\r\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { content: content.slice(0, splitAt) } }] })}\r\n\r\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { content: content.slice(splitAt) } }] })}\r\n\r\n`,
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\r\n\r\n`,
      `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 } })}\r\n\r\n`,
      'data: [DONE]\r\n\r\n',
    ].join('');
    const { fetchImpl, calls } = recordingFetch(async () => byteChunkedSse(text, 7));

    const result = await createOpenCodeGoOcrClient(config(fetchImpl))({
      sessionId: 's',
      frames: [{ index: 0, jpeg: Uint8Array.from([1]) }],
    });

    expect(result).toEqual({
      ok: true,
      frames: [{ frameIndex: 0, text: '你好' }],
    });
    expect(calls).toHaveLength(1);
  });

  it('rejects malformed SSE data and error events', async () => {
    const malformed = recordingFetch(async () => sseResponse(['not-json']));
    const malformedResult = await createOpenCodeGoOcrClient(config(malformed.fetchImpl))({
      sessionId: 's',
      frames: [{ index: 0, jpeg: Uint8Array.from([1]) }],
    });
    expect(malformedResult).toMatchObject({
      ok: false,
      reason: 'ocr_failed',
      detail: 'malformed',
    });

    const auth = recordingFetch(async () =>
      sseResponse([JSON.stringify({ error: { message: 'MissingSessionID' } })]),
    );
    const authResult = await createOpenCodeGoOcrClient(config(auth.fetchImpl))({
      sessionId: 's',
      frames: [{ index: 0, jpeg: Uint8Array.from([1]) }],
    });
    expect(authResult).toMatchObject({ ok: false, reason: 'ocr_failed', detail: 'auth' });
  });

  it('maps a mid-stream socket failure to network', async () => {
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({ choices: [{ delta: { content: '{"frames":' } }] })}\n\n`,
          ),
        );
        controller.error(new Error('socket closed'));
      },
    });
    const { fetchImpl } = recordingFetch(async () => new Response(body, { status: 200 }));

    const result = await createOpenCodeGoOcrClient(config(fetchImpl))({
      sessionId: 's',
      frames: [{ index: 0, jpeg: Uint8Array.from([1]) }],
    });

    expect(result).toMatchObject({ ok: false, reason: 'ocr_failed', detail: 'network' });
  });

  it('maps a disconnect after [DONE] to network', async () => {
    const { fetchImpl } = recordingFetch(async () => disconnectAfterSse(fiveFrameDonePrefix()));

    const result = await createOpenCodeGoOcrClient(config(fetchImpl))(fiveFrameInput());

    expect(result).toMatchObject({ ok: false, reason: 'ocr_failed', detail: 'network' });
  });

  it('rejects a stream that ends without a finish reason or DONE marker', async () => {
    const { fetchImpl } = recordingFetch(async () =>
      sseResponse([
        JSON.stringify({
          choices: [{ delta: { content: ocrContent([{ frameIndex: 0, text: 'partial' }]) } }],
        }),
      ]),
    );

    const result = await createOpenCodeGoOcrClient(config(fetchImpl))({
      sessionId: 's',
      frames: [{ index: 0, jpeg: Uint8Array.from([1]) }],
    });

    expect(result).toMatchObject({ ok: false, reason: 'ocr_failed', detail: 'malformed' });
  });

  it('rejects a stream that ends after finish_reason without [DONE]', async () => {
    const { fetchImpl } = recordingFetch(async () =>
      sseResponse([
        JSON.stringify({
          choices: [{ delta: { content: ocrContent([{ frameIndex: 0, text: 'complete' }]) } }],
        }),
        JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] }),
      ]),
    );

    const result = await createOpenCodeGoOcrClient(config(fetchImpl))({
      sessionId: 's',
      frames: [{ index: 0, jpeg: Uint8Array.from([1]) }],
    });

    expect(result).toMatchObject({ ok: false, reason: 'ocr_failed', detail: 'malformed' });
  });

  it('rejects a [DONE] event that is not terminated by a blank line', async () => {
    const body =
      `data: ${JSON.stringify({
        choices: [{ delta: { content: ocrContent([{ frameIndex: 0, text: 'complete' }]) } }],
      })}\n\n` +
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n` +
      'data: [DONE]\n';
    const { fetchImpl } = recordingFetch(async () => rawSseResponse(body));

    const result = await createOpenCodeGoOcrClient(config(fetchImpl))({
      sessionId: 's',
      frames: [{ index: 0, jpeg: Uint8Array.from([1]) }],
    });

    expect(result).toMatchObject({ ok: false, reason: 'ocr_failed', detail: 'malformed' });
  });

  it('rejects a named SSE error event', async () => {
    const body =
      `data: ${JSON.stringify({
        choices: [{ delta: { content: ocrContent([{ frameIndex: 0, text: 'complete' }]) } }],
      })}\n\n` +
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n` +
      'event: error\ndata:\n\n' +
      'data: [DONE]\n\n';
    const { fetchImpl } = recordingFetch(async () => rawSseResponse(body));

    const result = await createOpenCodeGoOcrClient(config(fetchImpl))({
      sessionId: 's',
      frames: [{ index: 0, jpeg: Uint8Array.from([1]) }],
    });

    expect(result).toMatchObject({ ok: false, reason: 'ocr_failed', detail: 'malformed' });
  });

  it('rejects a named SSE error event after [DONE]', async () => {
    const body = fiveFrameDonePrefix() + 'event: error\ndata:\n\n';
    const { fetchImpl } = recordingFetch(async () => rawSseResponse(body));

    const result = await createOpenCodeGoOcrClient(config(fetchImpl))(fiveFrameInput());

    expect(result).toMatchObject({ ok: false, reason: 'ocr_failed', detail: 'malformed' });
  });

  it('rejects content deltas that only complete the JSON after [DONE]', async () => {
    const content = ocrContent(FIVE_FRAME_RESULTS);
    const body =
      `data: ${JSON.stringify({
        choices: [{ delta: { content: content.slice(0, -2) } }],
      })}\n\n` +
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n` +
      'data: [DONE]\n\n' +
      `data: ${JSON.stringify({
        choices: [{ delta: { content: content.slice(-2) } }],
      })}\n\n`;
    const { fetchImpl } = recordingFetch(async () => rawSseResponse(body));

    const result = await createOpenCodeGoOcrClient(config(fetchImpl))(fiveFrameInput());

    expect(result).toMatchObject({ ok: false, reason: 'ocr_failed', detail: 'malformed' });
  });

  it('rejects OCR content delivered entirely after [DONE]', async () => {
    const body =
      'data: [DONE]\n\n' +
      `data: ${JSON.stringify({
        choices: [{ delta: { content: ocrContent(FIVE_FRAME_RESULTS) } }],
      })}\n\n` +
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`;
    const { fetchImpl } = recordingFetch(async () => rawSseResponse(body));

    const result = await createOpenCodeGoOcrClient(config(fetchImpl))(fiveFrameInput());

    expect(result).toMatchObject({ ok: false, reason: 'ocr_failed', detail: 'malformed' });
  });

  it('accepts keepalive comments after [DONE]', async () => {
    const body = fiveFrameDonePrefix() + ': keepalive\n\n';
    const { fetchImpl } = recordingFetch(async () => rawSseResponse(body));

    const result = await createOpenCodeGoOcrClient(config(fetchImpl))(fiveFrameInput());

    expect(result).toEqual({
      ok: true,
      frames: FIVE_FRAME_RESULTS.map((frame) => ({
        frameIndex: frame.frameIndex,
        text: frame.text,
      })),
    });
  });

  it('builds ordered frame blocks in ascending index with base64 JPEG data URLs', async () => {
    const a = Uint8Array.from([0x0a]);
    const b = Uint8Array.from([0x0b]);
    const c = Uint8Array.from([0x0c]);
    const { fetchImpl, calls } = recordingFetch(async () =>
      completion(
        ocrContent([
          { frameIndex: 2, text: 'third' },
          { frameIndex: 0, text: 'first' },
          { frameIndex: 1, text: 'second' },
        ]),
      ),
    );

    const result = await createOpenCodeGoOcrClient(config(fetchImpl))({
      sessionId: 's',
      frames: [
        { index: 2, jpeg: c },
        { index: 0, jpeg: a },
        { index: 1, jpeg: b },
      ],
    });

    const body = parsedBody(calls[0]);
    expect(body.model).toBe('test-model');
    expect(body.stream).toBe(true);
    expect(body.stream_options).toEqual({ include_usage: true });
    expect(body.messages).toHaveLength(2);
    expect(body.messages[0]?.role).toBe('system');
    expect(body.messages[0]?.content).toBe(OCR_INSTRUCTION);

    const content = body.messages[1]?.content;
    if (!Array.isArray(content)) throw new Error('expected user content array');
    expect(content).toHaveLength(7);
    expect(content[0]).toMatchObject({ type: 'text', text: OCR_INSTRUCTION });
    expect(content[1]).toEqual({ type: 'text', text: 'Frame index: 0' });
    expect(content[3]).toEqual({ type: 'text', text: 'Frame index: 1' });
    expect(content[5]).toEqual({ type: 'text', text: 'Frame index: 2' });

    const imageUrls = content
      .filter((block) => block.type === 'image_url')
      .map((block) => (block as { image_url: { url: string } }).image_url.url);
    expect(imageUrls).toEqual([
      `data:image/jpeg;base64,${Buffer.from(a).toString('base64')}`,
      `data:image/jpeg;base64,${Buffer.from(b).toString('base64')}`,
      `data:image/jpeg;base64,${Buffer.from(c).toString('base64')}`,
    ]);

    expect(result).toEqual({
      ok: true,
      frames: [
        { frameIndex: 0, text: 'first' },
        { frameIndex: 1, text: 'second' },
        { frameIndex: 2, text: 'third' },
      ],
    });
  });

  it('sends the strict JSON Schema expected by response_format', async () => {
    const { fetchImpl, calls } = recordingFetch(async () =>
      completion(ocrContent([{ frameIndex: 0, text: '' }])),
    );

    await createOpenCodeGoOcrClient(config(fetchImpl))({
      sessionId: 's',
      frames: [{ index: 0, jpeg: Uint8Array.from([1]) }],
    });

    const format = parsedBody(calls[0]).response_format;
    expect(format.type).toBe('json_schema');
    expect(format.json_schema.name).toBe('magpie_frame_ocr');
    expect(format.json_schema.strict).toBe(true);
    expect(format.json_schema.schema.additionalProperties).toBe(false);
    expect(format.json_schema.schema.required).toEqual(['frames']);
    const items = format.json_schema.schema.properties.frames.items;
    expect(items.additionalProperties).toBe(false);
    expect(items.required).toEqual(['frameIndex', 'text']);
    expect(items.properties).toMatchObject({
      frameIndex: { type: 'integer', minimum: 0 },
      text: { type: 'string', maxLength: 2000 },
    });
  });

  it('maps a 400 MissingSessionID rejection to auth', async () => {
    const { fetchImpl, calls } = recordingFetch(
      async () => new Response(JSON.stringify({ error: 'MissingSessionID' }), { status: 400 }),
    );

    const result = await createOpenCodeGoOcrClient(config(fetchImpl))({
      sessionId: 's',
      frames: [{ index: 0, jpeg: Uint8Array.from([1]) }],
    });

    expect(result).toMatchObject({ ok: false, reason: 'ocr_failed', detail: 'auth' });
    expect(calls).toHaveLength(1);
  });

  it('maps auth and quota rejections to typed failures', async () => {
    const auth = recordingFetch(async () => new Response(null, { status: 401 }));
    const authResult = await createOpenCodeGoOcrClient(config(auth.fetchImpl))({
      sessionId: 's',
      frames: [{ index: 0, jpeg: Uint8Array.from([1]) }],
    });
    expect(authResult).toMatchObject({ ok: false, reason: 'ocr_failed', detail: 'auth' });
    expect(auth.calls).toHaveLength(1);

    const quota = recordingFetch(async () => new Response(null, { status: 429 }));
    const quotaResult = await createOpenCodeGoOcrClient(config(quota.fetchImpl))({
      sessionId: 's',
      frames: [{ index: 0, jpeg: Uint8Array.from([1]) }],
    });
    expect(quotaResult).toMatchObject({ ok: false, reason: 'ocr_failed', detail: 'quota' });
    expect(quota.calls).toHaveLength(1);
  });

  it('returns a typed timeout failure after the configured per-request timeout', async () => {
    const { fetchImpl, calls } = hangingFetch();

    const result = await createOpenCodeGoOcrClient(config(fetchImpl), { timeoutMs: 10 })({
      sessionId: 's',
      frames: [{ index: 0, jpeg: Uint8Array.from([1]) }],
    });

    expect(result).toMatchObject({ ok: false, reason: 'ocr_failed', detail: 'timeout' });
    expect(calls).toHaveLength(1);
  }, 1000);

  it('times out when the body stalls after [DONE]', async () => {
    const { fetchImpl, calls } = recordingFetch(stallingSseFetch(fiveFrameDonePrefix()));

    const result = await createOpenCodeGoOcrClient(config(fetchImpl), { timeoutMs: 10 })(
      fiveFrameInput(),
    );

    expect(result).toMatchObject({ ok: false, reason: 'ocr_failed', detail: 'timeout' });
    expect(calls).toHaveLength(1);
  }, 1000);

  it('aborts a response that exceeds the 256 KiB streaming cap', async () => {
    const stream = streamingBody(4, 100 * 1024);
    const { fetchImpl, calls } = recordingFetch(async () => stream.response);

    const result = await createOpenCodeGoOcrClient(config(fetchImpl))({
      sessionId: 's',
      frames: [{ index: 0, jpeg: Uint8Array.from([1]) }],
    });

    expect(result).toMatchObject({ ok: false, reason: 'ocr_failed', detail: 'malformed' });
    expect(stream.wasCancelled()).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it('counts complete comments and events toward the 256 KiB response cap', async () => {
    const frames = Array.from({ length: 5 }, (_, index) => ({
      frameIndex: index,
      text: `frame ${index}`,
    }));
    const comments = `: ${'x'.repeat(16 * 1024)}\n\n`.repeat(20);
    const body =
      comments +
      `data: ${JSON.stringify({ choices: [{ delta: { content: ocrContent(frames) } }] })}\n\n` +
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n` +
      'data: [DONE]\n\n';
    const stream = streamingSseText(body, 32 * 1024);
    const { fetchImpl, calls } = recordingFetch(async () => stream.response);

    expect(Buffer.byteLength(body)).toBeGreaterThan(256 * 1024);

    const result = await createOpenCodeGoOcrClient(config(fetchImpl))({
      sessionId: 's',
      frames: frames.map((frame) => ({
        index: frame.frameIndex,
        jpeg: Uint8Array.from([frame.frameIndex]),
      })),
    });

    expect(result).toMatchObject({ ok: false, reason: 'ocr_failed', detail: 'malformed' });
    expect(stream.wasCancelled()).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it('enforces the 256 KiB cap after [DONE] regardless of chunk boundaries', async () => {
    const prefix = fiveFrameDonePrefix();
    const tail = `: ${'x'.repeat(262_000)}\n\n`;
    const body = prefix + tail;

    expect(Buffer.byteLength(body)).toBeGreaterThan(256 * 1024);

    const single = chunkedSseResponse([body]);
    const singleClient = recordingFetch(async () => single);
    const singleResult = await createOpenCodeGoOcrClient(config(singleClient.fetchImpl))(
      fiveFrameInput(),
    );
    expect(singleResult).toMatchObject({ ok: false, reason: 'ocr_failed', detail: 'malformed' });

    const split = chunkedSseResponse([prefix, tail]);
    const splitClient = recordingFetch(async () => split);
    const splitResult = await createOpenCodeGoOcrClient(config(splitClient.fetchImpl))(
      fiveFrameInput(),
    );
    expect(splitResult).toMatchObject({ ok: false, reason: 'ocr_failed', detail: 'malformed' });
  });

  it('rejects refusals, truncation, fenced JSON, and trailing prose', async () => {
    const cases: Array<{ response: Response; detail: string }> = [
      { response: completion(ocrContent([]), 'refusal'), detail: 'refusal' },
      { response: completion(ocrContent([]), 'content_filter'), detail: 'refusal' },
      { response: completion(ocrContent([]), 'length'), detail: 'truncated' },
      {
        response: completion('```json\n{"frames":[]}\n```'),
        detail: 'malformed',
      },
      {
        response: completion('{"frames":[]}\nHere is the result.'),
        detail: 'malformed',
      },
      { response: completion('   '), detail: 'malformed' },
    ];

    for (const item of cases) {
      const { fetchImpl } = recordingFetch(async () => item.response);
      const result = await createOpenCodeGoOcrClient(config(fetchImpl))({
        sessionId: 's',
        frames: [{ index: 0, jpeg: Uint8Array.from([1]) }],
      });
      expect(result).toMatchObject({ ok: false, reason: 'ocr_failed', detail: item.detail });
    }
  });

  it('rejects missing, duplicate, and extra frame indices', async () => {
    const cases: Array<Array<{ frameIndex: number; text: string }>> = [
      [{ frameIndex: 0, text: 'only one' }],
      [
        { frameIndex: 0, text: 'first' },
        { frameIndex: 0, text: 'duplicate' },
      ],
      [
        { frameIndex: 0, text: 'first' },
        { frameIndex: 2, text: 'extra' },
      ],
    ];

    for (const frames of cases) {
      const { fetchImpl } = recordingFetch(async () => completion(ocrContent(frames)));
      const result = await createOpenCodeGoOcrClient(config(fetchImpl))({
        sessionId: 's',
        frames: [
          { index: 0, jpeg: Uint8Array.from([1]) },
          { index: 1, jpeg: Uint8Array.from([2]) },
        ],
      });
      expect(result).toMatchObject({ ok: false, reason: 'ocr_failed', detail: 'invalid_frames' });
    }
  });

  it('rejects oversized text and unknown frame keys', async () => {
    const oversized = recordingFetch(async () =>
      completion(ocrContent([{ frameIndex: 0, text: 'x'.repeat(2001) }])),
    );
    const oversizedResult = await createOpenCodeGoOcrClient(config(oversized.fetchImpl))({
      sessionId: 's',
      frames: [{ index: 0, jpeg: Uint8Array.from([1]) }],
    });
    expect(oversizedResult).toMatchObject({
      ok: false,
      reason: 'ocr_failed',
      detail: 'invalid_frames',
    });

    const extraKey = recordingFetch(async () =>
      completion('{"frames":[{"frameIndex":0,"text":"x","extra":true}]}'),
    );
    const extraKeyResult = await createOpenCodeGoOcrClient(config(extraKey.fetchImpl))({
      sessionId: 's',
      frames: [{ index: 0, jpeg: Uint8Array.from([1]) }],
    });
    expect(extraKeyResult).toMatchObject({
      ok: false,
      reason: 'ocr_failed',
      detail: 'invalid_frames',
    });
  });

  it('normalizes CRLF/CR to LF and trims exterior whitespace only', async () => {
    const { fetchImpl } = recordingFetch(async () =>
      completion(ocrContent([{ frameIndex: 0, text: '  a\r\nb\rc  ' }])),
    );

    const result = await createOpenCodeGoOcrClient(config(fetchImpl))({
      sessionId: 's',
      frames: [{ index: 0, jpeg: Uint8Array.from([1]) }],
    });

    expect(result).toEqual({
      ok: true,
      frames: [{ frameIndex: 0, text: 'a\nb\nc' }],
    });
  });

  it('accepts an empty string for a frame with no text', async () => {
    const { fetchImpl } = recordingFetch(async () =>
      completion(ocrContent([{ frameIndex: 0, text: '' }])),
    );

    const result = await createOpenCodeGoOcrClient(config(fetchImpl))({
      sessionId: 's',
      frames: [{ index: 0, jpeg: Uint8Array.from([1]) }],
    });

    expect(result).toEqual({ ok: true, frames: [{ frameIndex: 0, text: '' }] });
  });

  it('returns results by frame index rather than provider order', async () => {
    const { fetchImpl } = recordingFetch(async () =>
      completion(
        ocrContent([
          { frameIndex: 2, text: 'C' },
          { frameIndex: 0, text: 'A' },
          { frameIndex: 1, text: 'B' },
        ]),
      ),
    );

    const result = await createOpenCodeGoOcrClient(config(fetchImpl))({
      sessionId: 's',
      frames: [
        { index: 0, jpeg: Uint8Array.from([1]) },
        { index: 1, jpeg: Uint8Array.from([2]) },
        { index: 2, jpeg: Uint8Array.from([3]) },
      ],
    });

    expect(result).toEqual({
      ok: true,
      frames: [
        { frameIndex: 0, text: 'A' },
        { frameIndex: 1, text: 'B' },
        { frameIndex: 2, text: 'C' },
      ],
    });
  });
});
