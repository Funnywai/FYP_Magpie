import type { RequestOptions } from 'node:https';
import { Readable } from 'node:stream';

import { createHttpClient } from '../http.js';
import {
  buildPinnedRequestOptions as buildSharedPinnedRequestOptions,
  createNodePinnedTransport,
  isPublicAddress,
  isTlsFailure,
  resolveWithDeadline,
  sanitizeTransportError,
  selectPinnedAddress,
  type AddressResolver,
  type DnsAnswer,
  type PinnedAddress,
  type PinnedTransport,
} from './pinned-https.js';
import {
  parseInstagramPostPage,
  type InstagramMediaType,
  type InstagramPostKind,
  type ParsedInstagramEmbed,
  type ParsedInstagramPostPage,
} from './instagram-parser.js';

export type {
  DnsAnswer,
  PinnedTransport,
  PinnedTransportRequest,
  PinnedTransportResponse,
} from './pinned-https.js';
export { createNodePinnedTransport, isPublicAddress };

export type InstagramAddress = PinnedAddress;
export type { AddressResolver };

export type { InstagramMediaType } from './instagram-parser.js';

export const INSTAGRAM_EMBED_HOST = 'www.instagram.com';
export const MAX_EMBED_REQUESTS = 3;
const EMBED_REQUEST_TIMEOUT_MS = 8_000;
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504]);

const EMBED_REQUEST_HEADERS: Readonly<Record<string, string>> = {
  accept: 'text/html,application/xhtml+xml',
  'accept-language': 'en-US,en;q=0.9',
  'user-agent': 'Mozilla/5.0 (compatible; Magpie/1.0)',
  connection: 'close',
};

export type InstagramEmbedFailureReason =
  | 'embed_unavailable'
  | 'embed_timeout'
  | 'embed_request_failed'
  | 'embed_blocked'
  | 'embed_budget_exhausted'
  | 'caption_missing'
  | 'embed_media_type_unsupported'
  | 'unsupported_media_type';

export interface InstagramEmbedBudget {
  /** Durably reserved slots, never completed responses. */
  readonly used: number;
  /** Reserve one slot and persist the unresolved marker before any GET. */
  reserve(): Promise<void>;
  /** Record a known result without changing the counter. */
  resolve(options?: { postPagePending?: boolean }): Promise<void>;
  /** Persist the caption, step, transcript status, and resolved marker in one write. */
  commit(caption: string, mediaType: InstagramMediaType): Promise<void>;
}

export interface InstagramEmbedRequest {
  embedUrl: string;
  postUrl: string;
  shortcode: string;
  budget: InstagramEmbedBudget;
  parse: (html: string) => ParsedInstagramEmbed;
  /** Resume directly into the one canonical post-page request after a crash. */
  startMode?: 'embed' | 'post';
}

export type InstagramEmbedResult =
  | { kind: 'captured'; mediaType: InstagramMediaType; videoUrl: string | null }
  | { kind: 'failed'; reason: InstagramEmbedFailureReason };

export interface InstagramEmbedDeps {
  resolveAddresses?: AddressResolver;
  transport?: PinnedTransport;
  sleep?: (ms: number) => Promise<void>;
  parsePost?: (html: string, shortcode: string, kind: InstagramPostKind) => ParsedInstagramPostPage;
}

export function buildPinnedRequestOptions(
  address: InstagramAddress,
  path: string,
  signal: AbortSignal,
): RequestOptions {
  return buildSharedPinnedRequestOptions({
    hostname: INSTAGRAM_EMBED_HOST,
    address,
    path,
    headers: EMBED_REQUEST_HEADERS,
    signal,
  });
}

export class EmbedTimeoutError extends Error {
  constructor(message = 'Embed request timed out') {
    super(message);
    this.name = 'EmbedTimeoutError';
  }
}

class EmbedBodyTooLargeError extends Error {
  constructor(message = 'Embed response exceeded the body cap') {
    super(message);
    this.name = 'EmbedBodyTooLargeError';
  }
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function toHeaders(source: Record<string, string | string[] | undefined>): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const entry of value) headers.append(key, entry);
    } else {
      headers.set(key, value);
    }
  }
  return headers;
}

function createPinnedFetch(transport: PinnedTransport, address: InstagramAddress): typeof fetch {
  return async (input, init) => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw);
    const signal = init?.signal;
    if (!signal) throw new Error('Embed transport requires an abort signal');

    const response = await transport({
      hostname: INSTAGRAM_EMBED_HOST,
      address,
      path: url.pathname,
      headers: EMBED_REQUEST_HEADERS,
      signal,
    }).catch((error) => {
      throw sanitizeTransportError(error);
    });
    if (response.status === 204 || response.status === 205 || response.status === 304) {
      response.body.destroy();
      return new Response(null, { status: response.status, headers: toHeaders(response.headers) });
    }

    return new Response(Readable.toWeb(response.body), {
      status: response.status,
      headers: toHeaders(response.headers),
    });
  };
}

