# AGENTS.md - Mailgent

Guidance for AI coding agents (OpenCode, Claude Code, Codex, ...) working in
this repository.

## Project

Mailgent is email infrastructure for AI agents, built for Cloudflare Workers:
Hono for the HTTP API, D1 for metadata, an S3-compatible bucket for message
bodies and attachments, and Queues for webhook dispatch.

## Skills - load the right one first

OpenCode discovers `.opencode/skills/`. Pick by task; load with the `skill`
tool using the exact ID:

| Task | Skill ID |
| --- | --- |
| Changing code, fixing a bug, adding an endpoint, migration or test | `mailgent` |
| Needing an inbox, sending/receiving mail, verification codes, domain registration, client integration | `mailgent-agent` |
| Deploying, production D1 migrations, secrets, Email Routing, incidents | `mailgent-deploy` |

Load `mailgent` before editing files. Do **not** load `mailgent-deploy` for a
normal code change: production actions need an explicit request. The full
conventions are in the `mailgent` skill; the short version follows.

## Commands

- Install: `npm install`
- Dev server: `npm run dev` (port 8787)
- Typecheck: `npm run typecheck`
- Lint: `npm run lint`
- Test: `CI=true npx vitest run` (`npm test` alone is watch mode)
- Migrate local DB: `npm run db:migrate`
- Check skills: `npm run check:skills`
- Deploy: `npm run deploy` (see the `mailgent-deploy` skill first)

Always run `npm run typecheck && npm run lint && CI=true npx vitest run` before
claiming a change is done.

## Layout

- `src/index.ts` - worker entry (fetch + queue + email + scheduled handlers)
- `src/api/` - Hono route modules
- `src/handlers/` - inbound email, webhook queue and scheduled handlers
- `src/services/` - database, storage, email, DNS, DKIM and quote services
- `src/middleware/` - auth and rate limiting
- `src/lib/` - small utilities (ids, signatures, filters)
- `migrations/` - D1 schema migrations (append-only)
- `test/` - Vitest tests; helpers in `test/helpers/env.ts`

## Conventions

- TypeScript, ESM, 2-space indent, single quotes.
- Return Hono responses: `return c.json(body, status)`. Never
  `await c.json(...)` in a middleware or handler.
- Access object storage only through `StorageService` / `createStorage(env)`.
- Quote SQL identifiers that are reserved words (`"references"`).
- Scope domains and inboxes to the caller's organization (`c.get('identity')`).
- Do not put secrets in code, tests, or docs. Local secrets live in `.dev.vars`
  (git-ignored); production secrets are set with `wrangler secret put`.
- Every behavior change needs a test; keep migrations append-only (new files).
- Never run `wrangler deploy` or push to a remote unless the task asks for it.
