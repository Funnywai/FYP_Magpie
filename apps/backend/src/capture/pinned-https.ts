import { lookup } from 'node:dns/promises';
import { request as httpsRequest, type RequestOptions } from 'node:https';
import { BlockList, isIP } from 'node:net';
import type { Readable } from 'node:stream';
import { checkServerIdentity } from 'node:tls';

/**
 * Shared security primitives for every outbound capture request.
 *
 * The model in one place:
 * - resolve the hostname ourselves, reject any malformed or non-public answer;
 * - connect to a validated IP literal, never letting the socket resolve again;
 * - keep the original hostname for the Host header, TLS SNI, and certificate
 *   validation;
 * - allow no proxies, cookies, redirects, decompression, or caller-invented
 *   headers beyond the fixed allowlist each call site supplies.
 *
 * Both the Part 3 HTML fetches and the Part 4 media download use these
 * primitives, so the allowlists and address checks cannot drift apart.
 */

const DNS_TIMEOUT_MS = 3_000;
const HTTPS_PORT = 443;

export interface DnsAnswer {
  address: string;
  family: number;
}

export interface PinnedAddress {
  address: string;
  family: 4 | 6;
}

export type AddressResolver = (hostname: string) => Promise<readonly DnsAnswer[]>;

export type PinnedAddressSelection =
  { kind: 'ok'; address: PinnedAddress } | { kind: 'blocked' } | { kind: 'none' };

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

/**
 * Validate every answer, then prefer an IPv4 address. A single malformed or
 * non-public answer rejects the whole hostname: a mixed answer set is the
 * signature of DNS rebinding.
 */
export function selectPinnedAddress(answers: readonly DnsAnswer[]): PinnedAddressSelection {
  if (answers.length === 0) return { kind: 'none' };

  const validated: PinnedAddress[] = [];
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

export class DnsTimeoutError extends Error {
  constructor(message = 'DNS lookup timed out') {
    super(message);
    this.name = 'DnsTimeoutError';
  }
}

const defaultResolver: AddressResolver = (hostname) =>
  lookup(hostname, { all: true, verbatim: true });

/** Resolve all answers with a hard deadline. The caller still validates them. */
export async function resolveWithDeadline(
  hostname: string,
  timeoutMs: number = DNS_TIMEOUT_MS,
  resolver: AddressResolver = defaultResolver,
): Promise<readonly DnsAnswer[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new DnsTimeoutError()), timeoutMs);
    timer.unref?.();
  });

  try {
    return await Promise.race([resolver(hostname), deadline]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export interface PinnedTransportRequest {
  /** Original URL hostname; used for Host, SNI, and certificate validation. */
  readonly hostname: string;
  /** The single validated IP the socket may connect to. */
  readonly address: PinnedAddress;
  /** Request path plus query. Never logged by this module. */
  readonly path: string;
  /** Fixed allowlist chosen by the call site; `host` is always overridden. */
  readonly headers: Readonly<Record<string, string>>;
  readonly signal: AbortSignal;
}

/**
 * Build https.request options that pin the socket to `address` while keeping
 * the URL hostname for the Host header, TLS servername, and certificate check.
 */
export function buildPinnedRequestOptions(input: PinnedTransportRequest): RequestOptions {
  return {
    host: input.address.address,
    port: HTTPS_PORT,
    method: 'GET',
    path: input.path,
    servername: input.hostname,
    headers: { ...input.headers, host: input.hostname },
    agent: false,
    rejectUnauthorized: true,
    checkServerIdentity: (_hostname, cert) => checkServerIdentity(input.hostname, cert),
    signal: input.signal,
  };
}

export interface PinnedTransportResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Readable;
}

export type PinnedTransport = (request: PinnedTransportRequest) => Promise<PinnedTransportResponse>;

export class PinnedRequestAbortedError extends Error {
  constructor(message = 'Pinned request aborted') {
    super(message);
    this.name = 'PinnedRequestAbortedError';
  }
}

export function errorCode(error: unknown): string | null {
  if (typeof error !== 'object' || error === null || !('code' in error)) return null;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : null;
}

export function isTlsFailure(error: unknown): boolean {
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

/** Keep provider details out of shared logs while preserving a machine code. */
export function sanitizeTransportError(error: unknown): Error {
  const sanitized = new Error('Pinned request failed', { cause: error });
  const code = errorCode(error);
  if (code !== null) Object.assign(sanitized, { code });
  return sanitized;
}

/** Node transport: one socket, one request, no retry and no redirect handling. */
export function createNodePinnedTransport(): PinnedTransport {
  return (request) =>
    new Promise<PinnedTransportResponse>((resolve, reject) => {
      let settled = false;
      let incoming: Readable | null = null;
      let abort: (() => void) | null = null;

      const options = buildPinnedRequestOptions(request);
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
        const error = reason instanceof Error ? reason : new PinnedRequestAbortedError();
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
