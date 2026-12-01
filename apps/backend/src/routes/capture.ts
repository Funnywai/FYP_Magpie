import { randomUUID } from 'node:crypto';
import type { ServerResponse } from 'node:http';

import { captureRequestSchema, captureResponseSchema } from '@magpie/shared';
import { Hono, type MiddlewareHandler } from 'hono';

import type { AuthEnv } from '../auth/require-auth.js';
import { resolveSourcePlatform } from '../capture/source.js';
import type { CaptureInsertResult, NewCapture } from '../db/items.js';
import { apiError, mapUnknownDataApiError } from '../errors.js';

/** The real worker (Task 4) implements this; `release` also wakes the drain. */
export interface CaptureQueue {
  reserve(itemId: string): void;
  release(itemId: string): void;
}

export interface CaptureDeps {
  requireAuth: MiddlewareHandler<AuthEnv>;
  insertCapture: (userId: string, input: NewCapture) => Promise<CaptureInsertResult>;
  queue: CaptureQueue;
}

/** The @hono/node-server adapter exposes the raw response here. */
export interface CaptureBindings {
  outgoing?: ServerResponse;
}

type CaptureEnv = {
  Variables: AuthEnv['Variables'];
  Bindings: CaptureBindings;
};

const INVALID_URL = 'A valid HTTP or HTTPS URL is required';

function isJsonContentType(value: string | undefined): boolean {
  if (!value) return false;
  const mediaType = value.split(';')[0]?.trim() ?? '';
  return /^application\/(?:json|[^;/\s]+\+json)$/i.test(mediaType);
}

function once(fn: () => void): () => void {
  let called = false;
  return () => {
    if (called) return;
    called = true;
    fn();
  };
}

/**
 * Defer the release until the response is actually delivered. A caller that
 * disconnects (`close`) must not strand a committed row, so release on either
 * terminal event. An already-ended response gets the same deferred release.
 */
function releaseAfterResponse(outgoing: ServerResponse | undefined, release: () => void): void {
  if (!outgoing || outgoing.writableEnded || outgoing.destroyed) {
    setImmediate(release);
    return;
  }

  const onDone = () => {
    outgoing.off('finish', onDone);
    outgoing.off('close', onDone);
    release();
  };
  outgoing.once('finish', onDone);
  outgoing.once('close', onDone);
}

export function createCaptureRoutes(deps: CaptureDeps) {
  const routes = new Hono<CaptureEnv>();

  routes.use('*', deps.requireAuth);

  routes.post('/', async (c) => {
    if (!isJsonContentType(c.req.header('content-type'))) {
      return c.json(apiError('VALIDATION_FAILED', INVALID_URL), 400);
    }

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json(apiError('VALIDATION_FAILED', INVALID_URL), 400);
    }

    const parsed = captureRequestSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(apiError('VALIDATION_FAILED', INVALID_URL), 400);
    }

    const itemId = randomUUID();
    deps.queue.reserve(itemId);
    const release = once(() => deps.queue.release(itemId));

    let inserted: CaptureInsertResult;
    try {
      inserted = await deps.insertCapture(c.get('userId'), {
        id: itemId,
        sourceUrl: parsed.data.url,
        sourcePlatform: resolveSourcePlatform(parsed.data.url),
        submissionId: parsed.data.submissionId ?? randomUUID(),
      });
    } catch (error) {
      release();
      const mapped = mapUnknownDataApiError(error, 'capture');
      return c.json(mapped.body, mapped.status);
    }

    const releaseAfterDelivery = () => {
      // Only release the id this request reserved. A replay resolves to an
      // existing item whose reservation may still be held by the original
      // request; releasing it here would let the worker start before that
      // response finishes or closes. Releasing our own id still wakes the
      // queue, so the replay is picked up as soon as it is eligible.
      release();
    };

    try {
      const response = captureResponseSchema.parse({ itemId: inserted.itemId, status: 'queued' });
      const delivered = c.json(response, 202);
      releaseAfterResponse(c.env?.outgoing, releaseAfterDelivery);
      return delivered;
    } catch (error) {
      releaseAfterDelivery();
      throw error;
    }
  });

  return routes;
}
