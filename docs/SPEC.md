# SPEC — Short-Form Content Retrieval App

Implementation specification for the AI/content-retrieval mobile app.
Background and academic rationale live in [`docs/Proposal.md`](./Proposal.md) — this file is the source of truth for **what to build and how it must behave**.

> Read this before implementing any feature. When this file and `Proposal.md` disagree, this file wins for implementation decisions.

---

## 1. What We Are Building

A mobile app that captures short-form social media content (Instagram Reels, YouTube Shorts, Threads, others) and makes it searchable by meaning.

**Core user flow:**

```
User shares a public URL to the app
  → system fetches caption + audio transcript + on-screen text (OCR)
  → fuses them into one item representation
  → generates content_type + semantic labels + key highlights + embedding
  → stores item and indexes it
  → user finds it later via natural-language search, filters, or map
  → (optionally) turns saved places into a weather-aware itinerary
```

**Primary scope:** a single user's own saved content, captured from public URLs they explicitly share.

---

## 2. Tech Stack & Conventions

| Layer           | Choice                                                                                                                                                                                                                          |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Mobile          | React Native + Expo (dev-client required for share extension)                                                                                                                                                                   |
| Backend         | Node.js + TypeScript, Hono (REST)                                                                                                                                                                                               |
| Database        | Supabase (PostgreSQL + pgvector)                                                                                                                                                                                                |
| Auth            | Supabase Auth                                                                                                                                                                                                                   |
| AI / Multimodal | OpenCode Go (`OCR_MODEL`; current local config `glm-5.3-flash`), Part 4 provider for vision/OCR + structured output (wired through the backend); Google Gemini intended when regional access allows; embeddings not implemented |
| Speech-to-text  | Deepgram Nova-3 (Cantonese / mixed language)                                                                                                                                                                                    |
| External        | Google Maps/Places, HKO Open Data + Open-Meteo, TMDB/AniList/trace.moe (optional)                                                                                                                                               |

**Repository layout:** monorepo — `apps/mobile`, `apps/backend`, `packages/shared`, `docs`, `infra`.

**Conventions:**

- TypeScript strict mode. No `any`, no `@ts-ignore`.
- Shared request/response and domain types live in `packages/shared` — define once, import on both sides.
- AI model calls go through a provider abstraction (`apps/backend/src/ai/providers`) so providers are swappable.
- All external HTTP calls go through one wrapper (timeouts, retry/backoff, logging), except the Instagram capture downloader, which calls the pinned HTTPS transport directly so it can connect to a validated public IP with no redirects, cookies, proxies, Range, or decompression. A request's per-attempt timeout and caller abort stay active while the response body is read, not only until headers arrive.
- All model output is validated against a schema before use.

**Provider note (1 Dec 2026).** The Part 4 provider for OCR/vision/structured output is OpenCode Go, with the model selected by `OCR_MODEL` (`OCR_PROVIDER=opencode-go`; current local config: `glm-5.3-flash`), called through the backend provider adapter. It streams one Chat Completions POST per item with `stream: true`, `stream_options.include_usage`, strict `json_schema`, and the existing five-frame coverage/Zod validation. A 1 Dec 2026 provider-level run on the dense Cantonese fixture passed 10/10 streaming attempts with all five frames correct; this is not yet a full app acceptance. The earlier 30 Nov 2026 DeepSeek V4.1 Flash smoke test validated the API/image/structured-output path only and is no longer the default. Caption extraction is the deterministic Part 3 parser, not a model capability. Gemini API / Google AI Studio is unavailable in Hong Kong, and OpenRouter cannot serve Google models for this billing region, so Gemini is not currently wired; it remains the intended provider, and the provider abstraction keeps it swappable. Embeddings are not implemented; the embedding provider is decided in Step 5.

---

## 3. Data Model

The domain tables in §3.1–§3.13 have `id` (UUID PK), `created_at`, `updated_at`. The internal capture-media guard (§3.14) is keyed by `item_id` and has `created_at`/`updated_at` instead of a separate `id`. Every user-owned table is protected by Supabase Row-Level Security.

### 3.1 User

| Field           | Type | Notes              |
| --------------- | ---- | ------------------ |
| `email`         | text | from Supabase Auth |
| `display_name`  | text |                    |
| `avatar_url`    | text | nullable           |
| `auth_provider` | text | e.g. email, google |

### 3.2 PreferenceProfile

| Field                     | Type           | Notes                                                |
| ------------------------- | -------------- | ---------------------------------------------------- |
| `user_id`                 | uuid FK → User |                                                      |
| `preferred_content_types` | text[]         | subset of recipe \| place \| media \| generic        |
| `preferred_labels`        | text[]         | preferred semantic labels (matches SavedItem.labels) |
| `language_preference`     | text[]         | e.g. yue, zh, en                                     |
| `ranking_weights`         | jsonb          | learned weights for the ranking module               |

