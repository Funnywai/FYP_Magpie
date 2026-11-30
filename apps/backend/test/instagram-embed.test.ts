import { readFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import type { DetailedPeerCertificate } from 'node:tls';
import { checkServerIdentity } from 'node:tls';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  buildPinnedRequestOptions,
  createInstagramEmbedFetcher,
  isPublicAddress,
  type DnsAnswer,
  type InstagramEmbedBudget,
  type InstagramMediaType,
  type PinnedTransport,
  type PinnedTransportRequest,
  type PinnedTransportResponse,
} from '../src/capture/instagram-embed.js';

const PUBLIC_V4: DnsAnswer = { address: '93.184.216.34', family: 4 };
const PUBLIC_V6: DnsAnswer = { address: '2606:4700:4700::1111', family: 6 };
const EMBED_URL = 'https://www.instagram.com/reel/abc123/embed/captioned/';
const POST_URL = 'https://www.instagram.com/reel/abc123/';
const SHORTCODE = 'abc123';
const IMAGE_CAPTION = 'A real caption';

interface BudgetHarness {
  budget: InstagramEmbedBudget;
  events: string[];
  committed: Array<{ caption: string; mediaType: InstagramMediaType }>;
  resolved: Array<{ postPagePending?: boolean }>;
}

function makeBudget(events: string[], initial = 0): BudgetHarness {
  let used = initial;
  const committed: Array<{ caption: string; mediaType: InstagramMediaType }> = [];
  const resolved: Array<{ postPagePending?: boolean }> = [];
  return {
    events,
    committed,
    resolved,
    budget: {
      get used() {
        return used;
      },
      async reserve() {
        events.push('reserve');
        used += 1;
      },
      async resolve(options) {
        events.push('resolve');
        resolved.push(options ?? {});
      },
      async commit(caption, mediaType) {
        events.push(`commit:${mediaType}`);
        committed.push({ caption, mediaType });
      },
    },
  };
}

function htmlResponse(
  status: number,
  body = '',
  headers: Record<string, string> = {},
): PinnedTransportResponse {
  return {
    status,
    headers,
    body: Readable.from([Buffer.from(body)]),
  };
}

function sequenceTransport(
  events: string[],
  responses: Array<(request: PinnedTransportRequest) => PinnedTransportResponse>,
): PinnedTransport {
  let index = 0;
  return async (request) => {
    events.push(`send:${request.path}`);
    const handler = responses[index];
    index += 1;
    if (!handler) throw new Error('unexpected extra request');
    return handler(request);
  };
}

function publicDns(
  answers: readonly DnsAnswer[] = [PUBLIC_V4],
): () => Promise<readonly DnsAnswer[]> {
  return async () => answers;
}

function parser(caption: string | null, mediaType: InstagramMediaType | null = 'GraphImage') {
  return () => ({ mediaType, caption, ownerUsername: null, videoUrl: null });
}

function postParser(caption: string | null, mediaType: InstagramMediaType | null = 'GraphImage') {
  return () => ({ mediaType, caption, carousel: false, videoUrl: null });
}

function postFixture(name: string): string {
  return readFileSync(new URL(`./fixtures/instagram/${name}`, import.meta.url), 'utf8');
}

