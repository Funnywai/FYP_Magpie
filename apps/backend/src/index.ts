/**
 * Single-instance deployment only. The backend must run as exactly one
 * instance: the capture queue is in-process and `refreshProcessing` reclaims any
 * processing row while bumping `updated_at`, so a second replica would steal
 * live claims, duplicate provider work, and share `os.tmpdir()/magpie/{itemId}`.
 * Do not scale horizontally until a DB lease/claim token ships.
 */
import { serve } from '@hono/node-server';

import {
  readAsrProviderConfig,
  readInstagramMediaPolicy,
  readOcrProviderConfig,
} from './ai/providers/config.js';
import { createApp } from './app.js';
import { initAuth, requireAuth } from './auth/require-auth.js';
import { createInstagramRunCapture } from './capture/instagram.js';
import { sweepTempRoot } from './capture/sweep-temp.js';
import { createCaptureWorker, defaultRunCapture } from './capture/worker.js';
import { createSupabaseCaptureStore } from './db/capture.js';
import { insertCaptureForUser } from './db/items.js';

// Fail fast on missing auth config instead of returning 401 for every request.
initAuth();

// Fail fast on unsupported capture/provider configuration. Keys stay optional:
// a missing key only matters when an applicable video job reaches that provider.
const mediaPolicy = readInstagramMediaPolicy();
readOcrProviderConfig();
readAsrProviderConfig();

// Fail fast if SUPABASE_SERVICE_ROLE_KEY is missing. The key is never logged.
const store = createSupabaseCaptureStore();
const instagramRunCapture = createInstagramRunCapture({ mediaPolicy });
const worker = createCaptureWorker({
  store,
  runCapture: (item, checkpoint) =>
    item.sourcePlatform === 'instagram'
      ? instagramRunCapture(item, checkpoint)
      : defaultRunCapture(item, checkpoint),
});

const port = Number(process.env.PORT ?? 8787);

// Recover temp directories left by a crashed run once, before the worker or the
// listener can start. A cleanup failure aborts boot rather than leaking the disk.
await sweepTempRoot();

worker.start();

const app = createApp({
  capture: {
    requireAuth,
    insertCapture: insertCaptureForUser,
    queue: worker,
  },
});

serve({ fetch: app.fetch, port }, (info) => {
  console.log(`backend listening on http://localhost:${info.port}`);
});