### 3.3 SavedItem

| Field               | Type           | Notes                                                                                                                                                                                                 |
| ------------------- | -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `user_id`           | uuid FK → User |                                                                                                                                                                                                       |
| `source_url`        | text           | original shared URL                                                                                                                                                                                   |
| `source_platform`   | text           | instagram \| youtube \| threads \| other                                                                                                                                                              |
| `content_type`      | text           | recipe \| place \| media \| generic                                                                                                                                                                   |
| `title`             | text           | nullable                                                                                                                                                                                              |
| `caption`           | text           | nullable                                                                                                                                                                                              |
| `author`            | text           | nullable; source author handle/display name when the platform exposes it. Planned field, not in the current migrated schema: the Instagram parser extracts it but drops it until the migration lands. |
| `highlights`        | jsonb          | generated key points                                                                                                                                                                                  |
| `labels`            | text[]         | semantic labels (topic, intent, location, entities)                                                                                                                                                   |
| `status`            | text           | queued \| processing \| done \| needs_media \| failed                                                                                                                                                 |
| `transcript_status` | text           | pending \| processed \| not_applicable \| skipped                                                                                                                                                     |
| `status_reason`     | text           | nullable; user-visible reason and next step for terminal non-done statuses (`needs_media`, `failed`); optional for `processing`                                                                       |
| `capture_state`     | jsonb          | completed capture steps + failure reason; enables resuming from the last completed step. The only record of intermediate capture completion — `status` keeps its five public values                   |

### 3.4 MediaAsset

| Field               | Type                | Notes                                            |
| ------------------- | ------------------- | ------------------------------------------------ |
| `item_id`           | uuid FK → SavedItem |                                                  |
| `asset_type`        | text                | thumbnail \| frame \| audio (user-provided only) |
| `storage_path`      | text                | object storage path                              |
| `timestamp_seconds` | numeric             | nullable; for frames                             |
| `ocr_text`          | text                | nullable                                         |

`frame` assets are downscaled stills (480 px wide, JPEG) retained as OCR evidence. They are stored in the private `capture-media` bucket, owner-readable only through short-lived signed URLs, deleted with the item, and never publicly addressable.

`audio` assets are only for audio the user supplies. Audio extracted from platform media is transient and never stored.

Part 4 enables the private bucket and owner-signing RLS. Objects use the relative keys `<userId>/<itemId>/frame-00.jpg` through `frame-04.jpg` plus `<userId>/<itemId>/thumbnail.jpg`; `media_assets.storage_path` stores only that relative key. An authenticated user may only mint signed URLs (never list, upload, overwrite, or download directly), and only for a committed manifest entry whose exact key belongs to their own item. The backend uses the service role to upload and remove objects. Deleting an item marks the manifest non-signable, removes the exact keys, confirms absence, and then deletes the item and guard atomically.

### 3.5 TranscriptSegment

| Field                           | Type                | Notes           |
| ------------------------------- | ------------------- | --------------- |
| `item_id`                       | uuid FK → SavedItem |                 |
| `start_seconds` / `end_seconds` | numeric             |                 |
| `text`                          | text                |                 |
| `language`                      | text                | yue \| zh \| en |

### 3.6 ExtractedField

| Field             | Type                | Notes                                          |
| ----------------- | ------------------- | ---------------------------------------------- |
| `item_id`         | uuid FK → SavedItem |                                                |
| `field_name`      | text                | e.g. ingredient, address, opening_hours        |
| `field_value`     | text                | nullable — null means "not found", never guess |
| `confidence`      | numeric             | 0–1                                            |
| `evidence_source` | text                | asr \| ocr \| caption \| visual                |
| `evidence_ref`    | text                | timestamp or frame reference                   |
| `verified`        | boolean             | passed validation                              |
| `user_corrected`  | boolean             | user edited this field                         |

### 3.7 EmbeddingChunk

| Field         | Type                | Notes                                |
| ------------- | ------------------- | ------------------------------------ |
| `item_id`     | uuid FK → SavedItem |                                      |
| `chunk_type`  | text                | structured_card \| transcript \| ocr |
| `chunk_text`  | text                |                                      |
| `embedding`   | vector              | pgvector                             |
| `token_count` | int                 |                                      |

### 3.8 Collection

| Field         | Type                 | Notes                                      |
| ------------- | -------------------- | ------------------------------------------ |
| `owner_id`    | uuid FK → User       |                                            |
| `name`        | text                 |                                            |
| `description` | text                 | nullable                                   |
| `is_shared`   | boolean              | default false; compatibility metadata only |
| `parent_id`   | uuid FK → Collection | nullable; enables nesting                  |

`is_shared` is legacy compatibility metadata. It never grants access and never implies membership. Owner access comes from `owner_id`; non-owner access comes only from explicit `CollectionMember` rows (§3.13, §4.9).