describe('reservation and send ordering', () => {
  it('reserves and awaits acknowledgement before the first GET, then commits', async () => {
    const events: string[] = [];
    const { budget, committed } = makeBudget(events);
    const transport = sequenceTransport(events, [() => htmlResponse(200, '<html>ok</html>')]);

    const fetchEmbed = createInstagramEmbedFetcher({
      resolveAddresses: publicDns(),
      transport,
      sleep: async () => undefined,
    });

    const result = await fetchEmbed({
      embedUrl: EMBED_URL,
      postUrl: POST_URL,
      shortcode: SHORTCODE,
      budget,
      parse: parser(IMAGE_CAPTION),
    });

    expect(result).toEqual({ kind: 'captured', mediaType: 'GraphImage', videoUrl: null });
    expect(events).toEqual(['reserve', 'send:/reel/abc123/embed/captioned/', 'commit:GraphImage']);
    expect(committed).toEqual([{ caption: IMAGE_CAPTION, mediaType: 'GraphImage' }]);
  });

  it('sends nothing when the reservation write fails', async () => {
    const events: string[] = [];
    const harness = makeBudget(events);
    const transport = sequenceTransport(events, [() => htmlResponse(200, '<html>ok</html>')]);

    const fetchEmbed = createInstagramEmbedFetcher({
      resolveAddresses: publicDns(),
      transport,
      sleep: async () => undefined,
    });

    await expect(
      fetchEmbed({
        embedUrl: EMBED_URL,
        postUrl: POST_URL,
        shortcode: SHORTCODE,
        budget: {
          get used() {
            return harness.budget.used;
          },
          reserve: async () => {
            throw new Error('checkpoint refused');
          },
          resolve: harness.budget.resolve,
          commit: harness.budget.commit,
        },
        parse: parser(IMAGE_CAPTION),
      }),
    ).rejects.toThrow('checkpoint refused');

    expect(events).toEqual([]);
  });

  it('propagates a commit failure instead of turning it into a retry', async () => {
    const events: string[] = [];
    const harness = makeBudget(events);
    const transport = sequenceTransport(events, [() => htmlResponse(200, '<html>ok</html>')]);

    const fetchEmbed = createInstagramEmbedFetcher({
      resolveAddresses: publicDns(),
      transport,
      sleep: async () => undefined,
    });

    await expect(
      fetchEmbed({
        embedUrl: EMBED_URL,
        postUrl: POST_URL,
        shortcode: SHORTCODE,
        budget: {
          get used() {
            return harness.budget.used;
          },
          reserve: harness.budget.reserve,
          resolve: harness.budget.resolve,
          commit: async () => {
            throw new Error('caption write failed');
          },
        },
        parse: parser(IMAGE_CAPTION),
      }),
    ).rejects.toThrow('caption write failed');

    expect(events).toEqual(['reserve', 'send:/reel/abc123/embed/captioned/']);
  });

  it('reserves one post-page GET after an all-null embed shell and commits its result', async () => {
    const events: string[] = [];
    const { budget, committed } = makeBudget(events);
    const transport = sequenceTransport(events, [
      () => htmlResponse(200, '<html>shell</html>'),
      () => htmlResponse(200, postFixture('post-reel.html')),
    ]);

    const fetchEmbed = createInstagramEmbedFetcher({
      resolveAddresses: publicDns(),
      transport,
      sleep: async () => undefined,
    });

    const result = await fetchEmbed({
      embedUrl: EMBED_URL,
      postUrl: POST_URL,
      shortcode: SHORTCODE,
      budget,
      parse: parser(null, null),
    });

    expect(result).toEqual({ kind: 'captured', mediaType: 'GraphVideo', videoUrl: null });
    expect(events).toEqual([
      'reserve',
      'send:/reel/abc123/embed/captioned/',
      'resolve',
      'reserve',
      'send:/reel/abc123/',
      'commit:GraphVideo',
    ]);
    expect(committed).toEqual([{ caption: 'Synthetic reel caption', mediaType: 'GraphVideo' }]);
    expect(budget.used).toBe(2);
  });

  it('normalizes a /reels/ post URL before the fallback GET', async () => {
    const events: string[] = [];
    const { budget } = makeBudget(events);
    const transport = sequenceTransport(events, [
      () => htmlResponse(200, '<html>shell</html>'),
      () => htmlResponse(200, postFixture('post-reel.html')),
    ]);

    const fetchEmbed = createInstagramEmbedFetcher({
      resolveAddresses: publicDns(),
      transport,
      sleep: async () => undefined,
    });

    const result = await fetchEmbed({
      embedUrl: EMBED_URL,
      postUrl: 'https://www.instagram.com/reels/abc123/',
      shortcode: SHORTCODE,
      budget,
      parse: parser(null, null),
    });

    expect(result).toEqual({ kind: 'captured', mediaType: 'GraphVideo', videoUrl: null });
    expect(events.filter((event) => event.startsWith('send:'))).toEqual([
      'send:/reel/abc123/embed/captioned/',
      'send:/reel/abc123/',
    ]);
  });
});

