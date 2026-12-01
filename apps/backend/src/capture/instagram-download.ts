import { chmod, lstat, mkdir, open, rm } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { isIP } from 'node:net';
import path from 'node:path';
import type { Readable } from 'node:stream';

import { uuidSchema } from '@magpie/shared';

import {
  createNodePinnedTransport,
  isTlsFailure,
  resolveWithDeadline,
  selectPinnedAddress,
  type AddressResolver,
  type PinnedTransport,
  type PinnedTransportResponse,
} from './pinned-https.js';
import { defaultTempRoot } from './sweep-temp.js';

/** Overall budget from DNS resolution through the final disk write. */
export const DOWNLOAD_DEADLINE_MS = 60_000;

/** Hard cap on the transient video, declared or streamed. */
export const MAX_MEDIA_BYTES = 200_000_000;

export const SOURCE_VIDEO_FILENAME = 'source.video';

const ALLOWED_MEDIA_HOSTS = ['cdninstagram.com', 'fbcdn.net'] as const;

/** Fixed header allowlist: no Range, cookies, proxy, or caller values. */
const MEDIA_HEADERS = {
  accept: '*/*',
  'accept-encoding': 'identity',
  'user-agent': 'Mozilla/5.0 (compatible; Magpie/1.0)',
  connection: 'close',
} as const;

export type InstagramDownloadFailureReason =
  'media_blocked' | 'media_unavailable' | 'media_timeout' | 'media_too_large' | 'media_invalid';

export interface InstagramDownloadInput {
  url: string;
  itemId: string;
  tempRoot?: string;
}

export interface InstagramDownloadedMedia {
  kind: 'downloaded';
  directory: string;
  sourcePath: string;
  bytes: number;
}

export interface InstagramDownloadFailure {
  kind: 'failed';
  reason: InstagramDownloadFailureReason;
}

export type InstagramDownloadResult = InstagramDownloadedMedia | InstagramDownloadFailure;

export interface InstagramDownloadDeps {
  resolveAddresses?: AddressResolver;
  transport?: PinnedTransport;
  /** Test seam only; production uses DOWNLOAD_DEADLINE_MS. */
  deadlineMs?: number;
  /** Test seam only; production uses MAX_MEDIA_BYTES. */
  maxBytes?: number;
  /** Test seam only; production removes the attempt directory. */
  cleanup?: typeof cleanupInstagramAttempt;
  /** Called when a failed attempt cannot be removed and the worker must retry. */
  onCleanupPending?: (directory: string) => void;
}

class DownloadFailure extends Error {
  constructor(readonly reason: InstagramDownloadFailureReason) {
    super(reason);
    this.name = 'DownloadFailure';
  }
}

class WorkspaceSecurityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkspaceSecurityError';
  }
}

interface MediaTarget {
  hostname: string;
  /** Path plus signed query; never logged. */
  path: string;
}

type MediaUrlParse =
  { kind: 'ok'; target: MediaTarget } | { kind: 'blocked' } | { kind: 'invalid' };

function bareHostname(hostname: string): string {
  if (hostname.startsWith('[') && hostname.endsWith(']')) {
    return hostname.slice(1, -1);
  }
  return hostname;
}

function isIpLiteralHost(hostname: string): boolean {
  return isIP(bareHostname(hostname)) !== 0;
}

function isAllowedMediaHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return ALLOWED_MEDIA_HOSTS.some((base) => host === base || host.endsWith(`.${base}`));
}

function hasSignedQuery(url: URL): boolean {
  if (url.search.length < 2) return false;
  for (const [, value] of url.searchParams) {
    if (value.length > 0) return true;
  }
  return false;
}

function parseMediaUrl(raw: string): MediaUrlParse {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return { kind: 'blocked' };
  }

  if (parsed.protocol !== 'https:') return { kind: 'blocked' };
  if (parsed.username !== '' || parsed.password !== '') return { kind: 'blocked' };
  if (parsed.port !== '') return { kind: 'blocked' };
  if (parsed.hash !== '') return { kind: 'blocked' };

  const hostname = parsed.hostname;
  if (hostname === '' || isIpLiteralHost(hostname)) return { kind: 'blocked' };
  if (!isAllowedMediaHost(hostname)) return { kind: 'blocked' };

  if (parsed.pathname === '' || parsed.pathname === '/') return { kind: 'invalid' };
  if (!hasSignedQuery(parsed)) return { kind: 'invalid' };

  return {
    kind: 'ok',
    target: { hostname, path: `${parsed.pathname}${parsed.search}` },
  };
}

function isMissing(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT'
  );
}

async function ensureRoot(root: string): Promise<void> {
  if (!path.isAbsolute(root)) {
    throw new WorkspaceSecurityError('Temp root must be an absolute path');
  }

  let stat;
  let created = false;
  try {
    stat = await lstat(root);
  } catch (error) {
    if (!isMissing(error)) throw error;
    await mkdir(root, { recursive: true, mode: 0o700 });
    created = true;
    stat = await lstat(root);
  }

  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new WorkspaceSecurityError('Temp root must be a real directory');
  }
  if (created) await chmod(root, 0o700);
}