### 3.9 CollectionItem

| Field           | Type                 | Notes                          |
| --------------- | -------------------- | ------------------------------ |
| `collection_id` | uuid FK → Collection |                                |
| `item_id`       | uuid FK → SavedItem  |                                |
| `added_by`      | uuid FK → User       | the member who linked the item |
| `order_index`   | int                  |                                |

`added_by` carries attribution: it records which member created the link. Unlinking deletes the `CollectionItem` row only. The `SavedItem`, its derived data, and its other collection links are untouched, and ownership of the item never transfers.

### 3.10 Interaction

| Field              | Type                | Notes                           |
| ------------------ | ------------------- | ------------------------------- |
| `user_id`          | uuid FK → User      |                                 |
| `item_id`          | uuid FK → SavedItem |                                 |
| `interaction_type` | text                | like \| dislike \| view \| save |
| `timestamp`        | timestamptz         |                                 |

### 3.11 ItineraryPlan

| Field                     | Type           | Notes                        |
| ------------------------- | -------------- | ---------------------------- |
| `user_id`                 | uuid FK → User |                              |
| `start_point`             | text           | user-defined                 |
| `end_point`               | text           | user-defined                 |
| `start_date` / `end_date` | date           |                              |
| `status`                  | text           | draft \| active \| completed |

### 3.12 ItineraryStop

| Field                     | Type                    | Notes                      |
| ------------------------- | ----------------------- | -------------------------- |
| `plan_id`                 | uuid FK → ItineraryPlan |                            |
| `day_number`              | int                     |                            |
| `item_id`                 | uuid FK → SavedItem     | the saved place            |
| `place_id`                | text                    | resolved place identifier  |
| `start_time` / `end_time` | time                    | scheduled window           |
| `indoor_outdoor`          | text                    | indoor \| outdoor \| mixed |
| `order_index`             | int                     |                            |

### 3.13 CollectionMember

| Field           | Type                 | Notes            |
| --------------- | -------------------- | ---------------- |
| `collection_id` | uuid FK → Collection |                  |
| `user_id`       | uuid FK → User       |                  |
| `role`          | text                 | viewer \| editor |

`(collection_id, user_id)` is unique. The owner is `Collection.owner_id` and is not stored as a member row. Member roles grant scoped access only; they never transfer ownership of the collection or of any member's items.

### 3.14 CaptureMediaManifest

Internal write-ahead guard for the private `capture-media` bucket. It is backend/service-role only; authenticated clients have no table access.

| Field          | Type                | Notes                                   |
| -------------- | ------------------- | --------------------------------------- |
| `item_id`      | uuid PK → SavedItem | one guard per item                      |
| `user_id`      | uuid FK → User      | item owner                              |
| `managed_keys` | text[]              | exact relative object keys              |
| `state`        | text                | `reserved` \| `committed` \| `deleting` |

The manifest is not a user-facing entity and is not returned by the API. Ownership still comes from the parent `SavedItem`; the guard only makes signing and deletion atomic. `CollectionMember` and `CaptureMediaManifest` have no shared TypeScript type until their API surface ships; the database/RLS definitions are authoritative today.

---

## 4. Feature Behaviour

Each feature below is a contract. "Done" is defined in §6.

### 4.1 Capture & Extraction

**Input:** a shared URL (and, once file intake ships, an optional shared file or screen recording). The current API accepts a URL only.
**Output:** a `SavedItem` that ends in `done` only when every applicable capture output for the source exists — caption, ASR transcript, and OCR text (applicability follows the `transcript_status` and media rules below and in §4.1.1). Once Step 5 is enabled, `done` additionally requires the applicable representation, validated extracted fields, and embeddings. Otherwise the item ends in `needs_media` or `failed` with a user-visible reason and next step.

**Behavior:**

1. Create a `SavedItem` with status `queued` and `transcript_status` `pending`; return `{ itemId, status: 'queued' }` before any media fetch, download, temp-directory cleanup, or model work begins. All capture work runs in the background and never blocks or extends the request.
2. Resolve the platform from the URL host.
3. Capture strategy, in order:
   - YouTube URL → pass directly to the model provider (public video).
   - Other platforms → fetch page metadata (title, description, thumbnail).
   - If no usable media and the platform blocks access → set status `needs_media`, store the reason, and prompt the user to share a video file / screen recording.
