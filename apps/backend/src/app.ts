import type { HealthResponse } from '@magpie/shared';
import { Hono } from 'hono';

import { requireAuth } from './auth/require-auth.js';
import {
  deleteItemForUserWithMedia,
  getItemDetailForUser,
  insertCaptureForUser,
  listItemsForUser,
} from './db/items.js';
import { apiError } from './errors.js';
import { createCaptureRoutes, type CaptureDeps, type CaptureQueue } from './routes/capture.js';
import { createItemsRoutes, type ItemsDeps } from './routes/items.js';

export function registerErrorHandlers(app: Hono) {
  app.notFound((c) => c.json(apiError('NOT_FOUND', 'Route not found'), 404));
  app.onError((error, c) => {
    console.error('[app] unhandled error:', error instanceof Error ? error.message : error);
    return c.json(apiError('INTERNAL', 'Something went wrong'), 500);
  });
  return app;
}

/**
 * A queue that intentionally does nothing: the exported app is import-safe with
 * no environment, timers, DB calls, or worker. `index.ts` injects the real worker.
 */
const noopQueue: CaptureQueue = {
  reserve() {},
  release() {},
};

const defaultItemsDeps: ItemsDeps = {
  requireAuth,
  listItems: listItemsForUser,
  getItemDetail: getItemDetailForUser,
  deleteItem: deleteItemForUserWithMedia,
};

const defaultCaptureDeps: CaptureDeps = {
  requireAuth,
  insertCapture: insertCaptureForUser,
  queue: noopQueue,
};

export interface AppOptions {
  capture?: CaptureDeps;
  items?: ItemsDeps;
}

/** Build the HTTP app. Importing this module touches no environment or network. */
export function createApp(options: AppOptions = {}) {
  const app = registerErrorHandlers(new Hono());

  app.get('/api/health', (c) => {
    const body: HealthResponse = { status: 'ok' };
    return c.json(body);
  });

  app.route('/api/items', createItemsRoutes(options.items ?? defaultItemsDeps));
  app.route('/api/capture', createCaptureRoutes(options.capture ?? defaultCaptureDeps));

  return app;
}

export const app = createApp();