async function readCappedBody(response: Response, signal: AbortSignal): Promise<string> {
  if (response.body === null) return '';

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  const aborted = new Promise<never>((_, reject) => {
    const fail = () => reject(new EmbedTimeoutError());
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
      if (total > MAX_BODY_BYTES) throw new EmbedBodyTooLargeError();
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

async function discardBody(response: Response): Promise<void> {
  if (response.body === null) return;
  await response.body.cancel().catch(() => undefined);
}

interface EmbedTarget {
  url: string;
  path: string;
}

function canonicalTarget(embedUrl: string, shortcode: string): EmbedTarget | null {
  let parsed: URL;
  try {
    parsed = new URL(embedUrl);
  } catch {
    return null;
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.hostname !== INSTAGRAM_EMBED_HOST ||
    parsed.port !== '' ||
    parsed.username !== '' ||
    parsed.password !== ''
  ) {
    return null;
  }
  if (parsed.pathname !== `/reel/${shortcode}/embed/captioned/`) return null;
  return { url: `https://${INSTAGRAM_EMBED_HOST}${parsed.pathname}`, path: parsed.pathname };
}

interface PostTarget extends EmbedTarget {
  kind: InstagramPostKind;
}

const POST_PATH = /^\/(p|reel|reels)\/([^/]+)\/?$/;

function canonicalPostTarget(postUrl: string, shortcode: string): PostTarget | null {
  let parsed: URL;
  try {
    parsed = new URL(postUrl);
  } catch {
    return null;
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.hostname !== INSTAGRAM_EMBED_HOST ||
    parsed.port !== '' ||
    parsed.username !== '' ||
    parsed.password !== ''
  ) {
    return null;
  }

  const match = POST_PATH.exec(parsed.pathname);
  const kind = match?.[1];
  const targetShortcode = match?.[2];
  if (!kind || targetShortcode !== shortcode) return null;

  const postKind: InstagramPostKind = kind === 'p' ? 'p' : 'reel';
  const path = `/${postKind}/${shortcode}/`;
  return { url: `https://${INSTAGRAM_EMBED_HOST}${path}`, path, kind: postKind };
}

type RedirectResult =
  | { kind: 'ok'; target: EmbedTarget }
  | { kind: 'unavailable' }
  | { kind: 'blocked' }
  | { kind: 'loop' };

function isEmbedPath(path: string, shortcode: string): boolean {
  const match = /^\/(?:reel|reels|p)\/([^/]+)\/embed(?:\/captioned)?\/?$/.exec(path);
  return match?.[1] === shortcode;
}

function resolveRedirect(
  location: string | null,
  currentUrl: string,
  shortcode: string,
  visited: ReadonlySet<string>,
): RedirectResult {
  if (location === null) return { kind: 'unavailable' };

  let next: URL;
  try {
    next = new URL(location, currentUrl);
  } catch {
    return { kind: 'unavailable' };
  }

  if (
    next.protocol !== 'https:' ||
    next.hostname !== INSTAGRAM_EMBED_HOST ||
    next.port !== '' ||
    next.username !== '' ||
    next.password !== ''
  ) {
    return { kind: 'blocked' };
  }
  if (!isEmbedPath(next.pathname, shortcode)) return { kind: 'unavailable' };
  if (visited.has(next.pathname)) return { kind: 'loop' };

  return {
    kind: 'ok',
    target: {
      url: `https://${INSTAGRAM_EMBED_HOST}${next.pathname}`,
      path: next.pathname,
    },
  };
}

function backoffAfter(used: number): number {
  return used === 1 ? 200 : 400;
}

function failed(reason: InstagramEmbedFailureReason): InstagramEmbedResult {
  return { kind: 'failed', reason };
}

function statusFailure(status: number): InstagramEmbedFailureReason {
  if (status === 401 || status === 403 || status === 404 || status === 410) {
    return 'embed_unavailable';
  }
  if (status === 408) return 'embed_timeout';
  if (status >= 500) return 'embed_request_failed';
  return 'embed_unavailable';
}

/**
 * One logical fetch: at most three reserved GETs across embed retries and
 * redirect hops, plus one post-page fallback. Reservations and commits are
 * outside transport error handling, so a storage failure never becomes a
 * retryable Instagram response.
 */
export function createInstagramEmbedFetcher(deps: InstagramEmbedDeps = {}) {
  const resolveAddresses = deps.resolveAddresses ?? resolveWithDeadline;
  const transport = deps.transport ?? createNodePinnedTransport();
  const sleep = deps.sleep ?? wait;
  const parsePost = deps.parsePost ?? parseInstagramPostPage;

  return async ({
    embedUrl,
    postUrl,
    shortcode,
    budget,
    parse,
    startMode = 'embed',
  }: InstagramEmbedRequest): Promise<InstagramEmbedResult> => {
    let target = canonicalTarget(embedUrl, shortcode);
    if (!target) return failed('embed_blocked');
    let postTarget: PostTarget | null = null;
    let mode: 'embed' | 'post' = 'embed';
    if (startMode === 'post') {
      postTarget = canonicalPostTarget(postUrl, shortcode);
      if (postTarget === null) return failed('embed_blocked');
      target = postTarget;
      mode = 'post';
    }
    const visited = new Set<string>([target.path]);

    for (;;) {
      if (budget.used >= MAX_EMBED_REQUESTS) return failed('embed_budget_exhausted');

      let answers: readonly DnsAnswer[];
      try {
        answers = await resolveAddresses(INSTAGRAM_EMBED_HOST);
      } catch {
        return failed('embed_request_failed');
      }

      const selection = selectPinnedAddress(answers);
      if (selection.kind === 'blocked') return failed('embed_blocked');
      if (selection.kind === 'none') return failed('embed_request_failed');

      await budget.reserve();

      const deadline = new AbortController();
      const timer = setTimeout(
        () => deadline.abort(new EmbedTimeoutError()),
        EMBED_REQUEST_TIMEOUT_MS,
      );
      timer.unref?.();

      try {
        const client = createHttpClient({
          fetchImpl: createPinnedFetch(transport, selection.address),
          timeoutMs: EMBED_REQUEST_TIMEOUT_MS,
          retries: 0,
        });

        let response: Response;
        try {
          response = await client(target.url, { signal: deadline.signal });
        } catch (error) {
          const timedOut = deadline.signal.aborted;
          if (!timedOut && isTlsFailure(error)) return failed('embed_blocked');
          if (mode === 'post') {
            return failed(timedOut ? 'embed_timeout' : 'embed_request_failed');
          }
          if (budget.used < MAX_EMBED_REQUESTS) {
            clearTimeout(timer);
            await budget.resolve();
            await sleep(backoffAfter(budget.used));
            continue;
          }
          return failed(timedOut ? 'embed_timeout' : 'embed_request_failed');
        }

        if (REDIRECT_STATUS.has(response.status)) {
          await discardBody(response);
          if (mode === 'post') return failed('embed_unavailable');
          const location = response.headers.get('location');
          const redirect = resolveRedirect(location, target.url, shortcode, visited);
          if (redirect.kind === 'blocked') return failed('embed_blocked');
          if (redirect.kind === 'unavailable' || redirect.kind === 'loop') {
            return failed('embed_unavailable');
          }
          if (budget.used >= MAX_EMBED_REQUESTS) return failed('embed_budget_exhausted');
          clearTimeout(timer);
          await budget.resolve();
          visited.add(redirect.target.path);
          target = redirect.target;
          continue;
        }

        if (response.status === 200) {
          let html: string;
          try {
            html = await readCappedBody(response, deadline.signal);
          } catch (error) {
            if (error instanceof EmbedBodyTooLargeError) return failed('embed_request_failed');
            const timedOut = deadline.signal.aborted;
            if (!timedOut && isTlsFailure(error)) return failed('embed_blocked');
            if (mode === 'post') {
              return failed(timedOut ? 'embed_timeout' : 'embed_request_failed');
            }
            if (budget.used < MAX_EMBED_REQUESTS) {
              clearTimeout(timer);
              await budget.resolve();
              await sleep(backoffAfter(budget.used));
              continue;
            }
            return failed(timedOut ? 'embed_timeout' : 'embed_request_failed');
          }

          if (mode === 'post') {
            if (postTarget === null) return failed('embed_blocked');
            const parsed = parsePost(html, shortcode, postTarget.kind);
            if (parsed.carousel) return failed('unsupported_media_type');
            if (parsed.caption === null) return failed('caption_missing');
            if (parsed.mediaType === null) return failed('unsupported_media_type');
            await budget.commit(parsed.caption, parsed.mediaType);
            return {
              kind: 'captured',
              mediaType: parsed.mediaType,
              videoUrl: parsed.videoUrl,
            };
          }

          const parsed = parse(html);
          if (parsed.caption === null && parsed.mediaType === null) {
            if (budget.used >= MAX_EMBED_REQUESTS) return failed('embed_budget_exhausted');
            if (postTarget === null) postTarget = canonicalPostTarget(postUrl, shortcode);
            if (postTarget === null) return failed('embed_blocked');
            clearTimeout(timer);
            await budget.resolve({ postPagePending: true });
            target = postTarget;
            mode = 'post';
            continue;
          }
          if (parsed.caption === null) return failed('caption_missing');
          if (parsed.mediaType === null) return failed('embed_media_type_unsupported');
          await budget.commit(parsed.caption, parsed.mediaType);
          return {
            kind: 'captured',
            mediaType: parsed.mediaType,
            videoUrl: parsed.videoUrl,
          };
        }

        await discardBody(response);
        if (mode === 'post') return failed(statusFailure(response.status));
        if (RETRYABLE_STATUS.has(response.status)) {
          if (budget.used < MAX_EMBED_REQUESTS) {
            clearTimeout(timer);
            await budget.resolve();
            await sleep(backoffAfter(budget.used));
            continue;
          }
          return failed(response.status === 408 ? 'embed_timeout' : 'embed_request_failed');
        }
        return failed(statusFailure(response.status));
      } finally {
        clearTimeout(timer);
      }
    }
  };
}