4. From usable media: extract audio and select frames (scene detection, capped count).
5. Transcribe audio (Cantonese-aware) and OCR frames. Set `transcript_status` to `processed` when ASR completes, `not_applicable` when the source has no audio track, or `skipped` when a video is processed caption-only; keep `pending` until then.
6. Set status `processing → done` by running the enabled pipeline steps in order (capture, plus representation once Step 5 is enabled); `done` requires the completion conditions for those steps (§4.1 output, §7). Persist only allowed intermediate artefacts — never disallowed media or raw embed HTML — so retries resume from the last completed step. Track intermediate capture completion in `capture_state`; do not add new public `status` values — `status` remains `queued | processing | done | needs_media | failed`.
7. Run cleanup in a `finally` block before the attempt ends, on success or failure: delete the original media and the whole temp directory. Persist only allowed derivatives — caption, author (once the planned `author` column ships), transcript segments, extracted fields, embeddings, the re-hosted thumbnail, and OCR frames; never the original video/audio or the raw embed HTML. Thumbnail and frame JPEGs live in the private `capture-media` bucket under the item's owner prefix and are readable only through owner-signed URLs.

> **Current implementation (2 Dec 2026).** Capture is wired for Instagram only. YouTube, Threads, and `other` URLs end in `failed`/`capture_not_implemented`; file/screen-recording intake and the generic metadata path are planned.

`transcript_status` semantics:

- `pending` — ASR has not produced a transcript (regardless of item status).
- `processed` — ASR completed; it may return zero segments if no speech was detected.
- `not_applicable` — the source has no audio track (e.g. GraphImage).
- `skipped` — video processed caption-only; ASR was not run.

Only `skipped` triggers the "speech was not processed" UI notice.

**Edge cases:**

- Unreachable/private/expired URL → `failed` with a readable reason.
- Unsupported platform → capture what metadata is available; item proceeds as `generic` if text exists.
- Never fail silently: every terminal non-`done` status (`needs_media`, `failed`) is retained with a user-visible reason and next step, and is never collapsed into `done` or into the other state; `processing` may carry progress.

#### 4.1.1 Instagram Reels (platform-specific)

Instagram publishes no public content API. This branch is bounded to a single public URL the user explicitly shares.

**URL normalization.** Accept `instagram.com/reel/{sc}`, `instagram.com/reels/{sc}`, and `instagram.com/p/{sc}`. Strip tracking parameters such as `rpxt` and `exln`. A URL with no shortcode returns `failed` with `unsupported_url`.

**Embed and post-page fetch.** At most one logical capture fetch per explicitly shared URL, budgeted at 3 HTTP requests total across the whole capture job: the initial `GET https://www.instagram.com/reel/{shortcode}/embed/captioned/` plus at most 2 retries with backoff, and, only when that response is a metadata-free shell with neither a usable caption nor a media type, exactly one `GET` of the canonical `/p/{shortcode}/` or `/reel/{shortcode}/` post page. The post-page request is not retried and does not follow redirects. Both kinds count against the same budget, which is shared across job attempts and does not reset when an attempt resumes or retries. Each request has an 8 s timeout and an in-memory body cap of 4 MiB; a larger HTML response is treated as a request failure. The separately bounded CDN video GET (below) does not consume a page slot. No cookies, no proxy pool, no headless browser, no JS execution, no account or feed crawling. Once a usable result is obtained, never issue another fetch for that capture job; later failures are handled from the fetched data.

**Parsing.** The parser is a pure function: no network, no database. Read the caption at `edge_media_to_caption.edges[0].node.text`. Use four ordered caption sources: (1) a balanced-brace slice starting at the `"edge_media_to_caption"` key, parsed with `JSON.parse`; (2) the same slice unescaped exactly once, parsed again; (3) `og:description`; (4) the captioned embed's `div.Caption`, dropping the leading `CaptionUsername` anchor, converting `<br>` variants to newlines, stripping tags while keeping anchor text (hashtags and mentions), decoding HTML entities once, and trimming, with a blank result treated as absent. `"owner":{"username":...}` and `"video_url"` are independent fallbacks. Never globally replace `\"` with `"`: captions containing quotes break. The balanced-brace scanner must respect string literals, escapes, and nested braces. Accept `video_url` only after `new URL()` validation. Use `data-media-type` to distinguish `GraphVideo` from `GraphImage`.

**Post-page fallback.** When the captioned embed is a metadata-free shell, fetch the canonical post page once on the same host, scheme, port, and shortcode; `/reels/` normalizes to `/reel/`. Parse its static `og:description`: strip the leading `N likes, M comments - username on date: ` prefix, strip the enclosing double quotes and the trailing period, decode HTML entities once, and trim. The username, counts, and date never enter the caption. A blank, missing, or generic description is `caption_missing`. Instagram may truncate a long description with an ellipsis; keep the ellipsis and do not reconstruct missing text. For `/p/`, accept only a single `GraphImage` (`media_type` 1 with `product_type` `feed` or absent). A carousel (`media_type` 8, `carousel_container`, `img_index`) is unsupported and fails as unsupported media. For `/reel/`, accept `GraphVideo` only when the root media metadata unambiguously indicates video/clips (`media_type` 2 and `product_type` `clips`); otherwise fail safely. No cookies, no JS, no headless browser.

