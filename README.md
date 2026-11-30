# Magpie — AI Content Retrieval App

A mobile app that captures short-form social media content and makes it searchable by meaning.

**Read [`docs/SPEC.md`](docs/SPEC.md) before implementing anything.** It is the source of truth for behaviour, data model, and API contracts. [`docs/Proposal.md`](docs/Proposal.md) is academic background only — SPEC wins on any conflict. [`docs/tech-stack.md`](docs/tech-stack.md) lists the tools and versions in use.

## Status

**Foundation + auth + caption capture.** Monorepo structure, local Supabase schema (13 tables + RLS), pgTAP tests, CI, and shared types are in place. The Expo app has email/password auth, session persistence, and the real saved-item list; remaining screens still use mock data. Part 3 caption capture is shipped; the Part 4 video path and OCR persistence are the next milestone (Phase 3, Nov–Dec 2026).

Part 4 will use OpenCode Go DeepSeek V4.1 Flash for OCR and Deepgram Nova-3 for ASR (selected and smoke-tested, not yet wired); Gemini is intended when accessible; the Part 4 video path is pending.

## Prerequisites

- **Node.js 22 (>= 22.13) — run `nvm use` before anything else.** The required version is in
  [`.nvmrc`](.nvmrc); `pnpm install` will **fail** if you are on an unsupported version.
  (pnpm 11 itself requires Node >= 22.13, so Node 20 will not work.)
- pnpm 11 (`corepack enable`)
- Docker (for the local Supabase stack)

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

## Common commands

| Command | Purpose |
| --- | --- |
| `pnpm typecheck` | Build shared, then typecheck all packages |
| `pnpm -r lint` | Lint all packages |
| `pnpm -r test` | Run unit tests |
| `pnpm db:lint` | Lint the database schema |
| `pnpm db:test` | Run pgTAP RLS tests |
| `pnpm format` | Format with Prettier |

> `apps/backend` resolves `@magpie/shared` to `packages/shared/dist`, so that package must be
> built before typechecking. Use `pnpm typecheck` (which builds it first) rather than
> `pnpm -r typecheck`.

## Structure

```
apps/mobile     Expo app (auth + shell)
apps/backend    Hono API (JWT auth, protected items, caption capture; video path next)
packages/shared Shared types + zod schemas
infra/supabase  DB config, migrations, seed, pgTAP tests
```

Shared types live in `packages/shared` — define once, import on both sides.
