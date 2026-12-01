# Magpie — Tech Stack

A snapshot of what Magpie is actually built with, as of 1 December 2026 (mid-term).
Versions reflect the installed, verified state unless marked planned.

> For behaviour and data model, see [`SPEC.md`](./SPEC.md). This file describes the _tooling_.

---

## In one sentence

A **pnpm monorepo**: React Native (Expo) mobile app + Hono (Node/TypeScript) backend +
Supabase (Postgres) database, with a single set of shared TypeScript types.

---

## Core stack

| Layer                | Technology            | Version                       | Role                                                                   |
| -------------------- | --------------------- | ----------------------------- | ---------------------------------------------------------------------- |
| **Mobile**           | React Native + Expo   | Expo `58.1.0` / RN `0.88.1`   | iOS / Android app                                                      |
|                      | React                 | `19.3.0`                      | UI framework                                                           |
| **Backend**          | Node.js + TypeScript  | Node `>= 22.13` / TS `~6.0.3` | Server runtime + language                                              |
|                      | Hono                  | `4.13.12`                     | REST API framework                                                     |
|                      | @hono/node-server     | `2.1.3`                       | Runs Hono on Node                                                      |
| **Media processing** | ffmpeg / ffprobe      | `9.1` (installed)             | Audio extraction + scene-based frame sampling; frame/thumbnail probing |
| **Database**         | PostgreSQL (Supabase) | PG `17`                       | Primary datastore                                                      |
|                      | pgvector              | built-in                      | Vector similarity search (semantic search)                             |
|                      | Supabase RLS          | —                             | Row-Level Security (per-user isolation; scoped collection roles)       |
| **Shared**           | zod                   | `4.6.5`                       | Runtime schema validation                                              |
| **Language**         | TypeScript            | `~6.0.3` (strict, no `any`)   | Whole project                                                          |

---

## Tooling

| Tool           | Version               | Purpose                               |
| -------------- | --------------------- | ------------------------------------- |
| **pnpm**       | `11.3.0`              | Package manager + workspace           |
| Node           | `22 LTS` (`.nvmrc`)   | Runtime (pnpm 11 requires `>= 22.13`) |
| ESLint         | `9.39.5`              | Linting (flat config)                 |
| Prettier       | `3.9.9`               | Formatting                            |
| Vitest         | `3.2.7`               | Unit tests                            |
| pgTAP          | bundled with Supabase | RLS policy tests                      |
| Supabase CLI   | `2.119.0`             | Local database + migrations           |
| Docker         | —                     | Runs the local Supabase stack         |
| GitHub Actions | —                     | CI (typecheck, lint, test, RLS tests) |

---

## Current state (1 Dec 2026)

- Foundation: monorepo, CI, shared types, 14-table Supabase schema + RLS, pgTAP tests.
- Collections: membership roles (`viewer` | `editor`) and their RLS policies are in place; no collections API or UI yet.
- Mobile: Expo UI shell + email/password auth; Home, Detail, and Share use the real saved-item/capture API; Map and Itinerary still use local preview data.
- Backend: `GET /api/health`, protected item routes (JWKS auth + RLS), deterministic Instagram Part 3 caption capture, and the Part 4 Instagram transient-video pipeline (download → ffprobe/ffmpeg → Deepgram ASR → OpenCode Go OCR → private Storage derivatives). Other platforms are not wired yet.
- OCR/ASR are wired through `apps/backend/src/ai/providers`; missing keys or ffmpeg on an applicable video produce sanitized `needs_media`, never a secret-bearing reason. `never` and `GraphImage` need no provider keys.
- OCR persistence (private Supabase Storage bucket + sign-only owner RLS + frames/thumbnail + `media_assets.ocr_text`) is implemented. The thumbnail and up to five 480 px JPEG frames are committed with the OCR checkpoint; the original video/audio never persist.
- Gemini remains the intended provider when regional access allows, but is not currently wired. Embeddings are not implemented; the provider is decided in Step 5.
- App-wide foreground capture tracking updates the Library, Share, and Detail views without manual refresh; backgrounding stops polling and aborts reads.
- Next: representation and semantic search (Step 5); the paid live Instagram Part 4 gate is opt-in and requires fixture URLs.