**Media policy.** Controlled by `MAGPIE_IG_MEDIA_POLICY`, values `video_first` (default), `never`.

| Media type                                                                                                       | Action                                                                                  |
| ---------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `GraphImage`                                                                                                     | Caption only, no media download.                                                        |
| `GraphVideo`                                                                                                     | Transient media path (audio + frames).                                                  |
| `GraphVideo`, transient path fails                                                                               | `needs_media` with a user-visible reason and next step.                                 |
| `GraphVideo`, embed succeeded but its media URL expired before any usable media was obtained under `video_first` | `needs_media` with a user-visible reason and next step; do not re-fetch the embed page. |
| Carousel (`carousel_container` / `media_type` 8)                                                                 | Unsupported in this phase; fail with a readable reason. Do not flatten it to one image. |

`video_first` fetches every `GraphVideo` to maximise extraction accuracy. `never` disables the transient path for demos or offline runs; every Instagram item is caption-only. A caption-only `GraphVideo` sets `transcript_status` `skipped` and follows the §4.1 completion conditions, so it is `done` only when they are met; the UI must state that speech was not processed. `GraphImage` items set `transcript_status` `not_applicable` and need no such notice.

Under `video_first`, a `GraphVideo` caption is checkpointed first with `transcript_status` `pending` and an internal transient-video marker. The video URL is handed to the media runner in memory only. If the probe finds no audio track, the item checkpoints `not_applicable` without a transcript step and continues to OCR; otherwise ASR segments are checkpointed as `processed` before OCR. A media-marked partial checkpoint with no transient input left after a restart is `needs_media` with `media_interrupted`; it never refetches the embed or pretends OCR ran. Legacy caption-only `skipped`/`not_applicable` checkpoints remain valid when the policy changes.

Phase 1 removes the 80-character caption heuristic and per-category sufficiency rules. Phase 2 may add a caption-sufficiency classifier as a cost optimisation, measured against a labelled set of real reels.

**Transient path.** Download to `os.tmpdir()/magpie/{itemId}/`, never Supabase Storage, never a CDN, never a public URL. The downloader permits only `cdninstagram.com`/`fbcdn.net` hosts, resolves and pins a public IP, sends one credential-free GET (no redirects, cookies, proxies, Range, or decompression), requires `video/*`, caps the file at 200 MB, and enforces a 60 s overall deadline through the final disk write. Probe and extract locally with the file-only ffmpeg whitelist. Extract audio with `ffmpeg -vn -ac 1 -ar 16000` only when a real audio stream exists; extract at most 5 frames with `select='gt(scene,0.3)'`, downscaled to 480 px wide JPEG before OCR, falling back to the first frame when scene detection yields none. OCR the selected frames in one provider request. The frame encoder is ffmpeg's native MJPEG with `-q:v 8`: that is a quantizer approximation, not a literal JPEG quality-70 setting, and representative 480 px output is verified by the real-ffmpeg suite before shipping. Persist the thumbnail and frames only in the private bucket. Delete the whole temp directory in a `finally` block that runs before each background attempt ends, on success and on failure; a cleanup failure is `needs_media`/`media_cleanup_failed` and never `done`. Sweep stale temp directories at startup to clear cleanup left interrupted by a crash or restart mid-attempt.

> **Current implementation (2 Dec 2026).** Cleanup failures are retried and `done` is withheld until cleanup succeeds; the pipeline does not yet emit `media_cleanup_failed`. The requirement above remains the target; see §10.

Media-stage failures are terminal `needs_media` with a stable machine reason and readable next step: `media_url_missing`, `media_unavailable` (including an expired CDN URL), `media_blocked`, `media_timeout`, `media_too_large`, `media_invalid`, `media_no_frames`, `asr_failed`, `ocr_failed`, `media_storage_failed`, `media_cleanup_failed`, or `media_interrupted`. A `video_first` failure is never downgraded to caption-only `done`; completed caption, transcript, and OCR work is retained, and a retry never re-runs providers for an already-retained terminal write.

**No-persist rule.** Persist only allowed derivatives. Never persist the original video, the extracted audio, or the raw embed HTML. Keep only caption, author (once the planned `author` column ships), transcript segments, extracted fields, embeddings, the re-hosted thumbnail, and OCR frames. The thumbnail and frames are private-bucket copies; never store the expiring Instagram CDN URL. There is no in-app playback of another party's media: show the thumbnail and link out to the source.

**Signed reads and deletion.** The owner's authenticated session may mint short-lived signed URLs only for committed managed keys; direct download, listing, upload, overwrite, and anonymous access are denied. Deleting an item serializes with media publication per item, marks its manifest non-signable, removes the exact managed keys, confirms absence, and deletes the guard and owner-filtered item atomically. A Storage or database failure returns the normal error envelope and leaves a retryable deletion record; managed items must be deleted through this flow before account deletion.