async function createAttemptDirectory(root: string, itemId: string): Promise<string> {
  await ensureRoot(root);

  const directory = path.join(root, itemId);
  if (path.dirname(directory) !== root) {
    throw new WorkspaceSecurityError('Attempt directory escaped the temp root');
  }

  let existing;
  try {
    existing = await lstat(directory);
  } catch (error) {
    if (!isMissing(error)) throw error;
  }

  if (existing !== undefined) {
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      throw new WorkspaceSecurityError('Attempt path is not a real directory');
    }
    // A real UUID directory here is a leftover from an interrupted run.
    await rm(directory, { recursive: true, force: true });
  }

  await mkdir(directory, { mode: 0o700 });
  await chmod(directory, 0o700);

  const created = await lstat(directory);
  if (created.isSymbolicLink() || !created.isDirectory()) {
    throw new WorkspaceSecurityError('Attempt path changed while being created');
  }
  return directory;
}

/** Remove one whole attempt directory; failures propagate to the caller. */
export async function cleanupInstagramAttempt(directory: string): Promise<void> {
  await rm(directory, { recursive: true, force: true });
}

interface AbortWaiter {
  promise: Promise<never>;
  dispose(): void;
}

function createAbortWaiter(signal: AbortSignal): AbortWaiter {
  let onAbort: (() => void) | undefined;
  const promise = new Promise<never>((_, reject) => {
    onAbort = () => reject(new DownloadFailure('media_timeout'));
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
  // The loser of a race must never surface as an unhandled rejection.
  promise.catch(() => undefined);
  return {
    promise,
    dispose: () => {
      if (onAbort !== undefined) signal.removeEventListener('abort', onAbort);
    },
  };
}

function toBuffer(value: unknown): Buffer {
  if (Buffer.isBuffer(value)) return value;
  if (typeof value === 'string') return Buffer.from(value);
  if (value instanceof Uint8Array) return Buffer.from(value);
  throw new DownloadFailure('media_invalid');
}

async function writeAll(handle: FileHandle, buffer: Buffer): Promise<void> {
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset, null);
    if (bytesWritten === 0) throw new DownloadFailure('media_invalid');
    offset += bytesWritten;
  }
}

async function streamToFile(
  body: Readable,
  sourcePath: string,
  signal: AbortSignal,
  maxBytes: number,
): Promise<number> {
  const handle = await open(sourcePath, 'wx', 0o600);
  await handle.chmod(0o600);

  const waiter = createAbortWaiter(signal);
  const iterator: AsyncIterator<unknown> = body[Symbol.asyncIterator]();
  let total = 0;

  try {
    for (;;) {
      const next = iterator.next();
      next.catch(() => undefined);
      const result = await Promise.race([next, waiter.promise]);
      if (result.done === true) break;

      const buffer = toBuffer(result.value);
      total += buffer.byteLength;
      if (total > maxBytes) throw new DownloadFailure('media_too_large');
      if (signal.aborted) throw new DownloadFailure('media_timeout');
      await writeAll(handle, buffer);
    }

    if (signal.aborted) throw new DownloadFailure('media_timeout');
    if (total === 0) throw new DownloadFailure('media_invalid');

    await handle.sync();
    if (signal.aborted) throw new DownloadFailure('media_timeout');
    return total;
  } catch (error) {
    // Stop the producer; the caller removes the partial file.
    body.destroy();
    throw error;
  } finally {
    waiter.dispose();
    await handle.close().catch(() => undefined);
  }
}

type ResponseHeaders = Readonly<Record<string, string | string[] | undefined>>;

function headerValue(headers: ResponseHeaders, name: string): string | null {
  const wanted = name.toLowerCase();
  for (const [key, raw] of Object.entries(headers)) {
    if (key.toLowerCase() !== wanted || raw === undefined) continue;
    const value = Array.isArray(raw) ? raw[0] : raw;
    return value ?? null;
  }
  return null;
}

const VIDEO_MEDIA_TYPE = /^video\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i;

function isVideoContentType(value: string | null): boolean {
  if (value === null) return false;
  const mediaType = value.split(';', 1)[0]?.trim() ?? '';
  return VIDEO_MEDIA_TYPE.test(mediaType);
}

function isIdentityEncoding(value: string | null): boolean {
  if (value === null) return true;
  return value.trim().toLowerCase() === 'identity';
}

function parseContentLength(value: string | null): number | null {
  if (value === null) return null;
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) throw new DownloadFailure('media_invalid');
  const length = Number(trimmed);
  if (!Number.isSafeInteger(length)) throw new DownloadFailure('media_invalid');
  return length;
}

function fail(reason: InstagramDownloadFailureReason): InstagramDownloadFailure {
  return { kind: 'failed', reason };
}

