# AGENTS.md - Mailgent

Guidance for AI coding agents (OpenCode, Claude Code, Codex, ...) working in
this repository.

## Project

Mailgent is email infrastructure for AI agents, built for Cloudflare Workers:
Hono for the HTTP API, D1 for metadata, an S3-compatible bucket for message
bodies and attachments, and Queues for webhook dispatch.

## Commands

- Install: `npm install`
- Dev server: `npm run dev` (port 8787)
- Typecheck: `npm run typecheck`
- Lint: `npm run lint`
- Test: `npm test` (Vitest)
- Migrate local DB: `npm run db:migrate`
- Deploy: `npm run deploy`

Always run `npm run typecheck && npm run lint && npm test` before claiming a
change is done.

## Layout

- `src/index.ts` - worker entry (fetch + queue handlers)
- `src/api/` - Hono route modules
- `src/handlers/` - inbound email and webhook queue handlers
- `src/services/` - database, storage, email and quote services
- `src/middleware/` - auth middleware
- `src/lib/` - small utilities (ids, signatures)
- `migrations/` - D1 schema migrations
- `test/` - Vitest tests

## Conventions

- TypeScript, ESM, 2-space indent, single quotes.
- Return Hono responses: `return c.json(body, status)`. Never
  `await c.json(...)` in a middleware or handler.
- Access object storage only through `StorageService` / `createStorage(env)`.
- Quote SQL identifiers that are reserved words (`"references"`).
- Do not put secrets in code, tests, or docs. Local secrets live in `.dev.vars`
  (git-ignored); production secrets are set with `wrangler secret put`.
- Every behavior change needs a test; keep migrations append-only (new files).
- Never run `wrangler deploy` or push to a remote unless the task asks for it.