## Implementation notes (1 Dec 2026)

| Area                             | Current behaviour                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Outbound HTTP                    | One wrapper (`apps/backend/src/http.ts`): a default 10 s timeout per attempt and up to 2 retries with exponential backoff for eligible `GET`/`HEAD` failures. The timeout and caller abort stay active while the response body is read, so a stalled body still fails. The Instagram media downloader is the documented exception: it uses the pinned HTTPS transport directly for IP pinning, no redirects, and no decompression.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Auth failures                    | A missing, malformed, invalid, or expired token returns `401 UNAUTHENTICATED`. A JWKS timeout, connection failure, or non-200 response returns `503 INTERNAL` with "Authentication temporarily unavailable". Missing auth config fails the process at boot.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Mobile session                   | On `401` the app tries to refresh once. If refresh succeeds but the retried request still returns `401`, the app signs out locally if the same user is still signed in. A `503` neither triggers a session refresh nor clears the session.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Saved-item list                  | `GET /api/items` returns up to 20 items, newest first, plus `hasMore`, decided by a 21st probe row; `nextCursor` stays `null`. Cursor pagination and the search/filter API are not shipped.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Capture intake                   | `POST /api/capture` accepts JSON `{ url, submissionId? }`; the unique `(user_id, submission_id)` makes a replay resolve to the same item. File/screen-recording upload is not implemented. Capture runners exist only for Instagram; other platforms return `failed`/`capture_not_implemented`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Home list states                 | Skeletons while the first result is pending; a first-load failure shows an error with retry; empty appears only after a known empty result. A failed refresh keeps the last successful rows and shows a stale-data banner. The UI notes when older items are not loaded.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Capture tracking                 | A single app-wide tracker reads every known queued/processing item about every 2 s while the app is active. Backgrounding stops polling and aborts in-flight reads; returning to the foreground reloads the list once and resumes. Closing Share does not stop tracking. Library rows and an open Detail update without manual refresh; read failures back off, and a 404 stops tracking that item and reloads the list. Detail offers a manual status read only when tracking is unavailable or has failed.                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Item status copy                 | `failed` and `needs_media` cards render the stored `status_reason` (localized fallback when absent) plus a next step. `done` never renders failure copy.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| OCR / vision / structured output | Wired for Part 4. OpenCode Go via `POST https://opencode.ai/inference/go/openai/v1/chat/completions`, with the model selected by `OCR_MODEL` (current local config: `glm-5.3-flash`). Env: `OCR_PROVIDER=opencode-go`, `OCR_MODEL`, `OPENCODE_GO_API_KEY` (backend only). One streamed POST per item with at most five frames (`stream: true`, `stream_options.include_usage`); `x-opencode-session` is the item id, `User-Agent: magpie-backend/1.0`, strict `json_schema` response (`magpie_frame_ocr`), 90 s timeout, 256 KiB cumulative SSE response-body cap, and strict Zod revalidation with exactly one result per input index. The 1 Dec 2026 provider-level run passed 10/10 streaming attempts on the dense Cantonese fixture with all five frames correct; the earlier 30 Nov 2026 DeepSeek smoke test was provider-level evidence only. The shipping path adds coverage, schema, media persistence, and checkpoints. |
| Speech-to-text                   | Wired for Part 4. Deepgram Nova-3 called directly. `language=multi` with repeated `language_hint=zh-HK`/`language_hint=en` and punctuate; at most one `language=zh-HK` fallback for a well-formed empty result or an explicit invalid-language/hint rejection. Primary + fallback share a 75 s budget, each POST ≤45 s, 2 MiB response cap. Word tags map to `yue`/`zh`/`en`; segments split on language change, ≥0.8 s gaps, or 15 s. `DEEPGRAM_API_KEY` is backend-only.                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Media policy                     | `MAGPIE_IG_MEDIA_POLICY=video_first` (default) or `never`. `video_first` downloads each `GraphVideo` to `os.tmpdir()/magpie/{itemId}` with a 60 s deadline, 200 MB cap, pinned public DNS, video-only MIME, no redirects; `ffprobe`/`ffmpeg` extract audio and 1–5 480 px JPEG frames; only derivatives go to the private `capture-media` bucket. `never` and `GraphImage` perform no media or provider work.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Capture media storage            | Private `capture-media` bucket (JPEG only, 1 MiB/object), relative keys `<userId>/<itemId>/frame-00..04.jpg` and `thumbnail.jpg`. `capture_media_manifest` is a service-only write-ahead guard. Authenticated users may only mint signed URLs for committed, exact managed keys; listing/direct download/upload/overwrite and anonymous access are denied. Deletion marks the guard `deleting`, removes exact keys, confirms absence, then atomically deletes guard + owner-filtered item.                                                                                                                                                                                                                                                                                                                                                                                                                                        |