### 4.2 Representation & Semantic Labelling

**Input:** caption + transcript + OCR text.
**Output:** `highlights`, `content_type`, semantic labels, and embedding chunks.

**Behavior:**

1. Fuse the three text sources into one representation.
2. Generate: content_type, semantic labels (topic, intent, location, entities), and key highlights.
3. Produce embedding chunks: `structured_card` (title + content_type + key fields), `transcript` (per ~30–45s segment), `ocr` (merged).
4. Store embeddings in `EmbeddingChunk`.

### 4.3 Automatic Categorisation & Highlights

- Assign exactly one `content_type` from: `recipe`, `place`, `media`, `generic`. Use `generic` when no other type fits; do not invent new content types.
- Classification is not implemented yet. The provider abstraction is wired for Part 4 OCR with the configured OpenCode Go model (`OCR_MODEL`); representation/categorisation will reuse it, and Gemini remains intended when accessible.
- Store fine-grained labels in `labels` (e.g. `japanese_restaurant`, `pasta`); do not store a separate category.
- Highlights are short key points (e.g. recipe ingredients/steps; venue address/hours).
- All outputs are user-editable (see 4.6).

### 4.4 Semantic Search & Retrieval

**Input:** a natural-language query, plus optional filters (labels, time range, location, status).
**Output:** ranked list of items with relevance, each traceable to its source.

**Behavior:**

1. Parse the query into structured filters where possible (type, time, geo, status) and a search string.
2. Retrieve candidates using vector similarity (pgvector) over `EmbeddingChunk`.
3. Apply structured filters at the SQL layer.
4. Rank (see 4.5) and return results.
5. Every result is an item the user owns (RLS-enforced).

**Edge cases:**

- No matches → return an empty result set with a clear message, not an error.
- Query with no useful text → fall back to filters only.

### 4.5 Personalised Ranking

- Input features: vector similarity, `Interaction` history (like/dislike/view), recency, `ranking_weights`, `preferred_content_types`, and `preferred_labels`.
- Likes and views increase rank; dislikes decrease it. Content-type and label preferences boost matching items; they do not override vector relevance.
- Ranking must be deterministic for the same inputs + weights.

### 4.6 Verifiable Extraction & Correction

- Every non-null `ExtractedField` must carry `evidence_source` and `evidence_ref`.
- Validation: evidence text must actually exist in the transcript/OCR/caption; values failing validation are set to null and marked unverified.
- `confidence` is exposed to the client; low-confidence fields are flagged for review.
- User edits set `user_corrected = true`, update the value, and set `confidence = 1`.
- Corrections update the item (and its embedding) so search reflects the fix.

### 4.7 Map Visualisation

- Items with resolved locations appear as markers.
- Marker → item detail.

### 4.8 Weather-Aware Itinerary Planning

**Input:** a set of saved places, start/end point, date range.
**Output:** an `ItineraryPlan` with `ItineraryStop`s, respecting opening hours and weather.

**Behavior:**

1. Classify each place `indoor` / `outdoor` / `mixed` and estimate visit duration.
2. Group places across days and order each day into a route from start point to end point.
3. Respect opening hours and typical meal windows.
4. Fetch the forecast (HKO for Hong Kong, Open-Meteo elsewhere).
5. If adverse weather is forecast, move outdoor stops to better days and notify the user.

### 4.9 Shared Collections

- Collections can nest via `parent_id`.
- Items can be added to / removed from collections; batches supported.
- Owner access comes from `collections.owner_id`. Non-owner access is granted only by explicit `CollectionMember` rows. `is_shared` is compatibility metadata only; it never authorizes access or implies membership.

**Role matrix:**

| Capability                                  | Owner (`collections.owner_id`) | Editor | Viewer |
| ------------------------------------------- | ------------------------------ | ------ | ------ |
| Read collection and its item links          | yes                            | yes    | yes    |
| Manage members (add, change role, remove)   | yes                            | no     | no     |
| Edit collection metadata, delete collection | yes                            | no     | no     |
| Link own saved items (`added_by` = self)    | yes                            | yes    | no     |
| Reorder or remove item links                | yes                            | yes    | no     |

- Within a shared collection, viewers can read the collection and its item links but cannot mutate either. This places no restriction on a user editing their own saved items or private collections.
- Only the owner manages members and collection metadata, and only the owner deletes a collection.
- Reading a collection covers the collection row and its item links. Linked `SavedItem` rows and their derived data stay readable only by their owner; membership never exposes another member's item content.
- A user with no member row and no ownership cannot read the collection or its links. Roles do not inherit through nesting: membership of a parent is not membership of its children, and vice versa.
- Current scope is database and RLS only. No API routes or UI for members are delivered yet.

---

## 5. API Surface (initial)

REST under `/api`. All routes require auth unless noted. All responses are JSON using shared types.