/**
 * Download one Instagram CDN video into a private attempt directory.
 *
 * The signed URL is used opaquely: only its path and query reach the pinned
 * transport, and no log line ever sees them. Every failure removes the
 * attempt directory before returning, so a partial file is never left behind.
 */
export async function downloadInstagramVideo(
  input: InstagramDownloadInput,
  deps: InstagramDownloadDeps = {},
): Promise<InstagramDownloadResult> {
  const parsed = parseMediaUrl(input.url);
  if (parsed.kind === 'blocked') return fail('media_blocked');
  if (parsed.kind === 'invalid') return fail('media_invalid');

  if (!uuidSchema.safeParse(input.itemId).success) return fail('media_invalid');

  const root = input.tempRoot ?? defaultTempRoot();
  if (!path.isAbsolute(root)) return fail('media_invalid');

  const deadlineMs = deps.deadlineMs ?? DOWNLOAD_DEADLINE_MS;
  const maxBytes = deps.maxBytes ?? MAX_MEDIA_BYTES;
  const transport = deps.transport ?? createNodePinnedTransport();
  const cleanupDirectory = deps.cleanup ?? cleanupInstagramAttempt;

  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new DownloadFailure('media_timeout')),
    deadlineMs,
  );
  timer.unref?.();

  let directory: string | null = null;
  let succeeded = false;
  let result: InstagramDownloadResult | null = null;
  let unexpected: unknown = null;

  try {
    result = await (async (): Promise<InstagramDownloadResult> => {
      const attemptDirectory = await createAttemptDirectory(root, input.itemId);
      directory = attemptDirectory;

      let answers;
      try {
        answers = await resolveWithDeadline(parsed.target.hostname, undefined, deps.resolveAddresses);
      } catch {
        if (controller.signal.aborted) throw new DownloadFailure('media_timeout');
        throw new DownloadFailure('media_unavailable');
      }

      const selection = selectPinnedAddress(answers);
      if (selection.kind === 'blocked') throw new DownloadFailure('media_blocked');
      if (selection.kind === 'none') throw new DownloadFailure('media_unavailable');

      if (controller.signal.aborted) throw new DownloadFailure('media_timeout');

      let response: PinnedTransportResponse;
      try {
        response = await transport({
          hostname: parsed.target.hostname,
          address: selection.address,
          path: parsed.target.path,
          headers: MEDIA_HEADERS,
          signal: controller.signal,
        });
      } catch (error) {
        if (controller.signal.aborted) throw new DownloadFailure('media_timeout');
        if (isTlsFailure(error)) throw new DownloadFailure('media_blocked');
        throw new DownloadFailure('media_unavailable');
      }

      if (response.status !== 200) {
        response.body.destroy();
        if (response.status === 408) throw new DownloadFailure('media_timeout');
        throw new DownloadFailure('media_unavailable');
      }

      if (!isIdentityEncoding(headerValue(response.headers, 'content-encoding'))) {
        response.body.destroy();
        throw new DownloadFailure('media_invalid');
      }

      if (!isVideoContentType(headerValue(response.headers, 'content-type'))) {
        response.body.destroy();
        throw new DownloadFailure('media_invalid');
      }

      try {
        const length = parseContentLength(headerValue(response.headers, 'content-length'));
        if (length !== null && length > maxBytes) {
          throw new DownloadFailure('media_too_large');
        }
      } catch (error) {
        response.body.destroy();
        throw error;
      }

      const sourcePath = path.join(attemptDirectory, SOURCE_VIDEO_FILENAME);
      let bytes: number;
      try {
        bytes = await streamToFile(response.body, sourcePath, controller.signal, maxBytes);
      } catch (error) {
        if (error instanceof DownloadFailure) throw error;
        if (controller.signal.aborted) throw new DownloadFailure('media_timeout');
        if (isTlsFailure(error)) throw new DownloadFailure('media_blocked');
        throw new DownloadFailure('media_unavailable');
      }

      succeeded = true;
      console.info('[instagram-download] downloaded');
      return { kind: 'downloaded', directory: attemptDirectory, sourcePath, bytes };
    })();
  } catch (error) {
    if (error instanceof DownloadFailure) {
      result = fail(error.reason);
      console.warn(`[instagram-download] failed: ${error.reason}`);
    } else if (error instanceof WorkspaceSecurityError) {
      result = fail('media_invalid');
      console.warn('[instagram-download] failed: media_invalid');
    } else {
      // Unexpected I/O or programming failure: never disguise it as media.
      unexpected = error;
    }
  } finally {
    clearTimeout(timer);
  }

  if (!succeeded && directory !== null) {
    try {
      await cleanupDirectory(directory);
    } catch {
      deps.onCleanupPending?.(directory);
      if (unexpected !== null) throw unexpected;
      return result ?? fail('media_unavailable');
    }
  }

  if (unexpected !== null) throw unexpected;
  if (result === null) throw new Error('Download finished without a result');
  return result;
}