describe('retry budget', () => {
  it('retries retryable statuses with 200 ms and 400 ms backoff and shares one budget', async () => {
    const events: string[] = [];
    const sleeps: number[] = [];
    const { budget } = makeBudget(events);
    const transport = sequenceTransport(events, [
      () => htmlResponse(500),
      () => htmlResponse(502),
      () => htmlResponse(200, '<html>ok</html>'),
    ]);

    const fetchEmbed = createInstagramEmbedFetcher({
      resolveAddresses: publicDns(),
      transport,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    const result = await fetchEmbed({
      embedUrl: EMBED_URL,
      postUrl: POST_URL,
      shortcode: SHORTCODE,
      budget,
      parse: parser(IMAGE_CAPTION),
    });

    expect(result).toEqual({ kind: 'captured', mediaType: 'GraphImage', videoUrl: null });
    expect(budget.used).toBe(3);
    expect(sleeps).toEqual([200, 400]);
    expect(events.filter((event) => event === 'reserve')).toHaveLength(3);
  });

  it('never issues a fourth GET and reports the final observed failure', async () => {
    const events: string[] = [];
    const sleeps: number[] = [];
    const { budget } = makeBudget(events);
    const transport = sequenceTransport(events, [
      () => htmlResponse(503),
      () => htmlResponse(500),
      () => htmlResponse(504),
    ]);

    const fetchEmbed = createInstagramEmbedFetcher({
      resolveAddresses: publicDns(),
      transport,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    const result = await fetchEmbed({
      embedUrl: EMBED_URL,
      postUrl: POST_URL,
      shortcode: SHORTCODE,
      budget,
      parse: parser(IMAGE_CAPTION),
    });

    expect(result).toEqual({ kind: 'failed', reason: 'embed_request_failed' });
    expect(budget.used).toBe(3);
    expect(sleeps).toEqual([200, 400]);
    expect(events.filter((event) => event.startsWith('send:'))).toHaveLength(3);
  });

  it('does not retry a parser failure after a complete body', async () => {
    const events: string[] = [];
    const { budget } = makeBudget(events);
    const transport = sequenceTransport(events, [() => htmlResponse(200, '<html>ok</html>')]);

    const fetchEmbed = createInstagramEmbedFetcher({
      resolveAddresses: publicDns(),
      transport,
      sleep: async () => undefined,
    });

    const result = await fetchEmbed({
      embedUrl: EMBED_URL,
      postUrl: POST_URL,
      shortcode: SHORTCODE,
      budget,
      parse: parser(null),
    });

    expect(result).toEqual({ kind: 'failed', reason: 'caption_missing' });
    expect(events.filter((event) => event.startsWith('send:'))).toHaveLength(1);
    expect(budget.used).toBe(1);
  });

  it('does not retry a missing media type after a complete body', async () => {
    const events: string[] = [];
    const { budget } = makeBudget(events);
    const transport = sequenceTransport(events, [() => htmlResponse(200, '<html>ok</html>')]);

    const fetchEmbed = createInstagramEmbedFetcher({
      resolveAddresses: publicDns(),
      transport,
      sleep: async () => undefined,
    });

    const result = await fetchEmbed({
      embedUrl: EMBED_URL,
      postUrl: POST_URL,
      shortcode: SHORTCODE,
      budget,
      parse: parser(IMAGE_CAPTION, null),
    });

    expect(result).toEqual({ kind: 'failed', reason: 'embed_media_type_unsupported' });
    expect(events.filter((event) => event.startsWith('send:'))).toHaveLength(1);
  });

  it('does not start the post-page fallback when the embed shell used the last slot', async () => {
    const events: string[] = [];
    const { budget } = makeBudget(events, 2);
    const transport = sequenceTransport(events, [() => htmlResponse(200, '<html>shell</html>')]);
    let postParses = 0;

    const fetchEmbed = createInstagramEmbedFetcher({
      resolveAddresses: publicDns(),
      transport,
      sleep: async () => undefined,
      parsePost: () => {
        postParses += 1;
        return { caption: 'never', mediaType: 'GraphImage', carousel: false };
      },
    });

    const result = await fetchEmbed({
      embedUrl: EMBED_URL,
      postUrl: POST_URL,
      shortcode: SHORTCODE,
      budget,
      parse: parser(null, null),
    });

    expect(result).toEqual({ kind: 'failed', reason: 'embed_budget_exhausted' });
    expect(budget.used).toBe(3);
    expect(postParses).toBe(0);
    expect(events.filter((event) => event.startsWith('send:'))).toHaveLength(1);
  });

  it('requests the post page once and never retries its failure', async () => {
    const events: string[] = [];
    const { budget } = makeBudget(events);
    const transport = sequenceTransport(events, [
      () => htmlResponse(200, '<html>shell</html>'),
      () => htmlResponse(500),
    ]);

    const fetchEmbed = createInstagramEmbedFetcher({
      resolveAddresses: publicDns(),
      transport,
      sleep: async () => undefined,
    });

    const result = await fetchEmbed({
      embedUrl: EMBED_URL,
      postUrl: POST_URL,
      shortcode: SHORTCODE,
      budget,
      parse: parser(null, null),
    });

    expect(result).toEqual({ kind: 'failed', reason: 'embed_request_failed' });
    expect(budget.used).toBe(2);
    expect(events.filter((event) => event.startsWith('send:'))).toEqual([
      'send:/reel/abc123/embed/captioned/',
      'send:/reel/abc123/',
    ]);
    expect(events.filter((event) => event === 'resolve')).toHaveLength(1);
  });
});

describe('canonical destination', () => {
  it('rejects a plain primary embed URL as blocked before DNS or reservation', async () => {
    const events: string[] = [];
    const { budget } = makeBudget(events);
    const transport = sequenceTransport(events, [() => htmlResponse(200, '<html>ok</html>')]);
    let lookups = 0;

    const fetchEmbed = createInstagramEmbedFetcher({
      resolveAddresses: async () => {
        lookups += 1;
        return [PUBLIC_V4];
      },
      transport,
      sleep: async () => undefined,
    });

    const result = await fetchEmbed({
      embedUrl: 'https://www.instagram.com/reel/abc123/embed/',
      postUrl: POST_URL,
      shortcode: SHORTCODE,
      budget,
      parse: parser(IMAGE_CAPTION),
    });

    expect(result).toEqual({ kind: 'failed', reason: 'embed_blocked' });
    expect(lookups).toBe(0);
    expect(events).toEqual([]);
    expect(budget.used).toBe(0);
  });
});

describe('post-page fallback', () => {
  it.each([
    'https://evil.example/reel/abc123/',
    'http://www.instagram.com/reel/abc123/',
    'https://www.instagram.com:8443/reel/abc123/',
    'https://user@www.instagram.com/reel/abc123/',
    'https://www.instagram.com/reel/other999/',
    'https://www.instagram.com/explore/abc123/',
    'https://www.instagram.com/p/abc123/extra',
  ])('blocks invalid post target %s without a second request', async (postUrl) => {
    const events: string[] = [];
    const { budget } = makeBudget(events);
    const transport = sequenceTransport(events, [() => htmlResponse(200, '<html>shell</html>')]);
    let lookups = 0;
    let postParses = 0;

    const fetchEmbed = createInstagramEmbedFetcher({
      resolveAddresses: async () => {
        lookups += 1;
        return [PUBLIC_V4];
      },
      transport,
      sleep: async () => undefined,
      parsePost: () => {
        postParses += 1;
        return { caption: 'never', mediaType: 'GraphImage', carousel: false };
      },
    });

    const result = await fetchEmbed({
      embedUrl: EMBED_URL,
      postUrl,
      shortcode: SHORTCODE,
      budget,
      parse: parser(null, null),
    });

    expect(result).toEqual({ kind: 'failed', reason: 'embed_blocked' });
    expect(budget.used).toBe(1);
    expect(lookups).toBe(1);
    expect(postParses).toBe(0);
    expect(events.filter((event) => event.startsWith('send:'))).toHaveLength(1);
  });

  it('re-validates the post-page destination with a fresh DNS lookup and fails closed', async () => {
    const events: string[] = [];
    const { budget } = makeBudget(events);
    let lookups = 0;
    const transport = sequenceTransport(events, [() => htmlResponse(200, '<html>shell</html>')]);

    const fetchEmbed = createInstagramEmbedFetcher({
      resolveAddresses: async () => {
        lookups += 1;
        return lookups === 1 ? [PUBLIC_V4] : [PUBLIC_V4, { address: '127.0.0.1', family: 4 }];
      },
      transport,
      sleep: async () => undefined,
      parsePost: postParser('never', 'GraphImage'),
    });

    const result = await fetchEmbed({
      embedUrl: EMBED_URL,
      postUrl: POST_URL,
      shortcode: SHORTCODE,
      budget,
      parse: parser(null, null),
    });

    expect(result).toEqual({ kind: 'failed', reason: 'embed_blocked' });
    expect(lookups).toBe(2);
    expect(budget.used).toBe(1);
    expect(events.filter((event) => event.startsWith('send:'))).toHaveLength(1);
  });

  it('maps a carousel post page to unsupported_media_type', async () => {
    const events: string[] = [];
    const { budget } = makeBudget(events);
    const transport = sequenceTransport(events, [
      () => htmlResponse(200, '<html>shell</html>'),
      () => htmlResponse(200, postFixture('post-carousel.html')),
    ]);

    const fetchEmbed = createInstagramEmbedFetcher({
      resolveAddresses: publicDns(),
      transport,
      sleep: async () => undefined,
    });

    const result = await fetchEmbed({
      embedUrl: EMBED_URL,
      postUrl: 'https://www.instagram.com/p/abc123/',
      shortcode: SHORTCODE,
      budget,
      parse: parser(null, null),
    });

    expect(result).toEqual({ kind: 'failed', reason: 'unsupported_media_type' });
    expect(budget.used).toBe(2);
    expect(events.filter((event) => event.startsWith('send:'))).toEqual([
      'send:/reel/abc123/embed/captioned/',
      'send:/p/abc123/',
    ]);
  });

  it('fails a blank post-page caption as caption_missing', async () => {
    const events: string[] = [];
    const { budget } = makeBudget(events);
    const transport = sequenceTransport(events, [
      () => htmlResponse(200, '<html>shell</html>'),
      () => htmlResponse(200, postFixture('post-blank-caption.html')),
    ]);

    const fetchEmbed = createInstagramEmbedFetcher({
      resolveAddresses: publicDns(),
      transport,
      sleep: async () => undefined,
    });

    const result = await fetchEmbed({
      embedUrl: EMBED_URL,
      postUrl: 'https://www.instagram.com/p/abc123/',
      shortcode: SHORTCODE,
      budget,
      parse: parser(null, null),
    });

    expect(result).toEqual({ kind: 'failed', reason: 'caption_missing' });
    expect(budget.used).toBe(2);
  });
});

describe('redirects', () => {
  it('follows a same-shortcode embed redirect, strips query and fragment, and counts the hop', async () => {
    const events: string[] = [];
    const { budget } = makeBudget(events);
    const transport = sequenceTransport(events, [
      () =>
        htmlResponse(302, '', {
          location:
            'https://www.instagram.com/reels/abc123/embed/captioned/?rpxt=tracking#comments',
        }),
      () => htmlResponse(200, '<html>ok</html>'),
    ]);

    const fetchEmbed = createInstagramEmbedFetcher({
      resolveAddresses: publicDns(),
      transport,
      sleep: async () => undefined,
    });

    const result = await fetchEmbed({
      embedUrl: EMBED_URL,
      postUrl: POST_URL,
      shortcode: SHORTCODE,
      budget,
      parse: parser(IMAGE_CAPTION),
    });

    expect(result).toEqual({ kind: 'captured', mediaType: 'GraphImage', videoUrl: null });
    expect(events.filter((event) => event.startsWith('send:'))).toEqual([
      'send:/reel/abc123/embed/captioned/',
      'send:/reels/abc123/embed/captioned/',
    ]);
    expect(budget.used).toBe(2);
    expect(events.filter((event) => event === 'resolve')).toHaveLength(1);
  });

  it('follows a same-shortcode redirect that drops the captioned segment', async () => {
    const events: string[] = [];
    const { budget } = makeBudget(events);
    const transport = sequenceTransport(events, [
      () => htmlResponse(302, '', { location: '/p/abc123/embed/?igsh=tracking' }),
      () => htmlResponse(200, '<html>ok</html>'),
    ]);

    const fetchEmbed = createInstagramEmbedFetcher({
      resolveAddresses: publicDns(),
      transport,
      sleep: async () => undefined,
    });

    const result = await fetchEmbed({
      embedUrl: EMBED_URL,
      postUrl: POST_URL,
      shortcode: SHORTCODE,
      budget,
      parse: parser(IMAGE_CAPTION),
    });

    expect(result).toEqual({ kind: 'captured', mediaType: 'GraphImage', videoUrl: null });
    expect(events.filter((event) => event.startsWith('send:'))).toEqual([
      'send:/reel/abc123/embed/captioned/',
      'send:/p/abc123/embed/',
    ]);
    expect(budget.used).toBe(2);
  });

  it('stops a login redirect as unavailable without requesting it', async () => {
    const events: string[] = [];
    const { budget } = makeBudget(events);
    const transport = sequenceTransport(events, [
      () =>
        htmlResponse(302, '', { location: '/accounts/login/?next=/reel/abc123/embed/captioned/' }),
    ]);

    const fetchEmbed = createInstagramEmbedFetcher({
      resolveAddresses: publicDns(),
      transport,
      sleep: async () => undefined,
    });

    const result = await fetchEmbed({
      embedUrl: EMBED_URL,
      postUrl: POST_URL,
      shortcode: SHORTCODE,
      budget,
      parse: parser(IMAGE_CAPTION),
    });

    expect(result).toEqual({ kind: 'failed', reason: 'embed_unavailable' });
    expect(events.filter((event) => event.startsWith('send:'))).toHaveLength(1);
  });

  it('blocks an off-host or insecure redirect without resolving it', async () => {
    for (const location of [
      'https://evil.example/reel/abc123/embed/captioned/',
      'http://www.instagram.com/reel/abc123/embed/captioned/',
    ]) {
      const events: string[] = [];
      const { budget } = makeBudget(events);
      const transport = sequenceTransport(events, [() => htmlResponse(301, '', { location })]);
      let lookups = 0;

      const fetchEmbed = createInstagramEmbedFetcher({
        resolveAddresses: async () => {
          lookups += 1;
          return [PUBLIC_V4];
        },
        transport,
        sleep: async () => undefined,
      });

      const result = await fetchEmbed({
        embedUrl: EMBED_URL,
        postUrl: POST_URL,
        shortcode: SHORTCODE,
        budget,
        parse: parser(IMAGE_CAPTION),
      });

      expect(result).toEqual({ kind: 'failed', reason: 'embed_blocked' });
      expect(events.filter((event) => event.startsWith('send:'))).toHaveLength(1);
      expect(lookups).toBe(1);
    }
  });

  it('rejects a redirect loop and a different shortcode as unavailable', async () => {
    for (const location of [
      '/reel/abc123/embed/captioned/',
      '/reel/other999/embed/captioned/',
      '/p/other999/embed/captioned/',
    ]) {
      const events: string[] = [];
      const { budget } = makeBudget(events);
      const transport = sequenceTransport(events, [() => htmlResponse(307, '', { location })]);

      const fetchEmbed = createInstagramEmbedFetcher({
        resolveAddresses: publicDns(),
        transport,
        sleep: async () => undefined,
      });

      const result = await fetchEmbed({
        embedUrl: EMBED_URL,
        postUrl: POST_URL,
        shortcode: SHORTCODE,
        budget,
        parse: parser(IMAGE_CAPTION),
      });

      expect(result).toEqual({ kind: 'failed', reason: 'embed_unavailable' });
    }
  });

  it('re-validates the redirect destination with a fresh DNS lookup and fails closed', async () => {
    const events: string[] = [];
    const { budget } = makeBudget(events);
    let lookups = 0;
    const transport = sequenceTransport(events, [
      () => htmlResponse(302, '', { location: '/p/abc123/embed/captioned/' }),
    ]);

    const fetchEmbed = createInstagramEmbedFetcher({
      resolveAddresses: async () => {
        lookups += 1;
        return lookups === 1 ? [PUBLIC_V4] : [PUBLIC_V4, { address: '127.0.0.1', family: 4 }];
      },
      transport,
      sleep: async () => undefined,
    });

    const result = await fetchEmbed({
      embedUrl: EMBED_URL,
      postUrl: POST_URL,
      shortcode: SHORTCODE,
      budget,
      parse: parser(IMAGE_CAPTION),
    });

    expect(result).toEqual({ kind: 'failed', reason: 'embed_blocked' });
    expect(lookups).toBe(2);
    expect(events.filter((event) => event.startsWith('send:'))).toHaveLength(1);
    expect(budget.used).toBe(1);
  });

  it('reports budget exhaustion when a valid redirect cannot be followed', async () => {
    const events: string[] = [];
    const { budget } = makeBudget(events, 2);
    const transport = sequenceTransport(events, [
      () => htmlResponse(302, '', { location: '/p/abc123/embed/captioned/' }),
    ]);

    const fetchEmbed = createInstagramEmbedFetcher({
      resolveAddresses: publicDns(),
      transport,
      sleep: async () => undefined,
    });

    const result = await fetchEmbed({
      embedUrl: EMBED_URL,
      postUrl: POST_URL,
      shortcode: SHORTCODE,
      budget,
      parse: parser(IMAGE_CAPTION),
    });

    expect(result).toEqual({ kind: 'failed', reason: 'embed_budget_exhausted' });
    expect(budget.used).toBe(3);
    expect(events.filter((event) => event.startsWith('send:'))).toHaveLength(1);
  });
});

describe('destination safety', () => {
  it('fails closed before reserving when any resolved answer is non-public', async () => {
    const events: string[] = [];
    const { budget } = makeBudget(events);
    const transport = sequenceTransport(events, [() => htmlResponse(200, '<html>ok</html>')]);

    const fetchEmbed = createInstagramEmbedFetcher({
      resolveAddresses: publicDns([PUBLIC_V4, { address: '10.0.0.7', family: 4 }]),
      transport,
      sleep: async () => undefined,
    });

    const result = await fetchEmbed({
      embedUrl: EMBED_URL,
      postUrl: POST_URL,
      shortcode: SHORTCODE,
      budget,
      parse: parser(IMAGE_CAPTION),
    });

    expect(result).toEqual({ kind: 'failed', reason: 'embed_blocked' });
    expect(events).toEqual([]);
  });

  it('rejects malformed and mismatched DNS answers and an empty answer set', async () => {
    for (const answers of [
      [{ address: 'not-an-ip', family: 4 }],
      [{ address: '93.184.216.34', family: 6 }],
      [],
    ] satisfies DnsAnswer[][]) {
      const events: string[] = [];
      const { budget } = makeBudget(events);
      const transport = sequenceTransport(events, [() => htmlResponse(200, '<html>ok</html>')]);

      const fetchEmbed = createInstagramEmbedFetcher({
        resolveAddresses: publicDns(answers),
        transport,
        sleep: async () => undefined,
      });

      const result = await fetchEmbed({
        embedUrl: EMBED_URL,
        postUrl: POST_URL,
        shortcode: SHORTCODE,
        budget,
        parse: parser(IMAGE_CAPTION),
      });

      expect(result.kind).toBe('failed');
      expect(events).toEqual([]);
    }
  });

  it('prefers a validated IPv4 answer when both families are public', async () => {
    const events: string[] = [];
    const { budget } = makeBudget(events);
    let selected: string | null = null;
    const transport: PinnedTransport = async (request) => {
      selected = request.address.address;
      return htmlResponse(200, '<html>ok</html>');
    };

    const fetchEmbed = createInstagramEmbedFetcher({
      resolveAddresses: publicDns([PUBLIC_V6, PUBLIC_V4]),
      transport,
      sleep: async () => undefined,
    });

    const result = await fetchEmbed({
      embedUrl: EMBED_URL,
      postUrl: POST_URL,
      shortcode: SHORTCODE,
      budget,
      parse: parser(IMAGE_CAPTION),
    });

    expect(result).toEqual({ kind: 'captured', mediaType: 'GraphImage', videoUrl: null });
    expect(selected).toBe(PUBLIC_V4.address);
  });

  it.each([
    '0.0.0.0',
    '10.1.2.3',
    '100.64.0.1',
    '127.0.0.1',
    '169.254.169.254',
    '172.16.0.1',
    '192.0.2.1',
    '192.168.1.1',
    '198.18.0.1',
    '224.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    '::ffff:127.0.0.1',
    'fc00::1',
    'fe80::1',
    'ff02::1',
    '2001:db8::1',
    '2002::1',
  ])('classifies %s as non-public', (address) => {
    expect(isPublicAddress(address)).toBe(false);
  });

  it.each(['93.184.216.34', '8.8.8.8', '2606:4700:4700::1111', '2001:4860:4860::8888'])(
    'classifies public address %s as usable',
    (address) => {
      expect(isPublicAddress(address)).toBe(true);
    },
  );

  it('pins the literal address while keeping the Host, SNI, and certificate identity', () => {
    const options = buildPinnedRequestOptions(
      { address: PUBLIC_V4.address, family: 4 },
      '/reel/abc123/embed/captioned/',
      new AbortController().signal,
    );

    expect(options.host).toBe(PUBLIC_V4.address);
    expect(options.port).toBe(443);
    expect(options.servername).toBe('www.instagram.com');
    expect(options.agent).toBe(false);
    expect(options.rejectUnauthorized).toBe(true);
    expect(options.headers).toMatchObject({ host: 'www.instagram.com' });
    expect(options.path).toBe('/reel/abc123/embed/captioned/');

    const check = options.checkServerIdentity;
    expect(check).toBeTypeOf('function');
    const evil = {
      subject: { CN: 'evil.example' },
      subjectaltname: 'DNS:evil.example',
    } as unknown as DetailedPeerCertificate;
    const good = {
      subject: { CN: 'www.instagram.com' },
      subjectaltname: 'DNS:www.instagram.com',
    } as unknown as DetailedPeerCertificate;
    expect(check?.('93.184.216.34', evil)).toBeInstanceOf(Error);
    expect(check?.('93.184.216.34', good)).toBe(checkServerIdentity('www.instagram.com', good));
  });
});

describe('deadline and body handling', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('times out before headers and spends one slot per attempt', async () => {
    vi.useFakeTimers();
    const events: string[] = [];
    const { budget } = makeBudget(events);
    const transport: PinnedTransport = (request) =>
      new Promise((_, reject) => {
        events.push(`send:${request.path}`);
        const abort = () => reject(new Error('aborted'));
        if (request.signal.aborted) abort();
        else request.signal.addEventListener('abort', abort, { once: true });
      });

    const fetchEmbed = createInstagramEmbedFetcher({
      resolveAddresses: publicDns(),
      transport,
      sleep: async () => undefined,
    });

    const pending = fetchEmbed({
      embedUrl: EMBED_URL,
      postUrl: POST_URL,
      shortcode: SHORTCODE,
      budget,
      parse: parser(IMAGE_CAPTION),
    });

    await vi.advanceTimersByTimeAsync(8_000);
    await vi.advanceTimersByTimeAsync(8_000);
    await vi.advanceTimersByTimeAsync(8_000);

    await expect(pending).resolves.toEqual({ kind: 'failed', reason: 'embed_timeout' });
    expect(budget.used).toBe(3);
    expect(events.filter((event) => event.startsWith('send:'))).toHaveLength(3);
  });

  it('times out during a body read and closes the stream', async () => {
    vi.useFakeTimers();
    const events: string[] = [];
    const { budget } = makeBudget(events, 2);
    const body = new Readable({ read() {} });
    const transport: PinnedTransport = async (request) => {
      events.push(`send:${request.path}`);
      return {
        status: 200,
        headers: {},
        body,
      };
    };

    const fetchEmbed = createInstagramEmbedFetcher({
      resolveAddresses: publicDns(),
      transport,
      sleep: async () => undefined,
    });

    const pending = fetchEmbed({
      embedUrl: EMBED_URL,
      postUrl: POST_URL,
      shortcode: SHORTCODE,
      budget,
      parse: parser(IMAGE_CAPTION),
    });

    await vi.advanceTimersByTimeAsync(8_000);
    const result = await pending;

    expect(result).toEqual({ kind: 'failed', reason: 'embed_timeout' });
    expect(budget.used).toBe(3);
    expect(body.destroyed).toBe(true);
  });

  it('rejects a response larger than the 4 MiB in-memory cap without retrying', async () => {
    const events: string[] = [];
    const { budget } = makeBudget(events);
    const transport: PinnedTransport = async (request) => {
      events.push(`send:${request.path}`);
      return {
        status: 200,
        headers: {},
        body: Readable.from([Buffer.alloc(4 * 1024 * 1024 + 1, 0x61)]),
      };
    };

    const fetchEmbed = createInstagramEmbedFetcher({
      resolveAddresses: publicDns(),
      transport,
      sleep: async () => undefined,
    });

    const result = await fetchEmbed({
      embedUrl: EMBED_URL,
      postUrl: POST_URL,
      shortcode: SHORTCODE,
      budget,
      parse: parser(IMAGE_CAPTION),
    });

    expect(result).toEqual({ kind: 'failed', reason: 'embed_request_failed' });
    expect(budget.used).toBe(1);
    expect(events.filter((event) => event.startsWith('send:'))).toHaveLength(1);
  });

  it('maps a TLS certificate failure to blocked without retrying', async () => {
    const events: string[] = [];
    const { budget } = makeBudget(events);
    const transport: PinnedTransport = async (request) => {
      events.push(`send:${request.path}`);
      const error = Object.assign(new Error('certificate verify failed'), {
        code: 'DEPTH_ZERO_SELF_SIGNED_CERT',
      });
      throw error;
    };

    const fetchEmbed = createInstagramEmbedFetcher({
      resolveAddresses: publicDns(),
      transport,
      sleep: async () => undefined,
    });

    const result = await fetchEmbed({
      embedUrl: EMBED_URL,
      postUrl: POST_URL,
      shortcode: SHORTCODE,
      budget,
      parse: parser(IMAGE_CAPTION),
    });

    expect(result).toEqual({ kind: 'failed', reason: 'embed_blocked' });
    expect(budget.used).toBe(1);
    expect(events.filter((event) => event.startsWith('send:'))).toHaveLength(1);
  });
});

describe('transient media URL handoff', () => {
  it('carries an embed-parsed video URL only after the commit acknowledges', async () => {
    const events: string[] = [];
    const { budget } = makeBudget(events);
    const transport = sequenceTransport(events, [() => htmlResponse(200, '<html>ok</html>')]);

    const fetchEmbed = createInstagramEmbedFetcher({
      resolveAddresses: publicDns(),
      transport,
      sleep: async () => undefined,
    });

    const result = await fetchEmbed({
      embedUrl: EMBED_URL,
      postUrl: POST_URL,
      shortcode: SHORTCODE,
      budget,
      parse: () => ({
        mediaType: 'GraphVideo',
        caption: 'Reel',
        ownerUsername: null,
        videoUrl: 'https://scontent.cdninstagram.com/v/reel.mp4?efg=signed',
      }),
    });

    expect(result).toEqual({
      kind: 'captured',
      mediaType: 'GraphVideo',
      videoUrl: 'https://scontent.cdninstagram.com/v/reel.mp4?efg=signed',
    });
    expect(events).toEqual(['reserve', 'send:/reel/abc123/embed/captioned/', 'commit:GraphVideo']);
  });

  it('marks the resolved embed shell as post-page pending before the fallback GET', async () => {
    const events: string[] = [];
    const { budget, resolved } = makeBudget(events);
    const transport = sequenceTransport(events, [
      () => htmlResponse(200, '<html>shell</html>'),
      () => htmlResponse(200, postFixture('post-reel-url.html')),
    ]);

    const fetchEmbed = createInstagramEmbedFetcher({
      resolveAddresses: publicDns(),
      transport,
      sleep: async () => undefined,
    });

    const result = await fetchEmbed({
      embedUrl: EMBED_URL,
      postUrl: POST_URL,
      shortcode: SHORTCODE,
      budget,
      parse: parser(null, null),
    });

    expect(resolved).toEqual([{ postPagePending: true }]);
    expect(result).toEqual({
      kind: 'captured',
      mediaType: 'GraphVideo',
      videoUrl: 'https://scontent.cdninstagram.com/v/root.mp4?efg=signed%2Bvalue&oh=01',
    });
  });

  it('resumes directly in canonical post mode without sending the embed again', async () => {
    const events: string[] = [];
    const { budget } = makeBudget(events, 1);
    const transport = sequenceTransport(events, [
      () => htmlResponse(200, postFixture('post-reel.html')),
    ]);

    const fetchEmbed = createInstagramEmbedFetcher({
      resolveAddresses: publicDns(),
      transport,
      sleep: async () => undefined,
    });

    const result = await fetchEmbed({
      embedUrl: EMBED_URL,
      postUrl: POST_URL,
      shortcode: SHORTCODE,
      budget,
      parse: parser(null, null),
      startMode: 'post',
    });

    expect(result.kind).toBe('captured');
    expect(events).toEqual(['reserve', 'send:/reel/abc123/', 'commit:GraphVideo']);
  });

  it('does not send a resumed post-page request when the budget is already exhausted', async () => {
    const events: string[] = [];
    const { budget } = makeBudget(events, 3);
    const transport = sequenceTransport(events, []);

    const fetchEmbed = createInstagramEmbedFetcher({
      resolveAddresses: publicDns(),
      transport,
      sleep: async () => undefined,
    });

    const result = await fetchEmbed({
      embedUrl: EMBED_URL,
      postUrl: POST_URL,
      shortcode: SHORTCODE,
      budget,
      parse: parser(null, null),
      startMode: 'post',
    });

    expect(result).toEqual({ kind: 'failed', reason: 'embed_budget_exhausted' });
    expect(events).toEqual([]);
  });
});
