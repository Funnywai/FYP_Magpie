# Magpie — AI Content Retrieval App

A mobile app that captures short-form social media content and makes it searchable by meaning.

**Read [`docs/SPEC.md`](docs/SPEC.md) before implementing anything.** It is the source of truth for behaviour, data model, and API contracts. [`docs/Proposal.md`](docs/Proposal.md) is academic background only — SPEC wins on any conflict. [`docs/tech-stack.md`](docs/tech-stack.md) lists the tools and versions in use.

## Status

**Foundation + auth + capture pipeline + Part 4 media pipeline.** Monorepo structure, local Supabase schema (14 tables + RLS), pgTAP tests, CI, and shared types are in place. The Expo app has email/password auth, session persistence, and the real saved-item list. Home, Detail, and Share use the real API; Map and Itinerary still use local preview data. A single foreground tracker keeps known queued/processing items current across Library, Share, and Detail without manual refresh.

Part 3 Instagram caption capture is shipped; YouTube, Threads, and other platforms are not yet wired and end in `failed`/`capture_not_implemented`. `POST /api/capture` currently accepts JSON `{ url, submissionId? }`; file and screen-recording intake are planned. Part 4 adds the bounded Instagram transient-video path: caption → pinned CDN download → local ffprobe/ffmpeg → Deepgram Nova-3 ASR → one streamed OpenCode Go GLM-5.3-Flash OCR request for up to five frames → private `capture-media` Storage derivatives committed with the OCR checkpoint. The embed/post-page fetch remains capped at three HTTP requests (4 MiB per HTML body) per capture job; the separately bounded CDN video GET does not consume that budget. The deterministic local integration suites pass. The paid live reel gate is opt-in and requires the fixture URLs below; it is not run by default.

The 1 Dec 2026 provider-level run passed 10/10 streaming attempts on the dense Cantonese fixture with all five frames correct; this is not yet a full app acceptance. The earlier 30 Nov 2026 DeepSeek V4.1 Flash smoke test proved only the OpenCode Go API, image input, and structured output on one synthetic image. The shipping implementation also enforces strict five-frame coverage, schema validation, private media persistence, and worker checkpoints.

## Prerequisites

- **Node.js 22 (>= 22.13) — run `nvm use` before anything else.** The required version is in
  [`.nvmrc`](.nvmrc); `pnpm install` will **fail** if you are on an unsupported version.
  (pnpm 11 itself requires Node >= 22.13, so Node 20 will not work.)
- pnpm 11 (`corepack enable`)
- Docker (for the local Supabase stack)
- `ffmpeg` and `ffprobe` on `PATH` for the video path (the tests use them too)
- Backend-only provider keys: `DEEPGRAM_API_KEY`, `OPENCODE_GO_API_KEY`; see `apps/backend/.env.example`.
  Missing keys do not block caption-only or `GRAPHIMAGE` items; an applicable video ends in `needs_media`.

## Setup

```bash
nvm use            # switch to Node 22 (reads .nvmrc) — do this first
pnpm install
pnpm db:start      # start local Supabase (Docker)
pnpm db:reset      # apply migrations + seed
```

## Deployment: capture worker

The backend must run as exactly one instance. The capture queue is in-process;
`refreshProcessing` reclaims any processing row and bumps `updated_at`, so a second replica would
steal live claims, duplicate provider work, and share `os.tmpdir()/magpie/{itemId}`. Do not scale
horizontally until a DB lease/claim token ships.

> **Local development:** running the real worker locally may claim and terminalize queued rows in
> the shared local DB.

### Media storage and deletion

Instagram video and extracted audio exist only under `os.tmpdir()/magpie/{itemId}/` and are removed
before each attempt ends; stale directories are swept at startup. Only the thumbnail and up to five
480 px JPEG frames are uploaded to the private `capture-media` bucket, under
`<userId>/<itemId>/thumbnail.jpg` and `frame-00.jpg` … `frame-04.jpg`. The backend uses the service
role for uploads and removals.

The owner's authenticated session may only mint short-lived signed URLs for committed managed keys.
There is no signing endpoint, persisted signed URL, public bucket, direct download, listing, upload,
or overwrite policy. Deleting through `DELETE /api/items/:id` first proves ownership with the user
client, marks the manifest non-signable, removes the exact keys, confirms absence, and only then
deletes the guard and item atomically. A Storage or database failure returns the normal error
envelope and leaves a retryable deletion record; do not delete managed items with direct SQL.
Remove managed items through this flow before deleting an account.

## Common commands

| Command                                                   | Purpose                                          |
| --------------------------------------------------------- | ------------------------------------------------ |
| `pnpm typecheck`                                          | Build shared, then typecheck all packages        |
| `pnpm -r lint`                                            | Lint all packages                                |
| `pnpm -r test`                                            | Run unit tests                                   |
| `pnpm db:start`                                           | Start local Supabase                             |
| `pnpm exec supabase migration up --local --workdir infra` | Apply pending local migrations without resetting |
| `pnpm db:lint`                                            | Lint the database schema                         |
| `pnpm db:test`                                            | Run pgTAP RLS tests                              |
| `pnpm format`                                             | Format with Prettier                             |
| `pnpm --filter @magpie/backend build`                     | Build the backend                                |

### Opt-in integration and live suites

With loopback Supabase credentials in the untracked `apps/backend/.env`:

```bash
cd apps/backend
MAGPIE_DB_TEST=1 MAGPIE_IG_E2E=0 MAGPIE_IG_PART4_E2E=0 \
  node --env-file=.env ./node_modules/vitest/vitest.mjs run \
  test/capture-items.integration.test.ts test/capture-media.integration.test.ts
```

The Part 4 paid/live gate additionally requires `MAGPIE_IG_PART4_E2E=1`,
`MAGPIE_IG_NASA_REEL_URL`, `MAGPIE_IG_CANTONESE_REEL_URL`, `MAGPIE_IG_NASA_EXPECTED_OCR`, and
`MAGPIE_IG_CANTONESE_EXPECTED_ASR`, `OCR_MODEL`, plus both provider keys, `ffmpeg`/`ffprobe`, `python3` with
Pillow (used only to generate five synthetic OCR frames), and a confirmation that the account and
workspace permit the traffic. The suite fails rather than skips when a prerequisite is missing:

```bash
MAGPIE_DB_TEST=1 MAGPIE_IG_E2E=0 MAGPIE_IG_PART4_E2E=1 \
  node --env-file=.env ./node_modules/vitest/vitest.mjs run \
  test/capture-media.integration.test.ts -t 'live Instagram Part 4'
```

The existing Part 3 live caption suite remains available under `MAGPIE_IG_E2E=1` and explicitly
injects `MAGPIE_IG_MEDIA_POLICY=never`.

> `apps/backend` resolves `@magpie/shared` to `packages/shared/dist`, so that package must be
> built before typechecking. Use `pnpm typecheck` (which builds it first) rather than
> `pnpm -r typecheck`.

## Structure

```
apps/mobile     Expo app (auth, capture, library, detail)
apps/backend    Hono API (JWT auth, protected items, caption + Part 4 video capture)
packages/shared Shared types + zod schemas
infra/supabase  DB config, migrations, seed, pgTAP tests
```

Shared types live in `packages/shared` — define once, import on both sides.
