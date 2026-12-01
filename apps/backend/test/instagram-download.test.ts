import { randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  DOWNLOAD_DEADLINE_MS,
  MAX_MEDIA_BYTES,
  cleanupInstagramAttempt,
  downloadInstagramVideo,
  type InstagramDownloadDeps,
} from '../src/capture/instagram-download.js';
import {
  buildPinnedRequestOptions,
  type AddressResolver,
  type PinnedTransport,
  type PinnedTransportRequest,
} from '../src/capture/pinned-https.js';

const HOST = 'scontent.cdninstagram.com';
const PUBLIC_IP = '157.240.1.10';
const SIGNATURE = 'oh=SECRET_SIGNATURE&oe=DEADLINE&_nc_cat=1';
const MEDIA_PATH = '/v/t51.1234/abcdef.mp4';

let root: string;
let itemId: string;

function signedUrl(host: string = HOST): string {
  return `https://${host}${MEDIA_PATH}?${SIGNATURE}`;
}

function publicResolver(address = PUBLIC_IP): AddressResolver {
  return async () => [{ address, family: 4 }];
}

function attemptPath(): string {
  return path.join(root, itemId);
}

async function isMissing(target: string): Promise<boolean> {
  try {
    await lstat(target);
    return false;
  } catch {
    return true;
  }
}

function recordingTransport(response: {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Readable;
}): { transport: PinnedTransport; calls: PinnedTransportRequest[] } {
  const calls: PinnedTransportRequest[] = [];
  return {
    calls,
    transport: async (request) => {
      calls.push(request);
      return response;
    },
  };
}

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'magpie-download-'));
  itemId = randomUUID();
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

describe('download constants', () => {
  it('fixes the production deadline and cap', () => {
    expect(DOWNLOAD_DEADLINE_MS).toBe(60_000);
    expect(MAX_MEDIA_BYTES).toBe(200_000_000);
  });
});

describe('downloadInstagramVideo success', () => {
  it('preserves the signed path, pins the validated IP, and creates a private source file', async () => {
    const body = Readable.from([Buffer.from('video-bytes')]);
    const { transport, calls } = recordingTransport({
      status: 200,
      headers: { 'content-type': 'video/mp4' },
      body,
    });

    const result = await downloadInstagramVideo(
      { url: signedUrl(), itemId, tempRoot: root },
      { resolveAddresses: publicResolver(), transport },
    );

    expect(result.kind).toBe('downloaded');
    if (result.kind !== 'downloaded') return;

    expect(result.bytes).toBe(Buffer.byteLength('video-bytes'));
    expect(await readdir(result.directory)).toEqual(['source.video']);
    expect(path.basename(result.directory)).toBe(itemId);
    expect((await stat(result.directory)).mode & 0o777).toBe(0o700);
    expect((await stat(result.sourcePath)).mode & 0o777).toBe(0o600);

    const [call] = calls;
    if (call === undefined) throw new Error('transport was not called');
    expect(calls).toHaveLength(1);
    expect(call.address).toEqual({ address: PUBLIC_IP, family: 4 });
    expect(call.hostname).toBe(HOST);
    expect(call.path).toBe(`${MEDIA_PATH}?${SIGNATURE}`);
    expect(call.headers).toMatchObject({ 'accept-encoding': 'identity' });
    expect(call.headers).not.toHaveProperty('range');
    expect(call.headers).not.toHaveProperty('cookie');

    const options = buildPinnedRequestOptions(call);
    expect(options.host).toBe(PUBLIC_IP);
    expect(options.servername).toBe(HOST);
    expect(options.port).toBe(443);
    expect(options.headers).toMatchObject({ host: HOST });
  });

  it('accepts an fbcdn.net subdomain', async () => {
    const body = Readable.from([Buffer.from('x')]);
    const { transport } = recordingTransport({
      status: 200,
      headers: { 'content-type': 'video/mp4' },
      body,
    });

    const result = await downloadInstagramVideo(
      { url: signedUrl('scontent.xx.fbcdn.net'), itemId, tempRoot: root },
      { resolveAddresses: publicResolver(), transport },
    );

    expect(result.kind).toBe('downloaded');
  });
});

