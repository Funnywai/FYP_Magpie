import { lookup } from 'node:dns/promises';
import { request as httpsRequest, type RequestOptions } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { Readable } from 'node:stream';
import { checkServerIdentity } from 'node:tls';

import { createHttpClient } from '../http.js';
import {
  parseInstagramPostPage,
  type InstagramMediaType,
  type InstagramPostKind,
  type ParsedInstagramEmbed,
  type ParsedInstagramPostPage,
} from './instagram-parser.js';

export type { InstagramMediaType } from './instagram-parser.js';

export const INSTAGRAM_EMBED_HOST = 'www.instagram.com';
export const MAX_EMBED_REQUESTS = 3;
const EMBED_REQUEST_TIMEOUT_MS = 8_000;
const DNS_TIMEOUT_MS = 3_000;
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504]);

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
  resolve(): Promise<void>;
  /** Persist the caption, step, transcript status, and resolved marker in one write. */
  commit(caption: string, mediaType: InstagramMediaType): Promise<void>;
}

export interface InstagramEmbedRequest {
  embedUrl: string;
  postUrl: string;
  shortcode: string;
  budget: InstagramEmbedBudget;
  parse: (html: string) => ParsedInstagramEmbed;
}

export type InstagramEmbedResult =
  { kind: 'captured' } | { kind: 'failed'; reason: InstagramEmbedFailureReason };

export interface DnsAnswer {
  address: string;
  family: number;
}

export interface InstagramAddress {
  address: string;
  family: 4 | 6;
}

export type AddressResolver = (hostname: string) => Promise<readonly DnsAnswer[]>;

export interface PinnedTransportRequest {
  address: InstagramAddress;
  path: string;
  signal: AbortSignal;
}

export interface PinnedTransportResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Readable;
}

export type PinnedTransport = (request: PinnedTransportRequest) => Promise<PinnedTransportResponse>;

export interface InstagramEmbedDeps {
  resolveAddresses?: AddressResolver;
  transport?: PinnedTransport;
  sleep?: (ms: number) => Promise<void>;
  parsePost?: (html: string, shortcode: string, kind: InstagramPostKind) => ParsedInstagramPostPage;
}

const BLOCKED_V4 = new BlockList();
for (const network of [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.0.0.0/24',
  '192.0.2.0/24',
  '192.88.99.0/24',
  '192.168.0.0/16',
  '198.18.0.0/15',
  '198.51.100.0/24',
  '203.0.113.0/24',
  '224.0.0.0/4',
  '240.0.0.0/4',
  '255.255.255.255/32',
] as const) {
  const [address, prefix] = network.split('/');
  if (address !== undefined && prefix !== undefined) {
    BLOCKED_V4.addSubnet(address, Number(prefix), 'ipv4');
  }
}

const BLOCKED_V6 = new BlockList();
for (const network of [
  '2001::/23',
  '2001:db8::/32',
  '2002::/16',
  '3ffe::/16',
  '3fff::/20',
  'fc00::/7',
  'fe80::/10',
  'fec0::/10',
  'ff00::/8',
] as const) {
  const [address, prefix] = network.split('/');
  if (address !== undefined && prefix !== undefined) {
    BLOCKED_V6.addSubnet(address, Number(prefix), 'ipv6');
  }
}

const PUBLIC_V6 = new BlockList();
PUBLIC_V6.addSubnet('2000::', 3, 'ipv6');

/** Reject loopback, private, link-local, CGNAT, multicast, mapped, and special-use. */
export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !BLOCKED_V4.check(address, 'ipv4');
  if (family === 6) {
    if (address.toLowerCase().startsWith('::ffff:')) return false;
    if (!PUBLIC_V6.check(address, 'ipv6')) return false;
    return !BLOCKED_V6.check(address, 'ipv6');
  }
  return false;
}

type AddressSelection =
  { kind: 'ok'; address: InstagramAddress } | { kind: 'blocked' } | { kind: 'none' };