| Method       | Path                         | Purpose                                                                                       |
| ------------ | ---------------------------- | --------------------------------------------------------------------------------------------- |
| `POST`       | `/capture`                   | Submit `{ url, submissionId? }`; returns `{ itemId, status }`. File upload is planned.        |
| `GET`        | `/items`                     | First page of the user's items, newest first (up to 20); cursor pagination planned for Step 6 |
| `GET`        | `/items/:id`                 | Item detail incl. extracted fields + evidence                                                 |
| `DELETE`     | `/items/:id`                 | Delete an item and all derived data                                                           |
| `PATCH`      | `/items/:id/fields/:fieldId` | Correct an extracted field                                                                    |
| `POST`       | `/items/:id/recapture`       | Re-run extraction (optional hint)                                                             |
| `GET`        | `/search`                    | Query + filters → ranked items                                                                |
| `POST`       | `/interactions`              | Record like/dislike/view                                                                      |
| `GET`/`POST` | `/collections`               | List / create collections                                                                     |
| `POST`       | `/collections/:id/items`     | Add items to a collection                                                                     |
| `POST`       | `/itineraries`               | Generate an itinerary from selected places                                                    |
| `GET`        | `/itineraries/:id`           | Retrieve an itinerary                                                                         |
| `GET`        | `/health`                    | Liveness (no auth)                                                                            |

**Current implementation (2 Dec 2026).** Only `/api/health`, `/api/items`, and `/api/capture` are implemented. `PATCH /items/:id/fields/:fieldId`, `POST /items/:id/recapture`, `/search`, `/interactions`, `/collections`, and `/itineraries` are planned for Step 6+; `packages/shared` carries their request/response types ahead of the routes.

**Contract rules:**

- Capture is always asynchronous: `POST /capture` persists the item as `queued` and returns `{ itemId, status: 'queued' }` before any media fetch, download, temp cleanup, or model work begins; the client tracks status through `GET /items/:id`.
- `POST /capture` currently accepts JSON `{ url, submissionId? }`. `submissionId` is a client-persisted idempotency key: the same `(user_id, submissionId)` resolves to the same item. File/screen-recording intake is not implemented.
- Client status tracking: while the app is active, a single app-wide tracker reads every queued or processing item it knows about (the loaded list plus a newly captured item) about every 2 seconds; it stops and aborts in-flight reads when the app leaves the foreground. Closing the Share sheet does not stop tracking. On return to the foreground the client reloads the list once and resumes. Library rows and an open Detail update from these reads without manual refresh; a 404 stops tracking that item and reloads the list. Transient read failures back off before retrying and do not change the item status. The Detail screen offers a manual status read only when tracking is unavailable or has failed.
- Intermediate capture completion is exposed through `capture_state`, not new `status` values; `status` stays `queued | processing | done | needs_media | failed`, and terminal non-done statuses carry a reason and next step.
- Auth: a missing, malformed, invalid, or expired token returns `401 UNAUTHENTICATED`, and the client may refresh the session once. A temporarily unavailable JWKS returns `503 INTERNAL` with `Authentication temporarily unavailable`; this is not a bad session, so the client keeps it and does not refresh or sign out.
- `GET /items` currently returns one newest-first page of up to 20 items as `{ items, hasMore, nextCursor }`. `hasMore` reports whether older items exist; `nextCursor` is always `null` until cursor pagination ships with search in Step 6. Client-side search and filters cover only this loaded page, and the UI must say more items are not loaded when `hasMore` is true.
- Client list states: loading shows skeletons, a first-load failure shows an error with retry, and the empty state appears only after a successful zero result. A failed refresh after a successful load keeps the last successful rows instead of clearing them, behind a stale-data banner. The item count renders only once a result is known and not during a first-load error.
- Terminal non-done items render a nonblank `status_reason` exactly as stored; when it is blank or missing, they render a localized fallback instead. They also show a localized next step. `done` never renders failure copy.
- Errors use a consistent shape: `{ error: { code, message } }`.
- Never return raw model output; always the validated, typed shape.

---

## 6. Acceptance Criteria

A feature is "done" only when all of these hold:

- [ ] Works end-to-end on a real device/simulator through the app UI (not just via curl).
- [ ] Types are shared between client and server and compile clean (no `any`).
- [ ] Unit tests cover the core logic (extraction validation, ranking, scheduling).
- [ ] Edge cases in §4 return a clear state, never a silent failure.
- [ ] No API key is present in the mobile bundle (all third-party calls go through the backend).
- [ ] `lsp_diagnostics` / typecheck / lint are clean.

---

## 7. Build Order (MVP)

Build in this order; later items are optional until the earlier ones are solid.