Provider configuration: `OCR_MODEL` is required at startup. Valid values start and end with an
ASCII alphanumeric and may contain ASCII alphanumerics plus `._:/@+-` in between; whitespace is
rejected. `OCR_PROVIDER` must be `opencode-go`. The OpenCode Go response body is capped at 256 KiB
across every SSE byte, including comments and parsed events.

Frame quality note: ffmpeg's native MJPEG encoder uses a quantizer scale, not a literal JPEG
`quality=70` setting. The pipeline uses `-q:v 8` as the 480 px approximation and does not claim
equivalence to quality 70. The real-ffmpeg tests inspect representative 480 px output; a literal
quality-70 requirement would be a separate encoder gate.

## Future cost optimisation (not implemented)

These are deferred optimisations, not MVP acceptance requirements. Evaluate them in Phase 5
(Mar 2027) against the measured duplicate-share rate, provider cost, and capture latency.

- **Per-user dedup:** keyed on the same user + platform + shortcode/media id. Reuse that user's
  existing derived data instead of re-running capture, ASR, OCR, and embeddings. Stays inside one
  user's RLS scope. First and lowest-risk optimisation.
- **Canonical content cache:** keyed on the same public platform content + pipeline version.
  Process once and let multiple users' items reference or copy the canonical result. Requires
  cross-user authorisation, reference counting, cache invalidation/TTL, takedown/delete semantics,
  and a frame strategy (copy per owner first; shared content-addressed frames only later). Later
  and higher-complexity optimisation.

No schema, API, storage, or worker changes are made now; the current per-item capture path remains
the MVP.

## Provider and integration status

The following are specified in `SPEC.md`; the table marks which are wired up and which are still planned (Phase 3 onward):

| Category                                     | Technology                                                                                                | Status                           | Step  |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------- | -------------------------------- | ----- |
| Multimodal AI (OCR/vision/structured output) | **OpenCode Go (`OCR_MODEL`; current `glm-5.3-flash`)**                                                    | Wired (Part 4), opt-in live gate | 4+    |
| Multimodal AI (intended)                     | **Google Gemini**                                                                                         | Intended, not wired              | 4+    |
| Embeddings                                   | **TBD** (candidates include OpenCode Go `gemini-embedding-2` / `qwen3-embedding-8b`, or another provider) | TBD                              | 5     |
| Speech-to-text                               | **Deepgram Nova-3** (Cantonese / mixed language)                                                          | Wired (Part 4), opt-in live gate | 4     |
| Maps                                         | Google Maps / Places API                                                                                  | Planned                          | 9     |
| Weather                                      | HKO Open Data + Open-Meteo                                                                                | Planned                          | 11    |
| Media ID (optional)                          | TMDB / AniList / trace.moe                                                                                | Planned                          | 12    |
| Monitoring (optional)                        | Sentry, PostHog                                                                                           | Optional, later                  | later |

> Part 3 caption capture is deterministic. Part 4 OCR (OpenCode Go) and ASR (Deepgram) are wired
> through the backend providers; the paid live reel gate is opt-in.

---

## Why these choices