describe('downloadInstagramVideo URL rules', () => {
  it.each([
    ['non-https scheme', 'http://scontent.cdninstagram.com/v/x.mp4?a=1'],
    ['IP literal host', `https://${PUBLIC_IP}/v/x.mp4?a=1`],
    ['credentials', 'https://user:pass@scontent.cdninstagram.com/v/x.mp4?a=1'],
    ['foreign host', 'https://evil.test/v/x.mp4?a=1'],
    ['suffix trick', 'https://cdninstagram.com.evil.test/v/x.mp4?a=1'],
    ['non-default port', 'https://scontent.cdninstagram.com:8443/v/x.mp4?a=1'],
    ['fragment', 'https://scontent.cdninstagram.com/v/x.mp4?a=1#fragment'],
  ])('rejects %s as blocked', async (_label, url) => {
    const transport = vi.fn<PinnedTransport>();
    const result = await downloadInstagramVideo(
      { url, itemId, tempRoot: root },
      { resolveAddresses: publicResolver(), transport },
    );

    expect(result).toEqual({ kind: 'failed', reason: 'media_blocked' });
    expect(transport).not.toHaveBeenCalled();
  });

  it('rejects a URL with no signed query', async () => {
    const result = await downloadInstagramVideo(
      { url: `https://${HOST}/v/x.mp4`, itemId, tempRoot: root },
      { resolveAddresses: publicResolver(), transport: vi.fn<PinnedTransport>() },
    );

    expect(result).toEqual({ kind: 'failed', reason: 'media_invalid' });
  });

  it('rejects an invalid item id before touching the workspace', async () => {
    const result = await downloadInstagramVideo(
      { url: signedUrl(), itemId: 'not-a-uuid', tempRoot: root },
      { resolveAddresses: publicResolver(), transport: vi.fn<PinnedTransport>() },
    );

    expect(result).toEqual({ kind: 'failed', reason: 'media_invalid' });
    expect(await isMissing(path.join(root, 'not-a-uuid'))).toBe(true);
  });
});

describe('downloadInstagramVideo DNS pinning', () => {
  it('rejects a mixed public/non-public answer set', async () => {
    const transport = vi.fn<PinnedTransport>();
    const resolveAddresses: AddressResolver = async () => [
      { address: PUBLIC_IP, family: 4 },
      { address: '10.0.0.5', family: 4 },
    ];

    const result = await downloadInstagramVideo(
      { url: signedUrl(), itemId, tempRoot: root },
      { resolveAddresses, transport },
    );

    expect(result).toEqual({ kind: 'failed', reason: 'media_blocked' });
    expect(transport).not.toHaveBeenCalled();
    expect(await isMissing(attemptPath())).toBe(true);
  });

  it('rejects a malformed answer', async () => {
    const resolveAddresses: AddressResolver = async () => [{ address: 'not-an-ip', family: 4 }];

    const result = await downloadInstagramVideo(
      { url: signedUrl(), itemId, tempRoot: root },
      { resolveAddresses, transport: vi.fn<PinnedTransport>() },
    );

    expect(result).toEqual({ kind: 'failed', reason: 'media_blocked' });
  });
});

describe('downloadInstagramVideo response rules', () => {
  it('does not follow a redirect', async () => {
    const body = Readable.from([]);
    const { transport, calls } = recordingTransport({
      status: 302,
      headers: { location: 'https://evil.test/next', 'content-type': 'video/mp4' },
      body,
    });

    const result = await downloadInstagramVideo(
      { url: signedUrl(), itemId, tempRoot: root },
      { resolveAddresses: publicResolver(), transport },
    );

    expect(result).toEqual({ kind: 'failed', reason: 'media_unavailable' });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.path).toBe(`${MEDIA_PATH}?${SIGNATURE}`);
    expect(await isMissing(attemptPath())).toBe(true);
  });

  it('rejects a non-video media type', async () => {
    const { transport } = recordingTransport({
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
      body: Readable.from([Buffer.from('<html>')]),
    });

    const result = await downloadInstagramVideo(
      { url: signedUrl(), itemId, tempRoot: root },
      { resolveAddresses: publicResolver(), transport },
    );

    expect(result).toEqual({ kind: 'failed', reason: 'media_invalid' });
    expect(await isMissing(attemptPath())).toBe(true);
  });

  it('rejects a non-identity content-encoding', async () => {
    const { transport } = recordingTransport({
      status: 200,
      headers: { 'content-type': 'video/mp4', 'content-encoding': 'gzip' },
      body: Readable.from([Buffer.from('compressed')]),
    });

    const result = await downloadInstagramVideo(
      { url: signedUrl(), itemId, tempRoot: root },
      { resolveAddresses: publicResolver(), transport },
    );

    expect(result).toEqual({ kind: 'failed', reason: 'media_invalid' });
  });

  it('rejects a declared content-length over the cap', async () => {
    const { transport } = recordingTransport({
      status: 200,
      headers: {
        'content-type': 'video/mp4',
        'content-length': String(MAX_MEDIA_BYTES + 1),
      },
      body: Readable.from([Buffer.alloc(0)]),
    });

    const result = await downloadInstagramVideo(
      { url: signedUrl(), itemId, tempRoot: root },
      { resolveAddresses: publicResolver(), transport },
    );

    expect(result).toEqual({ kind: 'failed', reason: 'media_too_large' });
    expect(await isMissing(attemptPath())).toBe(true);
  });

  it('enforces the cap on streamed bytes without a declared length', async () => {
    const chunk = Buffer.alloc(64, 1);
    const { transport } = recordingTransport({
      status: 200,
      headers: { 'content-type': 'video/mp4' },
      body: Readable.from([chunk, chunk, chunk]),
    });

    const deps: InstagramDownloadDeps = {
      resolveAddresses: publicResolver(),
      transport,
      maxBytes: 128,
    };
    const result = await downloadInstagramVideo({ url: signedUrl(), itemId, tempRoot: root }, deps);

    expect(result).toEqual({ kind: 'failed', reason: 'media_too_large' });
    expect(await isMissing(attemptPath())).toBe(true);
  });
});