function selectAddress(answers: readonly DnsAnswer[]): AddressSelection {
  if (answers.length === 0) return { kind: 'none' };

  const validated: InstagramAddress[] = [];
  for (const answer of answers) {
    const family = isIP(answer.address);
    if (family !== 4 && family !== 6) return { kind: 'blocked' };
    if (answer.family !== family) return { kind: 'blocked' };
    if (!isPublicAddress(answer.address)) return { kind: 'blocked' };
    validated.push({ address: answer.address, family });
  }

  const chosen = validated.find((entry) => entry.family === 4) ?? validated[0];
  return chosen ? { kind: 'ok', address: chosen } : { kind: 'none' };
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function resolveWithDeadline(hostname: string): Promise<readonly DnsAnswer[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('DNS lookup timed out')), DNS_TIMEOUT_MS);
    timer.unref?.();
  });

  try {
    return await Promise.race([lookup(hostname, { all: true, verbatim: true }), deadline]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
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

function errorCode(error: unknown): string | null {
  if (typeof error !== 'object' || error === null || !('code' in error)) return null;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : null;
}

function isTlsFailure(error: unknown): boolean {
  const code = errorCode(error);
  if (
    code !== null &&
    /^(?:ERR_TLS_|ERR_SSL_|CERT_|DEPTH_|SELF_SIGNED_|UNABLE_TO_|HOSTNAME_MISMATCH)/.test(code)
  ) {
    return true;
  }
  return (
    error instanceof Error &&
    /certificate|self[- ]signed|altname|subject name|tls|ssl/i.test(error.message)
  );
}

/** Keep provider details out of the shared HTTP wrapper's logs. */
function sanitizeTransportError(error: unknown): Error {
  const sanitized = new Error('Embed request failed', { cause: error });
  const code = errorCode(error);
  if (code !== null) Object.assign(sanitized, { code });
  return sanitized;
}

/** Fixed headers only: no cookies, no proxy, no caller-controlled values. */
export function buildPinnedRequestOptions(
  address: InstagramAddress,
  path: string,
  signal: AbortSignal,
): RequestOptions {
  return {
    host: address.address,
    port: 443,
    method: 'GET',
    path,
    servername: INSTAGRAM_EMBED_HOST,
    headers: {
      host: INSTAGRAM_EMBED_HOST,
      accept: 'text/html,application/xhtml+xml',
      'accept-language': 'en-US,en;q=0.9',
      'user-agent': 'Mozilla/5.0 (compatible; Magpie/1.0)',
      connection: 'close',
    },
    agent: false,
    rejectUnauthorized: true,
    checkServerIdentity: (_hostname, cert) => checkServerIdentity(INSTAGRAM_EMBED_HOST, cert),
    signal,
  };
}

export function createNodePinnedTransport(): PinnedTransport {
  return (request) =>
    new Promise<PinnedTransportResponse>((resolve, reject) => {
      let settled = false;
      let incoming: Readable | null = null;
      let abort: (() => void) | null = null;

      const options = buildPinnedRequestOptions(request.address, request.path, request.signal);
      const req = httpsRequest(options, (response) => {
        settled = true;
        incoming = response;
        const cleanup = () => {
          if (abort) request.signal.removeEventListener('abort', abort);
        };
        response.once('close', cleanup);
        response.once('end', cleanup);
        resolve({
          status: response.statusCode ?? 0,
          headers: response.headers,
          body: response,
        });
      });

      abort = () => {
        const reason = request.signal.reason;
        const timedOut = reason instanceof Error && reason.message === 'HTTP timeout';
        const error = timedOut ? new EmbedTimeoutError() : new Error('Embed request aborted');
        incoming?.destroy(error);
        req.destroy(error);
      };

      if (request.signal.aborted) {
        abort();
      } else {
        request.signal.addEventListener('abort', abort, { once: true });
      }

      req.on('error', (error) => {
        if (settled) return;
        reject(error);
      });
      req.end();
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

    const response = await transport({ address, path: url.pathname, signal }).catch((error) => {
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
  }: InstagramEmbedRequest): Promise<InstagramEmbedResult> => {
    let target = canonicalTarget(embedUrl, shortcode);
    if (!target) return failed('embed_blocked');
    let postTarget: PostTarget | null = null;
    let mode: 'embed' | 'post' = 'embed';
    const visited = new Set<string>([target.path]);

    for (;;) {
      if (budget.used >= MAX_EMBED_REQUESTS) return failed('embed_budget_exhausted');

      let answers: readonly DnsAnswer[];
      try {
        answers = await resolveAddresses(INSTAGRAM_EMBED_HOST);
      } catch {
        return failed('embed_request_failed');
      }

      const selection = selectAddress(answers);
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
            return { kind: 'captured' };
          }

          const parsed = parse(html);
          if (parsed.caption === null && parsed.mediaType === null) {
            if (budget.used >= MAX_EMBED_REQUESTS) return failed('embed_budget_exhausted');
            if (postTarget === null) postTarget = canonicalPostTarget(postUrl, shortcode);
            if (postTarget === null) return failed('embed_blocked');
            clearTimeout(timer);
            await budget.resolve();
            target = postTarget;
            mode = 'post';
            continue;
          }
          if (parsed.caption === null) return failed('caption_missing');
          if (parsed.mediaType === null) return failed('embed_media_type_unsupported');
          await budget.commit(parsed.caption, parsed.mediaType);
          return { kind: 'captured' };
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