| Choice                                                 | Rationale                                                                                                                                                                                                                                                                                             |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Expo**                                               | One codebase for iOS + Android; dev-client supports the native share extension (the core capture entry point).                                                                                                                                                                                        |
| **Hono**                                               | TypeScript-native and type-safe; lighter and better typed than Express.                                                                                                                                                                                                                               |
| **Supabase**                                           | Postgres + pgvector + Auth + RLS in one; RLS enforces private saved-item isolation and scoped collection roles at the database layer, not by convention.                                                                                                                                              |
| **pgvector**                                           | The foundation of semantic search — stores caption/transcript/OCR embeddings for similarity retrieval.                                                                                                                                                                                                |
| **pnpm**                                               | Clean internal linking for the monorepo; strict dependencies (no phantom packages); faster and more disk-efficient than npm.                                                                                                                                                                          |
| **zod**                                                | TypeScript types vanish at runtime; zod validates AI-returned JSON at runtime.                                                                                                                                                                                                                        |
| **OpenCode Go (`OCR_MODEL`; current `glm-5.3-flash`)** | Gemini API / Google AI Studio is unavailable in Hong Kong and OpenRouter cannot serve Google models for this billing region. The configured OpenCode Go model is wired for the Part 4 OCR/vision/structured-output path; the provider abstraction leaves Gemini pluggable if regional access returns. |
| **No Turborepo**                                       | Only 3 packages — caching benefit is ~zero. Can be added later with no restructuring.                                                                                                                                                                                                                 |

---

## Repository structure

```
FYP_Magpie/
├── apps/
│   ├── mobile/          # Expo app (mobile)
│   └── backend/         # Hono API (backend)
├── packages/
│   └── shared/          # shared types + zod schemas (imported by both sides)
├── infra/
│   └── supabase/        # database: migrations, RLS, pgTAP tests
├── docs/                # SPEC, Proposal, Team, legal, tech-stack
└── .github/workflows/   # CI
```

---

## Getting started

```bash
nvm use            # switch to Node 22 (reads .nvmrc) — do this first
pnpm install
pnpm db:start      # start local Supabase (Docker)
pnpm db:reset      # apply migrations + seed
```

Common commands:

| Command          | Purpose                                   |
| ---------------- | ----------------------------------------- |
| `pnpm typecheck` | Build shared, then typecheck all packages |
| `pnpm -r lint`   | Lint all packages                         |
| `pnpm -r test`   | Run unit tests                            |
| `pnpm db:lint`   | Lint the database schema                  |
| `pnpm db:test`   | Run pgTAP RLS tests                       |
| `pnpm format`    | Format with Prettier                      |

---

## Database state

- **14 tables** created: the 13 domain tables in SPEC §3 plus the internal
  `CaptureMediaManifest` guard: `User`, `PreferenceProfile`, `SavedItem`, `MediaAsset`,
  `TranscriptSegment`, `ExtractedField`, `EmbeddingChunk`, `Collection`, `CollectionItem`,
  `Interaction`, `ItineraryPlan`, `ItineraryStop`, `CollectionMember`, `CaptureMediaManifest`.
- **RLS enabled on every user-owned table**. pgTAP covers private saved-item isolation
  and role-based access to collections and item links.
- **Collection access is scoped by role**: ownership comes from `collections.owner_id`;
  non-owners get access only through explicit `collection_members` rows (`viewer` | `editor`).
  Roles are enforced in the database/RLS only, never inherit through nesting, and never expose
  another member's `SavedItem` or its derived data.
- **`embedding_chunks.embedding`** uses `extensions.vector(1536)` with an HNSW index for
  cosine similarity search.

---

## One-line summary for a teammate

> Magpie is a pnpm monorepo: mobile is React Native (Expo 58), backend is Hono on Node 22,
> database is Supabase Postgres 17 + pgvector, all TypeScript strict with shared types in
> `packages/shared`. The skeleton, database (14 tables + RLS + CI) and mobile UI shell are
> done; backend and mobile auth are in place; Part 3 caption capture and the Part 4 Instagram
> media path (OpenCode Go OCR + Deepgram Nova-3 ASR + private Storage) are wired; embeddings remain.