describe('downloadInstagramVideo cleanup failures', () => {
  it('keeps the original failure and reports the attempt when removal fails', async () => {
    const cleanup = vi.fn(async () => {
      throw new Error('rm denied');
    });
    const onCleanupPending = vi.fn();
    const { transport } = recordingTransport({
      status: 404,
      headers: {},
      body: Readable.from([]),
    });

    const result = await downloadInstagramVideo(
      { url: signedUrl(), itemId, tempRoot: root },
      {
        resolveAddresses: publicResolver(),
        transport,
        cleanup,
        onCleanupPending,
      },
    );

    expect(result).toEqual({ kind: 'failed', reason: 'media_unavailable' });
    expect(cleanup).toHaveBeenCalledWith(attemptPath());
    expect(onCleanupPending).toHaveBeenCalledWith(attemptPath());
    expect(await isMissing(attemptPath())).toBe(false);
  });
});

describe('downloadInstagramVideo deadline and cleanup', () => {
  it('aborts a body stalled after the headers', async () => {
    const stalled = new Readable({
      read() {
        // Never produces a chunk or an end event.
      },
    });
    const { transport } = recordingTransport({
      status: 200,
      headers: { 'content-type': 'video/mp4' },
      body: stalled,
    });

    const result = await downloadInstagramVideo(
      { url: signedUrl(), itemId, tempRoot: root },
      { resolveAddresses: publicResolver(), transport, deadlineMs: 30 },
    );

    expect(result).toEqual({ kind: 'failed', reason: 'media_timeout' });
    expect(await isMissing(attemptPath())).toBe(true);
  });

  it('removes a partial source file after a body failure', async () => {
    const failing = new Readable({
      read() {
        this.push(Buffer.from('partial'));
        this.destroy(new Error('socket reset with sensitive detail'));
      },
    });
    const { transport } = recordingTransport({
      status: 200,
      headers: { 'content-type': 'video/mp4' },
      body: failing,
    });

    const result = await downloadInstagramVideo(
      { url: signedUrl(), itemId, tempRoot: root },
      { resolveAddresses: publicResolver(), transport },
    );

    expect(result).toEqual({ kind: 'failed', reason: 'media_unavailable' });
    expect(await isMissing(attemptPath())).toBe(true);
  });

  it('cleanup helper removes an attempt directory with partial files', async () => {
    const directory = path.join(root, randomUUID());
    await mkdir(directory, { mode: 0o700 });
    await writeFile(path.join(directory, 'source.video'), 'partial');

    await cleanupInstagramAttempt(directory);

    expect(await isMissing(directory)).toBe(true);
  });

  it('fails closed when the attempt path is a symlink', async () => {
    const outside = await mkdtemp(path.join(os.tmpdir(), 'magpie-download-outside-'));
    try {
      await symlink(outside, path.join(root, itemId));

      const result = await downloadInstagramVideo(
        { url: signedUrl(), itemId, tempRoot: root },
        { resolveAddresses: publicResolver(), transport: vi.fn<PinnedTransport>() },
      );

      expect(result).toEqual({ kind: 'failed', reason: 'media_invalid' });
      expect((await stat(outside)).isDirectory()).toBe(true);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });
});

describe('downloadInstagramVideo logging', () => {
  it('never logs the signed path or query', async () => {
    const successBody = Readable.from([Buffer.from('ok')]);
    const success = recordingTransport({
      status: 200,
      headers: { 'content-type': 'video/mp4' },
      body: successBody,
    });
    await downloadInstagramVideo(
      { url: signedUrl(), itemId, tempRoot: root },
      { resolveAddresses: publicResolver(), transport: success.transport },
    );

    const failure = recordingTransport({
      status: 200,
      headers: { 'content-type': 'text/html' },
      body: Readable.from([Buffer.from('no')]),
    });
    await downloadInstagramVideo(
      { url: signedUrl(), itemId: randomUUID(), tempRoot: root },
      { resolveAddresses: publicResolver(), transport: failure.transport },
    );

    const logged = [...vi.mocked(console.info).mock.calls, ...vi.mocked(console.warn).mock.calls]
      .flat()
      .join(' ');

    expect(logged).not.toContain('SECRET_SIGNATURE');
    expect(logged).not.toContain('DEADLINE');
    expect(logged).not.toContain(MEDIA_PATH);
    expect(logged).not.toContain(HOST);
    expect(logged).not.toContain('sensitive detail');
  });
});