1. Monorepo scaffold + CI + Supabase schema (RLS) + local Docker DB. _(pure skeleton — no feature logic)_
2. Auth end-to-end (Supabase Auth): sign-up/in, JWT issuance, one protected route.
3. Mobile shell: share intake, item list, item detail.
4. Capture pipeline for one platform end-to-end (caption → transcript → OCR). A Step-4 item is `done` only when every applicable capture output exists; representation, validated fields, and embeddings are not required yet. Instagram `video_first` uses the bounded transient media path and the private `capture-media` bucket enabled in Part 4; `never` remains caption-only.
5. Representation, categorisation, highlights, embeddings. Once enabled, `done` additionally requires the applicable representation, validated extracted fields, and embeddings.
6. Vector search + filters + retrieval UI.
7. Field correction + confidence display.
8. Personalised ranking from interactions.
9. Map visualisation.
10. Collections (nested + sharing).
11. Weather-aware itinerary planner.
12. Optional: media/music identification, extra platforms, multi-region itineraries.

---

## 8. Out of Scope

- Unbounded or bulk server-side scraping. Server-side fetching is permitted only through the bounded, per-capture-job pipeline for a single public URL the user explicitly shared: the bounded two-stage fetch in §4.1.1 (captioned embed plus at most one canonical post-page fallback, 3 HTTP requests total per capture job, never another fetch after a usable result), no cookies, no proxy pool, no headless browser, no crawling of accounts, feeds, or other users' content.
- Persistent storage or re-hosting of original media. Original video and audio may exist only as transient files outside the storage layer, deleted in a `finally` block before each background attempt ends (success or failure), with interrupted cleanup swept at startup — no public URL, no CDN, no in-app playback of another party's media.
- Redistributing original videos or operating a mirror of any platform's content.
- Music/streaming account integration (identification + search links only, if built).
- Cross-platform price comparison / scraping e-commerce sites.
- Multi-user social feeds beyond shared collections.
- Offline-first sync (initial version assumes connectivity).

---

## 9. Key Constraints

- **Privacy:** original media is deleted when the attempt ends, on success or failure; only allowed derivatives (caption, author once the planned column ships, transcript, extracted fields, embeddings, thumbnail/OCR frames) are stored — never the original media or raw embed HTML.
- **Legal:** only public content the user explicitly shares is processed.
- **Reliability:** platform access may fail — `needs_media` is a first-class outcome, not an error; `needs_media` and `failed` stay terminal with a reason and next step.
- **Cost:** cache model and external API responses; do not re-process unchanged items. Per-user dedup and cross-user content caching are future optimisations, not MVP requirements; see `docs/tech-stack.md`.
- **Latency:** capture is async; the app must remain usable while processing.
- **Bounded processing:** server-side fetching is limited to the bounded, per-capture-job pipeline for a single public URL the user explicitly shared: the bounded two-stage fetch in §4.1.1 (captioned embed plus at most one canonical post-page fallback, 3 HTTP requests total per capture job, never another fetch after a usable result), no cookies, no proxy pool, no headless browser, no crawling, and transient media deleted in a `finally` block before each attempt ends, with interrupted cleanup swept at startup.
- **Terms and takedown:** user-submitted content is governed by the in-app terms (user warranty, transient-processing licence, rights defects borne by the user). A monitored takedown address, currently the `[contact address]` placeholder, is planned to be published before launch; until then it is not a live channel. Once live, a valid notice deletes the item and all derived data (transcript, frames, extracted fields, embeddings), not only the media.
- **Single instance:** The backend must run as exactly one instance. The capture queue is in-process; `refreshProcessing` reclaims any processing row and bumps `updated_at`, so a second replica would steal live claims, duplicate provider work, and share `os.tmpdir()/magpie/{itemId}`. Do not scale horizontally until a DB lease/claim token ships.

---

## 10. Implementation Status and Known Gaps (2 Dec 2026)

Implemented today: Supabase Auth (backend + mobile), saved-item list/detail/delete, the Instagram caption + Part 4 transient-media pipeline, private `capture-media` storage and deletion, foreground capture tracking, and the collections database/RLS model.

Known gaps against this SPEC — these are tracked here so the contract and the code do not silently drift:

- **Cleanup failure:** the code retries cleanup and withholds `done`, but it does not yet end the item in `needs_media`/`media_cleanup_failed` (§4.1.1).
- **`author`:** the Instagram parser extracts the owner username but the `SavedItem.author` column is not migrated, so it is not persisted (§3.3, §4.1.1).
- **Capture intake:** file/screen-recording intake is not implemented; `POST /capture` accepts JSON `{ url, submissionId? }` (§4.1, §5).
- **Platforms:** capture runners exist only for Instagram. YouTube, Threads, and `other` URLs end in `failed`/`capture_not_implemented` (§4.1).
- **Later steps:** representation, embeddings, search/ranking, extracted-field correction, map, itineraries, and collections API/UI are not implemented (Steps 5–11).
